import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('real inherited fixture pipe closure', () => {
  it.each([0, 1])('closes fd %s while keeping the actual child alive', async (fd) => {
    const directory = await mkdtemp(join(tmpdir(), 'shutter-pipe-close-'))
    const ready = join(directory, 'ready')
    await writeFile(ready, '')
    const fixture = new URL('./fixtures/child-stdio.mjs', import.meta.url).href
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { closeInheritedPipe } from ${JSON.stringify(fixture)};
      import { writeFileSync } from 'node:fs';
      await closeInheritedPipe(${fd});
      writeFileSync(${JSON.stringify(ready)}, String(process.pid));
      setInterval(() => {}, 1000);
    `,
      ],
      { stdio: 'pipe', windowsHide: true },
    )
    let exited = false
    let creationError: Error | undefined
    let stderr = ''
    // Only the actual child-close event proves teardown; spawn error is kept separately.
    const closed = new Promise<void>((resolve) =>
      child.once('close', () => {
        exited = true
        resolve()
      }),
    )
    child.once('error', (cause) => {
      creationError = cause
    })
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk
    })
    const pipeErrors: Error[] = []
    child.stdin.on('error', (cause) => {
      pipeErrors.push(cause)
    })
    const eof = new Promise<void>((resolve) => child.stdout.once('end', resolve))
    child.stdout.resume()
    try {
      await expect
        .poll(async () => {
          if (creationError !== undefined) throw creationError
          if (exited) throw new Error(`Fixture exited before pipe-close acknowledgement: ${stderr}`)
          return readFile(ready, 'utf8')
        })
        .toBe(String(child.pid))
      if (fd === 0) {
        const error = await new Promise<Error | null | undefined>((resolve) =>
          child.stdin.write('probe', resolve),
        )
        expect(error).toMatchObject({ code: 'EPIPE' })
        await expect.poll(() => pipeErrors.length).toBe(1)
        expect(pipeErrors[0]).toBe(error)
      } else {
        await eof
        expect(pipeErrors).toEqual([])
      }
      expect(exited).toBe(false)
      expect(process.kill(child.pid!, 0)).toBe(true)
    } finally {
      // kill requests exit. Join the real close before removing any fixture resources.
      if (!exited) child.kill()
      await closed
      await rm(directory, { recursive: true, force: true })
    }
  })
})
