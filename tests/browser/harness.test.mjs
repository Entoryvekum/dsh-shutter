import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { startWebProcess } from './host.mjs'
import { pageDiagnostics } from './diagnostics.mjs'

const child = (script, options) =>
  startWebProcess(process.execPath, ['-e', script], { env: { PATH: process.env.PATH }, ...options })
const ready = "console.log('dsh web: http://127.0.0.1:12345/token');"

test('Host startup preserves nonzero exit logs and spawn errors', async () => {
  await assert.rejects(
    child("console.error('original startup failure'); process.exit(7)"),
    (error) => {
      assert.match(error.message, /original startup failure/)
      assert.match(error.message, /code=7/)
      return true
    },
  )
  await assert.rejects(
    startWebProcess('/missing-shutter-browser-command', [], { env: {} }),
    /failed to spawn.*ENOENT/,
  )
})

test(
  'Host startup timeout preserves output when forced cleanup also fails',
  { skip: process.platform === 'win32' && 'Requires a POSIX SIGTERM handler to delay shutdown' },
  async () => {
    await assert.rejects(
      child(
        "console.error('startup never ready'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
        {
          startupTimeoutMs: 1000,
          shutdownTimeoutMs: 100,
        },
      ),
      (error) => {
        assert.match(error.message, /startup timed out/)
        assert.match(error.message, /startup never ready/)
        assert.match(error.message, /did not shut down after SIGTERM/)
        return true
      },
    )
  },
)

for (const termination of [
  'process.exit(0)',
  'process.exit(9)',
  "process.kill(process.pid, 'SIGTERM')",
  "process.kill(process.pid, 'SIGKILL')",
]) {
  test('A running host promptly reports unexpected ' + termination, { timeout: 3000 }, async () => {
    const server = await child(
      ready + 'setTimeout(() => { console.error("runtime failure"); ' + termination + ' }, 100)',
    )
    const failure = await server.failure
    assert.match(failure.message, /exited unexpectedly/)
    assert.match(failure.message, /runtime failure/)
    assert.throws(() => server.assertRunning(), /exited unexpectedly/)
    await assert.rejects(server.stop(), /exited unexpectedly/)
  })
}

test('Host stop reaps once and accepts only its requested shutdown', async () => {
  const server = await child(ready + 'setInterval(() => {}, 1000)')
  const first = server.stop()
  assert.equal(first, server.stop())
  await first
  await server.stop()
})

test(
  'Host stop reports shutdown failure and preserves stderr',
  {
    skip:
      process.platform === 'win32' &&
      'Requires a POSIX SIGTERM handler to produce a shutdown error',
  },
  async () => {
    const server = await child(
      "process.on('SIGTERM', () => { console.error('cleanup failed'); process.exit(2) });" +
        ready +
        'setInterval(() => {}, 1000)',
    )
    await assert.rejects(server.stop(), /cleanup failed/)
  },
)

function observedPage() {
  const context = new EventEmitter()
  const diagnostics = pageDiagnostics(context)
  const page = new EventEmitter()
  page.url = () => 'http://test/chat'
  context.emit('page', page)
  return { page, diagnostics }
}
const consoleError = (page, text, url = 'http://test/api') =>
  page.emit('console', {
    type: () => 'error',
    text: () => text,
    location: () => ({ url }),
  })
const requestFailure = (page, url = 'http://test/api', errorText = 'net::ERR_FAILED') =>
  page.emit('requestfailed', {
    url: () => url,
    failure: () => ({ errorText }),
  })

test('Page exceptions, console errors, failed requests and 5xx each fail the fixture', async () => {
  for (const emit of [
    (page) => page.emit('pageerror', new Error('uncaught render failure')),
    (page) => consoleError(page, 'unexpected console failure'),
    (page) => requestFailure(page),
    (page) => page.emit('response', { status: () => 503, url: () => 'http://test/api' }),
  ]) {
    const { page, diagnostics } = observedPage()
    emit(page)
    assert.throws(() => diagnostics.assertClean(), /Unexpected browser errors/)
    assert.equal(diagnostics.errors.length, 1)
  }
})

test('A declared transport failure tolerates exactly the aborted request and its resource console error', async () => {
  const { page, diagnostics } = observedPage()
  await diagnostics.expectRequestFailure('http://test/api', 'net::ERR_FAILED', async () => {
    requestFailure(page)
    consoleError(page, 'Failed to load resource: net::ERR_FAILED')
  })
  diagnostics.assertClean()
  requestFailure(page)
  assert.throws(() => diagnostics.assertClean(), /Unexpected browser errors/)
})

test('An expected disconnect never hides page errors, another URL, another error or 5xx', async () => {
  const { page, diagnostics } = observedPage()
  await diagnostics.expectRequestFailure('http://test/api', 'net::ERR_FAILED', async () => {
    requestFailure(page)
    page.emit('pageerror', new Error('render failed during disconnect'))
    requestFailure(page, 'http://test/other')
    requestFailure(page, 'http://test/api', 'net::ERR_CONNECTION_REFUSED')
    consoleError(page, 'unexpected console failure')
    page.emit('response', { status: () => 500, url: () => 'http://test/api' })
  })
  assert.equal(diagnostics.errors.length, 5)
  assert.throws(() => diagnostics.assertClean(), /Unexpected browser errors/)
})

test('An expected failure must actually happen once', async () => {
  const { page, diagnostics } = observedPage()
  await assert.rejects(
    diagnostics.expectRequestFailure('http://test/api', 'net::ERR_FAILED', async () => {}),
    /exactly one/,
  )
  await assert.rejects(
    diagnostics.expectRequestFailure('http://test/api', 'net::ERR_FAILED', async () => {
      requestFailure(page)
      requestFailure(page)
    }),
    /exactly one/,
  )
})

test('A single injected failure does not excuse repeated resource console errors', async () => {
  const { page, diagnostics } = observedPage()
  await diagnostics.expectRequestFailure('http://test/api', 'net::ERR_FAILED', async () => {
    requestFailure(page)
    consoleError(page, 'Failed to load resource: net::ERR_FAILED')
    consoleError(page, 'Failed to load resource: net::ERR_FAILED')
  })
  assert.equal(diagnostics.errors.length, 1)
  assert.throws(() => diagnostics.assertClean(), /Unexpected browser errors/)
})

test(
  'Running-host failure includes final buffered stderr after stdio closes',
  { timeout: 3000 },
  async () => {
    const server = await child(
      ready +
        "setTimeout(() => process.stderr.write('buffered log\\n'.repeat(5000) + 'final shutdown evidence\\n', () => process.exit(8)), 50)",
    )
    const error = await server.failure
    assert.match(error.message, /final shutdown evidence/)
    assert.match(error.message, /code=8/)
    await assert.rejects(server.stop(), /final shutdown evidence/)
  },
)
