import type { SourceCommandKind, StoreCommandRequest } from '../core/command-protocol.js'
import { types } from 'node:util'
import { SessionReader } from '../session-reader.js'
import { prepareReconstructionCapture } from './target-reconstruction-sources.js'
import { prepareReconstructionSourceBatch } from './reconstruction-ingress.js'
import { preparePayloadRead } from '../accounting/payloads.js'
import { prepareRawRefRange } from '../reads/reads.js'
import type { HeldTargetGuard, SessionFileRole, SessionStoreOptions } from '../core/store-types.js'
import type { RawRef, RawRefRange, ReadPayloads, PayloadValue } from '../core/source-types.js'
import type { RawCut } from '../primitives.js'
import type {
  ReconstructionBoundary,
  ReconstructionSourceResource,
  ReadReconstructionSourceBatch,
  ReconstructionSourceBatch,
} from './reconstruction-types.js'

export interface ReconstructionSourceOptions {
  readonly guard: HeldTargetGuard
  readonly role: SessionFileRole
  readonly meterSignature: string
}

/** Only actual source reads are exposed by this instance. It has the original single IPC/
 * request/close owner, no product surface, second lifecycle or guard-release capability. */
class ReconstructionSourceReader
  extends SessionReader<ReconstructionBoundary['source'], StoreCommandRequest<SourceCommandKind>>
  implements ReconstructionSourceResource
{
  readonly ready = this.opening
  static open(options: ReconstructionSourceOptions): ReconstructionSourceResource {
    const checked = ReconstructionSourceReader.checkedOptions(options)
    return new ReconstructionSourceReader(checked, options.role)
  }
  private constructor(options: SessionStoreOptions, fileRole: SessionFileRole) {
    super(options, { role: 'reconstruction-source', fileRole })
  }
  /** Pure exact-range metadata for healthy-prefix alignment, never publication or recovery. */
  async readRawRefs(input: RawRefRange): Promise<readonly RawRef[]> {
    const { fromSeq, toSeq } = prepareRawRefRange(input)
    return this.request({ kind: 'read-raw-refs', input: { fromSeq, toSeq } })
  }
  /** Pure latest accepted receipt candidate below the caller's fixed public prefix cut. */
  async readRecoveryAnchor(input: { readonly rawEnd: RawCut }): Promise<RawRef | null> {
    return this.request({
      kind: 'read-recovery-anchor',
      input: prepareReconstructionCapture(input),
    })
  }
  /** Pure fixed capture; the external exact Binding/guard retains actual file generation. */
  async captureReconstructionSource(input: {
    readonly rawEnd: RawCut
  }): Promise<ReconstructionBoundary> {
    return this.request({
      kind: 'capture-reconstruction-source',
      input: prepareReconstructionCapture(input),
    })
  }
  /** Pure closed page; no transaction, statement or owner crosses this actual reply. */
  async readReconstructionSourceBatch(
    input: ReadReconstructionSourceBatch,
  ): Promise<ReconstructionSourceBatch> {
    return this.request({
      kind: 'read-reconstruction-source-batch',
      input: prepareReconstructionSourceBatch(input),
    })
  }
  /** Pure addressed body material using the same existing payload domain and pre-IO ingress. */
  async readPayloads(input: ReadPayloads): Promise<readonly PayloadValue[]> {
    return this.request({ kind: 'read-payloads', input: preparePayloadRead(input) })
  }
}

/** Synchronous transfer of actual worker ownership, after pure exact role/capability checks.
 * This never acquires/releases the external guard, recovers SQLite or publishes a runtime. */
export function openReconstructionSource(
  options: ReconstructionSourceOptions,
): ReconstructionSourceResource {
  if (
    options === null ||
    typeof options !== 'object' ||
    types.isProxy(options) ||
    Array.isArray(options) ||
    Reflect.ownKeys(options).some((key) => typeof key !== 'string') ||
    Object.keys(options).sort().join(',') !== 'guard,meterSignature,role' ||
    Object.values(Object.getOwnPropertyDescriptors(options)).some(
      (field) => !field.enumerable || !('value' in field),
    )
  )
    throw new TypeError(
      'Reconstruction source requires only its held guard, role and meter signature',
    )
  if (options.role !== 'database' && options.role !== 'recovery')
    throw new TypeError('Reconstruction source requires a fixed file role')
  return ReconstructionSourceReader.open(options)
}
