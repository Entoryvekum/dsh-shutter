import { activityId } from '../src/storage/primitives.js'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import * as React from 'react'
import { describe, expect, it } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ErrorChoice, UIError, UISnapshot } from '../src/ui/protocol.js'

function snapshot(notices: boolean): UISnapshot {
  return {
    activities: [], footers: [], admissions: [], publishedSessionIds: [],
    errors: notices ? [{
      id: 'error-one', owner: 'session', reference: null, stage: 'summary', message: 'model failed',
    }] : [],
    priceWarnings: notices ? [{
      id: 'price-one', owner: 'session', messageId: 'input-one',
      provider: 'provider', model: 'model', message: 'missing configured price',
    }] : [],
  }
}

/** Browser transport counterpart: the actual bundle owns acceptance, rows and shutdown order. */
async function fixture() {
  const code = await readFile(new URL('../dist/client.js', import.meta.url), 'utf8')
  let module: { factory: (require: (id: string) => object) => { apply(ctx: object): Promise<void> } } | undefined
  const trace: string[] = []
  const document = {
    createElement: () => ({ textContent: '', remove: () => { trace.push('style-remove') } }),
    head: { appendChild: () => { trace.push('style-add') } },
  }
  runInNewContext(code, {
    document,
    window: { __ModuleLoader__: { load: (value: typeof module) => { module = value } } },
  })
  const modules: Record<string, object> = {
    react: React,
    'react-dom': {},
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: 'button', Tooltip: 'tooltip', StateDot: 'i', IconBranchOutlineRegular: 'branch',
    },
  }
  const client = module!.factory(id => modules[id]!)
  const effects = new Map<string, () => void | Promise<void>>()
  const released = Promise.withResolvers<void>()
  type Item = { value: UISnapshot; accept(): void }
  let waiting = Promise.withResolvers<IteratorResult<Item>>()
  const stream = {
    [Symbol.asyncIterator]() { return this },
    next() { return waiting.promise },
    async dispose() {
      trace.push('stream-dispose')
      waiting.resolve({ done: true, value: undefined })
      await released.promise
      trace.push('stream-released')
    },
  }
  const ctx = {
    remote: {
      $mount: async () => { trace.push('mount') },
      $stream: () => { trace.push('stream-open'); return stream },
      shutterUI: { watch: async () => { throw new Error('Not used by this fixture') } },
    },
    async inject(_names: string[], install: (ctx: object) => void) {
      trace.push('inject')
      install(ctx)
    },
    uiSession: {
      registerPendingInteraction: () => {
        trace.push('pending-register')
        return (error: { key: string }) => {
          trace.push(`pending-add:${error.key}`)
          return () => { trace.push(`pending-remove:${error.key}`) }
        }
      },
    },
    uiConversation: { events: { register: (row: { kind: string }) => {
      trace.push(`price-add:${row.kind}`)
      return () => { trace.push(`price-remove:${row.kind}`) }
    } } },
    slots: {
      inject(name: string, register: () => unknown) { trace.push(`slot:${name}`); register() },
      register: (
        entry: { id?: string; key?: string; name: string },
      ) => {
        trace.push(`slot-entry:${entry.id ?? entry.key ?? entry.name}`)
        return () => {}
      },
    },
    effect(install: () => () => void | Promise<void>, name: string) {
      trace.push(`effect:${name}`)
      effects.set(name, install())
    },
  }
  await client.apply(ctx)
  return {
    trace, released,
    push(value: UISnapshot) {
      const accepted = Promise.withResolvers<void>()
      const prior = waiting
      waiting = Promise.withResolvers<IteratorResult<Item>>()
      prior.resolve({ done: false, value: { value, accept() { accepted.resolve() } } })
      return accepted.promise
    },
    close: () => Promise.resolve(effects.get('shutter.ui.stream()')!()),
    removeStyle: () => effects.get('shutter.ui.styles()')!(),
  }
}

