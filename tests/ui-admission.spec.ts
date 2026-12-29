import ts from 'typescript'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import * as React from 'react'
import * as ReactJSX from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

interface ToggleProps { enabled: boolean; setEnabled: (enabled: boolean) => Promise<void> }
interface ButtonProps { disabled: boolean; 'aria-pressed': boolean; onClick: () => Promise<void> }

/** Production bundle with retained hook cells; tests drive real handlers and render their resulting markup. */
async function toggleFixture() {
  const code = await readFile(new URL('../dist/client.js', import.meta.url), 'utf8')
  let module: { factory: (require: (id: string) => object) => object } | undefined
  runInNewContext(code, { window: { __ModuleLoader__: { load: (value: typeof module) => { module = value } } } })
  const cells = new Map<number, unknown>()
  let cursor = 0
  const modules: Record<string, object> = {
    react: { ...React,
      useRef: (initial: unknown) => {
        const index = cursor++
        if (!cells.has(index)) cells.set(index, { current: initial })
        return cells.get(index)
      },
      useState: (initial: unknown) => {
        const index = cursor++
        if (!cells.has(index)) cells.set(index, initial)
        return [cells.get(index), (value: unknown) => { cells.set(index, value) }]
      },
    },
    'react-dom': {}, '@deepseek-ai/dsh-client-ui-primitives': {},
  }
  const { ShutterAdmissionToggle } = module!.factory(id => modules[id]!) as {
    ShutterAdmissionToggle: (props: ToggleProps) => React.ReactElement<{ children: React.ReactNode }>
  }
  return (props: ToggleProps) => {
    cursor = 0
    const element = ShutterAdmissionToggle(props)
    const button = React.Children.toArray(element.props.children).find(child => React.isValidElement(child) && child.type === 'button')
    if (!React.isValidElement<ButtonProps>(button)) throw new Error('Admission toggle has no button')
    return { element, button: button.props, html: renderToStaticMarkup(element) }
  }
}

/** Installed DSH layout code, with data sources and unrelated components supplied by the fixture. */
async function renderNativeNewSession(toggle: React.ReactNode, sessionId?: string, hero = true): Promise<string> {
  const entry = import.meta.resolve('@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationContent.tsx')
  const code = await readFile(new URL(entry), 'utf8')
  const { outputText } = ts.transpileModule(code, { fileName: 'ConversationContent.tsx', compilerOptions: {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } })
  const modules: Record<string, object> = {
    react: React, 'react/jsx-runtime': ReactJSX, clsx: () => '',
    './ConversationRoot.module.css': {default: {}},
    './EmptyHero.tsx': {WorkspaceChip: () => React.createElement('button', null, '文件夹'), HeroShell: () => null, workspaceLabel: () => 'workspace'},
    '@deepseek-ai/dsh-api-workspace-controller/default-workspace': {workspaceDisplayTitle: (title: string) => title},
  }
  const render = runInNewContext(outputText + '\nexports.ConversationContent', {
    exports: {}, require: (name: string) => modules[name],
  }) as React.ComponentType<Record<string, unknown>>
  return renderToStaticMarkup(React.createElement(render, {
    sessionId, hero, phase: hero ? 'hero' : 'active',
    useSession: () => sessionId === undefined ? undefined : {},
    useSessionStatus: () => undefined, useSessions: () => undefined, useInput: () => undefined,
    useComposerBlock: () => undefined, useWorkspaceMark: () => false,
    useWorkspaces: () => ({ phase: 'ready', items: sessionId === undefined ? []
      : [{ workspaceId: 'workspace', title: 'workspace', sessionIds: [sessionId] }] }),
    useFactorySlot: () => () => null, // Session views and resize controls are outside this layout assertion.
    renderSlot: (name: string, _owner: unknown, options?: {children: React.ReactNode}) => name === 'conversation.hero.frame' ? options?.children
      : name === 'conversation.hero.agentPreset' ? React.createElement('button', null, '模式')
      : name === 'conversation.hero.options' ? toggle : null,
    renderSlotChain: (_name: string, _owner: unknown, options: { fallback: React.ReactNode }) => options.fallback,
    selectWorkspace: async () => {}, t: (key: string) => key,
  }))
}

describe('New Session Shutter control', () => {
  it('renders only the icon and current label, and serializes explicit changes without guessing the host result', async () => {
    const draw = await toggleFixture(), release = Promise.withResolvers<void>()
    const setEnabled = vi.fn(async (_enabled: boolean) => release.promise)
    const props = { enabled: true, setEnabled }
    const initial = draw(props)
    expect(initial.html).toContain('<svg')
    expect(initial.html).toContain('开启')
    expect(initial.button['aria-pressed']).toBe(true)
    const first = initial.button.onClick(), duplicate = initial.button.onClick()
    expect(setEnabled).toHaveBeenCalledExactlyOnceWith(false)
    const submitting = draw(props)
    expect(submitting.button.disabled).toBe(true)
    expect(submitting.button['aria-pressed']).toBe(true)
    release.resolve(); await Promise.all([first, duplicate])
    expect(draw(props).button['aria-pressed']).toBe(true) // An RPC acknowledgement is not a new snapshot.
    const disabled = draw({ ...props, enabled: false })
    expect(disabled.html).toContain('关闭')
    expect(disabled.button.disabled).toBe(false)
    expect(disabled.button['aria-pressed']).toBe(false)
    await disabled.button.onClick()
    expect(setEnabled).toHaveBeenLastCalledWith(true)
  })

  it('reports a rejected change, keeps the confirmed choice, and allows a fresh attempt', async () => {
    const draw = await toggleFixture()
    const setEnabled = vi.fn().mockRejectedValueOnce(new Error('choice already locked')).mockResolvedValue(undefined)
    const props = { enabled: true, setEnabled }
    await draw(props).button.onClick()
    const failed = draw(props)
    expect(failed.html).toContain('role="alert"')
    expect(failed.html).toContain('choice already locked')
    expect(failed.button['aria-pressed']).toBe(true)
    expect(failed.button.disabled).toBe(false)
    await failed.button.onClick()
    expect(draw(props).html).not.toContain('role="alert"')
  })

  it('occupies the native row after the folder and mode controls, before the first input rather than the footer', async () => {
    const draw = await toggleFixture(), toggle = draw({ enabled: true, setEnabled: async () => {} }).element
    const html = await renderNativeNewSession(toggle, 'blank-session')
    expect(html.indexOf('文件夹')).toBeGreaterThanOrEqual(0)
    expect(html.indexOf('模式')).toBeGreaterThan(html.indexOf('文件夹'))
    expect(html.indexOf('shutter-admission-toggle')).toBeGreaterThan(html.indexOf('模式'))
    expect(html).toContain('开启')
    expect(await renderNativeNewSession(toggle)).not.toContain('shutter-admission-toggle')
    expect(await renderNativeNewSession(toggle, 'active-session', false)).not.toContain('shutter-admission-toggle')
  })
})
