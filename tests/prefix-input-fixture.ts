import {
  reconstructPrefixSurface,
  restorePrefixRequestControls,
  type CallInputMaterial,
} from '../src/call/call-input-reconstruction.js'
import {
  projectShutterContext,
  readShutterProjectionSource,
} from '../src/source/shutter-context-projection.js'
import type { RawCut } from '../src/storage/primitives.js'

/** Fixture for the input before per-call overrides. Use the production readers for
 * the raw cut and logged controls without creating a synthetic historical call. */
export function prefixInput(source: CallInputMaterial, rawEnd: RawCut) {
  const surface = reconstructPrefixSurface(source, rawEnd)
  const projection = projectShutterContext(surface, source.capture.firstManagedRawBoundary, (seq) =>
    readShutterProjectionSource(source.rawPrefix[seq]!),
  )
  return {
    messages: projection.nodes.map((node) => node.message),
    controls: restorePrefixRequestControls(source, rawEnd, null),
  }
}