/** Retain this exported panel's actual hook cells while driving its rendered button handlers. */
async function errorPanelFixture() {
  const code = await readFile(new URL('../dist/client.js', import.meta.url), 'utf8')
  let module: { factory: (require: (id: string) => object) => object } | undefined
  runInNewContext(code, {
    Error,
    window: { __ModuleLoader__: { load: (value: typeof module) => { module = value } } },
  })
  const cells = new Map<number, unknown>()
  let cursor = 0
  const hooks = {
    ...React,
    useRef(initial: unknown) {
      const index = cursor++
      if (!cells.has(index)) cells.set(index, { current: initial })
      return cells.get(index)
    },
    useState(initial: unknown) {
      const index = cursor++
      if (!cells.has(index)) cells.set(index, initial)
      return [cells.get(index), (value: unknown) => { cells.set(index, value) }]
    },
  }
  const modules: Record<string, object> = {
    react: hooks, 'react-dom': {},
    '@deepseek-ai/dsh-client-ui-primitives': { Button: 'button', Tooltip: 'span', StateDot: 'i' },
  }
  const client = module!.factory(id => modules[id]!) as {
    MaintenanceErrorPanel(props: { error: UIError; respond(choice: ErrorChoice): Promise<void> }): React.ReactElement
  }
  return (respond: (choice: ErrorChoice) => Promise<void>, reference: UIError['reference'] = null) => {
    cursor = 0
    const element = client.MaintenanceErrorPanel({
      error: { id: 'one', owner: 'session', reference, stage: reference?.kind === 'decision' ? 'decision' : 'summary', message: 'model failed' },
      respond,
    })
    const buttons = new Map<string, { onClick(): void; disabled: boolean }>()
    const text: string[] = []
    const inspect = (node: React.ReactNode): void => {
      if (typeof node === 'string') text.push(node)
      if (!React.isValidElement<{ children?: React.ReactNode; onClick(): void; disabled: boolean }>(node)) return
      if (node.type === 'button') buttons.set(String(node.props.children), node.props)
      React.Children.forEach(node.props.children, inspect)
    }
    inspect(element)
    return { text: text.join(''), button: (label: string) => buttons.get(label)! }
  }
}

describe('installed client stream and notice ownership', () => {
  it('shows the real task number only when supplied by the host', async () => {
    const draw = await errorPanelFixture(),
      respond = async () => {}
    expect(draw(respond).text).not.toContain('任务 #')
    for (const kind of ['summary', 'decision'] as const) {
      const { text } = draw(respond, { kind, taskStartActivityId: activityId(712) })
      expect(text).toContain('任务 #712')
      expect(text).toContain('model failed')
    }
  })
  it.each([
    [new RemoteError('gateway/bad-request', 'response refused', {}), '操作未提交'],
    [new RemoteError('gateway/internal', 'reply lost', {}), '操作结果尚未确认'],
    [new RemoteError('gateway/cancelled', 'caller stopped', {}), '操作结果尚未确认'],
    [new Error('no response'), '操作结果尚未确认'],
  ] as const)('serializes answers and reports only what the gateway proves for %s', async (cause, label) => {
    const draw = await errorPanelFixture()
    const response = Promise.withResolvers<void>()
    const calls: ErrorChoice[] = []
    const respond = async (choice: ErrorChoice) => {
      calls.push(choice)
      if (calls.length === 1) await response.promise
    }
    const first = draw(respond)
    first.button('重试').onClick()
    first.button('静默dsh-shutter').onClick()
    expect(calls).toEqual(['retry'])
    expect(draw(respond).button('重试').disabled).toBe(true)
    response.reject(cause)
    await response.promise.catch(() => {})
    await Promise.resolve()
    const failed = draw(respond)
    expect(failed.text).toContain(label + '：' + cause.message)
    expect(failed.button('重试').disabled).toBe(false)
    failed.button('静默dsh-shutter').onClick()
    expect(calls).toEqual(['retry', 'silence'])
  })

  it('installs in order and reuses each live notice row until its snapshot withdraws it', async () => {
    const f = await fixture()
    try {
      expect(f.trace.slice(0, 7)).toEqual([
        'mount', 'inject', 'pending-register', 'stream-open',
        'effect:shutter.ui.stream()', 'effect:shutter.ui.styles()', 'style-add',
      ])
      expect(f.trace.filter(value => value.startsWith('slot:'))).toHaveLength(7)
      expect(f.trace).toContain('slot:conversation.chat.assistant-actions')
      expect(f.trace).toContain('slot-entry:dsh-shutter-fork')
      await f.push(snapshot(true))
      await f.push(snapshot(true))
      expect(f.trace.filter(value => value === 'pending-add:error-one')).toHaveLength(1)
      expect(f.trace.filter(value => value === 'price-add:shutter-price-warning:price-one')).toHaveLength(1)
      await f.push(snapshot(false))
      expect(f.trace).toContain('pending-remove:error-one')
      expect(f.trace).toContain('price-remove:shutter-price-warning:price-one')
    } finally {
      f.released.resolve()
      await f.close()
      await f.removeStyle()
    }
  })

  it('withdraws pending interactions before joining stream shutdown and removes prices only afterward', async () => {
    const f = await fixture()
    let closing: Promise<void> | undefined
    try {
      await f.push(snapshot(true))
      let closed = false
      closing = f.close().then(() => { closed = true })
      expect(f.trace.at(-1)).toBe('stream-dispose')
      expect(f.trace.indexOf('pending-remove:error-one')).toBeLessThan(f.trace.indexOf('stream-dispose'))
      expect(f.trace).not.toContain('price-remove:shutter-price-warning:price-one')
      expect(closed).toBe(false)
      f.released.resolve()
      await closing
      expect(f.trace.slice(-2)).toEqual([
        'stream-released', 'price-remove:shutter-price-warning:price-one',
      ])
      expect(closed).toBe(true)
    } finally {
      f.released.resolve()
      await (closing ?? f.close())
      await f.removeStyle()
    }
  })
})
