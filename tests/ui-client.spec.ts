import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { activityId } from '../src/storage/primitives.js'
import { projectActivities } from '../src/ui/projection.js'
import { rawSeq } from '../src/storage/primitives.js'
import { ActivitySchema, activityCopy } from '../src/ui/activity.js'
import { errorCopy, UISnapshotSchema, uiDescriptors } from '../src/ui/protocol.js'
import type { Activity } from '../src/ui/activity.js'
import type { UIFooter } from '../src/ui/protocol.js'
import type { UIFooterView } from '../src/ui/view.js'

const running: Activity = {id:'job',owner:'session',reference:{kind:'summary',taskStartActivityId:activityId(4)},status:'running'}
interface StatusButton { disabled?: boolean; onClick: () => Promise<void> | void }

/** Actual built footer with a controlled hook/DOM boundary. Dependency effects run after
 * render, so a live prop update can expose accidental modal cancellation. Not a browser renderer. */
async function statusModalFixture() {
  const code = await readFile(new URL('../dist/client.js', import.meta.url), 'utf8')
  let module: { factory: (require: (id: string) => object) => object } | undefined
  const document = Object.assign(new EventTarget(), { body: {} })
  runInNewContext(code, { Error, AbortController, AbortSignal, document, window: { __ModuleLoader__: { load: (value: typeof module) => { module = value } } } })
  const cells = new Map<number, unknown>(), read = Promise.withResolvers<{ text: string; more?: () => Promise<{ text: string }> }>()
  const effects = new Map<number, { dependencies: React.DependencyList | undefined; cleanup: ReturnType<React.EffectCallback> }>()
  const scheduled: (() => void)[] = []
  const writeClipboard = vi.fn<(text: string) => Promise<boolean>>().mockResolvedValue(true)
  const buttons = new Map<string, StatusButton>()
  let cursor = 0, changed = false, readingSignal: AbortSignal | undefined
  const readDetails = vi.fn((signal: AbortSignal) => { readingSignal = signal; return read.promise })
  let reader: (signal: AbortSignal) => typeof read.promise = readDetails
  let retry:()=>Promise<void>=async()=>{},source=new AbortController()
  const requestRollover = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  let footer: UIFooterView = { owner: 's', state: 'normal', statistics: null, stale: false, retryActive: false, retryable: false }
  const modules: Record<string, object> = {
    react: { ...React,
      createElement: (type: React.ElementType, props: Record<string, unknown> | null, ...children: React.ReactNode[]) => {
        if (type === 'button' && typeof props?.className === 'string') {
          for (const name of props.className.split(' ')) buttons.set(name, props as unknown as StatusButton)
        }
        return React.createElement(type, props, ...children)
      },
      useState: (initial: unknown) => {
        const index = cursor++
        if (!cells.has(index)) cells.set(index, index === 0 ? true : initial) // Open the footer panel.
        return [cells.get(index), (value: unknown) => {
          const next = typeof value === 'function' ? value(cells.get(index)) : value
          if (!Object.is(cells.get(index), next)) { cells.set(index, next); changed = true }
        }]
      },
      useRef: (initial: unknown) => {
        const index = cursor++
        if (!cells.has(index)) cells.set(index, { current: initial })
        return cells.get(index)
      },
      useLayoutEffect: () => {}, useEffect: (effect: React.EffectCallback, dependencies?: React.DependencyList) => {
        const index = cursor++, previous = effects.get(index)
        if (previous?.dependencies !== undefined && dependencies !== undefined
          && dependencies.length === previous.dependencies.length
          && dependencies.every((value, offset) => Object.is(value, previous.dependencies![offset]))) return
        scheduled.push(() => {
          if (typeof previous?.cleanup === 'function') previous.cleanup()
          effects.set(index, { dependencies, cleanup: effect() })
        })
      }, useId: () => 'footer',
    },
    'react-dom': { createPortal: (node: React.ReactNode) => node },
    '@deepseek-ai/dsh-client-ui-primitives': { writeClipboard,
      useDismissOnOutsidePointer: () => {},
      IconCopyOutlineRegular: () => null, IconCloseOutlineRegular: () => null,
      IconWarningOutlineRegular: () => null,
      Tooltip: ({children}:{children:React.ReactNode})=>children,
      Modal: ({ title, children }: { title: string; children: React.ReactNode }) => React.createElement('div', { role: 'dialog', 'aria-label': title }, children),
      MarkdownText: ({ text }: { text: string }) => React.createElement('pre', null, text),
    },
  }
  const { ShutterFooter } = module!.factory(id => modules[id]!) as {
    ShutterFooter: React.FunctionComponent<{ footer: UIFooterView; requestRollover: () => Promise<void>; retry: () => Promise<void>; readDetails: (signal: AbortSignal) => typeof read.promise;sourceSignal?:AbortSignal }>
  }
  const draw = (update: Partial<UIFooterView> = {}) => {
    footer = { ...footer, ...update }
    let markup = '', renders = 0
    do {
      if (++renders > 10) throw new Error('Footer effects did not settle')
      changed = false; cursor = 0; buttons.clear()
      markup = renderToStaticMarkup(React.createElement(ShutterFooter, {
        footer, retry, requestRollover, readDetails: reader,sourceSignal:source.signal,
      }))
      for (const effect of scheduled.splice(0)) effect()
    } while (changed)
    return markup
  }
  const unmount = () => {
    for (const { cleanup } of [...effects.values()].reverse()) if (typeof cleanup === 'function') cleanup()
    effects.clear()
  }
  return { draw, read, readDetails, writeClipboard, unmount, requestRollover,
    setRetry(next:typeof retry){retry=next},replaceSource(){source.abort(new Error('actual reader withdrawn'));source=new AbortController()},
    setReader(next: typeof reader) { reader = next },
    get signal() { return readingSignal }, button: (name: string) => {
    const button = buttons.get(`shutter-${name}`)
    if (button === undefined) throw new Error(`Missing Shutter button: ${name}`)
    return button
  } }
}

