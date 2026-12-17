import { capturePrecheckEconomics } from '../maintenance/precheck-economics.js'
import {
  readPendingApplications,
  adoptBefore,
  acceptReplacement,
} from '../maintenance/applications.js'
import {
  readPendingCallCalculations,
  readForegroundRecoveryReference,
} from '../reads/pending-call-reads.js'
import { readUnassociatedProviderEntry } from '../reads/unassociated-provider-read.js'
import { readArchiveSelection } from '../reads/archive.js'
import { readMaintenanceMode as readMode } from '../maintenance/maintenance-mode.js'
import {
  captureReconstructionSource,
  readReconstructionSourceBatch,
} from '../reconstruction/target-reconstruction-sources.js'
import { readRecoveryAnchor } from '../reconstruction/recovery-anchor.js'
import { beginForegroundCall, beginMaintenanceCall } from '../accounting/call-starts.js'
import { finishForegroundCall, finishMaintenanceCall } from '../accounting/call-ends.js'
import { acceptLocalCallEntry, acceptProviderCallEntry } from '../accounting/call-entries.js'
import { readPayloads } from '../accounting/payloads.js'
import {
  captureCallReferences,
  readMaintenanceReplays,
  readSelectedCallInputSources,
} from '../accounting/call-references.js'
import {
  captureContext,
  readBlock,
  readBlocks,
  readSourceRefs,
  readRawRefs,
} from '../reads/reads.js'
import { acceptRaw } from './raw.js'
import { sealBlock } from '../maintenance/seal.js'
import { acceptPrecheck } from '../maintenance/precheck.js'
import { readPrecheckTargets } from '../maintenance/precheck-targets.js'
import {
  beginSummaryBatch,
  recordSummaryValidation,
  completeSummary,
} from '../maintenance/summary.js'
import { readOverview } from '../reads/overview.js'
import { readSummaryTasks } from '../reads/summary-task-reads.js'
import { readDecisionTasks } from '../reads/decision-task-reads.js'
import { readCallDetails } from '../reads/call-detail-reads.js'
import { beginDecisionTask } from '../maintenance/decision-tasks.js'
import { captureDecisionEconomics, completeDecision } from '../maintenance/decisions.js'
import { readRawRefsBySeqs } from '../maintenance/task-sources.js'
import { readMaintenanceTaskPreparation } from '../maintenance/maintenance-task-preparation.js'
import { integer } from './sql-domain.js'
import { activityId, blockNumber } from '../primitives.js'
import type { DatabaseSync } from 'node:sqlite'
import type {
  StoreCommandKind,
  StoreCommandInput,
  StoreCommandResult,
  StoreRequest,
} from './command-protocol.js'
import { readIdentity } from './identity.js'
import { acceptSilence, acceptResume } from '../maintenance/maintenance-mode.js'

/** The actual finite domain commands. Each handler keeps its existing transaction and
 * only a genuinely new committed fact can produce that command's allowed notification. */
