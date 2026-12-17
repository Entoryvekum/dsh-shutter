import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

// Formal installation probe: every resolution is rooted in the supplied fixture.
const root = resolve(process.argv[2])
const requireFromRoot = createRequire(join(root, 'package.json'))
const modules = resolve(root, 'node_modules')
const names = [
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-agent-loop',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-session-format-v3-to-v4',
  '@deepseek-ai/dsh-scope',
  '@deepseek-ai/dsh-session-store',
  '@deepseek-ai/dsh-session-data',
  '@deepseek-ai/dsh-brand',
  '@deepseek-ai/cordis',
]
const resolved = new Map()
const packagedFiles = {}
const project = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const pluginManifest =
  project.name === 'dsh-shutter'
    ? project
    : JSON.parse(await readFile(requireFromRoot.resolve('dsh-shutter/package.json'), 'utf8'))
for (const name of [
  '@deepseek-ai/dsh-storage',
  '@deepseek-ai/dsh-storage-domain',
  '@deepseek-ai/dsh-session-query',
]) {
  assert.equal(
    Object.hasOwn(pluginManifest.peerDependencies, name),
    false,
    `${name} is not a current Shutter runtime peer`,
  )
}
const pluginRequire =
  project.name === 'dsh-shutter'
    ? requireFromRoot
    : createRequire(requireFromRoot.resolve('dsh-shutter'))
