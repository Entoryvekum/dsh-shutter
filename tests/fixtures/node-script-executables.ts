import { writeFile } from 'node:fs/promises'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { afterAll, vi } from 'vitest'

interface CloseProofGate {
  readonly permitPath: string
  readonly permitValue: string
  readonly noticePath: string
  readonly noticeText: string
  readonly appendNotice?: boolean
}

// This Vitest file owns construction metadata only. Every real child and pipe still
// belongs to its original fixture/SUT; clearing this registry grants no exit proof.
const scope = vi.hoisted(() => ({
  scripts: new Map<string, CloseProofGate | undefined>(),
  errors: [] as unknown[],
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { appendFileSync, readFileSync, writeFileSync } = await import('node:fs')

  function deferClose(gate: CloseProofGate, deliver: () => void): void {
    const check = (): boolean => {
      try {
        if (readFileSync(gate.permitPath, 'utf8') !== gate.permitValue) return false
      } catch (cause) {
        // A broken fixture must fail without losing already-proved resource exit.
        scope.errors.push(cause)
      }
      deliver()
      return true
    }
    if (check()) return
    const timer = setInterval(() => {
      if (check()) clearInterval(timer)
    }, 5)
    timer.unref()
  }

  return {
    ...actual,
    spawn(command: string, argv?: readonly string[], options?: SpawnOptions) {
      if (!scope.scripts.has(command)) return Reflect.apply(actual.spawn, actual, arguments)
      if (!Array.isArray(argv)) throw new Error('A registered Node fixture requires explicit argv')
      const child: ChildProcess =
        options === undefined
          ? actual.spawn(process.execPath, [command, ...argv])
          : actual.spawn(process.execPath, [command, ...argv], options)
      const gate = scope.scripts.get(command)
      if (process.platform !== 'win32' || gate === undefined) return child

      // Windows cannot hold SIGTERM like POSIX. Issue the original, real kill, then
      // gate delivery of its real close notification. Never fabricate exit/stdio events.
      const kill = child.kill.bind(child),
        once = child.once.bind(child)
      let requested = false
      Object.defineProperty(child, 'kill', {
        configurable: true,
        value(signal?: NodeJS.Signals | number) {
          const sent = kill(signal)
          if (sent) {
            requested = true
            try {
              if (gate.appendNotice) appendFileSync(gate.noticePath, gate.noticeText)
              else writeFileSync(gate.noticePath, gate.noticeText)
            } catch (cause) {
              scope.errors.push(cause)
            }
          }
          return sent
        },
      })
      Object.defineProperty(child, 'once', {
        configurable: true,
        value(event: string, listener: (...values: unknown[]) => void) {
          if (event !== 'close') return once(event, listener)
          return once(event, (...values: unknown[]) => {
            const deliver = () => Reflect.apply(listener, child, values)
            if (requested) deferClose(gate, deliver)
            else deliver()
          })
        },
      })
      return child
    },
  }
})

/** A controlled script is launched by real Node, with unchanged SUT argv/stdio and PID.
 * Registration is test-file scoped, not a production executable fallback or public option. */
export async function writeNodeScript(
  path: string,
  source: string,
  closeGate?: CloseProofGate,
): Promise<void> {
  await writeFile(path, source)
  scope.scripts.set(path, closeGate)
}

/** Load the shared fixture from its real module URL, preserving relative imports.
 * The generated entry still owns argv[1]; its original tokenizer argv is unchanged. */
export function writeMeterScript(path: string, closeGate?: CloseProofGate): Promise<void> {
  const fixture = new URL('./context-meter-child.mjs', import.meta.url).href
  return writeNodeScript(path, `import ${JSON.stringify(fixture)}\n`, closeGate)
}

afterAll(() => {
  scope.scripts.clear()
  if (scope.errors.length !== 0)
    throw new AggregateError(scope.errors, 'Controlled Node fixture close delivery failed')
})
