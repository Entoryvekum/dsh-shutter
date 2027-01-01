import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ChatNode, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  createElement as h,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  Button,
  Tooltip,
  StateDot,
  IconBranchOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { ShutterFooter } from './footer.js'
import { ShutterAdmissionToggle } from './admission-toggle.js'
import { ShutterActivityRow, ShutterPriceWarningRow } from './rows.js'
import { readFooter, submissionFailure, subscriptionEnded } from './view.js'
import { SessionReadView } from './session-read.js'
import type { Activity } from './activity.js'
import type { SessionReadSnapshot } from './view.js'
import { projectActivities, timelineEvents, timelineDefinition } from './projection.js'
import type { StatusPages } from './host-status.js'
import type { StatusDocument } from './footer.js'
import { formatStatusMarkdown, formatStatusContinuation, formatStatusSources } from './status.js'
import { TaskRow } from './task-row.js'
import { priceWarningDefinition } from './price-warning.js'
import type { UISubscription } from './view.js'
import { activityStyles, errorStyles, footerStyles, admissionStyles } from './styles.js'
import { errorCopy, uiContribution, UISnapshotSchema } from './protocol.js'
import type { UIError, UISnapshot, ErrorChoice } from './protocol.js'

interface PendingError {
  readonly key: string
  readonly kind: 'shutter-error'
  readonly sessionId: SessionId
  readonly error: UIError
}
declare module '@deepseek-ai/dsh-client-ui-session/client' {
  interface SessionPendingInteractionMap {
    'shutter-error': PendingError
  }
}

/** Native approval-panel presentation with Shutter-specific choices; no permission grant is requested. */
export function MaintenanceErrorPanel({
  error,
  respond,
}: {
  error: UIError
  respond: (choice: ErrorChoice) => Promise<void>
}) {
  const locked = useRef(false)
  const [waiting, setWaiting] = useState(false)
  const [failure, setFailure] = useState<string>()
  // The ref and React state serialize this panel's transient request; the host owns acceptance.
  const answer = async (choice: ErrorChoice) => {
    if (locked.current) return
    locked.current = true
    setWaiting(true)
    setFailure(undefined)
    try {
      await respond(choice)
    } catch (cause: unknown) {
      setFailure(submissionFailure(cause))
      locked.current = false
      setWaiting(false)
    }
  }
  const action = (choice: ErrorChoice, label: string, description: string) =>
    h(Tooltip, {
      label: description,
      side: 'top',
      portal: true,
      children: h(
        'span',
        null,
        h(
          Button,
          {
            variant: choice === 'retry' ? 'primary' : 'outline',
            disabled: waiting,
            onClick: () => {
              void answer(choice)
            },
            'aria-description': description,
          },
          label,
        ),
      ),
    })
  return h(
    'div',
    {
      className: 'shutter-error-root',
      role: 'alertdialog',
      'aria-label': 'dsh-shutter 维护失败',
      'aria-busy': waiting,
    },
    h(
      'div',
      { className: 'shutter-error-card' },
      h(
        'div',
        { className: 'shutter-error-strip' },
        h(StateDot, { state: 'warning' }),
        'dsh-shutter · 需要处理',
      ),
      h(
        'div',
        { className: 'shutter-error-body' },
        h('strong', null, error.stage === 'summary' ? '摘要撰写失败' : '生命周期决策失败'),
        error.reference === null
          ? null
          : h('span', null, `任务 #${error.reference.taskStartActivityId}`),
        h('pre', { className: 'shutter-error-message' }, error.message),
        failure === undefined ? null : h('p', { role: 'alert' }, failure),
      ),
      h(
        'div',
        { className: 'shutter-error-actions' },
        action('silence', errorCopy.silence, errorCopy.silenceDescription),
        action('retry', errorCopy.retry, errorCopy.retryDescription),
      ),
    ),
  )
}

export const inject = ['remote', 'uiSession', 'uiConversation', 'slots', 'sessions', 'uiWorkspace']

/** All UI data, sockets, pending interactions and styles are owned by this isolated client plugin. */
export async function apply(ctx: Context): Promise<void> {
  await ctx.remote.$mount(uiContribution)
  await ctx.inject(['remote.shutterUI', 'uiWorkspace'], installUI)
}

