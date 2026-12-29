import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { RuntimePrices } from '../../runtime/runtime-prices.js'
import type { Binding, OwnerCoordinator } from '../core/owner.js'
import type { SessionStore } from '../session-store.js'
import type { CollectedReconstructionSource } from './reconstruction-collector.js'
import type { SessionFileSource } from '../core/files.js'
import type { RawCut, StorageRoot } from '../primitives.js'
import type { RawRef } from '../core/source-types.js'
import type { TargetGuardHandle } from '../core/store-types.js'

/** Public fork choices. The actual source prefix and SDK ownership/setup are fixed by the
 * controlled factory, so callers cannot substitute a seed, inherited cut or lifecycle hook. */
export interface ForkAgentOptions {
  readonly sessionId: string
  readonly agentOptions?: AgentOptions
  readonly meta?: Pick<
    NonNullable<CreateAgentOptions['meta']>,
    'cwd' | 'origin' | 'delegationDepth' | 'agentPreset'
  >
}

export type ForkTargetSetup = (agentCtx: Context, agent: Agent) => void | Promise<void>

/** One actual controlled SDK invocation. Object identity joins setup and its announcement;
 * actual is that invocation's complete work, never another completion/publication marker.
 * Once its guard is installed on the real Agent Owner, the creator cannot release it. */
export interface SessionTargetHandoff {
  readonly mode: 'create' | 'resume'
  readonly guard: TargetGuardHandle
  readonly target: SessionFileSource
  readonly agent: Agent
  readonly signal: AbortSignal
  readonly actual: Promise<Agent>
}

/** Runtime configuration and one actual invocation, not a second source/measurement snapshot. */
export interface ForkSessionTargetInput {
  readonly runtimeCtx: Context
  readonly storageRoot: string
  readonly meterSignature: string
  readonly prices: RuntimePrices
  readonly sourceSessionId: string
  readonly messageSeq: number
  readonly options: ForkAgentOptions
  readonly setup?: ForkTargetSetup
  readonly takeHandle?: (handle: import('@deepseek-ai/dsh-agent').AgentHandle) => void
}

/** Actual factory collaboration only; Startup structurally supplies these five methods.
 * This carries neither a second owner nor publication/creation state. */
export interface ForkTargetServices {
  collectForkSource(
    sourceSessionId: string,
    rawEnd: RawCut,
    signal?: AbortSignal,
  ): Promise<CollectedReconstructionSource>
  readForkSeed(
    canonicalRoot: StorageRoot,
    sourceSessionId: string,
    rawEnd: RawCut,
    refs: readonly RawRef[],
    signal: AbortSignal,
  ): Promise<readonly SessionEvent[]>
  initializeFactoryAgent(agent: Agent, handoff: SessionTargetHandoff): Promise<void>
  initializeExistingTarget(
    agent: Agent,
    owner: OwnerCoordinator,
    target: SessionFileSource,
    signal: AbortSignal,
  ): Promise<Binding<SessionStore>>
  publishFactoryAgent(agent: Agent, handoff: SessionTargetHandoff): void
}
