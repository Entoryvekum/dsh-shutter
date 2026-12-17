import { describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { PreparationRecord } from '../src/maintenance/preparation-records.js'
import { maintenanceKind } from './maintenance-context.js'
import { executeTool } from './tool-fixture.js'
import { maintenancePublicFixture as fixture } from './maintenance-public-fixture.js'

type Fixture = Awaited<ReturnType<typeof fixture>>

/** Explicit model failure only after C; the production complete transaction and real D
 * error interaction remain separate. No partial fixture write or fake completion exists. */
function holdCompleteSummary(f: Fixture) {
  const stop = f.ctx.on('shutter/maintenance-error', async () => 'silence' as const)
  f.setHook(async (_request, kind) => { if (kind === 'decision') throw new LlmError('inspect original complete summary records', 'AUTH') })
  return () => { f.setHook(undefined); stop() }
}

async function fetchedText(f: Fixture, detail: 'reduced' | 'minimal') {
  const response = await executeTool(f.ctx, { agent: f.agent, name: 'fetch_block', arguments: { number: 1, detail }, signal: new AbortController().signal })
  expect(response.isError).toBe(false)
  return JSON.parse(response.content.filter(part => part.type === 'text').map(part => part.text).join('')) as { text: string }
}

describe('complete model batches through actual Runtime, Source and SQL', () => {
  it.each(['stop', 'max-tokens'] as const)('preserves accepted first-target records and completes only the full set through the genuine %s repair path', async finish => {
    const f = await fixture(), stop = holdCompleteSummary(f)
    try {
      await f.seed(2)
      const originals = (await f.blocks()).filter(block => block.sealActivityId !== null)
      const stream = vi.spyOn(f.adapter, 'stream'), original = stream.getMockImplementation()!
      let round = 0
      stream.mockImplementation(async function* (request) {
        const summary = maintenanceKind(request) === 'preparation'
        if (summary && ++round === 2) {
          expect((await f.blocks()).filter(block => block.sealActivityId !== null).every(block => block.summary === null)).toBe(true)
          expect((await f.summaries())[0]!.endActivityId).toBeNull()
        }
        for await (const chunk of Reflect.apply(original, f.adapter, [request])) {
          if (summary && chunk.type === 'block-end' && chunk.block.type === 'text') {
            const document = JSON.parse(chunk.block.text) as { records: PreparationRecord[] }
            yield { ...chunk, block: { ...chunk.block, text: JSON.stringify({ records: document.records.filter(record => round === 1 ? record.id === 1 || record.type === 'inventory' : record.id === 2 && record.type !== 'inventory') }) } }
          } else if (summary && round === 1 && chunk.type === 'finish') yield { ...chunk, reason: { kind: finish } }
          else yield chunk
        }
      })
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('collect both original targets without publishing a partial batch')
      const task = (await f.summaries())[0]!, detail = await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'summary-task', taskStartActivityId: task.startActivityId })
      expect(round).toBe(2); expect(task.blockNumbers).toEqual([1, 2]); expect(task.endActivityId).not.toBeNull()
      expect(detail.calls).toHaveLength(2)
      const [first, repair] = detail.calls
      expect(repair!.startActivityId).toBeGreaterThan(first!.end!.activityId)
      expect(repair!.baseCallStartActivityId).toBe(finish === 'stop' ? first!.startActivityId : null)
      expect(first!.response!.replayMessage === null).toBe(finish === 'max-tokens')
      if (finish === 'stop') expect(repair!.parts.some(part => 'replayEndActivityId' in part && part.replayEndActivityId === first!.end!.activityId)).toBe(true)
      else expect(repair!.parts.every(part => !('replayEndActivityId' in part))).toBe(true)
      expect(first!.validations[0]!.targets.map(target => target.status)).toEqual(['accepted', 'partial'])
      expect(detail.summaryResults.map(result => result.blockNumber)).toEqual([1, 2])
      expect(detail.summaryResults[0]!.acceptedAtValidationActivityId).toBe(first!.validations[0]!.activityId)
      expect(detail.summaryResults[1]!.acceptedAtValidationActivityId).toBe(repair!.validations[0]!.activityId)
      expect(detail.calls.every(call => call.local !== null && call.provider !== null && call.pendingCalculations.length === 0)).toBe(true)
      const blocks = (await f.blocks()).filter(block => block.sealActivityId !== null)
      expect(blocks.every(block => block.summary!.completionActivityId === task.endActivityId)).toBe(true)
      expect(blocks.every(block => block.rating!.foregroundHistoryMeasurementActivityId === originals.at(-1)!.foregroundHistoryMeasurementActivityId)).toBe(true)
      expect(f.replacements()).toEqual([])
    } finally { stop(); await f.dispose() }
  })

  it.each(['empty', 'monitor'] as const)('retains the actual %s reduced text and audit/diagnostic through one complete model call, retrieval and cold restart', async kind => {
    const f = await fixture(), stop = holdCompleteSummary(f)
    let restored: Fixture | undefined
    try {
      await f.seed()
      const stream = vi.spyOn(f.adapter, 'stream'), original = stream.getMockImplementation()!
      let summaries = 0
      stream.mockImplementation(async function* (request) {
        const summary = maintenanceKind(request) === 'preparation'
        if (summary) summaries++
        for await (const chunk of Reflect.apply(original, f.adapter, [request])) {
          if (summary && chunk.type === 'block-end' && chunk.block.type === 'text') {
            const document = JSON.parse(chunk.block.text) as { records: PreparationRecord[] }
            for (const record of document.records) {
              if (record.type === 'inventory') {
                if (kind === 'empty') record.entries = record.entries.filter(entry => 'check_source' in entry).map(entry => ({ ...entry,
                  empty: { reason: 'no_substantive_information', note: 'Explicit empty reduced text in the actual model audit.' } }))
                else {
                  for (const entry of record.entries) if ('id' in entry) entry.anchor = 'wrong source anchor '.repeat(4)
                  const check = record.entries.find(entry => 'check_source' in entry)!
                  record.entries.push(check)
                }
              }
              if (record.type === 'reduced') record.paragraphs = kind === 'empty' ? [] : [['unknown'], ['1.1', '1.1']]
            }
            yield { ...chunk, block: { ...chunk.block, text: JSON.stringify(document) } }
          } else yield chunk
        }
      })
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('accept the actual audited reduced result without an unnecessary model repair')
      const task = (await f.summaries())[0]!, detail = await f.ctx.shutter.readCallDetails(f.agent.id, { kind: 'summary-task', taskStartActivityId: task.startActivityId })
      expect(summaries).toBe(1); expect(detail.calls).toHaveLength(1)
      expect(task.endActivityId).not.toBeNull(); expect(detail.summaryResults).toHaveLength(1)
      const expected = kind === 'empty' ? '' : 'Prepared public Runtime summary.'
      expect(detail.summaryResults[0]!.reduced).toBe(expected)
      expect(detail.summaryResults[0]!.minimal).toBe('Public memory.')
      if (kind === 'monitor') {
        const diagnostic = JSON.stringify(detail.calls[0]!.validations[0]!.diagnostic)
        expect(diagnostic).toContain('32 characters'); expect(diagnostic).toContain('Repeated source check')
        expect(diagnostic).toContain('unknown')
      }
      expect((await fetchedText(f, 'reduced')).text).toBe(expected)
      expect((await fetchedText(f, 'minimal')).text).toBe('Public memory.')
      const block = (await f.blocks())[0]!, history = f.agent.session.snapshotEvents()
      expect(block.sample).toMatchObject({reducedContextTokens:expect.any(Number),minimalContextTokens:expect.any(Number)})
      expect(block.sample!.rawContextTokens - block.sample!.hiddenContextTokens).toBeGreaterThan(0)
      await f.stop(); restored = await fixture({ root: f.root, resume: true })
      const cold = await restored.ctx.shutter.readCallDetails(restored.agent.id, { kind: 'summary-task', taskStartActivityId: task.startActivityId })
      expect(cold.summaryResults).toEqual(detail.summaryResults); expect(cold.calls[0]!.validations).toEqual(detail.calls[0]!.validations)
      expect((await restored.blocks())[0]!.sample).toEqual(block.sample)
      expect((await fetchedText(restored, 'reduced')).text).toBe(expected)
      expect(restored.agent.session.snapshotEvents().slice(0, history.length)).toEqual(history); expect(restored.trace).toEqual([])
    } finally { stop(); try { await restored?.dispose() } finally { await f.dispose() } }
  })
})