export type StoreCommandHandlers = {
  readonly [K in StoreCommandKind]: (
    database: DatabaseSync,
    input: StoreCommandInput<K>,
  ) => StoreCommandResult<K>
}
export const STORE_COMMAND_HANDLERS: StoreCommandHandlers = {
  'read-recovery-anchor': (db, input) => {
    return { value: readRecoveryAnchor(db, input) }
  },
  'capture-reconstruction-source': (db, input) => {
    return { value: captureReconstructionSource(db, input) }
  },
  'read-reconstruction-source-batch': (db, input) => {
    return { value: readReconstructionSourceBatch(db, input) }
  },
  'read-identity': (db, input) => {
    if (input !== null) throw new TypeError('This session command requires null input')
    return { value: readIdentity(db) }
  },
  'read-maintenance-mode': (db, input) => {
    if (input !== null) throw new TypeError('This session command requires null input')
    return { value: readMode(db) }
  },
  'read-overview': (db, input) => {
    if (input !== null) throw new TypeError('This session command requires null input')
    return { value: readOverview(db) }
  },
  'read-archive-selection': (db, input) => {
    return { value: readArchiveSelection(db, input) }
  },
  'read-summary-tasks': (db, input) => {
    return { value: readSummaryTasks(db, input) }
  },
  'read-decision-tasks': (db, input) => {
    return { value: readDecisionTasks(db, input) }
  },
  'read-call-details': (db, input) => {
    return { value: readCallDetails(db, input) }
  },
  'read-raw-refs-by-seqs': (db, input) => {
    return { value: readRawRefsBySeqs(db, input) }
  },
  'read-maintenance-task-preparation': (db, input) => {
    return { value: readMaintenanceTaskPreparation(db, input) }
  },
  'read-pending-applications': (db, input) => {
    return { value: readPendingApplications(db, input) }
  },
  'read-pending-call-calculations': (db, input) => {
    return { value: readPendingCallCalculations(db, input) }
  },
  'read-foreground-recovery-reference': (db, input) => {
    if (input !== null) throw new TypeError('This session command requires null input')
    return { value: readForegroundRecoveryReference(db) }
  },
  'read-unassociated-provider-entry': (db, input) => {
    return { value: readUnassociatedProviderEntry(db, input) }
  },
  'read-call-input-sources': (db, input) => {
    return { value: readSelectedCallInputSources(db, input) }
  },
  'adopt-before': (db, input) => {
    const accepted = adoptBefore(db, input)
    // Only the committed new a publishes its immutable authorization targets.
    if (!accepted.changed) return { value: accepted.acceptance }
    return {
      value: accepted.acceptance,
      change: {
        kind: 'before-adoption',
        activityId: accepted.acceptance.adoptionActivityId,
        decisionActivityId: accepted.acceptance.decisionActivityId,
        blockNumbers: db
          .prepare(
            'SELECT blockNumber FROM authorized_applications WHERE decisionActivityId=? ORDER BY blockNumber',
          )
          .all(accepted.acceptance.decisionActivityId)
          .map((row) => blockNumber(integer(row.blockNumber))),
      },
    }
  },
  'accept-replacement': (db, input) => {
    const accepted = acceptReplacement(db, input)
    // Receipt COMMIT owns publication; replay/rollback emits no separate after notice.
    return {
      value: accepted.acceptance,
      ...(accepted.changed
        ? {
            change: {
              kind: 'replacement-receipt' as const,
              activityId: accepted.acceptance.raw.activityId,
              decisionActivityId: accepted.acceptance.decisionActivityId,
              blockNumber: accepted.acceptance.blockNumber,
              afterMeasurementActivityId: accepted.acceptance.afterMeasurementActivityId,
            },
          }
        : {}),
    }
  },
  'capture-decision-economics': (db, input) => {
    return { value: captureDecisionEconomics(db, input) }
  },
  'complete-decision': (db, input) => {
    const accepted = completeDecision(db, input)
    // One domain COMMIT publishes the decision, never its plan independently or a replay.
    return {
      value: accepted.acceptance,
      ...(accepted.changed
        ? {
            change: {
              kind: 'decision' as const,
              activityId: accepted.acceptance.decisionActivityId,
              blockNumbers: input.choices
                .map((choice) => choice.blockNumber)
                .sort((left, right) => left - right),
            },
          }
        : {}),
    }
  },
  'begin-decision-task': (db, input) => {
    const accepted = beginDecisionTask(db, input)
    return {
      value: accepted,
      change: {
        kind: 'decision-task-start',
        activityId: accepted.taskStartActivityId,
        blockNumbers: accepted.targets.map((target) => target.blockNumber),
      },
    }
  },
  'read-raw-refs': (db, input) => {
    return { value: readRawRefs(db, input) }
  },
  'accept-silence': (db, input) => {
    const accepted = acceptSilence(db, input)
    return {
      value: accepted,
      change: { kind: 'maintenance-instruction', activityId: accepted.activityId },
    }
  },
  'accept-resume': (db, input) => {
    const accepted = acceptResume(db, input)
    return {
      value: accepted.instruction,
      ...(accepted.changed
        ? {
            change: {
              kind: 'maintenance-instruction' as const,
              activityId: accepted.instruction.activityId,
            },
          }
        : {}),
    }
  },
  'begin-foreground-call': (db, input) => {
    const accepted = beginForegroundCall(db, input)
    return {
      value: accepted,
      change: { kind: 'foreground-request-start', activityId: accepted.startActivityId },
    }
  },
  'begin-maintenance-call': (db, input) => {
    const accepted = beginMaintenanceCall(db, input)
    return {
      value: accepted,
      change: {
        kind: 'maintenance-call-start',
        activityId: accepted.startActivityId,
        taskStartActivityId: input.taskStartActivityId,
      },
    }
  },
  'finish-foreground-call': (db, input) => {
    const accepted = finishForegroundCall(db, input)
    if (!accepted.changed) return { value: accepted.acceptance }
    if (accepted.acceptance.raw === null)
      return {
        value: accepted.acceptance,
        change: { kind: 'foreground-request-end', activityId: accepted.acceptance.endActivityId },
      }
    const member = db
      .prepare('SELECT blockNumber FROM block_sources WHERE seq=?')
      .get(accepted.acceptance.raw.seq)
    return {
      value: accepted.acceptance,
      change: {
        kind: 'raw-event',
        activityId: accepted.acceptance.endActivityId,
        blockNumber: member === undefined ? null : blockNumber(integer(member.blockNumber)),
      },
    }
  },
  'finish-maintenance-call': (db, input) => {
    const accepted = finishMaintenanceCall(db, input)
    return {
      value: accepted.acceptance,
      ...(accepted.changed
        ? {
            change: {
              kind: 'maintenance-call-end' as const,
              activityId: accepted.acceptance.endActivityId,
            },
          }
        : {}),
    }
  },
  'accept-local-call-entry': (db, input) => {
    const accepted = acceptLocalCallEntry(db, input)
    return {
      value: accepted.acceptance,
      ...(accepted.changed
        ? {
            change: {
              kind: 'local-measurement' as const,
              activityId: accepted.acceptance.measurementActivityId,
            },
          }
        : {}),
    }
  },
  'accept-provider-call-entry': (db, input) => {
    const accepted = acceptProviderCallEntry(db, input)
    return {
      value: accepted.acceptance,
      ...(accepted.changed
        ? {
            change: {
              kind: 'provider-measurement' as const,
              activityId: accepted.acceptance.measurementActivityId,
            },
          }
        : {}),
    }
  },
  'capture-context': (db, input) => {
    return { value: captureContext(db, input) }
  },
  'read-blocks': (db, input) => {
    return { value: readBlocks(db, input) }
  },
  'read-block': (db, input) => {
    return { value: readBlock(db, input) }
  },
  'read-source-refs': (db, input) => {
    return { value: readSourceRefs(db, input) }
  },
  'read-payloads': (db, input) => {
    return { value: readPayloads(db, input) }
  },
  'capture-call-references': (db, input) => {
    return { value: captureCallReferences(db, input) }
  },
  'read-maintenance-replays': (db, input) => {
    return { value: readMaintenanceReplays(db, input) }
  },
  'accept-raw': (db, input) => {
    const accepted = acceptRaw(db, input)
    return {
      value: accepted.acceptance,
      ...(accepted.changed
        ? {
            change: {
              kind: 'raw-event' as const,
              activityId: accepted.acceptance.raw.activityId,
              blockNumber: accepted.acceptance.blockNumber,
            },
          }
        : {}),
    }
  },
  'seal-block': (db, input) => {
    const accepted = sealBlock(db, input)
    return {
      value: accepted.acceptance,
      ...(accepted.changed
        ? {
            change: {
              kind: 'block-seal' as const,
              activityId: accepted.acceptance.sealActivityId,
              blockNumber: accepted.acceptance.blockNumber,
            },
          }
        : {}),
    }
  },
  'accept-precheck': (db, input) => {
    const accepted = acceptPrecheck(db, input)
    return {
      value: accepted.acceptance,
      ...(accepted.change === undefined ? {} : { change: accepted.change }),
    }
  },
  'read-precheck-targets': (db, input) => {
    return { value: readPrecheckTargets(db, input) }
  },
  'capture-precheck-economics': (db, input) => {
    return { value: capturePrecheckEconomics(db, input) }
  },
  'begin-summary-batch': (db, input) => {
    const accepted = beginSummaryBatch(db, input)
    return {
      value: accepted,
      ...(accepted === null
        ? {}
        : {
            change: {
              kind: 'summary-batch-start' as const,
              activityId: accepted.batchStartActivityId,
              blockNumbers: accepted.blockNumbers,
            },
          }),
    }
  },
  'record-summary-validation': (db, input) => {
    const accepted = recordSummaryValidation(db, input)
    const call = db
      .prepare('SELECT taskStartActivityId FROM maintenance_calls WHERE endActivityId=?')
      .get(input.callEndActivityId)
    if (call === undefined) throw new Error('Committed summary validation lost its actual task')
    return {
      value: accepted,
      change: {
        kind: 'summary-validation',
        activityId: accepted.validationActivityId,
        taskStartActivityId: activityId(integer(call.taskStartActivityId)),
        blockNumbers: input.targets.map((target) => target.blockNumber),
      },
    }
  },
  'complete-summary': (db, input) => {
    const accepted = completeSummary(db, input)
    return {
      value: accepted.acceptance,
      ...(accepted.changed
        ? {
            change: {
              kind: 'summary-batch-end' as const,
              activityId: accepted.acceptance.completionActivityId,
              blockNumbers: input.results.map((result) => result.blockNumber),
            },
          }
        : {}),
    }
  },
}

/** Pure dispatch to the one compiled handler for this actual request. No extra transaction,
 * queue, callback registration or execution permission is introduced by this function. */
export function executeStoreCommand<K extends StoreCommandKind>(
  database: DatabaseSync,
  request: StoreRequest<K>,
): StoreCommandResult<K> {
  return STORE_COMMAND_HANDLERS[request.kind](database, request.input)
}