const runtimeDependencies = {}
for (const [name, version, entry] of [
  ['@deepseek-ai/node-addon-system', '0.1.2', '@deepseek-ai/node-addon-system/flock'],
  ['koffi', '3.1.1', 'koffi'],
]) {
  assert.equal(
    pluginManifest.dependencies[name],
    version,
    `${name} must be a direct exact runtime dependency`,
  )
  const file = await realpath(pluginRequire.resolve(entry))
  assert.ok(
    file.startsWith(`${modules}${sep}`),
    `${name} escaped the fixture runtime graph: ${file}`,
  )
  assert.equal(file, await realpath(requireFromRoot.resolve(entry)))
  const manifest =
    name === 'koffi'
      ? join(dirname(file), 'package.json')
      : pluginRequire.resolve(`${name}/package.json`)
  assert.equal(JSON.parse(await readFile(manifest, 'utf8')).version, version)
  runtimeDependencies[name] = { version, entry: file }
}
const flock = await import(
  pathToFileURL(pluginRequire.resolve('@deepseek-ai/node-addon-system/flock')).href
)
assert.equal(typeof flock.tryLockExclusive, 'function')
assert.equal(typeof pluginRequire('koffi').load, 'function')
for (const name of names) {
  const file = await realpath(requireFromRoot.resolve(name))
  assert.ok(
    file.startsWith(`${modules}${sep}`),
    `${name} escaped the fixture node_modules: ${file}`,
  )
  resolved.set(name, file)
}
for (const owner of [
  '@deepseek-ai/dsh-agent-loop',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-session-projection',
  '@deepseek-ai/dsh-session-persistence-jsonl',
  '@deepseek-ai/dsh-tools',
]) {
  const origin = requireFromRoot.resolve(owner)
  assert.ok((await realpath(origin)).startsWith(`${modules}${sep}`))
  const requireFromOwner = createRequire(origin)
  for (const name of names) {
    assert.equal(
      await realpath(requireFromOwner.resolve(name)),
      resolved.get(name),
      `${owner} has another ${name} instance`,
    )
  }
}
// Registry integrity is checked by npm ci; these original entry digests also
// reject a locally rewritten package which retained the original version string.
const originalEntries = {
  'dsh-agent': '337db845f34d05255be899166299be01c56b0d92c46dddcf2b7f07eafafd6587',
  'dsh-agent-loop': '0fd3fdba8bc06c1b88e364495b93ee19809f6ea55eb9d00ab52268b2dc3c14d0',
  'dsh-session-store': '38f111e172b6cd403808462ee049be051b4a830f91070207002e509200f64451',
  'dsh-session-data': '9b8cf5a5573b11192bcbda982bb88677b44f72a306d4b573f4fbfc9da640bed7',
  'dsh-session': 'ccaca187d20608386bd1d1d0e6b6dbff0b34d78350d99f53abd126e551cc43f1',
  'dsh-llm': '12f852f21227ccd1fdff34d7bbb88a689a3a6cb513507449cc64fbb1b49848ac',
  'dsh-session-format-v3-to-v4': '9e643199d522a4fb729fe512fe60216c49cc9066ac7829590ddf27d2264e4817',
}
for (const [name, hash] of Object.entries(originalEntries)) {
  const key = '@deepseek-ai/' + name
  const folder = dirname(requireFromRoot.resolve(key + '/package.json'))
  assert.equal(
    (await lstat(folder)).isSymbolicLink(),
    false,
    `${key} must be an installed registry artifact`,
  )
  assert.equal(
    JSON.parse(await readFile(join(folder, 'package.json'), 'utf8')).version,
    '0.3.0-rc.3',
  )
  assert.equal(pluginManifest.peerDependencies[key], '0.3.0-rc.3')
  const entry = resolved.get(key)
  const actual = createHash('sha256')
    .update(await readFile(entry))
    .digest('hex')
  assert.equal(actual, hash, `Original SDK entry changed: ${key}`)
  packagedFiles[key] = actual
}
const formatSpecifier = '@deepseek-ai/dsh-session-format-v3-to-v4'
const jsonlEntry = requireFromRoot.resolve('@deepseek-ai/dsh-session-persistence-jsonl')
const jsonlFormatEntry = createRequire(jsonlEntry).resolve(formatSpecifier)
assert.equal(await realpath(jsonlFormatEntry), resolved.get(formatSpecifier))
assert.equal(await realpath(pluginRequire.resolve(formatSpecifier)), resolved.get(formatSpecifier))
const format = await import(pathToFileURL(resolved.get(formatSpecifier)).href)
const jsonlFormat = await import(pathToFileURL(jsonlFormatEntry).href)
assert.equal(jsonlFormat, format)
assert.equal(
  pluginManifest.peerDependencies['@deepseek-ai/dsh-session-persistence-jsonl'],
  '0.3.0-rc.3',
)
assert.equal(typeof format.assertReleasedV4Relationships, 'function')
const jsonlManifest = JSON.parse(
  await readFile(
    requireFromRoot.resolve('@deepseek-ai/dsh-session-persistence-jsonl/package.json'),
    'utf8',
  ),
)
assert.deepEqual(jsonlManifest.exports['.'], {
  types: './lib/types/index.d.ts',
  default: './lib/index.js',
})
assert.equal(jsonlManifest.version, '0.3.0-rc.3')
const formatManifest = JSON.parse(
  await readFile(requireFromRoot.resolve(`${formatSpecifier}/package.json`), 'utf8'),
)
assert.deepEqual(formatManifest.exports['.'], {
  types: './lib/types/index.d.ts',
  default: './lib/index.js',
})
const formatGraph = {
  jsonlEntry,
  jsonlSha256: createHash('sha256')
    .update(await readFile(jsonlEntry))
    .digest('hex'),
  formatEntry: jsonlFormatEntry,
  sameEsmNamespace: true,
  version: formatManifest.version,
}
const agent = await import(pathToFileURL(resolved.get(names[0])).href)
const loop = await import(pathToFileURL(resolved.get(names[1])).href)
const sessions = await import(pathToFileURL(resolved.get(names[2])).href)
assert.equal(typeof agent.AgentRegistry, 'function')
assert.equal(typeof loop.AgentLoop, 'function')
const { Context } = await import(pathToFileURL(resolved.get('@deepseek-ai/cordis')).href)
const llm = await import(pathToFileURL(resolved.get('@deepseek-ai/dsh-llm')).href)
for (const module of [agent, loop, sessions, llm, format]) {
  assert.deepEqual(
    Object.keys(module).filter((name) =>
      /STORAGE_CONTRACT|SESSION_MODEL_CONTEXT_CONTRACT|LlmStreamCleanup|LLM_STREAM_CLEANUP|copyLlmStreamChunk|observeLlmStreamCleanup|projectAgentModelContext|systemSurfaceReplacementProtocol/.test(
        name,
      ),
    ),
    [],
  )
}
const emptyCtx = new Context(),
  emptyRegistry = new agent.AgentRegistry(emptyCtx)
