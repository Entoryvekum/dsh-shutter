import { fixtureDirectory } from './fixture-directory.js'
import { fork } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('releases detached initialization history while the live source consumer remains usable', async () => {
  const logs = join(fixtureDirectory, `source-entry-memory-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}`)
  await mkdir(logs, { recursive: true })
  const hashes: Record<string, string> = {}
  for (const name of ['source/session-source-intake.js', 'source/foreground-source-owner.js', 'storage/worker.js']) {
    hashes[name] = createHash('sha256').update(await readFile(new URL(`../dist/${name}`, import.meta.url))).digest('hex')
  }
  await writeFile(join(logs, 'runtime.json'), JSON.stringify({ node: process.version, platform: process.platform, hashes }, null, 2))
  const collected = Promise.withResolvers<unknown>(), exit = Promise.withResolvers<number | null>()
  const stdout = Promise.withResolvers<void>(), stderr = Promise.withResolvers<void>()
  for (const promise of [collected.promise, exit.promise, stdout.promise, stderr.promise]) void promise.catch(() => undefined)
  const child = fork(new URL('./fixtures/session-source-entry-memory-child.mjs', import.meta.url), [JSON.stringify({ logs })],
    { execArgv: ['--expose-gc'], execPath: process.execPath, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  let exited = false, errorOutput = ''
  const record = (direction: string, value: unknown) => appendFileSync(join(logs, 'ipc.jsonl'), JSON.stringify({ direction, value }) + '\n')
  child.stdout!.on('data', value => appendFileSync(join(logs, 'stdout.log'), value))
  child.stderr!.on('data', value => { errorOutput += String(value); appendFileSync(join(logs, 'stderr.log'), value) })
  child.stdout!.on('end', () => { record('event', 'stdout-end'); stdout.resolve() })
  child.stderr!.on('end', () => { record('event', 'stderr-end'); stderr.resolve() })
  child.stdout!.on('error', cause => { record('event', { kind: 'stdout-error', message: cause.message }); stdout.reject(cause) })
  child.stderr!.on('error', cause => { record('event', { kind: 'stderr-error', message: cause.message }); stderr.reject(cause) })
  child.on('message', (value: { kind: string; message?: string }) => {
    record('from-child', value)
    if (value.kind === 'collected') collected.resolve(value)
    if (value.kind === 'failed') collected.reject(new Error(`${value.message}\nEvidence: ${logs}`))
  })
  child.on('error', cause => { collected.reject(cause); exit.reject(cause); stdout.reject(cause); stderr.reject(cause) })
  child.on('exit', (code, signal) => {
    exited = true; record('event', { kind: 'exit', code, signal }); exit.resolve(code)
    collected.reject(new Error(`Source entry child exited before evidence: ${code}/${signal}\n${errorOutput}\n${logs}`))
  })
  try {
    expect(await collected.promise).toMatchObject({ gcRounds: 8, subsequentRead: true,
      collected: { entry: true, read: true, prefix: true, tail: true, user: true } })
    record('to-child', { kind: 'finish' }); child.send({ kind: 'finish' })
    expect(await exit.promise).toBe(0)
    await Promise.all([stdout.promise, stderr.promise])
  } finally {
    if (!exited) child.kill('SIGKILL')
    // Failure cleanup joins each actual process/pipe responsibility without replacing the
    // assertion or original child failure. Successful evidence never requires a forced exit.
    await Promise.allSettled([exit.promise, stdout.promise, stderr.promise])
  }
})
