import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { previousSchema } from '../fixtures/previous-schema.ts'
import {
  button,
  fixture,
  force,
  panel,
  send,
  statistics,
  text,
  until,
  visible,
} from './fixture.mjs'

const fork = 'Shutter · 在新对话中分支'
const archive = { text: ' Browser archive words 01 ', repeat: 1500, chunkChars: 65536, delayMs: 0 }
const messages = (entry) => JSON.stringify(entry.request.messages)
const activity = (page, stage) => page.locator('[data-shutter-stage="' + stage + '"]')
// The page may render the answer before the session/event queue commits
// turn/end. Observe the actual persisted boundary before comparing histories.
async function settledTurns(f, id, expected) {
  await until('turn/end accepted by Shutter', () => {
    const turns = f.rows(id, "SELECT seq FROM raw_events WHERE eventType='turn/end'")
    assert.ok(turns.length <= expected, 'Unexpected additional turn')
    return turns.length === expected
  })
}

async function assertChatOrder(before, row, after) {
  const ordered = await row.evaluate((node, [previous, next]) =>
    Boolean(previous.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) &&
    Boolean(node.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING),
  [await before.elementHandle(), await after.elementHandle()])
  assert.ok(ordered, `${row} must appear between ${before} and ${after}`)
}
async function assertStats(page, expected) {
  for (const [metric, value] of Object.entries(expected)) {
    await visible(
      panel(page)
        .locator('[data-shutter-stat="' + metric + '"]')
        .filter({ hasText: new RegExp('^' + value + '$') }),
    )
  }
}
const modal = (page) => page.locator('.shutter-status-modal-content')

test('Previous schema keeps the sidebar row and continues through DSH without Shutter', async (t) => {
  const f = await fixture(t)
  await f.configure({ title: { text: 'Previous version' }, foreground: archive })
  await send(f.page, 'Managed before upgrade')
  await visible(button(f.page, fork))
  await force(f.page)
  await f.configure({ foreground: { text: 'Prepared.' } })
  await send(f.page, 'Prepare memory')
  await visible(text(f.page, 'Prepared.'))
  await visible(activity(f.page, 'summary').getByText('异步摘要已完成'))
  await force(f.page)
  await f.configure({ foreground: { text: 'Compressed.' } })
  await send(f.page, 'Compress memory')
  await visible(text(f.page, 'Compressed.'))
  await visible(activity(f.page, 'compression').getByText('上下文已压缩'))
  const [initial] = await f.requests()
  const id = initial.sessionId
  await settledTurns(f, id, 3)
  assert.equal(f.rows(id, 'SELECT * FROM replacement_receipts').length, 1)
  assert.match(JSON.stringify(initial.request.tools), /fetch_block/)
  let file, before
  const page = await f.restart(async database => {
    file = database(id)
    const db = new DatabaseSync(file)
    try { previousSchema(db, '0.1.1') } finally { db.close() }
    before = await readFile(file)
  })
  const row = page.getByRole('treeitem', { name: /Previous version/ })
  await row.click()
  await visible(text(page, 'Compressed.'))
  await statistics(page, '数据库版本不匹配，Shutter已禁用')
  await visible(row)
  for (const name of [fork, '手动压缩', '详细状态']) assert.equal(await button(page, name).count(), 0)
  await page.keyboard.press('Escape')
  await f.configure({ foreground: { text: 'Ordinary reply.' } })
  await send(page, 'Continue after upgrade')
  await visible(text(page, 'Ordinary reply.'))
  const continued = (await f.requests()).at(-1)
  assert.equal(continued.sessionId, id)
  assert.match(messages(continued), /Prepared browser summary/)
  assert.doesNotMatch(messages(continued), /Browser archive words/)
  assert.match(messages(continued), /shutter_block_start:/)
  assert.doesNotMatch(JSON.stringify(continued.request.tools ?? []), /fetch_block|search_block/)
  await visible(row)
  await checkNeighbor({ ...f, page }, id)
  await row.click()
  await visible(text(page, 'Ordinary reply.'))
  await statistics(page, '数据库版本不匹配，Shutter已禁用')
  assert.deepEqual(await readFile(file), before)
})

test('First-input choice survives switching and reopening managed and ordinary histories', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await button(page, 'dsh-shutter：开启').click()
  assert.equal(await button(page, 'dsh-shutter：关闭').getAttribute('aria-pressed'), 'false')
  assert.deepEqual(await f.databases(), [])
  await f.configure({ title: { text: 'Saved ordinary session' } })
  await send(page, 'Ordinary history')
  await visible(page.getByRole('treeitem', { name: /Saved ordinary session/ }))
  await visible(text(page, 'Browser test reply.'))
  assert.equal(
    await page.locator('[data-context-source]').filter({ hasText: 'shutter-block-' }).count(),
    0,
  )
  await statistics(page, '不可用')
  assert.equal(await button(page, fork).count(), 0)
  await visible(indicator(page, 'gray', 'dot'))
  assert.equal(await button(page, '详细状态').count(), 0)
  await page.keyboard.press('Escape')
  // DSH renders both an icon action and a sidebar text action with this name.
  await button(page, '新建会话').filter({ hasText: '新会话' }).click()
  await visible(button(page, '选择工作区').filter({ hasText: 'project' }))
  await button(page, 'dsh-shutter：开启').click()
  await button(page, 'dsh-shutter：关闭').click()
  assert.equal(await button(page, 'dsh-shutter：开启').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(await f.databases(), [])
  await f.configure({
    foreground: { text: 'Managed reply.' },
    title: { text: 'Saved managed session' },
  })
  await send(page, 'Managed history')
  await visible(text(page, 'Managed reply.'))
  await visible(page.getByRole('treeitem', { name: /Saved managed session/ }))
  await statistics(page)
  await visible(button(page, fork))
  const viewport = page.viewportSize()
  for (const size of [{ width: 960, height: 590 }, viewport]) {
    await page.setViewportSize(size)
    await until('statistics remain on screen after resize', async () => {
      const box = await panel(page).boundingBox()
      return (
        box &&
        box.width > 0 &&
        box.height > 0 &&
        box.x >= 0 &&
        box.y >= 0 &&
        box.x + box.width <= size.width &&
        box.y + box.height <= size.height
      )
    })
  }
  const [ordinary, managed] = await f.requests()
  const titles = (await f.events()).filter((e) => e.kind === 'title' && e.event === 'started')
  assert.deepEqual(
    titles.map((e) => e.sessionId),
    [ordinary.sessionId, managed.sessionId],
  )
  assert.match(messages(titles[0]), /Ordinary history/)
  assert.match(messages(titles[1]), /Managed history/)
  assert.doesNotMatch(messages(titles[1]), /shutter_block_start:/)
  assert.equal(f.rows(managed.sessionId, 'SELECT * FROM foreground_requests').length, 1)
  assert.doesNotMatch(messages(ordinary), /shutter_block_start:/)
  assert.match(messages(managed), /shutter_block_start:/)
  assert.deepEqual(await f.databases(), [managed.sessionId])
  await button(page, '详细状态').click()
  await visible(text(modal(page), '原文长度'))
  await page.keyboard.press('Escape')
  const reopened = await f.restart()
  await reopened.getByRole('treeitem', { name: /Saved ordinary session/ }).click()
  await statistics(reopened, '不可用')
  assert.equal(await button(reopened, fork).count(), 0)
  await reopened.keyboard.press('Escape')
  await reopened.getByRole('treeitem', { name: /Saved managed session/ }).click()
  await statistics(reopened)
  await visible(button(reopened, fork))
  await button(reopened, '详细状态').click()
  await visible(text(modal(reopened), '原文长度'))
  await reopened.keyboard.press('Escape')
  await f.configure({ foreground: { text: 'After reopening.' } })
  await send(reopened, 'Continue here')
  await visible(text(reopened, 'After reopening.'))
  // Both the preserved response and this new response expose their own action.
  await visible(button(reopened, fork).nth(1))
  assert.equal(await button(reopened, fork).count(), 2)
  await statistics(reopened)
  await visible(indicator(reopened, 'green', 'dot'))
  const resumed = (await f.requests()).at(-1)
  assert.equal(resumed.sessionId, managed.sessionId)
  assert.match(messages(resumed), /Managed reply/)
  assert.doesNotMatch(messages(resumed), /Ordinary history/)
})

test('DSH shows block boundaries as context during streaming and folds them after completion', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await f.configure({ foreground: { ...archive, repeat: 1800 } })
  await send(page, 'Fill the first block')
  await visible(text(page, '1 轮 1 步'))
  await visible(button(page, '发送消息'))
  await f.configure({ foreground: { text: 'Second block.', pause: 'boundary' } })
  await send(page, 'Continue in the next block')
  const { sessionId } = await f.paused('boundary')
  const start = button(page, '上下文注入 shutter-block-start')
  const end = button(page, '上下文注入 shutter-block-end')
  await visible(end)
  await visible(start)
  const blocks = f.rows(sessionId, 'SELECT number,hash FROM blocks ORDER BY number')
  assert.deepEqual(
    blocks.map((block) => block.number),
    [1, 2],
  )
  const request = messages((await f.requests()).at(-1))
  const marker = (label, block) =>
    `<shutter_block_${label}:${block.number}|${block.hash.slice(0, 8)}|raw>`
  assert.ok(request.includes(marker('end', blocks[0])))
  assert.ok(request.includes(marker('start', blocks[1])))
  await f.release('boundary')
  await visible(text(page, 'Second block.'))
  await visible(button(page, '发送消息'))
  await end.waitFor({ state: 'hidden' })
  await start.waitFor({ state: 'hidden' })
  // The first turn has a separate, still folded start for block 1.
  const completed = page.getByRole('button', { name: /^已完成/ })
  assert.equal(await completed.count(), 2)
  await completed.nth(1).click()
  await button(page, '已注入上下文').click()
  for (const [row, label, block] of [
    [end, 'end', blocks[0]],
    [start, 'start', blocks[1]],
  ]) {
    await row.click()
    const body = page.locator('[data-context-injection-body]').filter({ hasText: block.hash })
    await visible(text(body, marker(label, block)))
  }
  assert.equal((await f.requests()).length, 2)
})

