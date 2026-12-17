import assert from 'node:assert/strict'

// Observations belong to one fixture. Expectations are limited to the exact
// request and failure deliberately injected by the surrounding action.
export function pageDiagnostics(context) {
  const errors = []
  const expected = new Set()
  const record = (entry) => {
    for (const scope of expected) {
      if (entry.url !== scope.url) continue
      if (entry.kind === 'requestfailed' && entry.message === scope.errorText) {
        scope.observed++
        return
      }
      if (
        entry.kind === 'console' &&
        entry.message === 'Failed to load resource: ' + scope.errorText
      ) {
        if (++scope.consoleObserved === 1) return
      }
    }
    errors.push(entry)
  }
  context.on('page', (page) => {
    page.on('pageerror', (error) =>
      record({ kind: 'pageerror', message: error.stack ?? error.message, url: page.url() }),
    )
    page.on('console', (message) => {
      if (message.type() === 'error')
        record({ kind: 'console', message: message.text(), url: message.location().url })
    })
    page.on('response', (response) => {
      if (response.status() >= 500)
        record({ kind: 'http', message: String(response.status()), url: response.url() })
    })
    page.on('requestfailed', (request) =>
      record({ kind: 'requestfailed', message: request.failure()?.errorText, url: request.url() }),
    )
  })
  return {
    errors,
    assertClean() {
      assert.deepEqual(errors, [], 'Unexpected browser errors')
    },
    async expectRequestFailure(url, errorText, action) {
      const scope = { url, errorText, observed: 0, consoleObserved: 0 }
      // This set only owns a transient observation window, not application state.
      expected.add(scope)
      try {
        await action()
        assert.equal(scope.observed, 1, 'Expected exactly one injected request failure: ' + url)
      } finally {
        expected.delete(scope)
      }
    },
  }
}
