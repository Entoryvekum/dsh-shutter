import { z } from 'zod'
import type {
  InvocationDescriptor,
  TypertCodec,
  TypertRemoteContribution,
  RemoteStreamHandle,
  RemoteResult,
} from '@deepseek-ai/dsh-typert-protocol'
import { ActivitySchema } from './activity.js'
import { MaintenanceReferenceSchema } from '../maintenance/maintenance-reference.js'
import {
  BlockPageInputSchema,
  BlockPageSchema,
  CallDetailSelectionSchema,
  CallDetailsSchema,
  DecisionTaskPageSchema,
  LoadedTaskSelectionSchema,
  OverviewSchema,
  SummaryTaskPageSchema,
  UIReadNoticeSchema,
  UIWatchSelectionSchema,
} from './read-codecs.js'
import type { Overview } from '../storage/reads/overview.js'
import type { BlockPage, BlockPageInput } from '../storage/maintenance/block-types.js'
import type { SummaryTaskPage, SummaryTaskSelection } from '../storage/reads/summary-task-reads.js'
import type {
  DecisionTaskPage,
  DecisionTaskSelection,
} from '../storage/reads/decision-task-reads.js'
import type { CallDetails, CallDetailSelection } from '../storage/reads/call-detail-reads.js'
import type { UIReadNotice, UIWatchSelection } from './read-codecs.js'
export type { UIReadNotice, UIWatchSelection } from './read-codecs.js'

export const errorCopy = {
  retry: '重试',
  silence: '静默dsh-shutter',
  retryDescription: '从头重试本次失败的摘要或决策，保留已完成的工作。',
  silenceDescription:
    '取消待处理的手动压缩，不再启动新的摘要和决策。聊天、计量和检索继续，已授权的替换仍会完成。',
} as const
export const ErrorChoiceSchema = z.enum(['retry', 'silence'])
export type ErrorChoice = z.infer<typeof ErrorChoiceSchema>
export const UIErrorSchema = z
  .strictObject({
    id: z.string().min(1),
    owner: z.string().min(1),
    reference: MaintenanceReferenceSchema.nullable(),
    stage: z.enum(['summary', 'decision']),
    message: z.string().min(1),
  })
  .refine(
    (value) => value.reference === null || value.reference.kind === value.stage,
    'Error stage differs from its actual task reference',
  )
export type UIError = z.infer<typeof UIErrorSchema>
export const UIPriceWarningSchema = z.strictObject({
  id: z.string().min(1),
  owner: z.string().min(1),
  messageId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  message: z.string().min(1),
})
export type UIPriceWarning = z.infer<typeof UIPriceWarningSchema>
const count = z.number().int().nonnegative()
export const UIForkResultSchema = z.strictObject({ sessionId: z.string().min(1) })
export const UIStatisticsSchema = z
  .strictObject({
    total: count,
    processed: count,
    reduced: count,
    minimal: count,
    distilled: count,
    hidden: count,
    compressions: count,
  })
  .refine(
    (value) =>
      value.processed <= value.total &&
      value.reduced + value.minimal + value.distilled + value.hidden <= value.processed,
    { message: 'Block statistics do not describe a possible sealed inventory' },
  )