test('Shutter Fork uses the clicked response, attaches to the workspace and isolates the child', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await send(page, 'Fork source')
  const first = text(page, 'Browser test reply.')
  await visible(first)
  await f.configure({ foreground: { text: 'Only in the parent.' } })
  await send(page, 'Original tail')
  await visible(text(page, 'Only in the parent.'))
  const parent = (await f.requests())[0].sessionId
  const raw = 'SELECT seq,eventHash FROM raw_events ORDER BY seq'
  // Observe the terminal UI before opening a separate read-only connection.
  await visible(button(page, '发送消息'))
  await statistics(page)
  await page.keyboard.press('Escape')
  await settledTurns(f, parent, 2)
  const before = f.rows(parent, raw)
  const replies = f.rows(
    parent,
    "SELECT seq FROM raw_events WHERE eventType='assistant/message' ORDER BY seq",
  )
  assert.equal(replies.length, 2)
  await first.hover()
  const actions = page.getByRole('button', { name: fork, exact: true })
  assert.equal(await actions.count(), 2)
  const [request] = await Promise.all([
    page.waitForRequest((req) => new URL(req.url()).pathname.endsWith('/forkSession')),
    actions.first().click(),
  ])
  assert.deepEqual(request.postDataJSON().payload.args, {
    sessionId: parent,
    messageSeq: replies[0].seq,
  })
  const child = await until('workspace contains a new session', async () =>
    (await f.workspace()).sessionIds.find((id) => id !== parent),
  )
  await text(page, 'Only in the parent.').waitFor({ state: 'hidden' })
  await visible(first)
  await f.configure({ foreground: { text: 'Only in the child.' } })
  await send(page, 'Independent tail')
  await visible(text(page, 'Only in the child.'))
  const last = (await f.requests()).at(-1)
  assert.equal(last.sessionId, child)
  assert.match(messages(last), /Browser test reply/)
  assert.doesNotMatch(messages(last), /Original tail|Only in the parent/)
  assert.deepEqual(f.rows(parent, raw), before)
  assert.deepEqual((await f.databases()).sort(), [parent, child].sort())
  assert.ok(f.rows(child, raw).length > 0)
})

test('Native pressure only compresses ordinary chats on the same Web preset and route', async (t) => {
  // DSH 0.4 caps pressure at the window less headroom, independent of output reservation.
  const f = await fixture(t, { contextWindow: 1_000_000, pressureTokens: 20000 })
  const { page } = f
  for (const managed of [true, false]) {
    if (!managed) {
      await button(page, '新建会话').filter({ hasText: '新会话' }).click()
      await button(page, 'dsh-shutter：开启').click()
      await visible(button(page, 'dsh-shutter：关闭'))
    }
    const start = managed ? 0 : (await f.requests()).length
    for (const [i, repetitions] of [1000, 12000, 1].entries()) {
      await f.configure({
        foreground: {
          text: ['Anchor content ', 'Recent evidence ', 'Pressure probe.'][i],
          repeat: repetitions,
          chunkChars: 500000,
          delayMs: 0,
        },
      })
      await send(page, 'Pressure step ' + i)
      await visible(text(page, i + 1 + ' 轮 ' + (i + 1) + ' 步'))
      await visible(button(page, '发送消息'))
    }
    await visible(text(page, 'Pressure probe.'))
    const trace = (await f.requests()).slice(start)
    const foreground = trace.filter((e) => e.kind === 'foreground')
    const native = trace.filter((e) => e.kind === 'native')
    assert.equal(foreground.length, 3)
    assert.equal(trace.length, foreground.length + native.length)
    const input = messages(foreground.at(-1))
    if (managed) {
      assert.equal(native.length, 0)
      assert.ok(input.includes('Anchor content'))
      assert.ok(input.includes('Recent evidence'))
      assert.ok(input.includes('shutter-block-end'))
    } else {
      assert.ok(native.some((call) => messages(call).includes('Anchor content')))
      assert.ok(input.includes('Native summary of the ordinary conversation'))
      assert.ok(!/Anchor content|shutter-block-start/.test(input))
    }
  }
})

test('A model below the context-window requirement falls back visibly and keeps native compression', async (t) => {
  const f = await fixture(t, { contextWindow: 151072, pressureTokens: 20000 })
  const { page } = f
  for (const [i, repeat] of [1000, 12000, 1].entries()) {
    await f.configure({ foreground: { text: ['Anchor content ', 'Recent evidence ', 'Pressure probe.'][i], repeat, chunkChars: 500000, delayMs: 0 } })
    await send(page, 'Window fallback step ' + i)
    await visible(text(page, i + 1 + ' 轮 ' + (i + 1) + ' 步'))
    await visible(button(page, '发送消息'))
    if (i === 0) await visible(page.getByText(/模型上下文窗口为 151,072 token.*至少 1,000,000 token.*此对话将不受管理/))
  }
  const trace = await f.requests()
  const foreground = trace.filter(entry => entry.kind === 'foreground')
  assert.equal(foreground.length, 3)
  assert.ok(trace.some(entry => entry.kind === 'native'))
  assert.match(messages(foreground.at(-1)), /Native summary of the ordinary conversation/)
  assert.doesNotMatch(messages(foreground.at(-1)), /shutter-block-start|Anchor content/)
  assert.deepEqual(await f.databases(), [])
})

test('Ordinary /compact still replaces history immediately with the official summary', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await button(page, 'dsh-shutter：开启').click()
  await send(page, 'Ordinary evidence '.repeat(600))
  await visible(text(page, 'Browser test reply.'))
  await send(page, '/compact')
  await visible(page.getByRole('button', { name: /compact 已压缩 \d+ 条历史记录/ }))
  await f.configure({ foreground: { text: 'Continuing an ordinary chat.' } })
  await send(page, 'Check the checkpoint')
  await visible(text(page, 'Continuing an ordinary chat.'))
  const trace = await f.requests()
  assert.deepEqual(
    trace.map((e) => e.kind),
    ['foreground', 'native', 'foreground'],
  )
  assert.match(messages(trace[1]), /Ordinary evidence/)
  assert.match(messages(trace[2]), /Native summary of the ordinary conversation/)
  // 0.4 explicitly quotes recent dialogue inside the checkpoint. The old
  // turn must no longer be sent as an independent user message.
  const next = trace[2].request.messages
  const checkpoint = next.find((m) => JSON.stringify(m).includes('<compacted-summary>'))
  assert.match(JSON.stringify(checkpoint), /<recent-messages>.*Ordinary evidence/)
  assert.doesNotMatch(JSON.stringify(next.filter((m) => m !== checkpoint)), /Ordinary evidence/)
  assert.doesNotMatch(messages(trace[2]), /shutter_block_start/)
  assert.deepEqual(await f.databases(), [])
})

test('Managed /compact defers preparation until the next request and preserves button compression and retrieval', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await f.configure({ foreground: archive })
  await send(page, 'Archive source')
  await visible(button(page, fork))
  await send(page, '/compact')
  await visible(text(page, '已登记 Shutter 手动压缩，将在下次模型请求时处理。'))
  assert.equal((await f.requests()).length, 1)
  await f.configure({ foreground: { text: 'After preparation.' } })
  await send(page, 'Prepare memory')
  await visible(text(page, 'After preparation.'))
  const summary = activity(page, 'summary')
  await visible(summary.getByText('异步摘要已完成'))
  await force(page)
  await f.configure({ decision: { pause: 'choose' }, foreground: { text: 'After compression.' } })
  await send(page, 'Compress memory')
  await f.paused('choose')
  const deciding = activity(page, 'decision')
  await visible(deciding.getByText('正在决策'))
  assert.equal(await activity(page, 'compression').count(), 0)
  await deciding.locator('.shutter-button').click()
  await visible(deciding.locator('.shutter-body'))
  await f.release('choose')
  await visible(text(page, 'After compression.'))
  await visible(activity(page, 'compression').getByText('上下文已压缩'))
  const trace = await f.requests()
  assert.deepEqual(
    trace.map((e) => e.kind),
    ['foreground', 'preparation', 'foreground', 'decision', 'foreground'],
  )
  const id = trace[0].sessionId
  assert.match(messages(trace.at(-1)), /Prepared browser summary/)
  assert.doesNotMatch(messages(trace.at(-1)), /Browser archive words/)
  assert.deepEqual(f.rows(id, 'SELECT blockNumber FROM replacement_receipts'), [{ blockNumber: 1 }])
  assert.equal(f.rows(id, 'SELECT * FROM compression_completions').length, 1)
  const [receipt] = f.rows(id, 'SELECT seq FROM compression_completions JOIN raw_events USING(activityId)')
  const compressed = activity(page, 'compression')
  assert.equal(await compressed.locator('..').getAttribute('data-shutter-seq'), String(receipt.seq))
  assert.equal(await deciding.count(), 0)
  await visible(compressed.locator('.shutter-body').getByText(/已接受决定 d/))
  await compressed.locator('.shutter-button').click()
  await assertChatOrder(text(page, 'Prepare memory'), summary, text(page, 'After preparation.'))
  await assertChatOrder(text(page, 'Compress memory'), compressed, text(page, 'After compression.'))
  await summary.locator('button.shutter-button').click()
  const body = summary.locator('.shutter-body')
  await visible(body.getByText(/Prepared browser summary/).first())
  const original = await body.elementHandle()
  await f.configure({
    foreground: {
      text: 'Reading the archive.',
      chunkChars: 7,
      pause: 'stream',
      tool: { key: 'raw', name: 'fetch_block', arguments: { number: 1, detail: 'raw' } },
    },
  })
  await send(page, 'Retrieve the original')
  await f.paused('stream')
  await statistics(page)
  await button(page, '详细状态').click()
  await visible(text(modal(page), '原文长度'))
  const dialog = await modal(page).elementHandle()
  await f.release('stream')
  await until(
    'tool result returned to the real model',
    async () => (await f.requests()).length === 7,
  )
  const followup = (await f.requests()).at(-1)
  const tool = followup.request.messages.findLast((m) => m.role === 'tool')
  const fetched = JSON.parse(
    tool.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join(''),
  )
  assert.equal(fetched.source.sessionId, id)
  assert.equal(fetched.source.number, 1)
  assert.equal(
    fetched.messages.find((m) => m.role === 'assistant').content[0].text,
    archive.text.repeat(archive.repeat),
  )
  await visible(page.getByText('Reading the archive.', { exact: true }).nth(1))
  await visible(text(page, '4 轮 5 步'))
  assert.ok(await dialog.isVisible())
  assert.ok(await original.isVisible())
  assert.equal(await summary.locator('.shutter-button').getAttribute('aria-expanded'), 'true')
  await page.keyboard.press('Escape')
  await visible(button(page, '发送消息'))
  assert.equal(await activity(page, 'decision').count(), 0)
  await visible(activity(page, 'compression').getByText('上下文已压缩'))
  await statistics(page)
  await settledTurns(f, id, 4)
})

