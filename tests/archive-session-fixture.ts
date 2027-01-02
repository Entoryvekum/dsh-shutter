import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { expect } from 'vitest'
import type { FetchBlockResult, SearchBlockResult } from '../src/retrieval/archive-read-types.js'
import { forkSessionFixture } from './fork-session-fixture.js'
import { maintenanceKind } from './maintenance-context.js'
import { readPreparationHints } from './preparation-hints.js'
import { summaryRecords } from './preparation-record-fixture.js'
import { executeTool } from './tool-fixture.js'

export const archiveEvidence = (word: string) => `前😀 ${word} observed value=17; proposed explanation remains unverified. 后😀\n${' source detail'.repeat(3300)}`
export const archiveSummary = (id: number, kind: 'reduced' | 'minimal') => kind === 'reduced'
  ? `Detailed account for block ${id}. Observations and proposed explanations remain distinct. `.repeat(8)
  : `Memory of block ${id}: observed evidence, with an explanation still unverified.`

/** Only a controlled lower model reply; actual Sender/validation/Native/SQL own its facts. */
function summaryReply(request: GenerateOptions): readonly StreamChunk[] | undefined {
  if (maintenanceKind(request) !== 'preparation') return undefined
  const instruction = request.messages.findLast(message => message.role === 'user' && message.content.some(part => part.type === 'text'
    && part.text.includes('The following JSON array lists the target blocks')))
  if (instruction === undefined) throw new Error('Actual archive Summary lost its source hints')
  const hints = readPreparationHints(instruction.content.filter(part => part.type === 'text').map(part => part.text).join('\n'))
  const records = hints.flatMap(target => summaryRecords(target.id, target.hash, archiveSummary(target.id, 'reduced'), archiveSummary(target.id, 'minimal'), 0, target.source_units))
  return [{ type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ records }) } },
    { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } }, { type: 'finish', reason: { kind: 'stop' } }]
}

/** Reuse the actual public fork host and its one lexical SDK/Owner shutdown. No old Block,
 * KV, synthetic seal or private preparation owner is introduced for archive consumers. */
export async function archiveSessionFixture(name: string, options: Parameters<typeof forkSessionFixture>[1] = {}) {
  const f = await forkSessionFixture(name, options)
  f.adapter.hook = async request => summaryReply(request)
  return { ...f,
    async seedArchive() {
      await f.generate(archiveEvidence('amberneedle')); await f.generate(archiveEvidence('cobaltneedle')); await f.generate('Continue the current task.')
      expect((await f.blocks()).filter(block => block.sealActivityId !== null)).toHaveLength(2)
    },
    async prepare() {
      const choose = f.adapter.choose
      // An actual complete all-renewal D keeps prepared blocks raw; this replaces the
      // retired private startPreparation admission without a fixture publication bypass.
      f.adapter.choose = target => {
        expect(target.representation).toBe('raw')
        return { representation: 'raw', retentionLevel: 1 }
      }
      try { f.ctx.shutter.requestRollover(f.agent.session); await f.generate('Prepare the actual archive while retaining its original representation.') }
      finally { f.adapter.choose = choose }
      const first = (await f.blocks()).slice(0, 2)
      expect(first.every(block => block.summary !== null && block.representation === 'raw')).toBe(true)
    },
    async replace(target = f.agent) {
      const first = (await f.blocks(target)).filter(block => block.sealActivityId !== null).slice(0, 2)
      if (first.some(block => block.rating !== null && block.rating.retentionLevel > 0 && block.expiryActivityId === null)) {
        const level = Math.max(...first.map(block => block.rating?.retentionLevel ?? 0))
        // Advance the real history clock beyond L1, L2 or L3 before asking for the next downgrade.
        const tokens = [0, 4500, 33000, 129000][level]
        if (!tokens) throw new Error('Unexpected archive retention level')
        await f.generate(' progress'.repeat(tokens), target)
      }
      f.ctx.shutter.requestRollover(target.session); await f.generate('Continue after the requested archive compression.', target)
    },
    async state(target = f.agent) {
      return { events: await f.prefix(target), overview: await f.ctx.shutter.readOverview(target.id), blocks: await f.blocks(target) }
    },
  }
}

/** The installed schema/reader/native search boundary is exercised even for test-side reads.
 * It yields data only: no archived call is scheduled or re-executed. */
export async function archiveInvoke<T>(ctx: Context, agent: Agent, name: string, args: unknown): Promise<T> {
  const result = await executeTool(ctx, { agent, name, arguments: args, callId: ToolCallId('archive-read'), signal: new AbortController().signal })
  expect(result.isError, JSON.stringify(result.content)).toBe(false)
  return JSON.parse(result.content.filter(part => part.type === 'text').map(part => part.text).join('')) as T
}
export const archiveFetch = (ctx: Context, agent: Agent, args: unknown) => archiveInvoke<FetchBlockResult>(ctx, agent, 'fetch_block', args)
export const archiveSearch = (ctx: Context, agent: Agent, query: string, limit = 5) => archiveInvoke<SearchBlockResult>(ctx, agent, 'search_block', { query, limit })
export async function archiveRaw(ctx: Context, agent: Agent, selector: Record<string, unknown>) {
  const value = await archiveFetch(ctx, agent, { ...selector, detail: 'raw' })
  if (value.detail !== 'raw') throw new Error('Installed fetch tool returned another representation')
  return value
}
export async function archiveText(ctx: Context, agent: Agent, selector: Record<string, unknown>, detail: 'reduced' | 'minimal') {
  const value = await archiveFetch(ctx, agent, { ...selector, detail })
  if (value.detail === 'raw' || value.detail !== detail) throw new Error('Installed fetch tool returned another representation')
  return value
}