export type UIStatistics = z.infer<typeof UIStatisticsSchema>
export const UIFooterSchema = z.strictObject({
  comparison: z
    .strictObject({
      contextMeasurementActivityId: z.number().int().positive(),
      benefit: z.number().finite().nullable(),
      threshold: z.number().finite().nonnegative().nullable(),
    })
    .optional(),
  owner: z.string().min(1),
  statistics: UIStatisticsSchema.nullable(),
  stale: z.boolean(),
  state: z.enum([
    'normal',
    'working',
    'silenced',
    'retrying',
    'disabled',
    'unavailable',
    'waiting',
    'enrolling',
  ]),
  retryActive: z.boolean(),
  retryable: z.boolean(),
  message: z.string().optional(),
})
export type UIFooter = z.infer<typeof UIFooterSchema>
/** Pending core intent only; ordinary and enrolled sessions offer no admission choice. */
export const UIAdmissionSchema = z.strictObject({ owner: z.string().min(1), enabled: z.boolean() })
export type UIAdmission = z.infer<typeof UIAdmissionSchema>
export const UISnapshotSchema = z.strictObject({
  activities: z.array(ActivitySchema).readonly(),
  errors: z.array(UIErrorSchema).readonly(),
  priceWarnings: z.array(UIPriceWarningSchema).readonly(),
  footers: z.array(UIFooterSchema).readonly(),
  admissions: z.array(UIAdmissionSchema).readonly(),
  publishedSessionIds: z.array(z.string().min(1)).readonly(),
})
export type UISnapshot = z.infer<typeof UISnapshotSchema>

