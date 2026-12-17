import { defineConfig } from 'vitest/config'

// Include session scenarios by convention. Non-session suites below also exercise
// the real Loader, application gateway, or the live storage owner.
const flows = [
  'tests/flows/**/*.spec.ts',
  'tests/*-session.spec.ts',
  'tests/admission-live-updates.spec.ts',
  'tests/dsh-configured-lifecycle.spec.ts',
  'tests/hot-attachment.spec.ts',
  'tests/maintenance-deferred-resume.spec.ts',
  'tests/maintenance-resume.spec.ts',
  'tests/maintenance-resume-fork.spec.ts',
  'tests/maintenance-resume-ownership.spec.ts',
  'tests/retrieval-lifecycle.spec.ts',
  'tests/session-setup.spec.ts',
  'tests/session-target-factory.spec.ts',
  'tests/storage/owner-integration.spec.ts',
  'tests/ui-runtime-read.spec.ts',
  'tests/ui-websocket.spec.ts',
]

export default defineConfig(({ mode }) => ({
  test: {
    globalSetup: ['./tests/regression-workspace.ts'],
    include: mode === 'flows' ? flows : ['tests/**/*.spec.ts'],
    // Resource budget: each test worker can also own Native processes and SQLite workers.
    maxWorkers: 4,
    testTimeout: 40_000,
    hookTimeout: 40_000,
  },
}))