const emptySnapshot: UISnapshot = {
  activities: [],
  errors: [],
  priceWarnings: [],
  footers: [],
  admissions: [],
  publishedSessionIds: [],
}

/** Only the mounted plugin's current transport publication and original listeners live here. */
function createObservation() {
  let current: { snapshot: UISnapshot; subscription: UISubscription } = {
    snapshot: emptySnapshot,
    subscription: { state: 'loading' },
  }
  const listeners = new Set<() => void>()
  const read = () => current
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  // Transient publication only: transport health cannot change host completion or admission facts.
  const publish = (subscription: UISubscription, snapshot = current.snapshot) => {
    current = { snapshot, subscription }
    for (const listener of listeners) listener()
  }
  return { read, subscribe, publish }
}

type Observation = ReturnType<typeof createObservation>

/** Borrow exact SDK Binding occurrences; these original view indexes own no host Session lease. */
function createSessionReads(ctx: Context, observation: Observation) {
  const views = new WeakMap<SessionBinding, SessionReadView>()
  const activeViews = new Set<SessionReadView>()
  const retiring = new Set<Promise<void>>()
  const retire = (view: SessionReadView) => {
    activeViews.delete(view)
    const actual = view.close()
    retiring.add(actual)
    void actual.finally(() => retiring.delete(actual))
  }
  const empty: SessionReadSnapshot = {
    subscription: { state: 'loading' },
    overview: null,
    rawRange: null,
    summaryTasks: [],
    decisionTasks: [],
    offline: false,
    sourceSignal: undefined,
  }
  const noSubscribe = () => () => {}
  // retainInfo observes actual replacement without a Session, reader wrapper or identity registry.
  const useSessionRead = (sessionId: string) => {
    const observed = useSyncExternalStore(observation.subscribe, observation.read)
    const info = ctx.sessions.retainInfo(sessionId as SessionId)
    const binding = useSyncExternalStore(info.subscribe, () =>
      ctx.sessions.binding(sessionId as SessionId),
    )
    let view = binding === undefined ? undefined : views.get(binding)
    if (binding !== undefined && view === undefined) {
      view = new SessionReadView(ctx, binding)
      views.set(binding, view)
    }
    const selected = view
    const follow = useCallback(
      (notify: () => void) => {
        if (selected === undefined) return noSubscribe()
        activeViews.add(selected)
        const remove = selected.subscribe(notify)
        return () => {
          remove()
          if (selected.subscribers === 0) retire(selected)
        }
      },
      [selected],
    )
    const value = useSyncExternalStore(follow, selected?.getSnapshot ?? (() => empty))
    useEffect(() => {
      if (observation.read() === observed)
        selected?.observe(observed.snapshot, observed.subscription.state === 'ready')
    }, [selected, observed])
    return { ...observed, binding, view: selected, value }
  }
  return {
    useSessionRead,
    // A replacement snapshot can arrive before React commits the disconnect.
    // Revoke borrowed sources immediately, even if publication IDs are unchanged.
    withdraw() {
      for (const view of activeViews) view.observe(emptySnapshot, false)
    },
    // Only transient view ownership changes; close actuals remain separately joined.
    retireAll() {
      for (const view of activeViews) retire(view)
    },
    async joinRetired() {
      while (retiring.size !== 0) await Promise.allSettled([...retiring])
    },
  }
}

type SessionReads = ReturnType<typeof createSessionReads>
type UseSessionRead = SessionReads['useSessionRead']