const indicator = (page, color, kind) =>
  panel(page).locator('.shutter-indicator[data-color="' + color + '"][data-kind="' + kind + '"]')

test('The approval refers to a real task, retries it, then silence defers recovery to a new request', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await f.configure({ foreground: archive })
  await send(page, 'Failure source')
  await visible(button(page, fork))
  await force(page)
  await f.configure({ preparation: { text: '{}' } })
  await send(page, 'Start preparation')
  const approval = page.getByRole('alertdialog', { name: 'dsh-shutter 维护失败' })
  await visible(text(approval, '摘要撰写失败'))
  await visible(approval.getByText(/8 轮上限/))
  assert.equal((await f.requests()).filter((e) => e.kind === 'preparation').length, 8)
  const id = (await f.requests())[0].sessionId
  const batches = () =>
    f.rows(
      id,
      'SELECT startActivityId,endActivityId,instructionPayloadId,sourceEndActivityId FROM summary_batches ORDER BY startActivityId',
    )
  const task = batches()[0].startActivityId
  await visible(text(approval, '任务 #' + task))
  await f.configure({ preparation: { fail: 'Second summary interruption' } })
  await button(approval, '重试').click()
  await visible(approval.getByText(/Second summary interruption/))
  const [original, retry] = batches()
  assert.notEqual(retry.startActivityId, task)
  assert.equal(original.sourceEndActivityId, retry.sourceEndActivityId)
  assert.equal(original.instructionPayloadId, retry.instructionPayloadId)
  await visible(text(approval, '任务 #' + retry.startActivityId))
  await button(approval, '静默dsh-shutter').click()
  await visible(text(page, 'Browser test reply.'))
  await statistics(page, '静默')
  await visible(indicator(page, 'yellow', 'dot'))
  await page.keyboard.press('Escape')
  await send(page, '/compact')
  await visible(text(page, '静默期间不能登记手动压缩'))
  await f.configure({ foreground: { text: 'Still chatting.' } })
  await send(page, 'Keep chatting in silence')
  await visible(text(page, 'Still chatting.'))
  await statistics(page, '静默')
  await button(page, '静默，点击重试dsh-shutter').click()
  await visible(text(panel(page), '正在重试'))
  await visible(indicator(page, 'yellow', 'spinner'))
  assert.equal(await panel(page).locator('.shutter-footer-retry').count(), 0)
  assert.deepEqual(
    (await f.requests()).map((e) => e.kind),
    ['foreground', ...Array(9).fill('preparation'), 'foreground', 'foreground'],
  )
  await page.keyboard.press('Escape')
  await f.configure({ foreground: { text: 'Recovered reply.' } })
  await send(page, 'Resume maintenance')
  await visible(text(page, 'Recovered reply.'))
  await statistics(page)
  await visible(indicator(page, 'green', 'dot'))
  assert.equal(await approval.count(), 0)
  assert.equal(batches().filter((row) => row.endActivityId !== null).length, 1)
  assert.ok(f.rows(id, 'SELECT summaryActivityId FROM blocks WHERE number=1')[0].summaryActivityId)
})

test('Automatic preparation stays active across a user stop, and later requests reuse its result', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await f.configure({ foreground: { ...archive, repeat: 12000 } })
  await send(page, 'Large source')
  await visible(button(page, fork))
  await f.configure({
    foreground: { text: 'While preparing.', pause: 'answer' },
    preparation: { pause: 'background' },
  })
  await send(page, 'Next block')
  const { sessionId: id } = await f.paused('answer')
  await f.paused('background')
  await statistics(page)
  await visible(indicator(page, 'green', 'spinner'))
  await assertStats(page, { total: 1, processed: 0, compressions: 0 })
  await page.keyboard.press('Escape')
  await button(page, '停止生成').click()
  await until('model cancellation', async () =>
    (await f.events()).some((e) => e.kind === 'foreground' && e.event === 'aborted'),
  )
  await f.release('background')
  await visible(activity(page, 'summary').getByText('异步摘要已完成'))
  assert.equal(await page.locator('.shutter-error-root').count(), 0)
  await f.configure({ foreground: { text: 'New turn.' } })
  await send(page, 'Continue after stop')
  await visible(text(page, 'New turn.'))
  await f.configure({ foreground: { text: 'Later reply.' } })
  await send(page, 'Continue after growth')
  await visible(text(page, 'Later reply.'))
  await visible(activity(page, 'compression').getByText('上下文已压缩').first())
  assert.equal(f.rows(id, 'SELECT * FROM summary_batches').length, 1)
  assert.equal(f.rows(id, 'SELECT * FROM compression_completions').length, 1)
  assert.match(messages((await f.requests()).at(-1)), /Prepared browser summary/)
  await statistics(page)
  await assertStats(page, {
    total: 1,
    processed: 1,
    reduced: 1,
    minimal: 0,
    distilled: 0,
    hidden: 0,
    compressions: 1,
  })
  await visible(text(panel(page), 'reduced'))
  await visible(text(panel(page), 'minimal'))
  await button(page, '详细状态').click()
  const content = modal(page)
  await visible(text(content, '原文长度'))
  await visible(text(content, 'reduced 长度'))
  await visible(text(content, 'minimal 长度'))
  const [sample] = f.rows(
    id,
    `SELECT m.*, c.basisActivityId FROM block_measurements m
    JOIN local_measurements c ON c.activityId=m.contextMeasurementActivityId
    WHERE m.blockNumber=1 AND m.reducedContextTokens IS NOT NULL
    ORDER BY m.activityId DESC LIMIT 1`,
  )
  assert.ok(sample.rawContextTokens > 64000)
  const row = content.locator('table').filter({ hasText: '原文长度' }).locator('tbody tr').first()
  const cells = await row.locator('td').allTextContents()
  assert.deepEqual(cells.slice(0, 3), ['1', '是', 'reduced'])
  const sizes = [
    sample.rawContextTokens,
    sample.reducedContextTokens,
    sample.minimalContextTokens,
  ].map((tokens) => String(tokens - sample.hiddenContextTokens))
  assert.deepEqual(cells.slice(4, 7), sizes)
  assert.equal(cells[7], '未提炼')
  assert.equal(cells[8], '无')
  assert.doesNotMatch(await content.innerText(), /SQL|rawEnd|basis|Hkv|Hu|provider|context A|测量记录/)
  await text(content, '数据来源').click()
  const sources = content.locator('details table tbody tr').first()
  const evidence = await sources.locator('td').allTextContents()
  const alignments = await content.locator('table th, table td').evaluateAll((nodes) =>
    nodes.map((node) => getComputedStyle(node).textAlign),
  )
  assert.deepEqual([...new Set(alignments)], ['left'])
  assert.deepEqual(evidence.slice(4), [sample.activityId, sample.contextMeasurementActivityId, sample.basisActivityId].map(String))
  const bill = content
    .locator('table')
    .filter({ hasText: '本地累计费用' })
    .locator('tbody tr')
    .first()
  const [local, provider] = await bill.locator('td').allTextContents()
  assert.ok(Number.parseFloat(local) > 0)
  assert.match(provider, /未知/)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.locator('.shutter-status-copy').click()
  await visible(text(page, '已复制'))
  const markdown = await page.evaluate(() => navigator.clipboard.readText())
  assert.ok(markdown.includes('### 数据来源'))
  assert.ok(markdown.includes('| ' + sizes.join(' | ') + ' |'))
  assert.ok(markdown.includes('| ' + local + ' | ' + provider + ' |'))
})

