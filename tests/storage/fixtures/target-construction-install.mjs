import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { runLoggedConstructionChild } from './construction-logged-child.mjs'
import {
  nativeExecutableFiles,
  readReleaseArtifact,
  readReleaseInputs,
} from '../../fixtures/dsh-release-inputs.mjs'
const {
    root,
    material,
    logs,
    cache,
    node22,
    npmCli,
    packCli,
    artifact: reuseArtifact,
  } = JSON.parse(process.argv[2]),
  host = await mkdtemp(join(tmpdir(), 'shutter-construction-installed-'))
await mkdir(logs, { recursive: true })
let command = 0,
  failed = false,
  primary
async function run(executable, args, cwd = host) {
  return runLoggedConstructionChild(executable, args, cwd, join(logs, String(++command)))
}
const options = ['--ignore-scripts', '--cache', cache, '--offline'],
  npm = (args) => run(process.execPath, [npmCli, ...args])
try {
  await writeFile(
    join(logs, 'runtime.json'),
    JSON.stringify(
      {
        root,
        material,
        logs,
        cache,
        node22,
        npmCli,
        packCli,
        execPath: process.execPath,
        node: process.version,
        argv: process.argv,
        cwd: process.cwd(),
        host,
        scope:
          'npm11 pack only with ignore-scripts; npm10 production install; Node26 and Node22 installed consumers',
      },
      null,
      2,
    ),
  )
  await cp(join(root, '.npmrc'), join(host, '.npmrc'))
  await cp(
    join(root, 'tests/storage/fixtures/target-construction-installed.mjs'),
    join(host, 'probe.mjs'),
  )
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')),
    lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'))
  // Use the existing host assembly's real peer graph and frozen registry artifacts.
  // The plugin artifact is npm-packed from this built checkout with scripts disabled;
  // no Rust rebuild, ancestor node_modules, symlinked plugin, or source worker is used.
  // npm 10's local pacote ignores ignoreScripts for prepare; the existing npm 11
  // pack honors it. Installation/lock/ci still use the declared npm 10 tool below.
  let metadata, artifact
  if (reuseArtifact !== undefined) {
    artifact = resolve(reuseArtifact)
    metadata = await readReleaseArtifact(root, artifact)
  } else {
    const packVersion = (await run(process.execPath, [packCli, '--version'], root)).trim()
    assert.match(packVersion, /^11\./)
    const inputs = await readReleaseInputs(root)
    const packed = JSON.parse(
      await run(
        process.execPath,
        [packCli, 'pack', '--json', '--pack-destination', host, ...options],
        root,
      ),
    )
    assert.equal(packed.length, 1)
    assert.deepEqual(await readReleaseInputs(root), inputs, 'Build inputs changed while packing')
    artifact = join(host, packed[0].filename)
    const bytes = await readFile(artifact)
    metadata = {
      inputs,
      packed: packed[0],
      packVersion,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
    }
    assert.equal(metadata.integrity, metadata.packed.integrity)
  }
  const packed = metadata.packed,
    packTool = metadata.packVersion
  for (const path of nativeExecutableFiles)
    assert.equal(
      packed.files.some((file) => file.path === path),
      true,
      'Package lost current-platform native executable: ' + path,
    )
  // Preserve the actual artifact before removing this owned host, including on later
  // installation/probe failure. Diagnostic retention changes no installed package bytes.
  const artifactPath = join(logs, packed.filename),
    bytes = await readFile(artifact)
  const sha256 = createHash('sha256').update(bytes).digest('hex'),
    integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  assert.equal(integrity, packed.integrity)
  assert.equal(sha256, metadata.sha256)
  await writeFile(artifactPath, bytes)
  await writeFile(artifactPath + '.json', JSON.stringify({ ...metadata, artifactPath }, null, 2))
  await writeFile(
    join(logs, 'artifact.json'),
    JSON.stringify(
      {
        artifactPath,
        sha256,
        integrity,
        packTool,
        reused: reuseArtifact !== undefined,
        inputs: metadata.inputs,
        packed,
      },
      null,
      2,
    ),
  )
  await cp(join(root, 'package.json'), join(logs, 'source-package.json'))
  await cp(join(root, 'package-lock.json'), join(logs, 'source-lock.json'))
  await cp(join(root, '.npmrc'), join(logs, 'source.npmrc'))
  const dependencies = { ...pkg.peerDependencies, 'dsh-shutter': 'file:' + artifact }
  for (const name of ['dsh-session-persistence-jsonl', 'dsh-session-projection', 'dsh-scope'])
    dependencies['@deepseek-ai/' + name] = pkg.devDependencies['@deepseek-ai/' + name]
  dependencies['@deepseek-ai/dsh-brand'] = '0.3.0-rc.3'
  // Keep this explicit production host graph paired with the public Loader probe;
  // no old KV backend/query package is added to compensate for deleted peers.
  for (const name of ['dsh-app-boot', 'dsh-tool-registry-native', 'dsh-session-data-persisted'])
    dependencies['@deepseek-ai/' + name] =
      lock.packages['node_modules/@deepseek-ai/' + name].version
  for (const name of [
    'dsh-agent',
    'dsh-agent-loop',
    'dsh-session',
    'dsh-llm',
    'dsh-session-format-v3-to-v4',
  ]) {
    const key = '@deepseek-ai/' + name
    assert.equal(dependencies[key], '0.3.0-rc.3')
    assert.equal(lock.packages['node_modules/' + key].version, '0.3.0-rc.3')
  }
  const manifest = {
    name: 'shutter-construction-production-host',
    version: '1.0.0',
    private: true,
    type: 'module',
    dependencies,
  }
  lock.name = manifest.name
  lock.version = manifest.version
  lock.packages[''] = manifest
  lock.packages['node_modules/dsh-shutter'] = {
    version: pkg.version,
    resolved: 'file:' + artifact,
    dependencies: pkg.dependencies,
    peerDependencies: pkg.peerDependencies,
    engines: pkg.engines,
  }
  await writeFile(join(host, 'package.json'), JSON.stringify(manifest, null, 2))
  await writeFile(join(host, 'package-lock.json'), JSON.stringify(lock, null, 2))
  await cp(join(host, 'package.json'), join(logs, 'host-package.json'))
  await cp(join(host, 'package-lock.json'), join(logs, 'host-lock-before.json'))
  assert.match((await npm(['--version'])).trim(), /^10\./)
  await npm(['install', '--package-lock-only', '--omit=dev', ...options])
  await npm(['ci', '--omit=dev', ...options])
  await cp(join(host, 'package-lock.json'), join(logs, 'host-lock-installed.json'))
  const results = []
  for (const executable of [process.execPath, node22])
    results.push(JSON.parse(await run(executable, [join(host, 'probe.mjs'), host, material])))
  await writeFile(
    join(logs, 'result.json'),
    JSON.stringify(
      {
        results,
        packTool,
        artifact: packed.filename,
        artifactPath,
        sha256,
        integrity,
        reused: reuseArtifact !== undefined,
        sourceHead: metadata.inputs.sourceHead,
        files: packed.files.map((file) => file.path),
      },
      null,
      2,
    ),
  )
  process.stdout.write(JSON.stringify(results))
} catch (cause) {
  failed = true
  primary = cause
} finally {
  try {
    await rm(host, { recursive: true, force: true })
  } catch (cause) {
    if (failed) console.error('Secondary host cleanup diagnostic', cause)
    else {
      failed = true
      primary = cause
    }
  }
}
if (failed) throw primary
