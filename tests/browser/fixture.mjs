import assert from 'node:assert/strict'
import { readFile, rename, writeFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { startWeb, webHome } from './host.mjs'
import { pageDiagnostics } from './diagnostics.mjs'

const { chromium } = await import(process.env.SHUTTER_PLAYWRIGHT || 'playwright')

export function launchBrowser() {
  return chromium.launch({
    args: [
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--disable-gpu-compositing',
      '--disable-features=VizDisplayCompositor',
    ],
  })
}

export async function until(description, read) {
  const end = Date.now() + 20000
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > end) throw Error('Timed out waiting for ' + description)
    await delay(60)
  }
}

export const button = (page, name) => page.getByRole('button', { name, exact: true })
export const text = (page, value) => page.getByText(value, { exact: true })
export const visible = (locator) => locator.waitFor({ state: 'visible' })
export const panel = (page) => page.locator('.shutter-footer-panel')

export async function send(page, input) {
  await page.locator('[data-composer-input=true]').click()
  await page.keyboard.insertText(input)
  await button(page, '发送消息').click()
}
export async function statistics(page, status = '正常运行') {
  await button(page, 'dsh-shutter 统计').click()
  await visible(text(panel(page), status))
}
export async function force(page) {
  await statistics(page)
  await visible(text(panel(page), '已封块数'))
  await visible(text(panel(page), '已摘要块数'))
  const manual = button(page, '手动压缩')
  const details = button(page, '详细状态')
  await visible(manual)
  const [left, right] = await Promise.all([manual.boundingBox(), details.boundingBox()])
  assert.ok(left && right && left.x + left.width <= right.x)
  assert.ok(Math.abs(left.y - right.y) < 2, 'Both actions share the title row')
  await page.mouse.move(0, 0)
  const color = (node) => getComputedStyle(node).color
  assert.equal(await manual.evaluate(color), await details.evaluate(color))
  await manual.click()
  await visible(text(page, '已登记，下次请求时处理。'))
  await page.keyboard.press('Escape')
  await panel(page).waitFor({ state: 'hidden' })
}

// Each case owns a fresh DSH profile, browser and adapter. Only the restart
// under test reuses the profile. The browser never receives a synthesized RPC.
export async function fixture(t, { routeMux, priced, contextWindow, pressureTokens, fixedCost, tokenCorrection } = {}) {
  const home = await webHome({ priced, contextWindow, pressureTokens, fixedCost, tokenCorrection })
  let browser, server, context
  const observations = []
  const hostErrors = []
  t.after(async () => {
    const failures = []
    if (
      !t.passed ||
      hostErrors.length ||
      observations.some((observation) => observation.errors.length)
    ) {
      for (const page of context?.pages() ?? []) {
        const snap = await page
          .locator('body')
          .ariaSnapshot({ timeout: 1500 })
          .catch((error) => 'Snapshot unavailable: ' + error.message)
        t.diagnostic(snap.replace(/[^\n]{150,}/g, (s) => s.slice(0, 130) + '...').slice(-2100))
      }
      t.diagnostic(JSON.stringify(server?.output.slice(-10) ?? []))
    }
    // Each resource is owned by this fixture; all cleanup is attempted, and no
    // later cleanup error replaces an earlier browser or host failure.
    for (const action of [
      () => browser?.close(),
      () => server?.stop(),
      () => home.dispose(),
      ...observations.map((observation) => () => observation.assertClean()),
      () => assert.deepEqual(hostErrors, [], 'Unexpected DSH Web exits'),
    ]) {
      try {
        await action()
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length)
      throw new AggregateError(failures, failures.map((error) => error.message).join('\n'))
  })
  browser = await launchBrowser()
  async function open(firstRun = false) {
    server = await startWeb(home)
    context = await browser.newContext({ viewport: { width: 1420, height: 960 }, locale: 'zh-CN' })
    context.setDefaultTimeout(12500)
    if (routeMux)
      await context.routeWebSocket((url) => url.pathname === '/api/remote.mux', routeMux)
    observations.push(pageDiagnostics(context))
    const activeContext = context
    server.failure.then(async (error) => {
      hostErrors.push(error.message)
      // Retire the failed host's browser context to interrupt pending UI waits.
      await activeContext.close().catch((closeError) => hostErrors.push(closeError.message))
    })
    const page = await context.newPage()
    await page.goto(server.url)
    if (firstRun) await button(page, '继续').click()
    return page
  }
  const page = await open(true)
  await button(page, '添加工作区').click()
  await button(page, 'project').click()
  await button(page, '打开').click()
  await visible(button(page, '选择工作区').filter({ hasText: 'project' }))
  await visible(button(page, 'dsh-shutter：开启'))
  async function events() {
    server.assertRunning()
    const data = await readFile(join(home.directory, 'requests.jsonl'), 'utf8')
    return data
      .slice(0, data.lastIndexOf('\n'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  }
  // Title generation is a separate DSH activity. Preserve its own complete trace
  // without counting it as a foreground, summary or decision request.
  async function requests() {
    return (await events()).filter((e) => e.event === 'started' && e.kind !== 'title')
  }
  const database = (id) =>
    join(home.root, 'shutter', 's' + Buffer.from(id).toString('hex') + '.sqlite')
  return {
    page,
    events,
    requests,
    expectRequestFailure: (...args) => observations.at(-1).expectRequestFailure(...args),
    async restart(whileStopped) {
      await context.close()
      await server.stop()
      await whileStopped?.(database)
      return open()
    },
    async configure(settings) {
      // Atomic replacement is the only test control read by the model.
      const file = join(home.directory, 'control.json')
      await writeFile(file + '.new', JSON.stringify(settings))
      await rename(file + '.new', file)
    },
    paused: (marker) =>
      until('model pause ' + marker, async () =>
        (await events()).find((e) => e.event === 'paused' && e.marker === marker),
      ),
    release: (marker) => writeFile(join(home.directory, 'release-' + marker), ''),
    async workspace() {
      const storage = JSON.parse(await readFile(join(home.root, 'storages/workspace.json'), 'utf8'))
      const { workspaces, environments } = storage.tables
      return Object.values(workspaces).find(
        (w) => environments[w.defaultEnvironmentId].resources[0].path === home.workspace,
      )
    },
    async databases() {
      const names = await readdir(join(home.root, 'shutter')).catch((e) => {
        if (e.code === 'ENOENT') return []
        throw e
      })
      return names
        .filter((name) => name.endsWith('.sqlite'))
        .map((name) => Buffer.from(name.slice(1, -7), 'hex').toString())
    },
    // Fault injection in this throwaway session only. The real writer still owns
    // the transaction and has to roll it back and report the original error.
    failSummaryInsert(id) {
      const db = new DatabaseSync(database(id), { readOnly: false, timeout: 2000 })
      try {
        db.exec(`CREATE TRIGGER reject_summary BEFORE INSERT ON summary_batches
          BEGIN SELECT RAISE(ABORT, 'test rejected summary insert'); END`)
      } finally {
        db.close()
      }
    },
    rows(id, sql) {
      const db = new DatabaseSync(database(id), {
        readOnly: true,
        timeout: 2000,
      })
      try {
        return db
          .prepare(sql)
          .all()
          .map((row) => ({ ...row }))
      } finally {
        db.close()
      }
    },
  }
}
