import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { lstat, mkdir, readFile, readdir, readlink, realpath, writeFile } from 'node:fs/promises'

const corePackages = [
  'dsh-agent',
  'dsh-agent-loop',
  'dsh-session',
  'dsh-session-data',
  'dsh-session-store',
  'dsh-session-data-persisted',
  'dsh-llm',
  'dsh-session-format-v3-to-v4',
]

/** Read the actual local CLI and resolved core directories, including hoisted packages.
 * It installs nothing, modifies no module and makes no claim about original artifact provenance. */
async function sourceRoots(directory) {
  const root = await realpath(directory)
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  if (manifest.name !== '@deepseek-ai/dsh')
    throw new Error('--directory must name the actual @deepseek-ai/dsh package directory')
  const fromDsh = createRequire(join(root, 'package.json'))
  const roots = [{ name: 'dsh', directory: root }]
  for (const name of corePackages)
    roots.push({
      name,
      directory: await realpath(dirname(fromDsh.resolve(`@deepseek-ai/${name}/package.json`))),
    })
  return roots
}

/** Pure filesystem observation. Link targets are recorded, not recursively followed;
 * the actual core package roots above are independently scanned so hoisting cannot hide them. */
async function files(root) {
  const entries = []
  async function visit(directory, prefix) {
    const names = (await readdir(directory)).sort()
    for (const name of names) {
      const path = join(directory, name),
        key = prefix === '' ? name : `${prefix}/${name}`
      const info = await lstat(path)
      if (info.isSymbolicLink())
        entries.push({ path: key, kind: 'link', target: await readlink(path) })
      else if (info.isDirectory()) {
        entries.push({ path: key, kind: 'directory' })
        await visit(path, key)
      } else if (info.isFile())
        entries.push({
          path: key,
          kind: 'file',
          sha256: createHash('sha256')
            .update(await readFile(path))
            .digest('hex'),
        })
      else throw new Error(`Unsupported entry in DSH installation: ${path}`)
    }
  }
  await visit(root, '')
  return entries
}

async function snapshot(directory) {
  const roots = []
  for (const root of await sourceRoots(directory))
    roots.push({ ...root, entries: await files(root.directory) })
  return { format: 'local-dsh-directory-sha256-1', directory: roots[0].directory, roots }
}

function inside(parent, child) {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path))
}

/** Read-only destination identity. Missing suffixes inherit the nearest real ancestor;
 * existing links must resolve, so a dangling link is never treated as an absent directory. */
async function canonicalDestination(path) {
  try {
    await lstat(path)
  } catch (cause) {
    const parent = dirname(path)
    if (cause?.code !== 'ENOENT' || parent === path) throw cause
    return join(await canonicalDestination(parent), basename(path))
  }
  return realpath(path)
}

/** A local, explicitly requested baseline is created once, outside every checked root.
 * Exclusive creation prevents overwriting source files or silently accepting a new baseline. */
async function capture(directory, baseline) {
  const roots = await sourceRoots(directory)
  baseline = await canonicalDestination(baseline)
  for (const root of roots)
    if (inside(root.directory, baseline))
      throw new Error('The local baseline must be outside every checked DSH directory')
  const value = await snapshot(directory)
  await mkdir(dirname(baseline), { recursive: true })
  await writeFile(baseline, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
  console.log(
    JSON.stringify({
      status: 'captured',
      baseline,
      roots: value.roots.map((root) => ({
        name: root.name,
        directory: root.directory,
        entries: root.entries.length,
      })),
    }),
  )
}

/** Read-only verification of all recorded paths/content/link targets. A changed graph is
 * also a change; missing local configuration or files are errors, never a passing skip. */
async function verify(baseline) {
  const before = JSON.parse(await readFile(baseline, 'utf8'))
  if (
    before?.format !== 'local-dsh-directory-sha256-1' ||
    typeof before.directory !== 'string' ||
    !Array.isArray(before.roots)
  )
    throw new Error('Invalid local DSH hash baseline')
  const after = await snapshot(before.directory)
  const changes = []
  const originalRoots = new Map(before.roots.map((root) => [root.name, root]))
  for (const current of after.roots) {
    const original = originalRoots.get(current.name)
    if (original?.directory !== current.directory)
      changes.push({ root: current.name, path: '', kind: 'resolved-directory' })
    if (!Array.isArray(original?.entries)) throw new Error('Invalid local DSH root entries')
    const oldEntries = new Map(original.entries.map((entry) => [entry.path, entry]))
    const newEntries = new Map(current.entries.map((entry) => [entry.path, entry]))
    for (const key of new Set([...oldEntries.keys(), ...newEntries.keys()])) {
      const old = oldEntries.get(key),
        next = newEntries.get(key)
      if (JSON.stringify(old) !== JSON.stringify(next))
        changes.push({
          root: current.name,
          path: key,
          kind: old === undefined ? 'added' : next === undefined ? 'removed' : 'modified',
        })
    }
  }
  if (originalRoots.size !== after.roots.length)
    throw new Error('Invalid local DSH baseline root set')
  const unchanged = changes.length === 0
  console.log(JSON.stringify({ status: unchanged ? 'unchanged' : 'changed', baseline, changes }))
  if (!unchanged) process.exitCode = 1
}

const [mode, ...args] = process.argv.slice(2)
const options = new Map()
for (let index = 0; index < args.length; index += 2) {
  const name = args[index],
    value = args[index + 1]
  if (!['--directory', '--baseline'].includes(name) || value === undefined || options.has(name))
    throw new Error(
      'Usage: capture --directory <actual DSH package> --baseline <ignored JSON>; verify --baseline <ignored JSON>',
    )
  options.set(name, resolve(value))
}
const baseline = options.get('--baseline')
if (baseline === undefined)
  throw new Error('Local DSH integrity is not configured: supply an untracked --baseline path')
if (mode === 'capture' && options.has('--directory'))
  await capture(options.get('--directory'), baseline)
else if (mode === 'verify' && !options.has('--directory')) await verify(baseline)
else throw new Error('Use capture with --directory, or verify using an existing local baseline')
