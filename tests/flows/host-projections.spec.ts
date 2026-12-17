import { expect, it } from 'vitest'
import {
  createUserMessage,
  LlmError,
  type GenerateOptions,
  type ImageBlock,
} from '@deepseek-ai/dsh-llm'
import {
  maintenancePublicFixture as fixture,
  maintenanceReadDatabase,
} from '../maintenance-public-fixture.js'

// Read actual local charges by their call ends. The omitted image changes only
// later inputs; historical measurements must survive a subsequent replay.
async function inputs(host: Awaited<ReturnType<typeof fixture>>) {
  const db = await maintenanceReadDatabase(host)
  try {
    return db
      .prepare(
        `SELECT f.startActivityId, f.endKind, m.inputTokens
        FROM foreground_requests f LEFT JOIN local_measurements m
        ON m.kind='call' AND m.dependsOnActivityId=f.endActivityId
        ORDER BY f.startActivityId`,
      )
      .all()
  } finally {
    db.close()
  }
}

it('retains the official image offload through retry, history billing, restart and maintenance', async () => {
  const f = await fixture({ imageOffload: true })
  let restored: typeof f | undefined
  const image: ImageBlock = {
    type: 'image',
    attachment: {
      attachmentId: `sha256:${'cd'.repeat(32)}` as ImageBlock['attachment']['attachmentId'],
      name: 'diagram.png',
      mediaType: 'image/png',
      bytes: 234,
      width: 640,
      height: 480,
    },
  }
  const original = createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'inspect this diagram' }, image],
  })
  const images = (request: GenerateOptions) =>
    request.messages.flatMap((m) => m.content).filter((b) => b.type === 'image')
  const attempts: GenerateOptions[] = []
  try {
    f.setHook(async (request, kind) => {
      if (kind !== 'foreground') return
      attempts.push(request)
      if (attempts.length === 1)
        throw new LlmError('image budget exceeded', 'IMAGE_OFFLOAD_REQUIRED', { offloadImages: 1 })
    })
    f.agent.followup(original)
    await f.agent.whenIdle()
    expect(attempts).toHaveLength(2)
    expect(images(attempts[0]!)).toEqual([image])
    expect(images(attempts[1]!)).toEqual([{ ...image, offloaded: true }])
    await f.generate('after the image retry')
    expect(attempts).toHaveLength(3)
    expect(images(attempts[2]!)).toEqual(images(attempts[1]!))
    await f.settleForeground(f.agent)
    const billed = await inputs(f)
    expect(billed.map((row) => row.endKind)).toEqual(['committed', 'committed', 'committed'])
    expect(billed[0]!.inputTokens).toBeGreaterThan(billed[1]!.inputTokens as bigint)
    expect(billed[1]!.inputTokens).toBeGreaterThan(0n)
    expect(await f.ctx.sessions.flush(f.agent.session)).toBe(true)
    const prefix = f.agent.session.snapshotEvents()
    expect(prefix.filter((e) => e.type === 'assistant/attempt')).toHaveLength(1)
    const source = prefix.find((e) => e.type === 'user/message' && e.data.id === original.id)!
    expect(source).toMatchObject({ data: { content: original.content } })
    expect(prefix).toContainEqual(
      expect.objectContaining({
        type: 'image/offload',
        data: { targets: [{ seq: source.seq, imageIndexes: [0] }] },
      }),
    )
    await f.dispose()

    restored = await fixture({ imageOffload: true, root: f.root, resume: true })
    expect(restored.trace).toEqual([])
    await restored.generate('More evidence for the same report. '.repeat(1100))
    await restored.generate('move to a new subject')
    await restored.generate('keep the former report unprotected')
    await restored.settleForeground(restored.agent)
    expect(images(restored.adapter.requests[0]!)).toEqual(images(attempts[1]!))
    restored.ctx.shutter.requestRollover(restored.agent.session)
    await restored.generate('compress the report')
    await restored.settleForeground(restored.agent)
    expect(images(restored.adapter.maintenanceRequests[0]!)).toEqual(images(attempts[1]!))
    expect((await restored.blocks())[0]!.representation).toBe('reduced')
    expect(images(restored.adapter.requests.at(-1)!)).toEqual([])
    await restored.generate('follow-up after compression')
    await restored.settleForeground(restored.agent)
    expect(JSON.stringify(restored.adapter.requests.at(-1)!.messages)).toContain(
      'Prepared public Runtime summary.',
    )
    expect((await inputs(restored)).slice(0, 3)).toEqual(billed)
    expect(restored.agent.session.snapshotEvents().slice(0, prefix.length)).toEqual(prefix)
  } finally {
    await restored?.dispose()
    await f.dispose()
  }
})