test('An accepted global watch can end while the gateway and the same chat remain live', async (t) => {
  const watches = []
  let connections = 0
  let hold = false
  const f = await fixture(t, {
    routeMux(socket) {
      connections++
      const peer = socket.connectToServer()
      socket.onMessage((data) => {
        const frame = JSON.parse(data)
        if (frame.type === 'open' && frame.endpoint === 'shutterUI/watch') {
          const { streamId } = frame
          watches.push({
            open: () => peer.send(data),
            end() {
              // Close just this subscription in both directions. The next snapshot must
              // come from the real host, with no socket loss or page navigation.
              peer.send(JSON.stringify({ type: 'cancel', streamId }))
              socket.send(JSON.stringify({ type: 'end', streamId }))
            },
          })
          if (hold) return
        }
        peer.send(data)
      })
    },
  })
  const { page } = f
  await send(page, 'Keep the gateway connected')
  await visible(text(page, 'Browser test reply.'))
  await statistics(page)
  await button(page, '详细状态').click()
  await visible(text(modal(page), '原文长度'))
  const initial = watches.length
  const sockets = connections
  hold = true
  watches.at(-1).end()
  await modal(page).waitFor({ state: 'detached' })
  await until('replacement global watch', () => watches.length > initial)
  if (!(await panel(page).isVisible())) await button(page, 'dsh-shutter 统计').click()
  await visible(text(panel(page), '正在重连'))
  assert.equal(await button(page, '详细状态').count(), 0)
  hold = false
  watches.at(-1).open()
  await visible(text(panel(page), '正常运行'))
  await page.keyboard.press('Escape')
  await f.configure({ foreground: { text: 'Fresh after watch end.' } })
  await send(page, 'Continue the same session')
  await visible(text(page, 'Fresh after watch end.'))
  await statistics(page)
  await button(page, '详细状态').click()
  const [first, second] = await f.requests()
  assert.equal(second.sessionId, first.sessionId)
  const count = f.rows(first.sessionId, 'SELECT COUNT(*) n FROM raw_events')[0].n
  await visible(modal(page).getByText(new RegExp('^已保存 ' + count + ' 条事件，原文累计长度')))
  assert.equal(watches.length, initial + 1)
  assert.equal(connections, sockets)
})

async function networkFixture(t) {
  const sockets = []
  const f = await fixture(t, {
    routeMux(socket) {
      // Pass traffic unchanged through the actual DSH gateway. Only the
      // transport interruption is controlled here, never a reply or a frame.
      const peer = socket.connectToServer()
      sockets.push(async () =>
        Promise.all([socket.close({ code: 1011 }), peer.close({ code: 1011 })]),
      )
    },
  })
  return {
    ...f,
    async interrupt() {
      const initial = sockets.length
      assert.ok(initial > 0)
      await sockets.at(-1)()
      await until('DSH gateway reconnect', () => sockets.length > initial)
    },
  }
}

test('A lost subscription revokes its selected report and a new subscription follows the same chat', async (t) => {
  const f = await networkFixture(t)
  const { page } = f
  await send(page, 'Visible before disconnect')
  await visible(text(page, 'Browser test reply.'))
  await statistics(page)
  await button(page, '详细状态').click()
  await visible(text(modal(page), '原文长度'))
  const previous = await modal(page).elementHandle()
  const beforeReport = await modal(page).innerText()
  const beforeRawEnd = Number(beforeReport.match(/已保存 (\d+) 条事件/)[1])
  await f.interrupt()
  await modal(page).waitFor({ state: 'detached' })
  assert.equal(await previous.evaluate((node) => node.isConnected), false)
  await statistics(page)
  await visible(indicator(page, 'green', 'dot'))
  await page.keyboard.press('Escape')
  await f.configure({ foreground: { text: 'Back online.' } })
  await send(page, 'After reconnect')
  await visible(text(page, 'Back online.'))
  await statistics(page)
  await button(page, '详细状态').click()
  await visible(text(modal(page), '原文长度'))
  const report = await modal(page).innerText()
  const rawEnd = Number(report.match(/已保存 (\d+) 条事件/)[1])
  assert.ok(rawEnd > beforeRawEnd, 'The reconnected reader must publish newly accepted raw events')
  const [first, second] = await f.requests()
  assert.equal(rawEnd, f.rows(first.sessionId, 'SELECT COUNT(*) AS count FROM raw_events')[0].count)
  assert.equal(first.sessionId, second.sessionId)
  assert.match(messages(second), /Visible before disconnect/)
  assert.equal((await f.requests()).length, 2)
})

test('Losing the WebSocket during a pending approval neither answers it nor replays the request', async (t) => {
  const f = await networkFixture(t)
  const { page } = f
  await f.configure({ foreground: archive })
  await send(page, 'Network case')
  await visible(button(page, fork))
  await force(page)
  await f.configure({ preparation: { fail: 'Network case summary failed' } })
  await send(page, 'Await my response')
  const approval = page.getByRole('alertdialog', { name: 'dsh-shutter 维护失败' })
  await visible(approval.getByText(/Network case summary failed/))
  const id = (await f.requests())[0].sessionId
  const [{ startActivityId }] = f.rows(id, 'SELECT startActivityId FROM summary_batches')
  await f.interrupt()
  await visible(text(approval, '任务 #' + startActivityId))
  assert.deepEqual(
    (await f.requests()).map((e) => e.kind),
    ['foreground', 'preparation'],
  )
  await f.configure({ foreground: { text: 'Retried after reconnect.' } })
  await button(approval, '重试').click()
  await visible(text(page, 'Retried after reconnect.'))
  await statistics(page)
  assert.equal(
    f.rows(id, 'SELECT * FROM summary_batches WHERE endActivityId IS NOT NULL').length,
    1,
  )
  assert.deepEqual(
    (await f.requests()).map((e) => e.kind),
    ['foreground', 'preparation', 'preparation', 'foreground'],
  )
  assert.equal(await approval.count(), 0)
})

test('Footer shows the corrected local context and the last real decision comparison until replacement', async (t) => {
  const fixedCost = 100000
  const tokenCorrection = 1.25
  const f = await fixture(t, { fixedCost, tokenCorrection })
  const { page } = f
  await f.configure({ foreground: archive })
  await send(page, 'Record this material.')
  await visible(button(page, fork))
  const id = (await f.requests())[0].sessionId
  await force(page)
  await f.configure({ foreground: { text: 'Ready for later.' } })
  await send(page, 'Prepare this block.')
  await visible(text(page, 'Ready for later.'))
  await visible(activity(page, 'summary').getByText('异步摘要已完成'))
  const check = async (kind, expected) => {
    // Open the public status before taking the independent SQLite read lock.
    // A rendered assistant message can still precede its settlement transaction.
    await statistics(page)
    const [reading] = f.rows(id, `SELECT inputTokens FROM local_measurements WHERE kind='${kind}' ORDER BY activityId DESC LIMIT 1`)
    await visible(text(panel(page), '本地上下文'))
    await visible(text(panel(page), '压缩阈值已用'))
    await visible(text(panel(page), 'hidden'))
    const count = await page.evaluate(n => n.toLocaleString() + ' tokens',
      Math.round(reading.inputTokens * tokenCorrection))
    for (const [field, value] of [['contextTokens', count], ['decisionThreshold', expected]]) {
      const metric = panel(page).locator('[data-shutter-stat="' + field + '"]')
      await until(field + ' = ' + value, async () => (await metric.innerText()) === value)
    }
    await page.keyboard.press('Escape')
    await panel(page).waitFor({ state: 'hidden' })
  }
  await check('context', '—')
  await f.configure({ foreground: { text: 'Still waiting.' } })
  await send(page, 'Wait a turn.')
  await visible(text(page, 'Still waiting.'))
  // One route, tier and candidate, unit hit/miss prices, flat quality curve. The
  // next comparison includes these settlements, never its own later response.
  const waiting = await until('settlement for the current candidate', async () => {
    const [row] = f.rows(id, 'SELECT compressibleTokenCalls FROM foreground_waiting_history ORDER BY activityId DESC LIMIT 1')
    return row?.compressibleTokenCalls > 0 && row.compressibleTokenCalls
  })
  await f.configure({ foreground: { text: 'Cost recorded.' } })
  await send(page, 'Check the threshold.')
  await visible(text(page, 'Cost recorded.'))
  const percent = (100 * waiting * tokenCorrection / fixedCost).toFixed(2) + '%'
  await check('context', percent)
  assert.equal(f.rows(id, 'SELECT * FROM decision_tasks').length, 0)
  await force(page)
  await f.configure({ decision: { representation: 'reduced' }, foreground: { text: 'Compressed.' } })
  await send(page, 'Compress now.')
  await visible(text(page, 'Compressed.'))
  await visible(activity(page, 'compression').getByText('上下文已压缩'))
  await check('after', '—')
})

