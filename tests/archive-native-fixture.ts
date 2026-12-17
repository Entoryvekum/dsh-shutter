import { fixtureDirectory } from './fixture-directory.js'
import { writeNodeScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { watch } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { SearchIndex } from '../src/retrieval/search-index.js'
import { createHash } from 'node:crypto'

/** Only the isolated native pipe is controlled. Files retain actual requests/replies/config;
 * filesystem notifications order the test instead of a sleep or a production test switch. */
export async function archiveNativeFixture() {
  const parent = join(fixtureDirectory, 'archive-native')
  await mkdir(parent, { recursive: true })
  const directory = await mkdtemp(join(parent, 'run-')), events = join(directory, 'events.jsonl')
  const executablePath = join(directory, 'proxy.mjs')
  const binary = nativeArtifacts.search.executablePath
  const fixture = fileURLToPath(new URL('./fixtures/archive-native-gate.mjs', import.meta.url))
  await writeFile(join(directory, 'config.json'), JSON.stringify({ node: process.version, execPath: process.execPath, binary, directory,
    fixtureSha256: createHash('sha256').update(await readFile(fixture)).digest('hex') }, null, 2))
  await writeFile(events, ''); await writeFile(join(directory, 'permit'), '0')
  await writeNodeScript(executablePath, `import ${JSON.stringify(pathToFileURL(fixture).href)}\n`)

  const index = new SearchIndex({ executablePath })
  const read = async (): Promise<{ kind: string; ordinal?: number; op?: string; pid?: number }[]> => {
    const text = await readFile(events, 'utf8')
    // A writer may still be appending the final record. Only its newline proves that record
    // is available; retain the raw bytes rather than retrying malformed completed records.
    return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line))
  }
  async function until(predicate: (events: Awaited<ReturnType<typeof read>>) => boolean) {
    const done = Promise.withResolvers<void>()
    let reading = false, again = false
    const changes = watch(directory, () => { void check() })
    async function check() {
      if (reading) { again = true; return }
      reading = true
      try {
        const events = await read()
        if (predicate(events)) done.resolve()
        else if (events.some(event => event.kind === 'fixture-error' || event.kind === 'native-exit' || event.kind === 'proxy-exit')) {
          done.reject(new Error('Actual native/proxy exited before the requested reply gate', { cause: events }))
        }
      } catch (cause: unknown) { done.reject(cause) }
      finally { reading = false; if (again) { again = false; void check() } }
    }
    try { await check(); await done.promise } finally { changes.close() }
  }
  return { index, directory, read,
    waitReply: (op: 'search' | 'drop-corpus') => until(events => events.some(event => event.kind === 'reply' && event.op === op)),
    permit: (count: number) => writeFile(join(directory, 'permit'), String(count)),
    async close() {
      await writeFile(join(directory, 'permit'), '999')
      await index.dispose()
      // Windows terminates the proxy without running its signal handler. Its real pipe
      // closure gives the native child EOF, but proxy close alone cannot prove child exit.
      // Join the recorded OS process too; only ESRCH proves it no longer owns resources.
      const starts = (await read()).filter(event => event.kind === 'native-start')
      if (starts.length !== 1 || !Number.isSafeInteger(starts[0]!.pid) || starts[0]!.pid! <= 0)
        throw new Error('Archive fixture has no unique actual native acquisition')
      const pid = starts[0]!.pid!
      await new Promise<void>((resolve, reject) => {
        const check = () => {
          try { process.kill(pid, 0) }
          catch (cause) {
            clearInterval(timer)
            if ((cause as NodeJS.ErrnoException).code === 'ESRCH') resolve()
            else reject(cause)
          }
        }
        const timer = setInterval(check, 5)
        check()
      })
    },
  }
}
