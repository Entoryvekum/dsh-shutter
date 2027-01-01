import { deriveEventMessage, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { Message, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { readBlockTag, tagText } from '../source/block-tag.js'
import type { PreparationPromptTarget } from './preparation-prompt.js'
import {
  type ReadWindows,
  readPreparationSources,
  readPreparationExcerpts,
} from './preparation-source.js'
import { readShutterSourceRanges } from '../source/shutter-context-projection.js'
import type {
  ShutterContextCapture,
  ShutterContextProjection,
} from '../source/shutter-context-projection.js'
import { canonicalJson, canonicalJsonHash } from '../storage/core/canonical-json.js'
import type {
  DecisionTaskPreparation,
  SummaryTaskPreparation,
} from '../storage/maintenance/maintenance-types.js'
import type { FixedSessionSource } from '../source/session-source-material.js'
import type { DecisionPromptTarget } from './decision-prompt.js'

/** Read-only same-prefix source index for the actual immutable task. SQL supplies complete raw
 * membership; the public fold/projection supplies current message order and nulls. There is
 * no old Block[], Snapshot or result-time capture, SQL or persistent state in this function.
 * The preceding original tool index is deliberately derived per target: B targets can read
 * O(B*P) prefix positions plus their actual message bytes, not a claimed linear prefix pass. */
export async function readSummaryPreparationTargets(
  task: SummaryTaskPreparation,
  surface: ShutterContextCapture,
  projection: ShutterContextProjection,
  events: readonly SessionEvent[],
  projectedMessages: ReadonlyMap<SessionSeq, Message>,
  windows: ReadWindows,
): Promise<readonly PreparationPromptTarget[]> {
  if (task.rawEnd !== surface.rawEnd || events.length !== task.rawEnd)
    throw new Error('Summary task differs from its original public prefix')
  const ranges = readShutterSourceRanges(
    surface,
    projection,
    task.targets.map((target) => ({
      blockNumber: target.blockNumber,
      hash: target.hash,
      representation: 'raw',
      rawSourceSeqs: target.original.map((raw) => raw.seq),
      receiptSeq: null,
    })),
    events,
  )
  let previousEnd = -1
  const targets: PreparationPromptTarget[] = []
  for (const [index, target] of task.targets.entries()) {
    for (const raw of target.original) {
      const event = events[raw.seq]
      if (
        event === undefined ||
        event.type !== raw.eventType ||
        raw.activityId > task.basisActivityId ||
        canonicalJsonHash(event).hash !== raw.eventHash
      )
        throw new Error('Summary original member differs from its immutable SQL identity')
    }
    const indices = ranges[index]!.modelMessageIndices
    const nodes = indices.map((at) => projection.nodes[at]!)
    const first = nodes[0]
    const last = nodes.at(-1)
    const opening = first === undefined ? undefined : readBlockTag(first.message)
    const closing = last === undefined ? undefined : readBlockTag(last.message)
    if (
      first?.seq !== target.startRaw.seq ||
      last?.seq !== target.endRaw.seq ||
      opening?.kind !== 'shutter-block-start' ||
      closing?.kind !== 'shutter-block-end' ||
      opening.number !== target.blockNumber ||
      closing.number !== target.blockNumber ||
      opening.hash !== target.hash ||
      closing.hash !== target.hash ||
      indices[0]! <= previousEnd
    )
      throw new Error('Summary lost its real ordered tag/source range')
    previousEnd = indices.at(-1)!
    const preceding = events
      .slice(0, target.original[0]!.seq)
      .filter(isAppendSurfaceEvent)
      .map((event) => deriveEventMessage(event, projectedMessages))
      .filter((message): message is Message => message !== null)
    const messages: readonly RequestMessage[] = nodes.map((node) => node.message)
    const sources = await readPreparationSources(messages, preceding, windows)
    if (sources.length === 0) throw new Error('Summary source has no actual content units')
    targets.push(
      Object.freeze({
        number: target.blockNumber,
        hash: target.hash,
        ...readPreparationExcerpts(messages, tagText(opening), tagText(closing)),
        sources,
      }),
    )
  }
  return Object.freeze(targets)
}

/** Pure original-I grammar for a NEW real decision task. No later block/summary/clock is
 * queried or substituted, and candidate installation A is not confused with content b_I.
 * Runtime supplies the same capture/controls and any accepted first-summary hypothesis. */
export function readDecisionPreparationTargets(
  task: DecisionTaskPreparation,
  original: FixedSessionSource,
  lateTexts: ReadonlyMap<string, unknown>,
): readonly (DecisionPromptTarget & { readonly minimal: string })[] {
  const capture = original.capture
  if (
    task.rawEnd !== capture.rawEnd ||
    Number(original.surface.rawEnd) !== capture.rawEnd ||
    original.rawPrefix.length !== task.rawEnd ||
    task.context.basisActivityId !== capture.basisActivityId ||
    task.basisActivityId !== capture.basisActivityId ||
    task.context.dependsOnActivityId !== capture.dependsOnActivityId
  )
    throw new Error('Decision task differs from its original m_I/b_I/raw cut')
  const blocks = new Map(capture.blocks.map((captured) => [captured.block.blockNumber, captured]))
  if (blocks.size !== capture.blocks.length)
    throw new Error('Original decision capture repeats a block identity')
  const summaries = new Map(original.summaries.map((value) => [value.captured, value.prepared]))
  if (summaries.size !== original.summaries.length)
    throw new Error('Original decision capture repeats a prepared source')
  return Object.freeze(
    task.targets.map((target) => {
      const captured = blocks.get(target.blockNumber)
      const sample = target.sample
      if (
        captured === undefined ||
        captured.block.hash !== target.hash ||
        captured.block.representation !== sample.sourceRepresentation ||
        captured.block.startTagSeq !== target.startRaw.seq ||
        captured.block.endTagSeq !== target.endRaw.seq ||
        captured.block.sealActivityId !== target.sealActivityId ||
        sample.sourceRepresentation === 'hidden' ||
        sample.blockNumber !== target.blockNumber ||
        canonicalJsonHash(captured.sources.raw).json !== canonicalJsonHash(target.original).json
      )
        throw new Error('Decision target changed its original source/sample representation')
      const prepared = summaries.get(captured)
      if (prepared !== undefined) {
        if (
          canonicalJson(prepared.summary) !== canonicalJson(target.summary) ||
          canonicalJson(prepared.rating) !== canonicalJson(target.rating)
        )
          throw new Error('Decision target changed its accepted immutable summary/rating')
      } else if (
        captured.block.representation !== 'raw' ||
        captured.block.summary !== null ||
        captured.block.rating !== null ||
        target.summary.completionActivityId <= task.basisActivityId ||
        target.rating.activityId !== target.summary.completionActivityId
      ) {
        throw new Error('Decision target lost its actual accepted first-summary hypothesis')
      }
      if (target.rating.activityId !== sample.ratingActivityId)
        throw new Error('Decision guidance differs from the original sample rating')
      for (const raw of target.original) {
        const event = original.rawPrefix[raw.seq]
        if (
          event === undefined ||
          raw.activityId > task.basisActivityId ||
          event.type !== raw.eventType ||
          canonicalJsonHash(event).hash !== raw.eventHash
        )
          throw new Error('Decision original member differs from its actual SQL identity')
      }
      const minimal = prepared?.minimal ?? lateTexts.get(target.summary.minimalPayloadId)
      if (
        typeof minimal !== 'string' ||
        canonicalJsonHash(minimal).hash !== target.summary.minimalPayloadId
      )
        throw new Error('Decision guidance lost its accepted minimal text')
      return Object.freeze({
        minimal,
        number: target.blockNumber,
        hash: target.hash,
        representation: sample.sourceRepresentation,
      })
    }),
  )
}