test('Reopened hidden history is searchable from chat without reintroducing the original block', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await f.configure({ foreground: archive })
  await send(page, 'Nightjar archive')
  await visible(button(page, fork))
  await force(page)
  await f.configure({ foreground: { text: 'Memory saved.' } })
  await send(page, 'Prepare older material')
  await visible(text(page, 'Memory saved.'))
  await visible(activity(page, 'summary').getByText('异步摘要已完成'))
  await force(page)
  await f.configure({
    decision: { representation: 'reduced', level: 2 },
    foreground: { text: ' Age the block.', repeat: 9000, chunkChars: 65536, delayMs: 0 },
  })
  await send(page, 'Reduce the old block')
  await visible(activity(page, 'compression').getByText('上下文已压缩'))
  await visible(page.getByText(/Age the block\. Age the block\./).last())
  await force(page)
  await f.configure({
    preparation: { level: 4 },
    decision: { representation: 'hidden' },
    foreground: { text: 'Old block hidden.' },
  })
  await send(page, 'Hide the old block')
  await visible(text(page, 'Old block hidden.'))
  await visible(activity(page, 'compression').last().getByText('上下文已压缩'))
  const trace = await f.requests()
  const id = trace[0].sessionId
  const block = () =>
    f.rows(id, 'SELECT representation,hash,summaryActivityId FROM blocks WHERE number=1')[0]
  const before = block()
  assert.equal(before.representation, 'hidden')
  assert.doesNotMatch(messages(trace.at(-1)), /Nightjar archive|Browser archive words/)
  const next = await f.restart()
  await next.getByRole('treeitem', { name: /Saved test session/ }).click()
  await visible(activity(next, 'compression').last().getByText('上下文已压缩'))
  await statistics(next)
  await assertStats(next, { total: 2, processed: 2, hidden: 1, compressions: 2, decisionThreshold: '—' })
  await visible(text(panel(next), 'hidden'))
  await button(next, '详细状态').click()
  await visible(text(modal(next), '已隐藏'))
  await next.keyboard.press('Escape')
  assert.equal((await f.requests()).length, trace.length)
  await f.configure({
    foreground: {
      text: 'Searching the archive.',
      tool: { key: 'lookup', name: 'search_block', arguments: { query: 'Nightjar', limit: 1 } },
    },
  })
  await send(next, 'Locate the previous topic')
  const result = await until('a search result in the subsequent model input', async () => {
    const last = (await f.requests()).at(-1)
    return last.request.messages.findLast((message) => message.role === 'tool')
  })
  const found = JSON.parse(
    result.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join(''),
  )
  const reopenedRequests = (await f.requests()).slice(trace.length)
  assert.equal(reopenedRequests.length, 2)
  assert.equal(reopenedRequests[0].sessionId, id)
  assert.doesNotMatch(messages(reopenedRequests[0]), /Nightjar archive|Browser archive words/)
  // Search may legitimately return an original excerpt. It must not restore
  // the complete hidden assistant message in either actual model request.
  for (const request of reopenedRequests) {
    assert.ok(!messages(request).includes(archive.text.repeat(archive.repeat)))
  }
  assert.equal(found.matches.length, 1)
  assert.equal(found.matches[0].source.number, 1)
  assert.equal(found.matches[0].source.hash, before.hash)
  assert.equal(found.matches[0].source.sessionId, id)
  assert.equal(found.matches[0].minimal, 'Browser memory for block 1.')
  await visible(next.getByText('Searching the archive.', { exact: true }).nth(1))
  assert.deepEqual(block(), before)
})

test('The report keeps the first 100 tasks on transport failure and retries exactly the missing page', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await f.configure({ foreground: archive })
  await send(page, 'Paging source')
  await visible(button(page, fork))
  await force(page)
  // Real interactive retries grow task history without fabricating a single SQL
  // row or requiring a hundred long user turns. Each retry has a new task ID.
  await f.configure({ preparation: { fail: 'Retry for task pagination' } })
  await send(page, 'Start the batch')
  const approval = page.getByRole('alertdialog', { name: 'dsh-shutter 维护失败' })
  const task = approval.getByText(/^任务 #\d+$/)
  const ids = []
  for (let i = 0; i < 101; i++) {
    await visible(task)
    const label = await task.innerText()
    ids.push(Number(label.split('#')[1]))
    if (i < 100) {
      await button(approval, '重试').click()
      await text(approval, label).waitFor({ state: 'detached' })
    }
  }
  assert.equal(new Set(ids).size, 101)
  await button(approval, '静默dsh-shutter').click()
  await visible(text(page, 'Browser test reply.'))
  await statistics(page, '静默')
  await button(page, '详细状态').click()
  const more = button(page, '加载更多')
  await visible(more)
  const taskCells = modal(page)
    .locator('table')
    .filter({ hasText: '摘要编号' })
    .locator('tbody tr td:first-child')
  const displayed = async () => (await taskCells.allTextContents()).map(Number)
  assert.deepEqual(await displayed(), ids.slice(0, 100))
  const url = '**/api/shutterUI/readSummaryTasks'
  await page.route(url, (route) => route.abort('failed'))
  await f.expectRequestFailure(
    new URL('/api/shutterUI/readSummaryTasks', page.url()).href,
    'net::ERR_FAILED',
    async () => {
      await more.click()
      await visible(modal(page).getByRole('alert').filter({ hasText: '加载失败' }))
    },
  )
  assert.deepEqual(await displayed(), ids.slice(0, 100))
  await page.unroute(url)
  await more.click()
  await more.waitFor({ state: 'detached' })
  assert.deepEqual(await displayed(), ids)
  assert.equal(await modal(page).getByRole('alert').count(), 0)
  const [{ sessionId }] = await f.requests()
  assert.deepEqual(
    f
      .rows(sessionId, 'SELECT startActivityId FROM summary_batches ORDER BY startActivityId')
      .map((row) => row.startActivityId),
    ids,
  )
})

test('An unpriced model warns inline once and remains an ordinary conversation', async (t) => {
  const f = await fixture(t, { priced: false })
  const { page } = f
  await send(page, 'No price on this route')
  await visible(text(page, 'Browser test reply.'))
  const warning = page.locator('.shutter-price-warning')
  await visible(warning)
  assert.match(await warning.textContent(), /不受管理.*browser-test.*fixed/)
  await statistics(page, '不可用')
  await visible(indicator(page, 'gray', 'dot'))
  await page.keyboard.press('Escape')
  await f.configure({ foreground: { text: 'Second unpriced reply.' } })
  await send(page, 'Still ordinary')
  await visible(text(page, 'Second unpriced reply.'))
  assert.equal(await warning.count(), 1)
  assert.equal(await button(page, fork).count(), 0)
  const requests = await f.requests()
  assert.deepEqual(
    requests.map((e) => e.kind),
    ['foreground', 'foreground'],
  )
  assert.equal(requests[0].sessionId, requests[1].sessionId)
  for (const request of requests) assert.doesNotMatch(messages(request), /shutter_block_start:/)
  assert.deepEqual(await f.databases(), [])
})

async function selectChat(page, title) {
  await page.getByRole('treeitem', { name: title }).click()
}

test('Reloading a streaming chat keeps the real request and its single settlement', async (t) => {
  const f = await fixture(t)
  const { page } = f
  const title = 'Interrupted view'
  await f.configure({
    title: { text: title },
    foreground: { pause: 'reload', text: 'Stream survives navigation.', chunkChars: 6 },
  })
  await send(page, 'Keep this request alive')
  const { sessionId: id } = await f.paused('reload')
  await visible(text(page, 'Stream'))
  await page.reload()
  await selectChat(page, title)
  await visible(text(page, 'Stream'))
  assert.equal((await f.requests()).length, 1)
  await f.release('reload')
  await visible(text(page, 'Stream survives navigation.'))
  await visible(button(page, fork))
  await f.configure({ foreground: { text: 'Next reply after refresh.' } })
  await send(page, 'Continue once')
  await visible(text(page, 'Next reply after refresh.'))
  await visible(button(page, '发送消息'))
  await statistics(page)
  const calls = await f.requests()
  assert.deepEqual(
    calls.map((e) => e.sessionId),
    [id, id],
  )
  assert.equal(messages(calls[1]).split('Stream survives navigation.').length, 2)
  assert.equal(f.rows(id, 'SELECT * FROM foreground_requests').length, 2)
  await settledTurns(f, id, 2)
})

