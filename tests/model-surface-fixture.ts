import type { Session } from '@deepseek-ai/dsh-session'
import type { ModelSurface } from '../src/source/model-context.js'

/** Explicit source fixture for range/Native tests. This owns one test-only history snapshot;
 * it does not model production hot capture or authorize a deprecated read in src/dist.
 * Public deriveEventMessage uses the real Session's current logged projections. Hot capture
 * is separately exercised through captureModelContext/capturePublic and history-read guards. */
export function modelSurfaceFixture(session: Session): ModelSurface {
  const events = session.snapshotEvents()
  return Object.freeze({
    rawEnd: session.seq,
    nodes: Object.freeze(
      session.surface.nodes.map((seq) =>
        Object.freeze({ seq, message: session.deriveEventMessage(events[seq]!) }),
      ),
    ),
  })
}