const codec = (name: string, schema: z.ZodType): TypertCodec => ({
  mode: 'strict',
  typeSymbol: `dsh-shutter/ui/${name}`,
  create: () => schema,
})
// One shared declaration supplies both host validation and the browser invocation descriptors.
export const uiDescriptors: readonly InvocationDescriptor[] = [
  {
    id: 'dsh-shutter/ui/watch',
    service: 'shutterUI',
    namespace: 'shutterUI',
    method: 'watch',
    mode: 'stream',
    invocation: { kind: 'direct' },
    parameters: [],
    cancellation: { parameter: 'signal' },
    result: codec('snapshot', UISnapshotSchema),
  },
  {
    id: 'dsh-shutter/ui/watchSession',
    service: 'shutterUI',
    namespace: 'shutterUI',
    method: 'watchSession',
    mode: 'stream',
    invocation: { kind: 'direct' },
    parameters: [
      {
        name: 'sessionId',
        wire: 'sessionId',
        source: 'json',
        codec: codec('session', z.string().min(1)),
      },
      {
        name: 'input',
        wire: 'input',
        source: 'json',
        codec: codec('watch-selection', UIWatchSelectionSchema),
      },
    ],
    cancellation: { parameter: 'signal' },
    result: codec('read-notice', UIReadNoticeSchema),
  },
  ...(
    [
      ['readOverview', undefined, OverviewSchema],
      ['readBlocks', BlockPageInputSchema, BlockPageSchema],
      ['readSummaryTasks', LoadedTaskSelectionSchema, SummaryTaskPageSchema],
      ['readDecisionTasks', LoadedTaskSelectionSchema, DecisionTaskPageSchema],
      ['readCallDetails', CallDetailSelectionSchema, CallDetailsSchema],
    ] as const
  ).map(([method, input, output]): InvocationDescriptor => ({
    id: `dsh-shutter/ui/${method}`,
    service: 'shutterUI',
    namespace: 'shutterUI',
    method,
    invocation: { kind: 'direct' },
    parameters: [
      {
        name: 'sessionId',
        wire: 'sessionId',
        source: 'json',
        codec: codec('session', z.string().min(1)),
      },
      ...(input === undefined
        ? []
        : [
            {
              name: 'input',
              wire: 'input',
              source: 'json' as const,
              codec: codec(`${method}-input`, input),
            },
          ]),
    ],
    cancellation: { parameter: 'signal' },
    result: codec(`${method}-result`, output),
  })),
  ...['retry', 'requestRollover'].map((method): InvocationDescriptor => ({
    id: `dsh-shutter/ui/${method}`,
    service: 'shutterUI',
    namespace: 'shutterUI',
    method,
    invocation: { kind: 'direct' },
    parameters: [
      {
        name: 'sessionId',
        wire: 'sessionId',
        source: 'json',
        codec: codec('session', z.string().min(1)),
      },
    ],
    result: codec('accepted', z.literal(true)),
  })),
  {
    id: 'dsh-shutter/ui/forkSession',
    service: 'shutterUI',
    namespace: 'shutterUI',
    method: 'forkSession',
    invocation: { kind: 'direct' },
    parameters: [
      {
        name: 'sessionId',
        wire: 'sessionId',
        source: 'json',
        codec: codec('session', z.string().min(1)),
      },
      {
        name: 'messageSeq',
        wire: 'messageSeq',
        source: 'json',
        codec: codec('message-seq', z.number().int().nonnegative().safe()),
      },
    ],
    result: codec('fork-result', UIForkResultSchema),
  },
  {
    id: 'dsh-shutter/ui/setEnabled',
    service: 'shutterUI',
    namespace: 'shutterUI',
    method: 'setEnabled',
    invocation: { kind: 'direct' },
    parameters: [
      {
        name: 'sessionId',
        wire: 'sessionId',
        source: 'json',
        codec: codec('session', z.string().min(1)),
      },
      { name: 'enabled', wire: 'enabled', source: 'json', codec: codec('enabled', z.boolean()) },
    ],
    result: codec('accepted', z.literal(true)),
  },
  {
    id: 'dsh-shutter/ui/respond',
    service: 'shutterUI',
    namespace: 'shutterUI',
    method: 'respond',
    invocation: { kind: 'direct' },
    parameters: [
      {
        name: 'sessionId',
        wire: 'sessionId',
        source: 'json',
        codec: codec('session', z.string().min(1)),
      },
      { name: 'id', wire: 'id', source: 'json', codec: codec('error', z.string().min(1)) },
      { name: 'choice', wire: 'choice', source: 'json', codec: codec('choice', ErrorChoiceSchema) },
    ],
    result: codec('accepted', z.literal(true)),
  },
]
export const uiContribution: TypertRemoteContribution = {
  package: 'dsh-shutter/ui',
  descriptors: uiDescriptors,
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'shutter/ui-source-changed': { readonly sessionId: string }
    'shutter/ui-not-ready': { readonly sessionId: string }
    SESSION_SOURCE_NOT_READY: { readonly sessionId: string }
    SESSION_NEEDS_RECOVERY: { readonly sessionId: string }
    SESSION_READ_NOT_INITIALIZED: { readonly sessionId: string }
    ERR_SHUTTER_TARGET_BUSY: { readonly sessionId: string }
    ENOENT: { readonly sessionId: string }
  }
  interface TypertRemoteNamespaceMap {
    shutterUI: {
      watch(signal?: AbortSignal): RemoteStreamHandle<UISnapshot, never>
      watchSession(
        sessionId: string,
        input: UIWatchSelection,
        signal?: AbortSignal,
      ): RemoteStreamHandle<UIReadNotice, never>
      readOverview(sessionId: string, signal?: AbortSignal): Promise<RemoteResult<Overview>>
      readBlocks(
        sessionId: string,
        input: BlockPageInput,
        signal?: AbortSignal,
      ): Promise<RemoteResult<BlockPage>>
      readSummaryTasks(
        sessionId: string,
        input: SummaryTaskSelection,
        signal?: AbortSignal,
      ): Promise<RemoteResult<SummaryTaskPage>>
      readDecisionTasks(
        sessionId: string,
        input: DecisionTaskSelection,
        signal?: AbortSignal,
      ): Promise<RemoteResult<DecisionTaskPage>>
      readCallDetails(
        sessionId: string,
        input: CallDetailSelection,
        signal?: AbortSignal,
      ): Promise<RemoteResult<CallDetails>>
      retry(sessionId: string): Promise<RemoteResult<true>>
      requestRollover(sessionId: string): Promise<RemoteResult<true>>
      forkSession(
        sessionId: string,
        messageSeq: number,
      ): Promise<RemoteResult<{ sessionId: string }>>
      setEnabled(sessionId: string, enabled: boolean): Promise<RemoteResult<true>>
      respond(sessionId: string, id: string, choice: ErrorChoice): Promise<RemoteResult<true>>
    }
  }
}