test('Decision failure survives reload, accepts one answer across tabs and shows the saved economics', async (t) => {
  const f = await fixture(t)
  const { page } = f
  const title = 'Decision across tabs'
  const approval = (tab) => tab.getByRole('alertdialog', { name: 'dsh-shutter 维护失败' })
  await f.configure({ foreground: archive, title: { text: title } })
  await send(page, 'Decision source')
  await visible(button(page, fork))
  await force(page)
  await f.configure({ foreground: { text: 'Archive ready.' } })
  await send(page, 'Prepare this block')
  await visible(text(page, 'Archive ready.'))
  await visible(activity(page, 'summary').getByText('异步摘要已完成'))
  await force(page)
  await f.configure({ decision: { fail: 'Cannot choose a representation' } })
  await send(page, 'Decision failure')
  await visible(approval(page).getByText(/Cannot choose a representation/))
  const id = (await f.requests())[0].sessionId
  const tasks = () =>
    f.rows(id, 'SELECT startActivityId,endActivityId FROM decision_tasks ORDER BY startActivityId')
  const [failed] = tasks()
  assert.equal(failed.endActivityId, null)
  await page.reload()
  await selectChat(page, title)
  const other = await page.context().newPage()
  await other.goto(page.url())
  await selectChat(other, title)
  for (const tab of [page, other]) {
    await visible(text(approval(tab), '生命周期决策失败'))
    await visible(text(approval(tab), '任务 #' + failed.startActivityId))
  }
  assert.deepEqual(
    (await f.requests()).map((e) => e.kind),
    ['foreground', 'preparation', 'foreground', 'decision'],
  )
  // Hold the second tab's real answer until the first has completed. The server
  // must reject this stale silence even if the panel has since disappeared.
  const endpoint = '**/shutterUI/respond'
  const release = Promise.withResolvers()
  await other.route(endpoint, async (route) => {
    await release.promise
    await route.continue()
  })
  const [late] = await Promise.all([
    other.waitForRequest(endpoint),
    button(approval(other), '静默dsh-shutter').click(),
  ])
  try {
    await f.configure({ foreground: { text: 'Decision retried.' } })
    await button(approval(page), '重试').click()
    await visible(text(page, 'Decision retried.'))
    await approval(other).waitFor({ state: 'hidden' })
  } finally {
    release.resolve()
  }
  const response = await late.response()
  assert.equal((await response.json()).result.ok, false)
  const [initial, retry] = tasks()
  assert.deepEqual(initial, failed)
  assert.ok(retry.endActivityId > retry.startActivityId)
  const decision = f.rows(id, 'SELECT * FROM decisions')[0]
  assert.equal(decision.activityId, retry.endActivityId)
  const row = activity(page, 'compression').filter({ hasText: '上下文已压缩' })
  await row.locator('button.shutter-button').click()
  const body = row.locator('.shutter-body')
  await visible(body.getByText('已接受决定 d' + decision.activityId, { exact: true }))
  for (const [key, status] of Object.entries({
    Hkv: 'HStatus',
    Hquality: 'qualityStatus',
    J: 'JStatus',
    Bnow: 'BStatus',
    Kcache: 'KStatus',
  })) {
    const cells = body
      .getByRole('row')
      .filter({ has: text(page, key) })
      .getByRole('cell')
    assert.deepEqual(await cells.allTextContents(), [
      key,
      decision[status],
      decision[status] === 'not-applicable' ? '不适用' : String(decision[key] ?? '不可用'),
    ])
  }
  await f.configure({ foreground: { text: 'Healthy after decision.' } })
  await send(page, 'Follow the accepted decision')
  await visible(text(page, 'Healthy after decision.'))
  await statistics(page)
  // Price all calls at the fixture's single tier, including the failed decision's input.
  const bills = await until('all seven calls measured after retry', () => {
    const rows = f.rows(id, `SELECT m.inputTokens + 2*(m.reasoningTokens + m.visibleOutputTokens) cost,
      m.tierOrdinal, m.cacheRead, m.inputTokens, c.taskStartActivityId task,
      s.startActivityId summary FROM local_measurements m
      LEFT JOIN maintenance_calls c ON c.endActivityId=m.dependsOnActivityId
      LEFT JOIN summary_batches s ON s.startActivityId=c.taskStartActivityId
      WHERE m.kind='call'`)
    return rows.length === 7 && rows
  })
  const attempt = bills.find((row) => row.task === failed.startActivityId)
  assert.ok(attempt.inputTokens > 0)
  assert.equal(attempt.cost, attempt.inputTokens)
  assert.ok(bills.every((row) => row.cost !== null && row.tierOrdinal === 0 && row.cacheRead !== null))
  const total = bills.reduce((sum, bill) => sum + bill.cost, 0)
  const summary = bills.filter((bill) => bill.summary !== null)
  assert.equal(summary.length, 1)
  const ratio = (summary[0].cost / total * 100).toFixed(1)
  await button(page, '详细状态').click()
  await visible(text(modal(page), ratio + '%'))
  await visible(text(modal(page), String(total)))
  assert.equal(f.rows(id, 'SELECT * FROM maintenance_instructions').length, 0)
  assert.equal(f.rows(id, 'SELECT * FROM replacement_receipts').length, 1)
  assert.deepEqual(
    (await f.requests()).map((e) => e.kind),
    ['foreground', 'preparation', 'foreground', 'decision', 'decision', 'foreground', 'foreground'],
  )
  assert.doesNotMatch(messages((await f.requests()).at(-1)), /Browser archive words/)
})

test('The built-in Web Fork on managed history leaves the parent intact on rejection', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await send(page, 'Do not change the parent')
  await visible(button(page, fork))
  await visible(button(page, '发送消息'))
  const parent = (await f.requests())[0].sessionId
  const history = 'SELECT seq,eventHash FROM raw_events ORDER BY seq'
  await settledTurns(f, parent, 1)
  const before = f.rows(parent, history)
  const sessions = (await f.workspace()).sessionIds
  await text(page, 'Browser test reply.').hover()
  const [response] = await Promise.all([
    page.waitForResponse('**/session/fork'),
    button(page, '在新对话中分支').click(),
  ])
  const { result } = await response.json()
  assert.equal(result.ok, false)
  assert.match(result.error.message, /Managed Session has no existing target guard/)
  // 0.4 side conversations carry parentSession but still lack the guarded target.
  const wire = response.request().postDataJSON()
  assert.equal(wire.payload.args.request.sessionId, parent)
  wire.payload.args.request.origin = 'side'
  const side = await page.request.fetch(response.request(), { data: wire })
  const { result: sideResult } = await side.json()
  assert.equal(sideResult.ok, false)
  assert.match(sideResult.error.message, /Managed Session has no existing target guard/)
  assert.deepEqual((await f.workspace()).sessionIds, sessions)
  assert.deepEqual(await f.databases(), [parent])
  assert.deepEqual(f.rows(parent, history), before)
  await f.configure({ foreground: { text: 'Parent after rejected fork.' } })
  await send(page, 'Continue in the same chat')
  await visible(text(page, 'Parent after rejected fork.'))
  await statistics(page)
  const calls = await f.requests()
  assert.deepEqual(
    calls.map((e) => e.sessionId),
    [parent, parent],
  )
  assert.match(messages(calls[1]), /Browser test reply/)
  assert.deepEqual(f.rows(parent, history).slice(0, before.length), before)
})

async function checkNeighbor(f, previous) {
  const { page } = f
  await page.keyboard.press('Escape')
  await button(page, '新建会话').filter({ hasText: '新会话' }).click()
  await visible(button(page, 'dsh-shutter：开启'))
  await f.configure({ foreground: { text: 'Independent answer.' } })
  await send(page, 'Independent conversation')
  await visible(text(page, 'Independent answer.'))
  await statistics(page)
  await visible(indicator(page, 'green', 'dot'))
  assert.equal(await page.getByRole('alertdialog').count(), 0)
  const call = (await f.requests()).at(-1)
  assert.notEqual(call.sessionId, previous)
  assert.match(messages(call), /shutter_block_start:/)
  assert.doesNotMatch(
    messages(call),
    /Browser archive words|test rejected summary|Exhaust the context/,
  )
  assert.equal(f.rows(call.sessionId, 'SELECT * FROM foreground_requests').length, 1)
}

test('A hard storage fault disables only its chat and reports the original error', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await f.configure({ foreground: archive })
  await send(page, 'Block for storage failure')
  await visible(button(page, fork))
  await force(page)
  const id = (await f.requests())[0].sessionId
  f.failSummaryInsert(id)
  await send(page, 'Attempt real summary')
  await statistics(page, '停用')
  await visible(indicator(page, 'red', 'error'))
  await visible(panel(page).getByRole('alert').filter({ hasText: 'test rejected summary insert' }))
  assert.equal(await button(page, '手动压缩').count(), 0)
  assert.equal(await button(page, '详细状态').count(), 0)
  assert.equal(await panel(page).locator('.shutter-footer-retry').count(), 0)
  assert.equal(f.rows(id, 'SELECT * FROM summary_batches').length, 0)
  assert.equal((await f.requests()).filter((e) => e.kind !== 'foreground').length, 0)
  await checkNeighbor(f, id)
})

test('Hard exhaustion persists across sends without disabling another chat', async (t) => {
  const f = await fixture(t)
  const { page } = f
  // Ordinary digit/space pairs encode to approximately 900K tokens. Assert the
  // actual adopted length below; no quality or meter shortcut is installed.
  page.setDefaultTimeout(75000)
  await f.configure({
    foreground: { text: '7 8 9 ', repeat: 150000, chunkChars: 1000000, delayMs: 0 },
  })
  await send(page, 'Exhaust the context')
  await visible(button(page, fork))
  await f.configure({ foreground: { text: 'Still answering.' } })
  await send(page, 'Cross the hard threshold')
  await visible(text(page, 'Still answering.'))
  const id = (await f.requests())[0].sessionId
  const first = () =>
    f.rows(
      id,
      'SELECT activityId,inputTokens FROM local_measurements WHERE baselineMeasurementActivityId IS NOT NULL AND inputTokens>=896000 ORDER BY activityId LIMIT 1',
    )[0]
  const initial = first()
  assert.ok(initial.inputTokens >= 896000)
  await statistics(page, '静默')
  await visible(indicator(page, 'red', 'dot'))
  await panel(page).locator('.shutter-footer-status-text').hover()
  await visible(page.getByText(/上下文管理已触顶/))
  assert.equal(await panel(page).locator('.shutter-footer-retry').count(), 0)
  assert.equal(await button(page, '手动压缩').count(), 0)
  await page.keyboard.press('Escape')
  await send(page, '/compact')
  await visible(text(page, '上下文管理已触顶，不能登记手动压缩'))
  await f.configure({ foreground: { text: 'Ordinary follow-up.' } })
  await send(page, 'Continue after exhaustion')
  await visible(text(page, 'Ordinary follow-up.'))
  await statistics(page, '静默')
  await visible(indicator(page, 'red', 'dot'))
  assert.deepEqual(first(), initial)
  assert.deepEqual(
    (await f.requests()).map((e) => e.kind),
    ['foreground', 'foreground', 'foreground'],
  )
  await checkNeighbor(f, id)
})

