import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { button, text, launchBrowser } from './fixture.mjs'
import { pageDiagnostics } from './diagnostics.mjs'

test('Real browser diagnostics expose page exceptions, console errors and HTTP failures', async (t) => {
  const server = createServer((request, response) => {
    response.writeHead(request.url === '/unavailable' ? 503 : 200, { 'Content-Type': 'text/html' })
    response.end('<title>Harness diagnostics</title>')
  })
  server.listen(0, '127.0.0.1')
  t.after(
    () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  )
  await once(server, 'listening')
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await browser.newContext()
  const diagnostics = pageDiagnostics(context)
  const page = await context.newPage()
  const base = 'http://127.0.0.1:' + server.address().port
  await page.goto(base)
  await page.evaluate(() => console.error('fixture console failure'))
  const exception = page.waitForEvent('pageerror')
  await page.evaluate(() =>
    setTimeout(() => {
      throw new Error('fixture page failure')
    }, 0),
  )
  await exception
  await page.goto(base + '/unavailable')
  assert.ok(
    diagnostics.errors.some(
      (entry) => entry.kind === 'pageerror' && entry.message.includes('fixture page failure'),
    ),
  )
  assert.ok(
    diagnostics.errors.some(
      (entry) => entry.kind === 'console' && entry.message === 'fixture console failure',
    ),
  )
  assert.ok(diagnostics.errors.some((entry) => entry.kind === 'http' && entry.message === '503'))
  assert.throws(() => diagnostics.assertClean(), /Unexpected browser errors/)
})

test('Generic browser locators reject duplicate DOM and explicit scope selects the intended action', async (t) => {
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(1000)
  await page.setContent(
    '<div id="first"><button>同名操作</button><span>同名结果</span></div><div id="second"><button>同名操作</button><span>同名结果</span></div>',
  )
  await assert.rejects(button(page, '同名操作').click(), /strict mode violation/)
  await assert.rejects(
    text(page, '同名结果').waitFor({ state: 'visible' }),
    /strict mode violation/,
  )
  await button(page.locator('#second'), '同名操作').click()
  await text(page.locator('#second'), '同名结果').waitFor({ state: 'visible' })
})
