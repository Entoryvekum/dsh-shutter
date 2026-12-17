import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

const execute = promisify(execFile)
const fixture = fileURLToPath(new URL('./fixtures/pi-ai-usage.mjs', import.meta.url))

/** An isolated real DSH provider emits JSON through its public stream. The script has no
 * external IO; this test boundary joins process/stdio exit before returning its material. */
export async function piAiUsageResponse(
  cacheRead: number,
  cacheWrite: number,
  zero = false,
): Promise<StreamChunk[]> {
  const { stdout } = await execute(process.execPath, [
    fixture,
    String(cacheRead),
    String(cacheWrite),
    String(zero),
  ])
  const chunks: unknown = JSON.parse(stdout)
  if (!Array.isArray(chunks))
    throw new Error('The actual pi-ai provider did not return a chunk array')
  return chunks as StreamChunk[]
}