test('A pending error stays in its chat and Web reactivation preserves silence without starting maintenance', async (t) => {
  const f = await fixture(t)
  const { page } = f
  const title = 'Paused maintenance'
  await f.configure({ foreground: archive, title: { text: title } })
  await send(page, 'Source for the paused chat')
  await visible(button(page, fork))
  await force(page)
  await f.configure({ preparation: { fail: 'Only this chat needs approval' } })
  await send(page, 'Wait here')
  const approval = page.getByRole('alertdialog', { name: 'dsh-shutter 维护失败' })
  await visible(approval.getByText(/Only this chat needs approval/))
  const parent = (await f.requests())[0].sessionId
  const other = await page.context().newPage()
  await other.goto(page.url())
  await button(other, '新建会话').filter({ hasText: '新会话' }).click()
  await visible(button(other, 'dsh-shutter：开启'))
  await f.configure({
    foreground: { text: 'Independent message.' },
    title: { text: 'Unrelated chat' },
  })
  await send(other, 'Reply without waiting for approval')
  await visible(text(other, 'Independent message.'))
  await statistics(other)
  await visible(indicator(other, 'green', 'dot'))
  const independent = (await f.requests()).at(-1)
  assert.notEqual(independent.sessionId, parent)
  assert.doesNotMatch(messages(independent), /Browser archive words|Wait here/)
  assert.equal(await other.getByRole('alertdialog').count(), 0)
  await visible(approval.getByText(/Only this chat needs approval/))
  await f.configure({ foreground: { text: 'Continue the paused chat.' } })
  await button(approval, '静默dsh-shutter').click()
  await visible(text(page, 'Continue the paused chat.'))
  await statistics(page, '静默')
  await visible(button(page, '静默，点击重试dsh-shutter'))
  await visible(indicator(other, 'green', 'dot'))
  await until(
    'both original turns accepted',
    () => f.rows(parent, "SELECT seq FROM raw_events WHERE eventType='turn/end'").length === 2,
  )
  const log = () =>
    f.rows(
      parent,
      'SELECT a.activityId,a.kind,r.eventType,r.eventHash FROM activities a LEFT JOIN raw_events r ON r.activityId=a.activityId ORDER BY a.activityId',
    )
  const stopped = log()
  const requestsBefore = (await f.requests()).length
  const reopened = await f.restart()
  await selectChat(reopened, title)
  await statistics(reopened, '静默')
  await visible(indicator(reopened, 'yellow', 'dot'))
  // Selecting history requests activate:true in the official Web client. Wait for
  // live admission; the separate Remote test covers reading without activation.
  await visible(button(reopened, '静默，点击重试dsh-shutter'))
  assert.equal(await button(reopened, '手动压缩').count(), 0)
  await button(reopened, '详细状态').click()
  await visible(text(modal(reopened), '原文长度'))
  await reopened.keyboard.press('Escape')
  // Official resume appends the seed boundary. It cannot start a maintenance task,
  // settle another call or edit the existing history just because details were read.
  const active = log()
  assert.deepEqual(active.slice(0, stopped.length), stopped)
  assert.deepEqual(
    active.slice(stopped.length).map((r) => [r.kind, r.eventType]),
    [['raw-event', 'session/end-seed']],
  )
  assert.equal((await f.requests()).length, requestsBefore)
  await f.configure({ foreground: { text: 'Live again in silence.' } })
  await send(reopened, 'Resume the conversation only')
  await visible(text(reopened, 'Live again in silence.'))
  await statistics(reopened, '静默')
  await visible(button(reopened, '静默，点击重试dsh-shutter'))
  const followup = (await f.requests()).slice(requestsBefore)
  assert.deepEqual(
    followup.map((e) => [e.sessionId, e.kind]),
    [[parent, 'foreground']],
  )
  assert.deepEqual(f.rows(parent, 'SELECT kind FROM maintenance_instructions'), [
    { kind: 'silence' },
  ])
  assert.equal(f.rows(independent.sessionId, 'SELECT * FROM maintenance_instructions').length, 0)
})

async function delayedNotifications(t) {
  // Delay real notifications so that the result of the HTTP request alone is observable.
  const frames = []
  let hold = false
  const f = await fixture(t, {
    routeMux(socket) {
      const peer = socket.connectToServer()
      peer.onMessage((data) => {
        if (hold) frames.push(() => socket.send(data))
        else socket.send(data)
      })
    },
  })
  return {
    ...f,
    async whilePaused(check) {
      hold = true
      try {
        await check()
      } finally {
        hold = false
        for (const deliver of frames.splice(0)) deliver()
      }
    },
  }
}

async function loseAcceptedReply(f, endpoint, action, warning) {
  const { page } = f
  let accepted
  await page.route(
    endpoint,
    async (route) => {
      const reply = await route.fetch()
      accepted = (await reply.json()).result
      await route.abort('failed')
    },
    { times: 1 },
  )
  await f.expectRequestFailure(endpoint, 'net::ERR_FAILED', async () => {
    await action.click()
    await visible(warning)
  })
  assert.deepEqual(accepted, { ok: true, value: true })
  assert.match(await warning.innerText(), /尚未确认/)
  assert.doesNotMatch(await warning.innerText(), /未提交|切换失败/)
}

test('A lost reply to the first-input toggle is resolved by the confirmed admission choice', async (t) => {
  const f = await delayedNotifications(t)
  const { page } = f
  const endpoint = new URL('/api/shutterUI/setEnabled', page.url()).href
  const warning = page.locator('.shutter-admission').getByRole('alert')
  await f.whilePaused(async () => {
    const toggle = button(page, 'dsh-shutter：开启')
    await loseAcceptedReply(f, endpoint, toggle, warning)
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true')
  })
  await visible(button(page, 'dsh-shutter：关闭'))
  assert.equal(await warning.count(), 0)
  await send(page, 'Ordinary after confirmed switch')
  await visible(text(page, 'Browser test reply.'))
  await statistics(page, '不可用')
  assert.deepEqual(await f.databases(), [])
  assert.doesNotMatch(messages((await f.requests())[0]), /shutter_block_start/)
})

test('An accepted silence with a lost reply stays unconfirmed until the real update arrives', async (t) => {
  const f = await delayedNotifications(t)
  const { page } = f
  await f.configure({ foreground: archive })
  await send(page, 'Summary source')
  await visible(button(page, fork))
  await force(page)
  await f.configure({ preparation: { fail: 'Summary failed' }, foreground: { text: 'Continued.', pause: 'after-silence' } })
  await send(page, 'Accept silence')
  const approval = page.getByRole('alertdialog', { name: 'dsh-shutter 维护失败' })
  await visible(text(approval, '摘要撰写失败'))
  const id = (await f.requests())[0].sessionId
  const endpoint = new URL('/api/shutterUI/respond', page.url()).href
  const instructions = () => f.rows(id, 'SELECT activityId,kind FROM maintenance_instructions')
  await f.whilePaused(async () => {
    const warning = approval.getByRole('alert')
    await loseAcceptedReply(f, endpoint, button(approval, '静默dsh-shutter'), warning)
    // The host has accepted silence and entered the next real model call. Hold its
    // settlement until both read-only probes release SQLite's shared lock.
    await f.paused('after-silence')
    const committed = instructions()
    assert.deepEqual(committed.map(row => row.kind), ['silence'])
    // A stale second choice cannot undo the first one. Now the host explicitly refuses it.
    const [refusal] = await Promise.all([
      page.waitForResponse(endpoint),
      button(approval, '重试').click(),
    ])
    assert.equal((await refusal.json()).result.error.code, 'gateway/bad-request')
    await visible(warning.filter({ hasText: '操作未提交' }))
    assert.deepEqual(instructions(), committed)
    await f.release('after-silence')
  })
  await approval.waitFor({ state: 'hidden' })
  await visible(text(page, 'Continued.'))
  await statistics(page, '静默')
  await page.keyboard.press('Escape')
  await f.configure({ foreground: { text: 'Still muted.' } })
  await send(page, 'Next ordinary request')
  await visible(text(page, 'Still muted.'))
  assert.deepEqual(
    (await f.requests()).map((r) => r.kind),
    ['foreground', 'preparation', 'foreground', 'foreground'],
  )
  assert.deepEqual(
    instructions().map((row) => row.kind),
    ['silence'],
  )
})

async function delayForkReply(f, whilePending) {
  const { page } = f
  await f.configure({ foreground: { text: 'Fork origin.' } })
  await send(page, 'First input')
  await visible(text(page, 'Fork origin.'))
  await visible(button(page, fork))
  const parent = (await f.requests())[0].sessionId
  const endpoint = '**/shutterUI/forkSession'
  const release = Promise.withResolvers()
  await page.route(
    endpoint,
    async (route) => {
      const reply = await route.fetch()
      await release.promise
      await route.fulfill({ response: reply })
    },
    { times: 1 },
  )
  const [request] = await Promise.all([page.waitForRequest(endpoint), button(page, fork).click()])
  let child
  try {
    child = await until('actual workspace child', async () =>
      (await f.workspace()).sessionIds.find((id) => id !== parent),
    )
    await whilePending(parent, child)
  } finally {
    release.resolve()
  }
  const response = await request.response()
  assert.deepEqual((await response.json()).result, { ok: true, value: { sessionId: child } })
  return { parent, child }
}

test('A late Fork response cannot redirect a different conversation or its next input', async (t) => {
  const f = await fixture(t)
  const { page } = f
  let other
  const { parent, child } = await delayForkReply(f, async (parent, child) => {
    await button(page, '新建会话').filter({ hasText: '新会话' }).click()
    await visible(button(page, 'dsh-shutter：开启'))
    await f.configure({ foreground: { text: 'Other conversation.' } })
    await send(page, 'Separate input')
    await visible(text(page, 'Other conversation.'))
    other = (await f.requests()).at(-1).sessionId
    assert.equal(new Set([parent, child, other]).size, 3)
  })
  await f.configure({ foreground: { text: 'After delayed response.' } })
  await send(page, 'Check destination')
  await visible(text(page, 'After delayed response.'))
  const last = (await f.requests()).at(-1)
  assert.equal(last.sessionId, other)
  assert.match(messages(last), /Other conversation\./)
  assert.doesNotMatch(messages(last), /Fork origin\./)
  assert.deepEqual((await f.workspace()).sessionIds.sort(), [parent, child, other].sort())
})

