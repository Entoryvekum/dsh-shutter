import { types } from 'node:util'
import { SessionReader } from './session-reader.js'
import { prepareTargetReconstruction } from './reconstruction/target-reconstruction-selection.js'
import type { FileResource } from './core/file-resource.js'
import type { HeldTargetGuard } from './core/store-types.js'
import type {
  TargetReconstructionInput,
  PreparedTargetReconstruction,
  ConstructedTarget,
} from './reconstruction/reconstruction-types.js'

export interface TargetConstructionOptions {
  readonly guard: HeldTargetGuard
  readonly meterSignature: string
}

/** One finite startup transaction, directly owned by the existing worker resource core.
 * Result proves COMMIT only; native close ACK AND worker exit separately prove release. */
class TargetConstruction
  extends SessionReader<ConstructedTarget, never>
  implements FileResource<ConstructedTarget>
{
  readonly result = this.opening
  static prepare(
    options: TargetConstructionOptions,
    input: TargetReconstructionInput,
  ): PreparedTargetReconstruction {
    const checked = TargetConstruction.checkedOptions(options)
    const prepared = prepareTargetReconstruction(input)
    if (checked.meterSignature !== prepared.boundary.source.meterSignature)
      throw new TypeError('Target construction changed the accepted meter signature')
    if (
      prepared.mode === 'same-session'
        ? checked.guard.paths.sessionId !== prepared.boundary.source.sessionId
        : checked.guard.paths.sessionId === prepared.boundary.source.sessionId
    )
      throw new TypeError('Target identity conflicts with reconstruction mode')
    return prepared
  }
  static open(
    options: TargetConstructionOptions,
    construction: PreparedTargetReconstruction,
  ): FileResource<ConstructedTarget> {
    return new TargetConstruction(options, construction)
  }
  private constructor(
    options: TargetConstructionOptions,
    construction: PreparedTargetReconstruction,
  ) {
    super(options, { role: 'construct-target', construction })
  }
}

/** Pure exact ingress and sole material preparation. Rejection proves no acquisition was
 * issued, so the caller does not retain a fictitious resource/guard responsibility. */
export function prepareTargetConstruction(
  options: TargetConstructionOptions,
  input: TargetReconstructionInput,
): PreparedTargetReconstruction {
  if (
    options === null ||
    typeof options !== 'object' ||
    types.isProxy(options) ||
    Array.isArray(options) ||
    Reflect.ownKeys(options).some((key) => typeof key !== 'string') ||
    Object.keys(options).sort().join(',') !== 'guard,meterSignature' ||
    Object.values(Object.getOwnPropertyDescriptors(options)).some(
      (field) => !field.enumerable || !('value' in field),
    )
  )
    throw new TypeError('Target construction requires only its held guard and meter signature')
  return TargetConstruction.prepare(options, input)
}

/** The caller prepared this same input/options immediately before this acquisition, with
 * no intervening await. Only real Worker/FileResource acquisition begins here; unknown
 * synchronous failure still cannot prove that an actual resource was not acquired. */
export function openTargetConstruction(
  options: TargetConstructionOptions,
  construction: PreparedTargetReconstruction,
): FileResource<ConstructedTarget> {
  return TargetConstruction.open(options, construction)
}
