import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runLoggedConstructionChild } from '../tests/storage/fixtures/construction-logged-child.mjs'
import { nativeExecutableFiles, readReleaseInputs } from '../tests/fixtures/dsh-release-inputs.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
let cli = process.env.npm_execpath,
  packCli,
  node22,
  cache,
  offline = false,
  mode = 'development'
while (args.length) {
  const flag = args.shift()
  if (flag === '--npm-cli') cli = args.shift()
  else if (flag === '--pack-cli') packCli = args.shift()
  else if (flag === '--node22') node22 = args.shift()
  else if (flag === '--cache') cache = args.shift()
  else if (flag === '--offline') offline = true
  else if (flag === '--mode') mode = args.shift()
  else throw new TypeError(`Unknown argument: ${flag}`)
}
if (!['development', 'host'].includes(mode)) throw new TypeError('Unknown installation mode')
if (cli === undefined)
  throw new TypeError('Run through npm or pass --npm-cli /absolute/path/to/npm-cli.js')
if (mode !== 'development' && packCli === undefined)
  throw new TypeError('Pass --pack-cli /absolute/path/to/npm11/npm-cli.js for pack only')
const fixture = await mkdtemp(join(tmpdir(), `shutter-dsh-install-${mode}-`))
const logRoot = join(
  root,
  'data/log',
  `dsh-installation-${new Date().toISOString().replaceAll(':', '-')}-${mode}`,
)
await mkdir(logRoot, { recursive: true })
let commandNumber = 0
const run = (executable, arguments_, cwd) =>
  runLoggedConstructionChild(executable, arguments_, cwd, join(logRoot, String(++commandNumber)))
const npm = (arguments_) => run(process.execPath, [cli, ...arguments_], fixture)
const options = [
  '--ignore-scripts',
  ...(cache === undefined ? [] : ['--cache', cache]),
  ...(offline ? ['--offline'] : []),
]
let failed = false,
  primary,
  artifactMetadata