test('A late Fork response cannot navigate after reconnecting to the same conversation', async (t) => {
  const f = await networkFixture(t)
  const { page } = f
  const { parent, child } = await delayForkReply(f, async () => {
    const action = button(page, fork)
    assert.equal(await action.isDisabled(), true)
    const original = await action.elementHandle()
    await f.interrupt()
    await until('old Fork button detached', () => original.evaluate((node) => !node.isConnected))
    await visible(action)
    assert.equal(await action.isEnabled(), true)
  })
  await f.configure({ foreground: { text: 'Parent continued.' } })
  await send(page, 'Continue here')
  await visible(text(page, 'Parent continued.'))
  const last = (await f.requests()).at(-1)
  assert.equal(last.sessionId, parent)
  assert.match(messages(last), /Fork origin\./)
  assert.deepEqual((await f.workspace()).sessionIds.sort(), [parent, child].sort())
})

test('A summary finishing inside streamed text appears after the reply before the next step ends, including on reopen', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await f.configure({ foreground: { ...archive, repeat: 12000 } })
  await send(page, 'Source for a streaming summary')
  await visible(button(page, fork))
  await f.configure({
    foreground: {
      text: 'Beginning of the paragraph. End of the paragraph.', chunkChars: 27, pause: 'paragraph',
      tool: { key: 'timeline', name: 'fetch_block', arguments: { number: 1, detail: 'minimal' } },
    },
    preparation: { pause: 'summarize', level: 4 },
  })
  await send(page, 'Summarize while writing')
  const { sessionId: id } = await f.paused('paragraph')
  await f.paused('summarize')
  await visible(page.getByText('Beginning of the paragraph.', { exact: true }))
  await f.release('summarize')
  await until('durable summary', () => f.rows(id, 'SELECT endActivityId FROM summary_batches')[0]?.endActivityId)
  await statistics(page)
  await assertStats(page, { processed: 1 })
  await page.keyboard.press('Escape')
  assert.equal(await activity(page, 'summary').count(), 0)
  await f.configure({ foreground: { text: 'Last step of the same turn.', pause: 'last-step' } })
  await f.release('paragraph')
  await f.paused('last-step')
  const row = activity(page, 'summary')
  await visible(row.getByText('异步摘要已完成'))
  const before = f.rows(id, "SELECT seq FROM raw_events WHERE eventType='assistant/message' ORDER BY seq DESC LIMIT 1")[0].seq
  assert.equal(f.rows(id, "SELECT seq FROM raw_events WHERE eventType='turn/end'").length, 1)
  const position = (tab) => activity(tab, 'summary').locator('..').getAttribute('data-shutter-seq')
  const seq = await position(page)
  assert.ok(Number(seq) >= before)
  const paragraph = text(page, 'Beginning of the paragraph. End of the paragraph.')
  const nextStep = text(page, 'Last ste')
  await visible(paragraph)
  await visible(nextStep)
  await assertChatOrder(paragraph, row, nextStep)
  await row.locator('button').click()
  await visible(row.locator('.shutter-body').getByText(/Prepared browser summary/).first())
  await f.release('last-step')
  await visible(text(page, 'Last step of the same turn.'))
  await visible(text(page, '2 轮 3 步'))
  assert.equal(await row.locator('.shutter-button').getAttribute('aria-expanded'), 'true')
  assert.equal(await button(page, fork).count(), 2)
  const next = await f.restart()
  await next.getByRole('treeitem', { name: /Saved test session/ }).click()
  await visible(activity(next, 'summary').getByText('异步摘要已完成'))
  assert.equal(await position(next), seq)
  assert.equal(await activity(next, 'summary').count(), 1)
})

test('A keep-only decision has one expandable row and no compression, including after another reply', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await f.configure({ foreground: archive })
  await send(page, 'Keep this source')
  await visible(button(page, fork))
  await force(page)
  await f.configure({ foreground: { text: 'Ready to decide.' } })
  await send(page, 'Prepare before keeping')
  await visible(activity(page, 'summary').getByText('异步摘要已完成'))
  await visible(text(page, 'Ready to decide.'))
  await force(page)
  await f.configure({
    decision: { representation: 'keep', level: 4 },
    foreground: { text: 'Kept the original.', pause: 'kept' },
  })
  await send(page, 'Keep the block')
  const { sessionId } = await f.paused('kept')
  const decision = activity(page, 'decision')
  await visible(decision.getByText('决策完成'))
  assert.equal(await activity(page, 'compression').count(), 0)
  await decision.locator('.shutter-button').click()
  await visible(decision.locator('.shutter-body').getByText(/已接受决定 d/))
  await f.release('kept')
  await visible(text(page, 'Kept the original.'))
  await assertChatOrder(text(page, 'Keep the block'), decision, text(page, 'Kept the original.'))
  await f.configure({ foreground: { text: 'Continued with original.' } })
  await send(page, 'Keep chatting')
  await visible(text(page, 'Continued with original.'))
  assert.equal(await decision.count(), 1)
  assert.equal(await decision.locator('.shutter-button').getAttribute('aria-expanded'), 'true')
  assert.equal(await activity(page, 'compression').count(), 0)
  assert.equal(f.rows(sessionId, 'SELECT * FROM decisions').length, 1)
  assert.equal(f.rows(sessionId, 'SELECT * FROM replacement_receipts').length, 0)
  assert.match(messages((await f.requests()).at(-1)), /Browser archive words/)
})

test('The standard Web preset delegates through subagent_fork with independent managed history', async (t) => {
  const f = await fixture(t)
  const { page } = f
  await send(page, 'Parent evidence about a blue teapot.')
  await visible(text(page, 'Browser test reply.'))
  const parent = (await f.requests())[0].sessionId
  await settledTurns(f, parent, 1)
  await f.configure({
    foreground: {
      text: 'Delegation response.',
      tool: {
        sessionId: parent,
        key: 'delegate',
        name: 'subagent_fork',
        arguments: { description: 'Check teapot', prompt: 'Report the colour of the teapot.' },
      },
    },
  })
  await send(page, 'Ask a child to check.')
  const childRequest = await until('actual child generation on the standard preset', async () =>
    (await f.requests()).find((e) => e.kind === 'foreground' && e.sessionId !== parent),
  )
  const child = childRequest.sessionId
  assert.match(messages(childRequest), /Parent evidence about a blue teapot/)
  assert.match(messages(childRequest), /Report the colour of the teapot/)
  assert.match(messages(childRequest), /shutter-block-start/)
  assert.deepEqual(f.rows(child, 'SELECT parentSessionId FROM session_metadata'), [{ parentSessionId: parent }])
  await until('child settlement after the inherited call', () =>
    f.rows(child, 'SELECT * FROM foreground_settlements').length >= 2,
  )
  assert.deepEqual((await f.databases()).sort(), [parent, child].sort())
  await f.configure({ foreground: { text: 'Parent can still work.' } })
  await send(page, 'Continue on the parent.')
  await visible(text(page, 'Parent can still work.'))
  assert.equal((await f.requests()).at(-1).sessionId, parent)
})

test('Distilled knowledge opens from its receipt in block details without another model request', async (t) => {
  const f = await fixture(t, { fixedCost: 1e10, tokenCorrection: 4 })
  const { page } = f
  const lesson = 'Wait for confirmed release before retrying a write.'
  await f.configure({ foreground: archive })
  await send(page, 'Remember the write rule')
  await visible(button(page, fork))
  await force(page)
  await f.configure({
    preparation: { reduced: 'Repeated experiments. '.repeat(200) + lesson, minimal: 'Earlier runs failed. '.repeat(14) + lesson },
    foreground: { text: 'Saved.' },
  })
  await send(page, 'Prepare the memory')
  await visible(text(page, 'Saved.'))
  await visible(activity(page, 'summary').getByText('异步摘要已完成'))
  for (const [representation, repeat] of [['reduced', 2500], ['minimal', 9000]]) {
    await force(page)
    await f.configure({
      preparation: { level: 4 },
      decision: { representation },
      foreground: { text: ' Age ' + representation + ' now.', repeat, chunkChars: 65536, delayMs: 0 },
    })
    await send(page, 'Choose ' + representation)
    await visible(page.getByText(new RegExp('Age ' + representation + ' now. Age')).last())
  }
  await force(page)
  await f.configure({
    preparation: { level: 4 },
    decision: { representation: 'distilled', lesson },
    foreground: { text: 'Lesson retained.' },
  })
  await send(page, 'Keep the rule')
  await visible(text(page, 'Lesson retained.'))
  const trace = await f.requests()
  assert.match(messages(trace.at(-1)), /\|distilled>/)
  await statistics(page)
  await assertStats(page, { minimal: 0, distilled: 1, compressions: 3 })
  await button(page, '详细状态').click()
  const content = modal(page)
  await visible(text(content, 'distilled 长度'))
  const id = trace[0].sessionId
  const [adopted] = f.rows(id, `SELECT distilledContextTokens, distilledHiddenTokens FROM decision_choices
    JOIN replacement_receipts USING(decisionActivityId, blockNumber)
    WHERE blockNumber=1 AND targetRepresentation='distilled'`)
  const row = content.locator('table').filter({ hasText: 'distilled 长度' }).locator('tbody tr').first()
  assert.equal(await row.locator('td').nth(7).textContent(), String(adopted.distilledContextTokens - adopted.distilledHiddenTokens))
  await text(content, '块 #1 · distilled').click()
  await visible(text(content, lesson))
  assert.equal((await f.requests()).length, trace.length)
})