/** Logical rows are registered once per live notice, then withdrawn by the next real snapshot. */
function createNoticeRows(ctx: Context) {
  const pending = new Map<string, () => void>()
  const priceRows = new Map<string, () => void>()
  const register = ctx.uiSession.registerPendingInteraction<PendingError>(() => 0)
  return {
    update(snapshot: UISnapshot) {
      const warningIds = new Set(snapshot.priceWarnings.map((warning) => warning.id))
      for (const [id, remove] of priceRows) {
        if (!warningIds.has(id)) {
          remove()
          priceRows.delete(id)
        }
      }
      for (const warning of snapshot.priceWarnings) {
        if (!priceRows.has(warning.id)) {
          priceRows.set(
            warning.id,
            ctx.uiConversation.events.register(priceWarningDefinition(warning)),
          )
        }
      }
      const ids = new Set(snapshot.errors.map((error) => error.id))
      for (const [id, remove] of pending) {
        if (!ids.has(id)) {
          remove()
          pending.delete(id)
        }
      }
      for (const error of snapshot.errors) {
        if (!pending.has(error.id)) {
          const carrier: PendingError = {
            key: error.id,
            kind: 'shutter-error',
            sessionId: error.owner as SessionId,
            error,
          }
          pending.set(
            error.id,
            register(carrier, async () => {}),
          )
        }
      }
    },
    removePending() {
      for (const remove of pending.values()) remove()
    },
    removePrices() {
      for (const remove of priceRows.values()) remove()
    },
  }
}

/** Stream shutdown and retired view actuals keep their distinct original responsibilities. */
function installSnapshotStream(ctx: Context, observation: Observation, reads: SessionReads): void {
  let disposed = false
  const rows = createNoticeRows(ctx)
  // Clear transient interaction handles together with the lost global snapshot.
  const withdraw = (subscription: UISubscription) => {
    if (disposed) return
    rows.update(emptySnapshot)
    reads.withdraw()
    observation.publish(subscription, emptySnapshot)
  }
  const stream = ctx.remote.$stream<UISnapshot>({
    name: 'shutter.ui',
    open: (signal) => ctx.remote.shutterUI.watch(signal),
    ended: (accepted) => subscriptionEnded('状态订阅', accepted),
    carrierFailed: () => withdraw({ state: 'reconnecting' }),
  })
  const update = (value: UISnapshot) => {
    const snapshot = UISnapshotSchema.parse(value)
    rows.update(snapshot)
    observation.publish({ state: 'ready' }, snapshot)
  }
  const consume = (async () => {
    try {
      for await (const item of stream) {
        update(item.value)
        item.accept()
      }
    } catch (cause: unknown) {
      // Transport/input errors remain explicit; disposal owns expected cancellation.
      withdraw({
        state: 'failed',
        message: cause instanceof Error ? cause.message : String(cause),
      })
    }
  })()
  // Owned stream shutdown is awaited; supervision never assumes a user response.
  ctx.effect(
    () => async () => {
      disposed = true // Transient ownership ends before cancelling the in-flight read.
      rows.removePending()
      reads.retireAll()
      await stream.dispose()
      await consume
      await reads.joinRetired()
      rows.removePrices()
    },
    'shutter.ui.stream()',
  )
}

/** The isolated client's style element has only this mount's transient ownership. */
function installStyles(ctx: Context): void {
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = activityStyles + errorStyles + footerStyles + admissionStyles
    document.head.appendChild(style)
    return () => style.remove()
  }, 'shutter.ui.styles()')
}

/** Own only the current Binding's transient chat positions. Ordinary progress
 * and expansion updates leave the host registry and existing rows intact. */
function createTimeline(ctx: Context, useSessionRead: UseSessionRead) {
  return function Timeline({ sessionId }: { sessionId: string }) {
    const { snapshot, binding, value } = useSessionRead(sessionId)
    const registered = useRef<
      { events: ReturnType<typeof timelineEvents>; remove: () => void } | undefined
    >(undefined)
    useLayoutEffect(
      () => () => {
        registered.current?.remove()
        registered.current = undefined
      },
      [binding, sessionId, value.sourceSignal],
    )
    useLayoutEffect(() => {
      if (!binding || value.subscription.state !== 'ready') return
      const rows = projectActivities(
        sessionId,
        value.summaryTasks,
        value.decisionTasks,
        snapshot.activities,
      )
      const events = timelineEvents(binding.eventSource.getSnapshot().entries, rows)
      const previous = registered.current
      if (
        previous &&
        previous.events.size === events.size &&
        [...events].every(([seq, position]) => {
          const old = previous.events.get(seq)
          return old?.event === position.event && old.after === position.after
        })
      )
        return
      previous?.remove()
      registered.current = events.size
        ? {
            events,
            remove: ctx.uiConversation.events.register(timelineDefinition(sessionId, events)),
          }
        : undefined
    }, [binding, sessionId, value, snapshot])
    return null
  }
}

