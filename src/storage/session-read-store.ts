import { SessionProductReader } from './session-product-reader.js'
import type { SessionReadStoreOptions } from './core/store-types.js'

/** An existing-target SQL reader only. Ready verifies the current SQL target, never DSH
 * alignment or runtime publication. It exposes neither writers nor a commit callback. */
export class SessionReadStore extends SessionProductReader {
  /** Pure input/capability checks precede the actual worker. No guard/file is created here;
   * the external offline owner must already hold its existing-only kernel guard. */
  static open(options: SessionReadStoreOptions): SessionReadStore {
    if (
      options === null ||
      typeof options !== 'object' ||
      Object.keys(options).length !== 2 ||
      !Object.hasOwn(options, 'guard') ||
      !Object.hasOwn(options, 'meterSignature')
    )
      throw new TypeError('Read store requires only its held guard and meter signature')
    return new SessionReadStore(SessionReadStore.checkedOptions(options))
  }
  private constructor(options: SessionReadStoreOptions) {
    super(options, { role: 'read-only' })
  }
}
