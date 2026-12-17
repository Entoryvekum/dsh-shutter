import { testSession } from './test-session.js'
import { modelSurfaceFixture } from './model-surface-fixture.js'
import { type Session, SessionId, deriveEventMessage } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createSystemMessage, createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { Message, UserMessage } from '@deepseek-ai/dsh-llm'
import { createBlockStart, createBlockEnd, readBlockTag } from '../src/source/block-tag.js'
import type { BlockMeasurementMaterial, FixedBlockReadingsInput, PreparedBlockText } from '../src/measurement/fixed-context-readings.js'
import { buildReplacementCarrier } from '../src/source/replacement-carrier.js'
import { canonicalJsonHash } from '../src/storage/core/canonical-json.js'
import { activityBasis, activityId, blockNumber, rawCut, rawSeq } from '../src/storage/primitives.js'
import type { CapturedBlock, CurrentBlock } from '../src/storage/maintenance/block-types.js'
import type { RawRef } from '../src/storage/core/source-types.js'
import { controlOverrides } from './storage/control-overrides-fixture.js'

const hash = Buffer.alloc(32, 7).toString('base64url')
const user = (text: string): UserMessage => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const tool = { name: 'read', description: 'Read', parameters: { type: 'object' } }
let serial = 0

/** Real immutable DSH append/replacement source, plus a pure SQL capture fixture. The DTO denotes
 * accepted source identities; these unit tests neither install those facts nor certify SQL readiness. */
