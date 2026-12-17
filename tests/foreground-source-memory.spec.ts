import { fixtureDirectory } from './fixture-directory.js'
import { fork } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('keeps the necessary current response until actual end acceptance and frees it while the source object remains live', async () => {
  const logs = join(fixtureDirectory, `source-response-memory-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}`)
  await mkdir(logs, { recursive: true })
  const hashes: Record<string, string> = {}
  for (const name of ['source/foreground-source-owner.js', 'call/foreground-response.js', 'storage/core/owner.js']) {
    hashes[name] = createHash('sha256').update(await readFile(new URL(`../dist/${name}`, import.meta.url))).digest('hex')
  }
  await writeFile(join(logs, 'runtime.json'), JSON.stringify({ node: process.version, platform: process.platform, hashes }, null, 2))
  const before = Promise.withResolvers<unknown>(), after = Promise.withResolvers<unknown>(), exited = Promise.withResolvers<number | null>()
  const out = Promise.withResolvers<void>(), err = Promise.withResolvers<void>()
  for (const promise of [before.promise, after.promise, exited.promise, out.promise, err.promise]) void promise.catch(() => undefined)
  const child = fork(new URL('./fixtures/foreground-source-memory-child.mjs', import.meta.url), [JSON.stringify({ logs })],
    { execArgv: ['--expose-gc'], execPath: process.execPath, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  let ended = false, stderr = ''
  const record = (direction: string, value: unknown) => appendFileSync(join(logs, 'ipc.jsonl'), JSON.stringify({ direction, value }) + '\n')
  child.stdout!.on('data', value => appendFileSync(join(logs, 'stdout.log'), value))
  child.stderr!.on('data', value => { stderr += String(value); appendFileSync(join(logs, 'stderr.log'), value) })
  child.stdout!.on('end', () => { record('event', 'stdout-end'); out.resolve() })
  child.stderr!.on('end', () => { record('event', 'stderr-end'); err.resolve() })
  child.on('message', (value: { kind: string; message?: string }) => {
    record('from-child', value)
    if (value.kind === 'before-accept') before.resolve(value)
    if (value.kind === 'after-accept') after.resolve(value)
    if (value.kind === 'failed') { const cause = new Error(`${value.message}\nEvidence: ${logs}`); before.reject(cause); after.reject(cause) }
  })
  child.on('error', cause => { before.reject(cause); after.reject(cause); exited.reject(cause); out.reject(cause); err.reject(cause) })
  child.on('exit', (code, signal) => {
    ended = true; record('event', { kind: 'exit', code, signal }); exited.resolve(code)
    const cause = new Error(`Source memory child exited before its phase: ${code}/${signal}\n${stderr}\n${logs}`)
    before.reject(cause); after.reject(cause)
  })
  function send(kind: string) { record('to-child', { kind }); child.send({ kind }) }
  try {
    expect(await before.promise).toMatchObject({ alive: true, restoredCount: 2, gcRounds: 8 })
    send('accept')
    expect(await after.promise).toMatchObject({ collected: true, sourceStillReferenced: true, restoredCount: 2, gcRounds: 8 })
    send('finish')
    expect(await exited.promise).toBe(0)
    await Promise.all([out.promise, err.promise])
  } finally {
    if (!ended) { child.kill('SIGKILL'); await exited.promise }
  }
})
