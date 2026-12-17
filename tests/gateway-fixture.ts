import type { Context } from '@deepseek-ai/cordis'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'

/** In-process owner peer used by direct Gateway tests. */
export function ownerPeer(ctx: Context): PeerScope {
  return {
    id: 'test-owner-peer' as PeerScope['id'],
    ctx,
    principal: { kind: 'owner' },
    signal: new AbortController().signal,
    interactions: 'answer',
    async dispose() {},
  }
}