export function fixedContextFixture(options: { prefix?: boolean; prepared?: boolean; representation?: 'raw' | 'reduced' | 'minimal';
  body?: readonly Message[]; extraMembers?: boolean; tail?: boolean; leadingHidden?: boolean; reduced?: string; controls?: FixedBlockReadingsInput['controls'] } = {}) {
  const session = testSession(SessionId(`fixed-readings-${++serial}`)), original: SessionEvent[] = []
  const appendUser = (message: UserMessage) => session.append('user/message', message, { surfaceOp: 'append' })
  const append = (message: Message): SessionEvent => {
    if (message.role === 'user') return appendUser(message)
    if (message.role === 'assistant') return session.append('assistant/message', { turn: 1, step: 1, stream: [], message }, { surfaceOp: 'append' })
    if (message.role === 'tool') return session.append('tool/result', { turn: 1, step: 1, message }, { surfaceOp: 'append' })
    if (message.role === 'system') return session.append('system/message', { turn: 1, step: 1, message }, { surfaceOp: 'append' })
    if (message.role === 'developer') return session.append('developer/message', { turn: 1, step: 1, message }, { surfaceOp: 'append' })
    throw new Error('Fixture only supplies explicit current message variants')
  }
  if (options.prefix !== false) append(createSystemMessage('fixed preexisting prefix 你好😀'))
  const firstManaged = session.seq
  const previous: SessionEvent[] = []
  if (options.leadingHidden) {
    const start = append(createBlockStart(1, Buffer.alloc(32, 6).toString('base64url')))
    previous.push(start, append(user('previous block original')), append(createBlockEnd(readBlockTag(deriveEventMessage(start)!)!)))
  }
  const number = options.leadingHidden ? 2 : 1
  const start = append(createBlockStart(number, hash)); original.push(start)
  // Ordinary nulls remain members, after the actual start and never a guessed boundary.
  if (options.extraMembers) original.push(append(createSystemMessage('')))
  if (options.extraMembers) { original.push(append(user('body X'))); original.push(append(user('body Y'))) }
  for (const message of options.body ?? [user('short body')]) original.push(append(message))
  const end = append(createBlockEnd(readBlockTag(deriveEventMessage(start)!)!)); original.push(end)
  if (options.tail !== false) {
    append(createBlockStart(number + 1, Buffer.alloc(32, 9).toString('base64url')))
    append(user('following open-block body'))
  }
  const representation = options.representation ?? 'raw'
  const rating = representation === 'raw' ? { activityId: activityId(300), retentionLevel: 0 as const,
    foregroundHistoryMeasurementActivityId: activityId(199), ratedAtTokens: 100 }
    : { activityId: activityId(800), retentionLevel: 2 as const,
      foregroundHistoryMeasurementActivityId: activityId(700), ratedAtTokens: 250 }
  const reduced = options.reduced ?? 'expanded summary '.repeat(90)
  const prepared: PreparedBlockText = { summary: { completionActivityId: activityId(300),
    reducedPayloadId: canonicalJsonHash(reduced).hash,
    minimalPayloadId: canonicalJsonHash('brief').hash, auditPayloadId: canonicalJsonHash({ accepted: true }).hash },
  rating, reduced, minimal: 'brief' }
  const originalNodes = original.map(event => Object.freeze({ seq: event.seq, message: deriveEventMessage(event) }))
  let replacement: SessionEvent | undefined
  if (representation !== 'raw') {
    const carrier = buildReplacementCarrier({ decisionKey: '["fixed-readings",1]', ownerSessionId: session.id,
      choice: { blockNumber: number, hash, targetRepresentation: representation }, text: prepared[representation] })
    if (carrier.role !== 'user') throw new Error('Expected visible carrier')
    replacement = session.append('user/message', carrier, {
      surfaceOp: { op: 'replace', startSeq: original[0]!.seq, endSeq: end.seq }, sourceEventSeqs: original.map(event => event.seq),
    })
  }
  let hidden: SessionEvent | undefined
  if (options.leadingHidden) {
    const carrier = buildReplacementCarrier({ decisionKey: '["fixed-readings",0]', ownerSessionId: session.id,
      choice: { blockNumber: 1, hash: Buffer.alloc(32, 6).toString('base64url'), targetRepresentation: 'hidden' }, text: null })
    if (carrier.role !== 'system') throw new Error('Expected hidden carrier')
    hidden = session.append('system/message', { turn: 1, step: 1, message: carrier }, {
    surfaceOp: { op: 'replace', startSeq: previous[0]!.seq, endSeq: previous.at(-1)!.seq }, sourceEventSeqs: previous.map(event => event.seq),
  })
  }
  return finish(session, replacement)

  function finish(current: Session, receipt?: SessionEvent) {
    // Leave genuine mixed-activity positions between raw facts (including enrollment before the
    // first managed message). Raw seqs are never used as acceptance identities themselves.
    const ref = (event: SessionEvent): RawRef => ({ activityId: activityId(event.seq === hidden?.seq ? 850 : event.seq === receipt?.seq ? 800 : event.seq * 4 + 10), seq: rawSeq(event.seq),
      eventType: event.type, eventHash: canonicalJsonHash(event).hash })
    const raw = original.map(ref)
    const latestUser = current.snapshotEvents().filter(event => event.type === 'user/message'
      && deriveEventMessage(event)?.source.kind === 'user').at(-1)
    const block: CurrentBlock = { blockNumber: blockNumber(number), hash, startTagSeq: rawSeq(start.seq), endTagSeq: rawSeq(end.seq),
      sealActivityId: activityId(200), foregroundHistoryMeasurementActivityId: activityId(199), representation,
      summary: options.prepared === false ? null : prepared.summary, rating: options.prepared === false ? null : rating,
      expiryActivityId: null, protection: { latestUserInputActivityId: latestUser !== undefined && original.some(event => event.seq === latestUser.seq)
        ? ref(latestUser).activityId : null, openToolCallIds: [] }, candidateMeasurementActivityId: null, unpreparedMeasurementActivityId: null,
      volumeMeasurementActivityId: null, sample: null }
    const captured: CapturedBlock = { block, sources: { blockNumber: block.blockNumber, raw, receipt: receipt === undefined ? null : ref(receipt) } }
    const capture: FixedBlockReadingsInput['capture'] = { basisActivityId: activityBasis(1_000), rawEnd: rawCut(current.seq),
      dependsOnActivityId: ref(current.snapshotEvents().at(-1)!).activityId, firstManagedRawBoundary: rawCut(firstManaged),
      blocks: [captured] }
    const material: BlockMeasurementMaterial = { captured, prepared: options.prepared === false ? null : prepared,
      rawModelNodes: representation === 'raw' ? null : originalNodes }
    const input: FixedBlockReadingsInput = { capture, surface: modelSurfaceFixture(current), rawPrefix: current.snapshotEvents(), controls: options.controls ?? { tools: [tool], reasoningEffort: 'high' },
      controlOverrides: controlOverrides({reasoningEffort:ReasoningEffortId('high')}), targets: [material] }
    return { input, captured, material, prepared, originalNodes, session: current }
  }
}
