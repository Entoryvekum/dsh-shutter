import { copyFile } from 'node:fs/promises'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import {
  materializeStorageRoot,
  readStorageRoot,
  sessionPaths,
} from '../../src/storage/core/paths.js'
import {
  maintenancePublicFixture as fixture,
  maintenanceReadDatabase,
} from '../maintenance-public-fixture.js'
import { lifecyclePrefix, writeSurvivingHistory } from '../lifecycle-fixture.js'
import { defineContentToolFixture } from '../tool-fixture.js'

type Host = Awaited<ReturnType<typeof fixture>>
const name = 'pending_tool'
const sessionId = 'pending-tool-settlement'

async function* step(first: boolean, timeout: boolean): AsyncGenerator<StreamChunk> {
  if (!first && timeout) {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'No body' } } }
    return
  }
  yield {
    type: 'block-end',
    index: 0,
    block: first
      ? { type: 'tool-call', id: ToolCallId('report'), name, arguments: '{}' }
      : { type: 'text', text: 'read the original result' },
  }
  yield {
    type: 'usage',
    usage: {
      inputTokens: first ? 37 : 131,
      outputTokens: first ? 5 : 11,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  }
  yield { type: 'finish', reason: { kind: first ? 'tool-calls' : 'stop' } }
}

function entries(db: DatabaseSync) {
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  return {
    pending: db
      .prepare('SELECT calculator,callStartActivityId FROM pending_call_calculations')
      .all(),
    calls: db
      .prepare(
        'SELECT startActivityId,endActivityId FROM foreground_requests ORDER BY startActivityId',
      )
      .all(),
    local: db
      .prepare(
        `SELECT dependsOnActivityId, inputTokens, reasoningTokens, visibleOutputTokens, cacheRead, cacheWrite, priceActivityId, tierOrdinal
      FROM local_measurements WHERE kind='call' ORDER BY dependsOnActivityId`,
      )
      .all(),
  }
}

async function bills(f: Host) {
  const db = await maintenanceReadDatabase(f)
  try {
    return entries(db)
  } finally {
    db.close()
  }
}

// The real SQL worker still receives the command once. Snapshot the database
// immediately before the second output is accepted, without editing any rows.
async function capture(f: Host, path: string, timeout: boolean) {
  const unregister = f.ctx.tools.register(
    defineContentToolFixture({
      name,
      description: 'Read one report',
      parameters: {},
      async execute() {
        return [{ type: 'text', text: 'ORIGINAL TOOL RESULT' }]
      },
    }),
  )
  let replies = 0,
    calculations = 0
  f.setHook(async () => step(++replies === 1, timeout))
  const stop = f.sql.watch({
    async beforeSend(command) {
      if (command.kind !== 'accept-local-call-entry' || ++calculations !== 2) return
      const db = await maintenanceReadDatabase(f)
      try {
        await backup(db, path)
      } finally {
        db.close()
      }
    },
  })
  try {
    await f.generate('read one report')
    const view = await f.settleForeground(f.agent)
    expect(f.trace).toEqual(['foreground', 'foreground'])
    expect(view.provider.purposes.foreground.knownSubtotal).toBe(37 + 2 * 5 + (timeout ? 0 : 131 + 2 * 11))
    expect(calculations).toBe(2)
    const complete = await bills(f)
    expect(complete.local).toHaveLength(2)
    if (timeout) {
      expect(complete.local[1]).toMatchObject({ reasoningTokens: 0n, visibleOutputTokens: 0n })
      expect(view.local.purposes.foreground.status).toBe('known')
      expect(view.provider.purposes.foreground.status).toBe('unknown')
    }
    expect(complete.pending).toEqual([])
    const saved = new DatabaseSync(path, { readOnly: true, readBigInts: true })
    try {
      expect(entries(saved)).toEqual({
        calls: complete.calls,
        local: complete.local.slice(0, 1),
        pending: [{ calculator: 'local', callStartActivityId: complete.calls[1]!.startActivityId }],
      })
    } finally {
      saved.close()
    }
    return { view, complete }
  } finally {
    stop()
    unregister()
  }
}

it.each([
  { changed: false, timeout: false },
  { changed: true, timeout: false },
  { changed: false, timeout: true },
])(
  'restores the outstanding second step of a tool turn only with its original input (changed result = $changed, timeout = $timeout)',
  async ({ changed, timeout }) => {
    const f = await fixture({ sessionId })
    let reopened: Host | undefined
    try {
      const root = join(f.root, 'snapshot')
      const dbRoot = await materializeStorageRoot(join(root, 'storage'))
      const { view, complete } = await capture(f, sessionPaths(dbRoot, sessionId).databasePath, timeout)
      const events = await lifecyclePrefix(f, f.agent)
      expect(events.filter((e) => e.type === 'tool/result')).toHaveLength(1)
      const surviving = changed
        ? events.map((e) =>
            e.type === 'tool/result'
              ? {
                  ...e,
                  data: {
                    ...e.data,
                    message: {
                      ...e.data.message,
                      content: [{ type: 'text' as const, text: 'DIFFERENT TOOL RESULT' }],
                    },
                  },
                }
              : e,
          )
        : events
      await writeSurvivingHistory(join(root, 'sessions'), f.agent.session.header, surviving)
      await f.dispose()
      // Preserve the real target's guard file, after its owner has released it.
      const original = await readStorageRoot(f.config.storageRoot)
      if (!original) throw new Error('Original managed root is missing')
      await copyFile(
        sessionPaths(original, sessionId).guardPath,
        sessionPaths(dbRoot, sessionId).guardPath,
      )
      reopened = await fixture({ root, sessionId, resume: true })
      const restored = await reopened.overview()
      expect(reopened.trace).toEqual([])
      const current = await bills(reopened)
      expect(current.pending).toEqual([])
      if (changed) {
        expect(current.calls).toEqual(complete.calls.slice(0, 1))
        expect(current.local).toEqual(complete.local.slice(0, 1))
        expect(restored.provider.purposes.foreground.knownSubtotal).toBe(37 + 2 * 5)
        expect(restored.counts).toContainEqual(
          expect.objectContaining({
            purpose: 'foreground',
            unassociatedSettlements: 1,
            localIncompleteCalls: 1,
            providerIncompleteCalls: 1,
          }),
        )
      } else {
        expect(current).toEqual(complete)
        // Recovery appends a new calculation activity for the same source call.
        const db = await maintenanceReadDatabase(reopened)
        try {
          const last = db
            .prepare(
              "SELECT activityId FROM local_measurements WHERE kind='call' ORDER BY activityId DESC LIMIT 1",
            )
            .get()!
          expect(view.local.groups).toHaveLength(1)
          expect(restored.local).toEqual({
            ...view.local,
            groups: [{ ...view.local.groups[0], entryActivityId: Number(last.activityId) }],
          })
        } finally {
          db.close()
        }
        expect(restored.provider).toEqual(view.provider)
      }
      await reopened.generate('continue from the available result')
      await reopened.settleForeground(reopened.agent)
      expect(reopened.trace).toEqual(['foreground'])
      const body = JSON.stringify(reopened.adapter.requests[0]!.messages)
      expect(body.includes('ORIGINAL TOOL RESULT')).toBe(!changed)
      expect(body.includes('DIFFERENT TOOL RESULT')).toBe(changed)
      const continued = await bills(reopened)
      expect(continued.pending).toEqual([])
      expect(continued.local).toHaveLength(current.local.length + 1)
      expect(continued.local.slice(0, -1)).toEqual(current.local)
    } finally {
      try {
        await reopened?.dispose()
      } finally {
        await f.dispose()
      }
    }
  },
)
