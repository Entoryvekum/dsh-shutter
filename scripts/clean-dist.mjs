import { rm } from 'node:fs/promises'

// Generated artifacts only: absence is idempotent, and no session/business state is touched.
await rm(new URL('../dist/', import.meta.url), { recursive: true, force: true })
