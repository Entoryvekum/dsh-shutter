import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { FileBlock, ImageBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { archiveSessionFixture as fixture, archiveRaw as raw, archiveSearch as search, archiveSummary } from './archive-session-fixture.js'
import { forkRoute } from './fork-session-fixture.js'
import { ContextMeter } from '../src/measurement/context-meter.js'
import { captureRequestControls, nativeRequestControls } from '../src/call/request-controls.js'
import type { ActivityId } from '../src/storage/primitives.js'

const file: FileBlock = { type: 'file', attachment: {
  attachmentId: `sha256:${'ab'.repeat(32)}` as FileBlock['attachment']['attachmentId'], name: 'archive_evidence.txt', bytes: 123,
} }
const image: ImageBlock = { type: 'image', attachment: {
  attachmentId: `sha256:${'cd'.repeat(32)}` as ImageBlock['attachment']['attachmentId'],
  name: 'diagram_reference.png', mediaType: 'image/png', bytes: 234, width: 640, height: 480,
} }

describe('attachment lifecycle through real DSH and native metering', () => {
  it('compresses a mixed block, retrieves its references, and preserves them through fork and JSONL recovery', async () => {
    const f = await fixture('archive-attachments')
    let restarted: Awaited<ReturnType<typeof fixture>> | undefined
    const starts: ActivityId[] = []
    const stop = f.ctx.on('shutter/runtime-read-change', notice => {
      if (notice.kind === 'committed' && notice.sessionId === f.agent.id
        && notice.change.kind === 'foreground-request-start') starts.push(notice.change.activityId)
    })
    const meter = new ContextMeter(nativeArtifacts.meter, ref => f.ctx.llm.fileRequestText(ref))
    try {
      const original = createUserMessage({ source: { kind: 'user' }, content: [
        { type: 'text', text: 'RAW ATTACHMENT FACTS '.repeat(1500) }, file, { type: 'text', text: 'inspect the diagram' }, image,
      ] })
      const serializedInput = JSON.stringify(original)
      f.agent.followup(original); await f.agent.whenIdle()
      await f.settleForeground(f.agent)
      expect(f.adapter.requests).toHaveLength(1)
      const request = f.adapter.requests[0]!, { messages, signal: _signal, sessionId: _sessionId, ...source } = request
      // The oracle detaches the public JSON control envelope into this test realm; an
      // AbortSignal/full GenerateOptions is not a request-control source or Native input.
      const controls = JSON.parse(JSON.stringify(source))
      const measured = meter.countRequest({ messages, ...nativeRequestControls(captureRequestControls(controls)) })
      const inputTokens = await measured; await measured.actual
      // The genuine committed start already supplies the unique call identity. Read its
      // bill through the published reader instead of racing a second SQL connection.
      expect(starts).toHaveLength(1)
      const details = await f.ctx.shutter.readCallDetails(f.agent.id, {
        kind: 'call', startActivityId: starts[0]!,
      })
      const call = details.calls[0]!
      expect(call.local!.inputTokens).toBe(inputTokens)
      expect(call.provider!.quantities).toEqual({ uncachedInput: 7, output: 3, cacheRead: 0, cacheWrite: 0 })
      expect(inputTokens).toBeGreaterThan(4_000)
      expect(inputTokens).not.toBe(call.provider!.quantities!.uncachedInput)
      expect(request.messages.find(message => message.id === original.id)!.content).toEqual([
        original.content[0], { type: 'text', text: f.ctx.llm.fileRequestText(file.attachment) }, original.content[2], image,
      ])
      expect(JSON.stringify(request.messages)).toContain(image.attachment.attachmentId)
      await f.generate('keep going and genuinely seal the original mixed range')
      const immutablePrefix = await f.prefix()
      f.ctx.shutter.requestRollover(f.agent.session); await f.generate('apply the actual attachment compression')
      const block = (await f.blocks())[0]!
      expect(block.representation).toBe('reduced'); expect(block.summary).not.toBeNull()
      expect(JSON.stringify(f.adapter.maintenanceRequests)).toContain('archive_evidence.txt')
      expect(JSON.stringify(f.adapter.maintenanceRequests)).toContain('diagram_reference.png')
      expect(JSON.stringify(f.adapter.requests.at(-1)!.messages)).not.toContain(image.attachment.attachmentId)
      expect((await f.prefix()).slice(0, immutablePrefix.length)).toEqual(immutablePrefix)
      expect(JSON.stringify(original)).toBe(serializedInput)
      const cut = f.sourceEvents(f.agent).findLast(event => event.type === 'assistant/message')!.seq
      const child = await f.ctx.shutter.forkAgent(f.scope().ctx, f.agent.id, cut, { sessionId: SessionId('attachment-child'), agentOptions: forkRoute })
      for (const owner of [f.agent, child]) {
        expect((await f.blocks(owner))[0]!.representation).toBe('reduced')
        expect((await raw(f.ctx, owner, { number: 1 })).messages[0]!.content).toEqual(original.content)
        for (const query of ['archive_evidence', 'diagram_reference']) {
          const result = await search(f.ctx, owner, query)
          expect(result.matches).toHaveLength(1)
          expect(result.matches[0]!.source).toMatchObject({ sessionId: owner.id, number: 1, hash: block.hash })
          expect(result.matches[0]!.minimal).toBe(archiveSummary(1, 'minimal'))
          expect([...result.matches[0]!.window.text].length).toBeLessThanOrEqual(50)
        }
      }
      const before = await f.ctx.shutter.readOverview(f.agent.id), childBefore = await f.ctx.shutter.readOverview(child.id)
      const originalParent = await f.prefix(), originalChild = await f.prefix(child)
      await f.dispose()
      restarted = await fixture('archive-attachments-cold', { root: f.root, sessionId: f.agent.id, resume: true })
      const childHandle = await restarted.ctx.agents.resume({ resumeSessionId: child.id, agentOptions: forkRoute })
      try {
        for (const [owner, expected, prefix] of [[restarted.agent, before, originalParent], [childHandle.agent, childBefore, originalChild]] as const) {
          const actual = await restarted.ctx.shutter.readOverview(owner.id)
          expect(actual.foregroundHistory).toEqual(expected.foregroundHistory)
          expect(actual.local).toEqual(expected.local); expect(actual.provider).toEqual(expected.provider)
          expect((await restarted.blocks(owner))[0]!.representation).toBe('reduced')
          expect((await raw(restarted.ctx, owner, { number: 1 })).messages[0]!.content).toEqual(original.content)
          expect((await search(restarted.ctx, owner, 'diagram_reference')).matches[0]!.source.number).toBe(1)
          expect((await restarted.prefix(owner)).slice(0, prefix.length)).toEqual(prefix)
          await restarted.generate('continue after restoring actual attachment references', owner)
        }
        expect(restarted.adapter.requests).toHaveLength(2)
        await writeFile(join(restarted.directory, 'attachment-lifecycle.json'), JSON.stringify({ original, inputTokens, call, before, childBefore,
          originalParent, originalChild, after: await restarted.ctx.shutter.readOverview(restarted.agent.id) }, null, 2))
      } finally { await childHandle.dispose() }
    } finally { stop(); await meter.dispose(); await restarted?.dispose(); await f.dispose() }
  }, 40_000)
})