/** Share one grouping per read publication. An expanded decision may acquire
 * a new chat position on its last receipt; selection belongs to the same reader
 * and task, while the detail body is always re-read at the new stage. */
function createRows(useSessionRead: UseSessionRead) {
  const groups = new WeakMap<
    SessionReadSnapshot,
    { live: UISnapshot; bySeq: Map<number, Activity[]> }
  >()
  const selections = new WeakMap<AbortSignal, Set<number>>()
  return function Rows({ sessionId, seq }: { sessionId: string; seq: number }) {
    const { snapshot, view, value } = useSessionRead(sessionId)
    if (!view || !value.sourceSignal || value.subscription.state !== 'ready') return null
    let group = groups.get(value)
    if (group?.live !== snapshot) {
      const bySeq = new Map<number, Activity[]>()
      for (const { anchor, activity } of projectActivities(
        sessionId,
        value.summaryTasks,
        value.decisionTasks,
        snapshot.activities,
      )) {
        const rows = bySeq.get(anchor.seq)
        if (rows) rows.push(activity)
        else bySeq.set(anchor.seq, [activity])
      }
      group = { live: snapshot, bySeq }
      groups.set(value, group)
    }
    let expanded = selections.get(value.sourceSignal)
    if (!expanded) {
      expanded = new Set<number>()
      selections.set(value.sourceSignal, expanded)
    }
    return h(
      'div',
      { className: 'shutter-status', 'data-shutter-seq': seq },
      ...(group.bySeq.get(seq) ?? []).map((activity) =>
        h(TaskRow, {
          key: activity.reference.taskStartActivityId,
          activity,
          view,
          expandedTasks: expanded,
        }),
      ),
    )
  }
}

// The explicit block expansion owns its cold read. A page carries only the receipt's
// immutable task address, even for a block that has since been hidden.
function statusDocument(
  { more, blocks }: StatusPages,
  text: string,
  sources: string,
  view: SessionReadView,
  previous: StatusDocument['lessons'] = [],
): StatusDocument {
  const lessons = [...previous]
  for (const block of blocks?.blocks ?? []) {
    if (!block.distillation) continue
    const { taskStartActivityId } = block.distillation
    const number = block.blockNumber
    lessons.push({
      number,
      async read(signal: AbortSignal) {
        const { decision } = await view.readDetails(
          { kind: 'decision-task', taskStartActivityId },
          signal,
        )
        const choice = decision?.choices.find((choice) => choice.blockNumber === number)
        if (
          !choice?.distillation ||
          !decision?.receipts.some((receipt) => receipt.blockNumber === number)
        )
          throw new Error('未找到该块已采用的提炼正文')
        return choice.distillation.text
      },
    })
  }
  if (!more) return { text, sources, lessons }
  return {
    text,
    sources,
    lessons,
    more: async () => {
      const next = await more()
      return statusDocument(
        next,
        text + '\n\n' + formatStatusContinuation(next),
        sources + '\n\n' + formatStatusSources(next),
        view,
        lessons,
      )
    },
  }
}

/** The details action belongs to the Binding view, independently of its live window refreshes. */
function createFooter(ctx: Context, useSessionRead: UseSessionRead) {
  return function Footer({ sessionId }: { sessionId: string }) {
    const { snapshot, subscription, view, value } = useSessionRead(sessionId)
    const details = useCallback(
      async (signal: AbortSignal) => {
        if (view === undefined) throw new Error('Loaded Session Binding is unavailable')
        const first = await view.readStatus(signal)
        return statusDocument(
          first,
          formatStatusMarkdown(first),
          formatStatusSources(first, first.overview),
          view,
        )
      },
      [view],
    )
    return h(ShutterFooter, {
      key: sessionId,
      footer: readFooter(snapshot, subscription, sessionId, value),
      requestRollover: async () => {
        const result = await ctx.remote.shutterUI.requestRollover(sessionId)
        if (!result.ok) throw result.error
      },
      retry: async () => {
        const result = await ctx.remote.shutterUI.retry(sessionId)
        if (!result.ok) throw result.error
      },
      readDetails: details,
      sourceSignal: value.sourceSignal,
    })
  }
}