try {
  assert.deepEqual(emptyRegistry.list(), [])
} finally {
  await emptyCtx.fiber.dispose()
}
const store = await import(pathToFileURL(resolved.get('@deepseek-ai/dsh-session-store')).href)
const { PersistedSessionDataService } = await import(pathToFileURL(requireFromRoot.resolve('@deepseek-ai/dsh-session-data-persisted')).href)
const dataCtx = new Context()
await dataCtx.plugin(PersistedSessionDataService)
await dataCtx.plugin(store.SessionStore)
const data = await dataCtx.sessionData.create(sessions.SessionId('installation-contract-probe'), {})
const session = dataCtx.sessions.prepare(data, { mode: 'create' })
assert.deepEqual(session.deriveMessages(), [])
assert.deepEqual(session.surface.nodes, [])
await data.close()
await dataCtx.fiber.dispose()
// Formal A fixture only. Exercise the actual installed worker sibling without a new production export.
const pluginRoot =
  project.name === 'dsh-shutter'
    ? root
    : dirname(requireFromRoot.resolve('dsh-shutter/package.json'))
const storageUrl = pathToFileURL(join(pluginRoot, 'dist', 'storage') + sep)
const { SessionStore } = await import(new URL('session-store.js', storageUrl).href)
const { SESSION_SCHEMA_SQL } = await import(new URL('core/schema.js', storageUrl).href)
const { materializeStorageRoot, sessionPaths } = await import(
  new URL('core/paths.js', storageUrl).href
)
const { tryAcquireTargetGuard } = await import(new URL('core/target-guard.js', storageUrl).href)
const { openSessionFileInspection } = await import(new URL('file-inspection.js', storageUrl).href)
const fixtureDirectory = await mkdtemp(join(tmpdir(), 'shutter-installed-worker-'))
let fixtureGuard, fixtureStore, resourceClosure
const foundationWorker = {
  storeModule: new URL('session-store.js', storageUrl).href,
  workerModule: new URL('worker.js', storageUrl).href,
  resourceOnly: true,
}
try {
  const paths = sessionPaths(await materializeStorageRoot(fixtureDirectory), 'installed-worker')
  fixtureGuard = await tryAcquireTargetGuard(paths, false)
  assert.ok(fixtureGuard)
  const database = new DatabaseSync(paths.databasePath)
  try {
    database.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;')
    database.exec(SESSION_SCHEMA_SQL)
    database
      .prepare(
        'INSERT INTO session_metadata(sessionId, meterSignature, parentSessionId) VALUES (?, ?, NULL)',
      )
      .run(paths.sessionId, 'installed-meter')
  } finally {
    database.close()
  }
  fixtureStore = SessionStore.open({ guard: fixtureGuard, meterSignature: 'installed-meter' })
  assert.deepEqual(await fixtureStore.ready, {
    sessionId: 'installed-worker',
    meterSignature: 'installed-meter',
    parentSessionId: null,
    enrollmentActivityId: null,
  })
  const silence = await fixtureStore.acceptSilence({
    referenceTaskStartActivityId: null,
    reason: 'installed resource choice',
  })
  const resume = await fixtureStore.acceptResume({
    resumesActivityId: silence.activityId,
    reason: null,
  })
  assert.deepEqual(await fixtureStore.readMaintenanceMode(), {
    mode: 'normal',
    instruction: resume,
  })
  resourceClosure = await fixtureStore.close()
  assert.deepEqual(resourceClosure, { release: 'released', errors: [] })
  // A second actual worker verifies durability and that the package contains all transitive worker modules.
  fixtureStore = SessionStore.open({ guard: fixtureGuard, meterSignature: 'installed-meter' })
  await fixtureStore.ready
  assert.deepEqual(await fixtureStore.readMaintenanceMode(), {
    mode: 'normal',
    instruction: resume,
  })
  resourceClosure = await fixtureStore.close()
  assert.deepEqual(resourceClosure, { release: 'released', errors: [] })
  foundationWorker.instructionActivities = [silence.activityId, resume.activityId]
  foundationWorker.release = resourceClosure.release
} finally {
  if (fixtureStore !== undefined) resourceClosure = await fixtureStore.close()
  // Failed release is not permission to remove the SQL generation or unlock its guard.
  if (fixtureStore === undefined || resourceClosure?.release === 'released') {
    await fixtureGuard?.release()
    await rm(fixtureDirectory, { recursive: true, force: true })
  }
}
// This complete initializer is separate from the resource-only fixture above: A's null
// enrollment is intentionally insufficient to classify an initialized target.
const inspectionDirectory = await mkdtemp(join(tmpdir(), 'shutter-installed-inspection-'))
const inspectionWorker = {
  module: new URL('file-inspection.js', storageUrl).href,
  workerModule: new URL('file-inspection-worker.js', storageUrl).href,
  publishedBinding: false,
}
let inspectionGuard, initializing, inspected
try {
  const paths = sessionPaths(
    await materializeStorageRoot(inspectionDirectory),
    'installed-inspection',
  )
  inspectionGuard = await tryAcquireTargetGuard(paths, false)
  assert.ok(inspectionGuard)
  initializing = SessionStore.initialize(
    { guard: inspectionGuard, meterSignature: 'installed-inspection-meter' },
    {
      rawEvents: [],
      routes: [
        {
          provider: 'installed',
          model: 'inspection',
          price: {
            fixedCost: 0,
            tiers: [
              {
                tierOrdinal: 0,
                lowerBoundTokens: 0,
                hitPrice: 0.1,
                missPrice: 0.2,
                outputPrice: 0.3,
              },
            ],
          },
        },
      ],
    },
  )
  const identity = await initializing.ready
  assert.ok(identity.enrollmentActivityId)
  assert.deepEqual(await initializing.close(), { release: 'released', errors: [] })
  inspected = openSessionFileInspection({
    guard: inspectionGuard,
    role: 'database',
    access: 'read-only',
    meterSignature: 'installed-inspection-meter',
  })
  const contents = await inspected.result
  assert.deepEqual(contents, {
    kind: 'target',
    identity,
    basisActivityId: identity.enrollmentActivityId + 1,
    rawEnd: 0,
  })
  assert.equal(inspected.close(), inspected.closed)
  const closure = await inspected.closed
  assert.deepEqual(closure, { release: 'released', errors: [] })
  inspectionWorker.category = contents.kind
  inspectionWorker.release = closure.release
  inspectionWorker.moduleHashes = {}
  for (const name of [
    'file-inspection.js',
    'file-inspection-worker.js',
    'core/file-inspection-domain.js',
    'core/wire-errors.js',
  ]) {
    const file = new URL(name, storageUrl)
    assert.ok(fileURLInsideFixture(file), `inspection module escaped installed graph: ${file.href}`)
    inspectionWorker.moduleHashes[name] = createHash('sha256')
      .update(await readFile(file))
      .digest('hex')
  }
} finally {
  const closure = inspected === undefined ? undefined : await inspected.close()
  const storeClosure = initializing === undefined ? undefined : await initializing.close()
  if (
    (inspected === undefined || closure.release === 'released') &&
    (initializing === undefined || storeClosure.release === 'released')
  ) {
    await inspectionGuard?.release()
    await rm(inspectionDirectory, { recursive: true, force: true })
  }
}
function fileURLInsideFixture(file) {
  return fileURLToPath(file).startsWith(root + sep)
}
console.log(
  JSON.stringify({
    node: process.version,
    moduleRoots: Object.fromEntries(resolved),
    formatGraph,
    runtimeDependencies,
    foundationWorker,
    inspectionWorker,
    originalRegistryPackages: true,
    publicSessionProjection: true,
    installedCopies: true,
    packagedFileCount: Object.keys(packagedFiles).length,
    packagedContentHash: createHash('sha256')
      .update(JSON.stringify(Object.entries(packagedFiles).sort()))
      .digest('hex'),
  }),
)