describe('maintenance frontend contracts',()=>{
  it('reports registration separately from retry and retires the receipt with its reader', async () => {
    const ui = await statusModalFixture()
    try {
      const response = Promise.withResolvers<void>()
      ui.requestRollover.mockReturnValueOnce(response.promise)
      expect(ui.draw({canRequestRollover:true})).toContain('手动压缩')
      const button = ui.button('footer-rollover')
      button.onClick()
      button.onClick()
      expect(ui.requestRollover).toHaveBeenCalledTimes(1)
      expect(ui.draw()).toContain('登记中')
      expect(ui.draw()).not.toContain('正在重试')
      response.resolve()
      await vi.waitFor(() => expect(ui.draw()).toContain('已登记，下次请求时处理'))
      ui.replaceSource()
      expect(ui.draw()).not.toContain('已登记')
      ui.requestRollover.mockRejectedValueOnce(new Error('transport failed'))
      ui.button('footer-rollover').onClick()
      await vi.waitFor(() => expect(ui.draw()).toContain('压缩请求未确认：transport failed'))
      const offline = ui.draw({canRequestRollover:false, state:'silenced', retryable:false, exhausted:false})
      expect(offline).toContain('data-color="yellow"')
      expect(offline).not.toContain('手动压缩')
    } finally { ui.unmount() }
  })

  it.each(['normal','working','disabled','retrying'] as const)('retires browser retry diagnostics after real %s state',async state=>{
    const ui=await statusModalFixture()
    try {
      ui.setRetry(async()=>{throw new Error('transport acknowledgement lost')})
      ui.draw({state:'silenced',retryable:true})
      ui.button('footer-retry').onClick()
      await vi.waitFor(()=>expect(ui.draw()).toContain('恢复请求未确认'))
      const failed=ui.draw()
      expect(failed).toContain('恢复请求未确认');expect(failed).toContain('transport acknowledgement lost')
      expect(failed).not.toContain('操作未提交')
      expect(ui.draw({state,retryActive:state==='retrying'})).not.toContain('transport acknowledgement lost')
      expect(ui.draw({state:'silenced',retryActive:false,retryable:true})).not.toContain('transport acknowledgement lost')
    }finally{ui.unmount()}
  })
  it('cancels only the retired source action waiter and rejects its late diagnostic on a new reader',async()=>{
    const ui=await statusModalFixture(),reply=Promise.withResolvers<void>()
    try {
      ui.setRetry(()=>reply.promise);ui.draw({state:'silenced',retryable:true})
      ui.button('footer-retry').onClick()
      ui.replaceSource();ui.draw()
      await vi.waitFor(()=>expect(ui.draw()).toContain('shutter-footer-retry'))
      reply.reject(new Error('late transport failure'))
      await Promise.resolve()
      expect(ui.draw()).not.toContain('late transport failure')
      expect(ui.draw()).toContain('shutter-footer-retry')
    }finally{reply.resolve();ui.unmount()}
  })
  it('does not issue a new recovery RPC from a retired reader button',async()=>{
    const ui=await statusModalFixture(),retry=vi.fn<()=>Promise<void>>().mockResolvedValue(undefined)
    try {
      ui.setRetry(retry);ui.draw({state:'silenced',retryable:true})
      const old=ui.button('footer-retry')
      ui.replaceSource();old.onClick()
      await Promise.resolve()
      expect(retry).not.toHaveBeenCalled()
      expect(ui.draw()).not.toContain('恢复请求未确认')
    }finally{ui.unmount()}
  })
  it('retires a late retry acknowledgement from an earlier silence on the same reader',async()=>{
    const ui=await statusModalFixture(),reply=Promise.withResolvers<void>()
    try {
      ui.setRetry(()=>reply.promise)
      ui.draw({state:'silenced',retryable:true,maintenanceInstructionActivityId:1})
      ui.button('footer-retry').onClick();ui.draw()
      ui.draw({maintenanceInstructionActivityId:2})
      await vi.waitFor(()=>expect(ui.draw()).toContain('shutter-footer-retry'))
      reply.reject(new Error('old silence acknowledgement lost'))
      await Promise.resolve()
      expect(ui.draw()).not.toContain('old silence acknowledgement lost')
    }finally{reply.resolve();ui.unmount()}
  })
  it('shows one decision row and only real completion can finish a partial compression',()=>{
    const anchor={seq:rawSeq(3),eventType:'user/message',eventHash:'a'.repeat(64),activityId:activityId(5)}
    const startActivityId=activityId(9),endActivityId=activityId(11)
    const task={startActivityId,endActivityId,anchor,contextMeasurementActivityId:activityId(7),compression:null}
    const preview=projectActivities('session',[],[task],[])
    expect(preview.map(row=>[row.activity.reference.kind,row.activity.status])).toEqual([['decision','completed']])
    const compression={decisionActivityId:endActivityId,authorizedTargets:2,receivedTargets:1,before:null,completion:null}
    const partial=projectActivities('session',[],[{...task,compression}],[])
    expect(partial.map(row=>[row.activity.reference.kind,row.activity.status])).toEqual([['compression','incomplete']])
    const other={...partial[0]!.activity,owner:'other',status:'running' as const}
    expect(projectActivities('session',[],[{...task,compression}],[other])[0]!.activity.status).toBe('incomplete')
    const completion={receipt:{...anchor,seq:rawSeq(6),activityId:activityId(16)},afterMeasurementActivityId:activityId(17),inputTokens:22}
    const done=projectActivities('session',[],[{...task,compression:{...compression,receivedTargets:2,completion}}],[])
    expect(done.map(row=>[row.anchor.seq,row.activity.reference.kind,row.activity.status])).toEqual([[6,'compression','completed']])
  })
  it('validates snapshots and keeps exact approved status labels, error buttons and descriptive tooltips',()=>{
    expect(()=>ActivitySchema.parse({...running,summary:'uncommitted'})).toThrow()
    expect(()=>UISnapshotSchema.parse({activities:[],errors:[{id:'x'}]})).toThrow()
    expect(activityCopy).toEqual({summary:{running:'正在异步撰写摘要',completed:'异步摘要已完成',incomplete:'摘要尚未完成'},decision:{running:'正在决策',completed:'决策完成',incomplete:'决定尚未完成'},compression:{running:'正在压缩上下文',completed:'上下文已压缩',incomplete:'压缩尚未完成'}})
    expect(errorCopy.retry).toBe('重试');expect(errorCopy.silence).toBe('静默dsh-shutter')
    expect(errorCopy.retryDescription).toContain('已完成');expect(errorCopy.silenceDescription).toContain('不再启动')
    expect(uiDescriptors.every(v=>v.result.mode==='strict'&&v.parameters.every(p=>p.codec.mode==='strict'))).toBe(true)
  })
  it('loads the real module-table bundle using only native frontend dependencies',async()=>{
    const code=await readFile(new URL('../dist/client.js',import.meta.url),'utf8')
    let registered:{id:string;factory:(require:(id:string)=>object)=>object}|undefined
    runInNewContext(code,{window:{__ModuleLoader__:{load:(value:typeof registered)=>{registered=value}}}})
    expect(registered!.id).toBe('dsh-shutter')
    const dependencies:string[]=[]
    const exports=registered!.factory(id=>{dependencies.push(id);return {}}) as {apply:unknown;inject:unknown;MaintenanceErrorPanel:unknown;ShutterFooter:unknown}
    expect(exports.apply).toBeTypeOf('function');expect(exports.MaintenanceErrorPanel).toBeTypeOf('function');expect(exports.ShutterFooter).toBeTypeOf('function')
    expect(exports.inject).toEqual(['remote','uiSession','uiConversation','slots','sessions','uiWorkspace'])
    expect([...new Set(dependencies)].sort()).toEqual(['@deepseek-ai/dsh-client-ui-primitives','react','react-dom'])
    expect(code).not.toContain('ShutterStartup');expect(code).not.toContain('BlockStore')
  })
  it('renders retrying as plain status for local and remote retries, and restores the button only after failure',async()=>{
    const code=await readFile(new URL('../dist/client.js',import.meta.url),'utf8')
    let registered:{factory:(require:(id:string)=>object)=>object}|undefined
    runInNewContext(code,{AbortController,document:{body:{}},window:{__ModuleLoader__:{load:(value:typeof registered)=>{registered=value}}}})
    // Seed an open dialog and browser request ownership; the production component
    // and React's renderer supply all markup and state-to-control decisions.
    let stateIndex=0, submitting=false
    const tooltipLabels:string[]=[]
    const modules:Record<string,object>={
      react:{...React,useState:()=>{const index=stateIndex++;return[index===0?true:index===1?submitting:undefined,()=>{}]},
        useRef:(initial:unknown)=>({current:initial}),useId:()=> 'footer',useLayoutEffect:()=>{},useEffect:()=>{}},
      'react-dom':{createPortal:(node:React.ReactNode)=>node},
      '@deepseek-ai/dsh-client-ui-primitives':{useDismissOnOutsidePointer:()=>{},
        IconWarningOutlineRegular:()=>React.createElement('svg',{'data-native-warning':true}),
        Tooltip:({children,label}:{children:React.ReactNode;label:string})=>{tooltipLabels.push(label);return children}},
    }
    const component=registered!.factory(id=>modules[id]!) as {ShutterFooter:(props:{footer:UIFooterView;retry:()=>Promise<void>})=>React.ReactNode}
    const base:UIFooter={owner:'s',statistics:null,stale:false,state:'silenced',retryActive:false,retryable:true}
    const render=(footer:UIFooterView,local=false)=>{stateIndex=0;submitting=local;tooltipLabels.length=0;return renderToStaticMarkup(component.ShutterFooter({footer,retry:async()=>{}}))}
    const remote=render({...base,state:'retrying',retryActive:true,retryable:false})
    expect(remote).toContain('正在重试');expect(remote).toContain('data-spinning="true"');expect(remote).not.toContain('class="shutter-footer-retry"')
    expect(remote).toContain('详细状态')
    const local=render(base,true)
    expect(local).toContain('正在重试');expect(local).not.toContain('class="shutter-footer-retry"')
    const failedRetry=render({...base,message:'offline'})
    expect(failedRetry).toContain('class="shutter-footer-retry"');expect(failedRetry).toContain('data-spinning="false"');expect(failedRetry).not.toContain('正在重试')
    const fatal=render({...base,state:'disabled',retryable:false,message:'underlying core fault'},true)
    expect(fatal).toContain('data-color="red"');expect(fatal).toContain('data-kind="error"');expect(fatal).toContain('data-native-warning="true"');expect(fatal).toContain('停用')
    expect(fatal).not.toContain('class="shutter-footer-retry"');expect(fatal).not.toContain('正在重试')
    expect(tooltipLabels).toEqual(['underlying core fault'])
    expect(fatal).toContain('underlying core fault')
    expect(fatal).not.toContain('详细状态')
    expect(fatal).not.toContain('data-shutter-stat')
    const limit=render({...base,retryable:false,message:'上下文管理已触顶'},true)
    expect(limit).toContain('data-color="red"');expect(limit).toContain('data-kind="dot"');expect(limit).toContain('静默')
    expect(limit).not.toContain('data-native-warning');expect(limit).not.toContain('class="shutter-footer-retry"');expect(limit).not.toContain('正在重试')
    expect(tooltipLabels).toEqual(['上下文管理已触顶'])
    const unavailable=render({...base,state:'unavailable',retryable:false})
    expect(unavailable).toContain('shutter-footer-pill');expect(unavailable).toContain('不可用')
    expect(unavailable).toContain('data-color="gray"');expect(unavailable).toContain('data-kind="dot"')
    expect(unavailable).not.toContain('data-shutter-stat');expect(unavailable).not.toContain('详细状态')
    expect(unavailable).not.toContain('shutter-footer-toggle')
    const waiting=render({...base,state:'waiting',retryable:false})
    expect(waiting).toContain('等待中');expect(waiting).not.toContain('aria-pressed')
    expect(waiting).toContain('data-color="gray"');expect(waiting).toContain('data-spinning="true"')
    expect(waiting).not.toContain('data-shutter-stat');expect(waiting).not.toContain('详细状态')
    for (const [state, label] of [['loading', '正在读取状态'], ['reconnecting', '正在重连']] as const) {
      const html = render({ ...base, state })
      expect(html).toContain(label); expect(html).toContain('data-spinning="true"')
      expect(html).not.toContain('data-shutter-stat'); expect(html).not.toContain('详细状态')
      expect(html).not.toContain('shutter-footer-toggle'); expect(html).not.toContain('不可用')
    }
    const failed = render({ ...base, state: 'subscription-error', message: 'status endpoint refused' })
    expect(failed).toContain('状态订阅失败'); expect(failed).toContain('data-color="red"')
    expect(failed).toContain('role="alert"'); expect(failed).toContain('status endpoint refused')
    expect(failed).not.toContain('data-shutter-stat'); expect(failed).not.toContain('详细状态')
    expect(failed).not.toContain('不可用'); expect(failed).not.toContain('对话已不再维护')
  })

  it('copies the entire displayed Markdown once per click, reports accepted writes, and retries clipboard rejection', async () => {
    const ui = await statusModalFixture()
    ui.draw(); ui.button('footer-details-button').onClick()
    expect(ui.draw()).toContain('正在读取详细状态')
    expect(ui.button('status-copy').disabled).toBe(true)
    await ui.button('status-copy').onClick()
    expect(ui.writeClipboard).not.toHaveBeenCalled()
    const markdown = '### Block\n\n| Block ID | raw |\n|---|---|\n| 1 | 1200 |\n\n### 摘要\n\n完整提交\n\n### 压缩\n\n1000 → 500\n'
    ui.read.resolve({ text: markdown }); await ui.read.promise
    const ready = ui.draw()
    expect(ready.indexOf('shutter-status-copy')).toBeGreaterThan(ready.indexOf('<h2>dsh-shutter 详细状态</h2>'))
    expect(ready).toContain('<pre>' + markdown + '</pre>')
    expect(ui.button('status-copy').disabled).toBe(false)
    const pending = Promise.withResolvers<boolean>()
    ui.writeClipboard.mockReturnValueOnce(pending.promise)
    const copy = ui.button('status-copy'), first = copy.onClick()
    await copy.onClick()
    expect(ui.writeClipboard).toHaveBeenCalledExactlyOnceWith(markdown)
    expect(ui.draw()).toContain('复制中…')
    expect(ui.button('status-copy').disabled).toBe(true)
    pending.resolve(true); await first
    expect(ui.draw()).toContain('已复制')
    ui.writeClipboard.mockResolvedValueOnce(false)
    await ui.button('status-copy').onClick()
    const failed = ui.draw()
    expect(failed).toContain('复制失败，重试'); expect(failed).not.toContain('已复制')
    expect(ui.button('status-copy').disabled).toBe(false)
    await ui.button('status-copy').onClick()
    expect(ui.draw()).toContain('已复制')
    expect(ui.writeClipboard.mock.calls).toEqual([[markdown], [markdown], [markdown]])
    ui.button('status-close').onClick()
    expect(ui.draw()).not.toContain('aria-label="dsh-shutter 详细状态"')
  })

  it('revokes a closed modal before the actual cold reply and drops its late body', async () => {
    const ui = await statusModalFixture()
    ui.draw(); ui.button('footer-details-button').onClick()
    expect(ui.draw()).toContain('正在读取详细状态')
    ui.button('status-close').onClick()
    expect(ui.signal?.aborted).toBe(true)
    ui.read.resolve({ text: 'late original body' }); await ui.read.promise
    const closed = ui.draw()
    expect(closed).not.toContain('late original body')
    expect(closed).not.toContain('aria-label="dsh-shutter 详细状态"')
    expect(ui.writeClipboard).not.toHaveBeenCalled()
  })
  it('keeps copying unavailable when the status query fails', async () => {
    const ui = await statusModalFixture()
    ui.draw(); ui.button('footer-details-button').onClick()
    ui.read.reject(new Error('status read failed')); await ui.read.promise.catch(() => {})
    const failed = ui.draw()
    expect(failed).toContain('读取失败：status read failed')
    expect(failed).toContain('role="alert"')
    expect(ui.button('status-copy').disabled).toBe(true)
    await ui.button('status-copy').onClick()
    expect(ui.writeClipboard).not.toHaveBeenCalled()
  })

  it('keeps the visible report through a failed next page, retries and copies the expanded text', async () => {
    const ui = await statusModalFixture()
    try {
      ui.draw()
      ui.button('footer-details-button').onClick()
      ui.draw()
      const more = vi
        .fn<() => Promise<{ text: string }>>()
        .mockRejectedValueOnce(new Error('page unavailable'))
        .mockResolvedValueOnce({ text: 'first and second' })
      ui.read.resolve({ text: 'first', more })
      await ui.read.promise
      ui.draw()
      await ui.button('status-more').onClick()
      const failed = ui.draw()
      expect(failed).toContain('page unavailable')
      expect(failed).toContain('first')
      await ui.button('status-more').onClick()
      expect(ui.draw()).toContain('first and second')
      await ui.button('status-copy').onClick()
      expect(ui.writeClipboard).toHaveBeenCalledExactlyOnceWith('first and second')
      expect(more).toHaveBeenCalledTimes(2)
    } finally {
      ui.unmount()
    }
  })

  it('keeps the displayed selection when a foreground refresh replaces the read callback', async () => {
    const ui = await statusModalFixture(), next = vi.fn(async () => ({ text: 'new status' }))
    try {
      ui.draw(); ui.button('footer-details-button').onClick()
      ui.read.resolve({ text: 'the status opened by the user' }); await ui.read.promise
      expect(ui.draw()).toContain('the status opened by the user')
      ui.setReader(next)
      const updated = ui.draw({ state: 'working' })
      expect(updated).toContain('aria-label="dsh-shutter 详细状态"')
      expect(updated).toContain('the status opened by the user')
      expect(ui.signal?.aborted).toBe(false)
      expect(ui.readDetails).toHaveBeenCalledOnce(); expect(next).not.toHaveBeenCalled()
      await ui.button('status-copy').onClick()
      expect(ui.writeClipboard).toHaveBeenCalledExactlyOnceWith('the status opened by the user')
    } finally { ui.unmount() }
  })

  it.each(['loading', 'reconnecting', 'subscription-error', 'unavailable', 'disabled'] as const)(
    'keeps an already loaded modal readable while the footer becomes %s', async state => {
      const ui = await statusModalFixture()
      try {
        ui.draw(); ui.button('footer-details-button').onClick()
        ui.read.resolve({ text: 'selected status' }); await ui.read.promise; ui.draw()
        const updated = ui.draw({ state })
        expect(updated).toContain('aria-label="dsh-shutter 详细状态"')
        expect(updated).toContain('selected status'); expect(ui.signal?.aborted).toBe(false)
        expect(ui.readDetails).toHaveBeenCalledOnce()
        ui.button('status-close').onClick()
        expect(ui.signal?.aborted).toBe(true)
        expect(ui.draw()).not.toContain('aria-label="dsh-shutter 详细状态"')
      } finally { ui.unmount() }
    },
  )

  it('keeps the modal open while its own selected read reports a source failure', async () => {
    const ui = await statusModalFixture(), next = vi.fn(async () => ({ text: 'replacement must not be queried' }))
    try {
      ui.draw(); ui.button('footer-details-button').onClick(); ui.draw()
      ui.setReader(next)
      expect(ui.draw({ state: 'loading' })).toContain('正在读取详细状态')
      expect(ui.signal?.aborted).toBe(false)
      ui.read.reject(new Error('Selected Session source was withdrawn')); await ui.read.promise.catch(() => {})
      const failed = ui.draw({ state: 'subscription-error' })
      expect(failed).toContain('aria-label="dsh-shutter 详细状态"')
      expect(failed).toContain('读取失败：Selected Session source was withdrawn')
      expect(ui.button('status-copy').disabled).toBe(true); expect(next).not.toHaveBeenCalled()
    } finally { ui.unmount() }
  })

  it.each([false, true])(
    'revokes the selected modal on same-ID reader replacement (loaded=%s)',
    async (loaded) => {
      const ui = await statusModalFixture()
      try {
        ui.draw()
        ui.button('footer-details-button').onClick()
        ui.draw()
        if (loaded) {
          ui.read.resolve({ text: 'old source' })
          await ui.read.promise
          expect(ui.draw()).toContain('old source')
        }
        ui.replaceSource()
        expect(ui.signal?.aborted).toBe(true)
        ui.read.resolve({ text: 'old source' })
        await ui.read.promise
        const current = ui.draw()
        expect(current).not.toContain('old source')
        expect(current).not.toContain('shutter-status-modal')
      } finally {
        ui.unmount()
      }
    },
  )

  it('cancels the selected pending modal read on component unmount', async () => {
    const ui = await statusModalFixture()
    ui.draw(); ui.button('footer-details-button').onClick(); ui.draw()
    expect(ui.signal?.aborted).toBe(false)
    ui.unmount(); expect(ui.signal?.aborted).toBe(true)
    ui.read.resolve({ text: 'late status after leaving the session' }); await ui.read.promise
    expect(ui.writeClipboard).not.toHaveBeenCalled()
  })
})