/** Admission observes the same transport publication; toggles remain host-accepted RPC actions. */
function createAdmission(ctx: Context, observation: Observation) {
  return function Admission({ sessionId }: { sessionId: string }) {
    const { snapshot, subscription } = useSyncExternalStore(observation.subscribe, observation.read)
    const admission =
      subscription.state === 'ready'
        ? snapshot.admissions.find((value) => value.owner === sessionId)
        : undefined
    if (admission === undefined) return null
    return h(ShutterAdmissionToggle, {
      // A confirmed change retires the prior request, including any late rejection.
      key: JSON.stringify([sessionId, admission.enabled]),
      enabled: admission.enabled,
      setEnabled: async (enabled) => {
        const result = await ctx.remote.shutterUI.setEnabled(sessionId, enabled)
        if (!result.ok) throw result.error
      },
    })
  }
}

interface ClientViews {
  readonly Timeline: ReturnType<typeof createTimeline>
  readonly Rows: ReturnType<typeof createRows>
  readonly Footer: ReturnType<typeof createFooter>
  readonly Admission: ReturnType<typeof createAdmission>
  readonly ForkAction: ReturnType<typeof createForkAction>
}

/** The host owns the created child. This mounted button owns only the pending
 * click and its eventual navigation, even if other slots retain the reader. */