try {
  assert.match((await npm(['--version'])).trim(), /^10\./, 'The installation CLI must be npm10')
  await cp(join(root, '.npmrc'), join(fixture, '.npmrc'))
  await cp(join(root, 'tests/fixtures/dsh-installed-contracts.mjs'), join(fixture, 'probe.mjs'))
  await cp(join(root, 'tests/fixtures/dsh-host-runtime.mjs'), join(fixture, 'host-runtime.mjs'))
  await cp(
    join(root, 'tests/fixtures/dsh-format-cold-contract.mjs'),
    join(fixture, 'dsh-format-cold-contract.mjs'),
  )
  const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'))
  if (mode === 'development') {
    await writeFile(join(fixture, 'package.json'), JSON.stringify(packageJson, null, 2))
    await writeFile(join(fixture, 'package-lock.json'), JSON.stringify(lock, null, 2))
    await npm(['ci', '--include=dev', ...options])
    // Compile this exact checkout, then give the isolated development graph its own real worker siblings.
    // No source loader or ancestor dist directory is consulted by the probe.
    await run(process.execPath, [cli, 'run', 'build:ts'], root)
    await cp(join(root, 'dist'), join(fixture, 'dist'), { recursive: true })
  } else {
    // Actual external production assembly: plugin .npmrc/overrides do not propagate.
    // npm11 alone performs pack: npm10's local pacote can run prepare despite ignore-scripts.
    const packVersion = (await run(process.execPath, [packCli, '--version'], root)).trim()
    assert.match(packVersion, /^11\./, 'The pack-only CLI must be npm11')
    const inputs = await readReleaseInputs(root)
    const packed = JSON.parse(
      await run(
        process.execPath,
        [packCli, 'pack', '--json', '--pack-destination', logRoot, ...options],
        root,
      ),
    )
    assert.equal(packed.length, 1)
    assert.deepEqual(await readReleaseInputs(root), inputs, 'Build inputs changed while packing')
    const artifact = join(logRoot, packed[0].filename),
      bytes = await readFile(artifact)
    const sha256 = createHash('sha256').update(bytes).digest('hex'),
      integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
    assert.equal(packed[0].integrity, integrity)
    artifactMetadata = {
      artifactPath: artifact,
      sha256,
      integrity,
      packVersion,
      inputs,
      packed: packed[0],
    }
    await writeFile(artifact + '.json', JSON.stringify(artifactMetadata, null, 2))
    await cp(join(root, 'package.json'), join(logRoot, 'source-package.json'))
    await cp(join(root, 'package-lock.json'), join(logRoot, 'source-lock.json'))
    for (const path of nativeExecutableFiles)
      assert.equal(
        packed[0].files.some((file) => file.path === path),
        true,
        'Package lost current-platform native executable: ' + path,
      )
    for (const retired of ['original-history-position', 'token-count'])
      for (const extension of ['js', 'd.ts']) {
        assert.equal(
          packed[0].files.some((file) => file.path === `dist/${retired}.${extension}`),
          false,
          'Retired build output entered the package',
        )
      }
    const dependencies = {
      ...packageJson.peerDependencies,
      '@deepseek-ai/dsh-session-persistence-jsonl':
        packageJson.devDependencies['@deepseek-ai/dsh-session-persistence-jsonl'],
      '@deepseek-ai/dsh-session-projection':
        packageJson.devDependencies['@deepseek-ai/dsh-session-projection'],
      '@deepseek-ai/dsh-scope': packageJson.devDependencies['@deepseek-ai/dsh-scope'],
      '@deepseek-ai/dsh-brand': '0.3.0-rc.3',
      'dsh-shutter': `file:${artifact}`,
    }
    // These are actual Loader/test-host services, not obsolete Shutter storage peers.
    for (const name of ['dsh-app-boot', 'dsh-tool-registry-native', 'dsh-session-data-persisted']) {
      const key = `@deepseek-ai/${name}`
      const version = lock.packages[`node_modules/${key}`]?.version
      assert.equal(typeof version, 'string', `host assembly dependency is not locked: ${key}`)
      dependencies[key] = version
    }
    for (const name of [
      'dsh-agent',
      'dsh-agent-loop',
      'dsh-session',
      'dsh-llm',
      'dsh-session-format-v3-to-v4',
    ]) {
      const key = `@deepseek-ai/${name}`
      dependencies[key] = '0.3.0-rc.3'
      assert.equal(lock.packages[`node_modules/${key}`].version, dependencies[key])
    }
    const host = {
      name: 'shutter-external-host-installation-test',
      version: '1.0.0',
      private: true,
      type: 'module',
      dependencies,
    }
    await writeFile(join(fixture, 'package.json'), JSON.stringify(host, null, 2))
    // Preserve known artifact versions; npm recomputes production/peer reachability.
    lock.name = host.name
    lock.version = host.version
    lock.packages[''] = host
    lock.packages['node_modules/dsh-shutter'] = {
      version: packageJson.version,
      resolved: `file:${artifact}`,
      dependencies: packageJson.dependencies,
      peerDependencies: packageJson.peerDependencies,
      engines: packageJson.engines,
    }
    await writeFile(join(fixture, 'package-lock.json'), JSON.stringify(lock, null, 2))
    await npm(['install', '--package-lock-only', '--omit=dev', ...options])
    await npm(['ci', '--omit=dev', ...options])
    const runtime = JSON.parse(
      await readFile(join(fixture, 'node_modules/dsh-shutter/package.json'), 'utf8'),
    )
    assert.equal(runtime.name, 'dsh-shutter')
    const hostReports = []
    if (node22 !== undefined)
      assert.match((await run(node22, ['--version'], fixture)).trim(), /^v22\./)
    for (const executable of [process.execPath, ...(node22 === undefined ? [] : [node22])]) {
      hostReports.push(
        JSON.parse(
          await run(executable, [join(fixture, 'host-runtime.mjs'), fixture, mode], fixture),
        ),
      )
    }
    if (mode === 'host')
      for (const report of hostReports) {
        for (const path of nativeExecutableFiles) {
          assert.equal(
            report.nativeArtifacts[path],
            inputs.files[path],
            'Installed native bytes differ from the packed release input: ' + path,
          )
        }
      }
    await writeFile(join(logRoot, 'host-result.json'), JSON.stringify(hostReports, null, 2))
  }
  const report = await run(process.execPath, [join(fixture, 'probe.mjs'), fixture], fixture)
  await npm([
    'ls',
    '--all',
    '--json',
    ...(mode === 'development' ? ['--include=dev'] : ['--omit=dev']),
    ...options,
  ])
  const version = (await npm(['--version'])).trim()
  const metadata = {
    npm: version,
    node: process.version,
    platform: process.platform,
    mode,
    inheritedNodeEnv: process.env.NODE_ENV ?? null,
    installLinks: true,
    includeDev: mode === 'development',
    fixturesOutsideRepository: true,
    node22: node22 ?? null,
    logs: logRoot,
    artifact: artifactMetadata ?? null,
    report: JSON.parse(report),
  }
  await writeFile(join(logRoot, 'result.json'), JSON.stringify(metadata, null, 2))
  console.log(JSON.stringify(metadata))
} catch (cause) {
  failed = true
  primary = cause
} finally {
  const diagnostics = []
  let retained = false
  try {
    // The subprocess logger has joined actual child/stdio close. Retain this host's
    // real package/lock/config/SQL/JSONL before removing only its isolated dependencies.
    const material = join(logRoot, 'host-material')
    await mkdir(material)
    for (const entry of await readdir(fixture))
      if (entry !== 'node_modules') {
        await cp(join(fixture, entry), join(material, entry), { recursive: true })
      }
    retained = true
  } catch (cause) {
    diagnostics.push(cause)
  }
  if (retained) {
    try {
      await rm(fixture, { recursive: true, force: true })
    } catch (cause) {
      diagnostics.push(cause)
    }
  } else console.error('Material retention failed; the original host is preserved at', fixture)
  if (failed) {
    if (diagnostics.length)
      throw new AggregateError(
        [primary, ...diagnostics],
        'Installation and material cleanup failed',
      )
    throw primary
  }
  if (diagnostics.length)
    throw new AggregateError(diagnostics, 'Installation material cleanup failed')
}