function ForkButton({
  source,
  view,
  title,
  create,
  open,
}: {
  source: AbortSignal
  view: SessionReadView
  title: string
  create: () => Promise<SessionId>
  open: (id: SessionId) => void
}) {
  const active = useRef<{ source: AbortSignal; pending: boolean } | null>(null)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string>()
  useLayoutEffect(() => {
    active.current = { source, pending: false }
    setPending(false)
    setFailure(undefined)
    return () => {
      active.current = null
    }
  }, [source])

  const fork = async () => {
    const owner = active.current
    if (owner?.source !== source || owner.pending || !view.ownsSource(source)) return
    owner.pending = true
    setPending(true)
    setFailure(undefined)
    const current = () => active.current === owner && view.ownsSource(source)
    try {
      const child = await create()
      if (current()) open(child)
    } catch (cause: unknown) {
      if (current()) setFailure(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (current()) {
        owner.pending = false
        setPending(false)
      }
    }
  }
  return h(Tooltip, {
    label: failure ?? (pending ? 'Shutter Fork…' : title),
    side: 'bottom',
    children: h(
      'span',
      null,
      h(
        Button,
        {
          variant: 'toolbar',
          size: 'sm',
          icon: h(IconBranchOutlineRegular, { size: 14 }),
          disabled: pending,
          'aria-label': title,
          onClick: fork,
        },
        null,
      ),
    ),
  })
}

function createForkAction(ctx: Context, useSessionRead: UseSessionRead) {
  return function ForkAction({
    sessionId,
    messageId,
    useChat,
    useAccess,
    t,
  }: PropsRuntime<'conversation.chat.assistant-actions'> & PropsLocale<'chat'>) {
    const { subscription, value, view } = useSessionRead(sessionId)
    const canFork = useAccess('session/fork')
    const messageSeq = useChat((snapshot: ChatSnapshot) => {
      const tail = [...snapshot.nodes.values()].find(
        (node) =>
          node.kind === 'turn-tail' &&
          (node as ChatNode<'turn-tail'>).data.closing?.finalNode.messageId === messageId,
      ) as ChatNode<'turn-tail'> | undefined
      if (tail === undefined || tail.data.branchUnavailable) return undefined
      const closingSeq = tail.data.closing!.finalNode.seq
      const turnNodes = snapshot.locations.getTurn(tail.data.turn)
      for (let index = turnNodes.length - 1; index >= 0; index--) {
        const node = snapshot.nodes.get(turnNodes[index]!)
        if (
          node === undefined ||
          node.kind === 'turn-tail' ||
          node.kind === 'shutter-maintenance' ||
          node.kind === 'turn-process' ||
          node.kind === 'turn-max-tokens'
        )
          continue
        if (node.anchorSeq > closingSeq) return undefined
        break
      }
      return closingSeq
    })
    if (!canFork || messageSeq === undefined) return null
    // Only a live or offline managed source can supply Shutter history for this cut.
    if (
      subscription.state !== 'ready' ||
      value.subscription.state !== 'ready' ||
      value.overview === null ||
      view === undefined ||
      value.sourceSignal === undefined
    )
      return null
    return h(ForkButton, {
      key: JSON.stringify([sessionId, messageSeq]),
      source: value.sourceSignal,
      view,
      title: `Shutter · ${t('message.branch')}`,
      create: async () => {
        const result = await ctx.remote.shutterUI.forkSession(sessionId, messageSeq)
        if (!result.ok) throw result.error
        return result.value.sessionId as SessionId
      },
      open: (child) => ctx.uiWorkspace.openSession(child),
    })
  }
}

/** Register the existing slots once for this injected plugin occurrence. */
function installSlots(
  ctx: Context,
  { Timeline, Rows, Footer, Admission, ForkAction }: ClientViews,
): void {
  ctx.slots.inject('conversation.hero.options', () =>
    ctx.slots.register(
      {
        name: 'conversation.hero.options',
        id: 'dsh-shutter',
      },
      ({ sessionId }: PropsRuntime<'conversation.hero.options'>) => h(Admission, { sessionId }),
    ),
  )
  ctx.slots.inject('conversation.composer.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.composer.dock',
        id: 'dsh-shutter',
        order: 2,
      },
      ({ sessionId }: PropsRuntime<'conversation.composer.dock'>) => h(Footer, { sessionId }),
    ),
  )
  ctx.slots.inject('conversation.input.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.dock',
        id: 'dsh-shutter',
      },
      ({ sessionId }: PropsRuntime<'conversation.input.dock'>) => h(Timeline, { sessionId }),
    ),
  )
  ctx.slots.inject('conversation.chat.node', () =>
    ctx.slots.register(
      { name: 'conversation.chat.node', key: 'shutter-maintenance' },
      ({ sessionId, node }: PropsRuntime<'conversation.chat.node', 'shutter-maintenance'>) =>
        node.data.owner === sessionId ? h(Rows, { sessionId, seq: node.data.seq }) : null,
    ),
  )
  ctx.slots.inject('conversation.chat.node', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.node',
        key: 'shutter-price-warning',
      },
      ({ sessionId, node }: PropsRuntime<'conversation.chat.node', 'shutter-price-warning'>) =>
        node.data.owner === sessionId ? h(ShutterPriceWarningRow, { warning: node.data }) : null,
    ),
  )
  ctx.slots.inject('conversation.chat.assistant-actions', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.assistant-actions',
        id: 'dsh-shutter-fork',
        order: 90,
        locale: 'chat',
      },
      (props: PropsRuntime<'conversation.chat.assistant-actions'> & PropsLocale<'chat'>) =>
        h(ForkAction, props),
    ),
  )
  ctx.slots.inject('conversation.composer', () =>
    ctx.slots.register(
      {
        name: 'conversation.composer',
        priority: 1,
        select: ({ pendingInteraction }) =>
          pendingInteraction?.kind === 'shutter-error' ? pendingInteraction : null,
      },
      ({ matched }: { matched: PendingError }) =>
        h(MaintenanceErrorPanel, {
          key: matched.key,
          error: matched.error,
          respond: async (choice) => {
            const result = await ctx.remote.shutterUI.respond(
              matched.error.owner,
              matched.error.id,
              choice,
            )
            if (!result.ok) throw result.error
          },
        }),
    ),
  )
}

/** Actual transport, view lifetime and render registration share one injected occurrence. */
function installUI(ctx: Context): void {
  const observation = createObservation()
  const reads = createSessionReads(ctx, observation)
  installSnapshotStream(ctx, observation, reads)
  installStyles(ctx)
  const Timeline = createTimeline(ctx, reads.useSessionRead)
  const Rows = createRows(reads.useSessionRead)
  const Footer = createFooter(ctx, reads.useSessionRead)
  const Admission = createAdmission(ctx, observation)
  const ForkAction = createForkAction(ctx, reads.useSessionRead)
  installSlots(ctx, { Timeline, Rows, Footer, Admission, ForkAction })
}

export { ShutterActivityRow, ShutterFooter, ShutterAdmissionToggle }
