import {
  createElement as h,
  Fragment,
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
} from 'react'
import type { RefObject } from 'react'
import { createPortal } from 'react-dom'
import {
  IconCloseOutlineRegular,
  IconCopyOutlineRegular,
  IconWarningOutlineRegular,
  MarkdownText,
  Modal,
  Tooltip,
  useDismissOnOutsidePointer,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { formatDecisionThreshold, type UIFooterView } from './view.js'
import { ShutterIcon } from './icon.js'
import { waitForExecution } from '../runtime/execution.js'

const statusMarkdownLabels = Object.freeze({
  code: { copyLabel: '复制代码', copiedLabel: '已复制' },
  footnotes: '脚注',
})

/** Copy the displayed Markdown; feedback and in-flight ownership belong only to this mounted button. */
function StatusCopyButton({ text }: { text: string | undefined }) {
  const [state, setState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle')
  const locked = useRef(false)
  const copy = async () => {
    if (text === undefined || locked.current) return
    // Transient clipboard ownership only: repeat clicks cannot start overlapping writes.
    locked.current = true
    setState('copying')
    try {
      setState((await writeClipboard(text)) ? 'copied' : 'failed')
    } finally {
      locked.current = false
    }
  }
  const label =
    state === 'copying'
      ? '复制中…'
      : state === 'copied'
        ? '已复制'
        : state === 'failed'
          ? '复制失败，重试'
          : '复制'
  return h(
    'button',
    {
      type: 'button',
      className: 'shutter-status-action shutter-status-copy',
      disabled: text === undefined || state === 'copying',
      title: '复制本页及数据来源（Markdown）',
      'aria-live': 'polite',
      onClick: copy,
    },
    h(IconCopyOutlineRegular, { size: 14 }),
    label,
  )
}

interface Lesson {
  readonly number: number
  readonly read: (signal: AbortSignal) => Promise<string>
}

// A disclosure owns one transient read. Collapsing it or retiring the dialog
// cancels display without changing the adopted text or the task that produced it.
function AdoptedLesson({ lesson }: { lesson: Lesson }) {
  const [open, setOpen] = useState(false)
  const [content, setContent] = useState<string>()
  useEffect(() => {
    if (!open) return
    const owner = new AbortController()
    setContent(undefined)
    void lesson.read(owner.signal).then(
      (text) => {
        if (!owner.signal.aborted) setContent(text)
      },
      (cause) => {
        if (!owner.signal.aborted)
          setContent('读取失败：' + (cause instanceof Error ? cause.message : String(cause)))
      },
    )
    return () => owner.abort()
  }, [open, lesson])
  return h(
    'details',
    {
      className: 'shutter-status-sources',
      onToggle: (event: { currentTarget: HTMLDetailsElement }) => setOpen(event.currentTarget.open),
    },
    h('summary', null, '块 #' + lesson.number + ' · distilled'),
    open
      ? h(
          'p',
          { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
          content ?? '正在读取…',
        )
      : null,
  )
}

export interface StatusDocument {
  readonly lessons?: readonly Lesson[]
  readonly text: string
  readonly sources: string
  readonly more?: () => Promise<StatusDocument>
}
type FooterDetails =
  | { state: 'loading' }
  | ({ state: 'ready'; loading?: boolean; failure?: string } & StatusDocument)
  | { state: 'error'; message: string }

// Only the mounted portal owns these inline styles and observers. Recalculate on
// viewport changes and on content changes such as a late maintenance error.
function positionPanel(anchor: HTMLElement, panel: HTMLElement) {
  const fit = () => {
    const box = anchor.getBoundingClientRect()
    const left = Math.min(box.left, window.innerWidth - panel.offsetWidth - 12)
    panel.style.left = Math.max(12, left) + 'px'
    panel.style.bottom = Math.max(12, window.innerHeight - box.top + 8) + 'px'
    panel.style.maxHeight = Math.max(0, box.top - 20) + 'px'
  }
  fit()
  const observer = new ResizeObserver(fit)
  observer.observe(anchor)
  observer.observe(panel)
  window.addEventListener('resize', fit)
  window.addEventListener('scroll', fit, true)
  return () => {
    observer.disconnect()
    window.removeEventListener('resize', fit)
    window.removeEventListener('scroll', fit, true)
  }
}

/** Transient DOM listeners belong to the existing open-dialog effect. */
function listenFooterDismissals(
  open: boolean,
  root: RefObject<HTMLSpanElement>,
  panel: RefObject<HTMLDivElement>,
  setOpen: (value: boolean) => void,
) {
  if (!open) return
  const keydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      setOpen(false)
      root.current?.querySelector('button')?.focus()
    }
  }
  // Match native dock statistics: clicking another pill closes this dialog.
  const click = (event: MouseEvent) => {
    if (
      event.target instanceof Node &&
      !root.current?.contains(event.target) &&
      !panel.current?.contains(event.target)
    )
      setOpen(false)
  }
  document.addEventListener('keydown', keydown)
  document.addEventListener('click', click, true)
  return () => {
    document.removeEventListener('keydown', keydown)
    document.removeEventListener('click', click, true)
  }
}

interface FooterActionFailure {
  readonly owner: string
  readonly sourceSignal: AbortSignal | undefined
  readonly message: string
  readonly instructionActivityId: number | undefined
}

/** Only this mounted/source occurrence owns the UI wait and lock; an issued RPC remains
 * observed after cancellation, without pretending transport failure proves no registration. */
async function submitFooterRetry(
  footer: UIFooterView,
  locked: { current: boolean },
  retry: () => Promise<void>,
  setSubmitting: (value: boolean) => void,
  setFailure: (value: FooterActionFailure | undefined) => void,
  sourceSignal: AbortSignal | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (locked.current || footer.retryActive || footer.state !== 'silenced' || !footer.retryable)
    return
  locked.current = true
  setSubmitting(true)
  setFailure(undefined) // Transient browser request ownership only.
  try {
    signal.throwIfAborted() // A retired UI target cannot issue a new recovery registration.
    await waitForExecution(retry(), signal)
  } catch (cause: unknown) {
    if (!signal.aborted)
      setFailure({
        owner: footer.owner,
        sourceSignal,
        instructionActivityId: footer.maintenanceInstructionActivityId,
        message: cause instanceof Error ? cause.message : String(cause),
      })
  } finally {
    locked.current = false
    setSubmitting(false)
  }
}

/** Pure presentation of the host's actual state and this button's transient request. */
function footerDisplay(footer: UIFooterView, submitting: boolean) {
  const managed = ['normal', 'working', 'silenced', 'retrying'].includes(footer.state)
  const terminal = footer.state === 'disabled' || (footer.state === 'silenced' && !footer.retryable)
  const state =
    terminal || !managed
      ? footer.state
      : submitting || footer.retryActive
        ? 'retrying'
        : footer.state
  const spin = ['working', 'retrying', 'waiting', 'enrolling', 'loading', 'reconnecting'].includes(
    state,
  )
  const error = state === 'disabled' || state === 'subscription-error'
  const color = error
    ? 'red'
    : !managed
      ? 'gray'
      : state === 'silenced' && (footer.exhausted ?? !footer.retryable)
        ? 'red'
        : state === 'silenced' || state === 'retrying'
          ? 'yellow'
          : 'green'
  const label =
    state === 'loading'
      ? '正在读取状态'
      : state === 'reconnecting'
        ? '正在重连'
        : state === 'subscription-error'
          ? '状态订阅失败'
          : state === 'unavailable'
            ? '不可用'
            : state === 'waiting' || state === 'enrolling'
              ? '等待中'
              : state === 'disabled'
                ? '停用'
                : state === 'retrying'
                  ? '正在重试'
                  : state === 'silenced'
                    ? '静默'
                    : '正常运行'
  return { managed, state, spin, error, color, label }
}

function footerControl(
  footer: UIFooterView,
  display: ReturnType<typeof footerDisplay>,
  attempt: () => Promise<void>,
) {
  const { state, spin, error, color, label } = display
  const marker = h(
    'span',
    {
      className: 'shutter-indicator',
      'data-color': color,
      'data-spinning': spin,
      'data-kind': error ? 'error' : spin ? 'spinner' : 'dot',
      'aria-hidden': true,
    },
    error
      ? h(IconWarningOutlineRegular, { size: 12 })
      : spin
        ? h(
            'svg',
            { viewBox: '0 0 16 16' },
            h('circle', {
              cx: 8,
              cy: 8,
              r: 6,
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 2,
              strokeDasharray: '27 11',
            }),
          )
        : null,
  )
  const status = h(
    'span',
    { className: 'shutter-footer-status-text', role: 'status', 'aria-live': 'polite' },
    marker,
    label,
  )
  const interactive = state === 'silenced' && footer.retryable
  const control = interactive
    ? h(
        'button',
        {
          type: 'button',
          className: 'shutter-footer-retry',
          onClick: () => {
            void attempt()
          },
          'aria-label': `${label}，点击重试dsh-shutter`,
        },
        status,
      )
    : status
  const description =
    footer.message ?? (interactive ? '点击重试，并继续处理积压的摘要、决策和压缩。' : undefined)
  return { control, description }
}

/** A modal selection owns exactly its existing abortable read; late results retain identity checks. */
function loadFooterDetails(
  readDetails: (signal: AbortSignal) => Promise<StatusDocument>,
  detailOwner: { current: AbortController | undefined },
  setOpen: (value: boolean) => void,
  setDetails: (value: FooterDetails | undefined) => void,
): void {
  detailOwner.current?.abort(new Error('Status selection changed'))
  const owner = new AbortController()
  detailOwner.current = owner
  setOpen(false)
  setDetails({ state: 'loading' })
  void readDetails(owner.signal).then(
    (document) => {
      if (detailOwner.current === owner && !owner.signal.aborted)
        setDetails({ state: 'ready', ...document })
    },
    (cause) => {
      if (detailOwner.current === owner && !owner.signal.aborted)
        setDetails({
          state: 'error',
          message: cause instanceof Error ? cause.message : String(cause),
        })
    },
  )
}

function footerDetailContent(
  details: FooterDetails | undefined,
  owner: AbortController | undefined,
  setDetails: (value: FooterDetails) => void,
) {
  // The same selection owns all its pages. Failure leaves the prior content and cursor intact.
  const loadMore = async () => {
    if (
      !owner ||
      owner.signal.aborted ||
      details?.state !== 'ready' ||
      !details.more ||
      details.loading
    )
      return
    setDetails({
      ...details,
      loading: true,
    })
    try {
      const document = await details.more()
      if (!owner.signal.aborted) setDetails({ state: 'ready', ...document })
    } catch (cause: unknown) {
      if (!owner.signal.aborted)
        setDetails({ ...details, failure: cause instanceof Error ? cause.message : String(cause) })
    }
  }
  return details?.state === 'loading'
    ? h('p', null, '正在读取详细状态…')
    : details?.state === 'error'
      ? h('p', { role: 'alert' }, '读取失败：', details.message)
      : details === undefined
        ? null
        : h(
            Fragment,
            null,
            h(MarkdownText, {
              text: details.text,
              labels: statusMarkdownLabels,
              variant: 'compact',
            }),
            details.lessons?.map((lesson) => h(AdoptedLesson, { key: lesson.number, lesson })),
            details.sources
              ? h(
                  'details',
                  { className: 'shutter-status-sources' },
                  h('summary', null, '数据来源'),
                  h(MarkdownText, {
                    text: details.sources,
                    labels: statusMarkdownLabels,
                    variant: 'compact',
                  }),
                )
              : null,
            details.failure ? h('p', { role: 'alert' }, '加载失败：', details.failure) : null,
            details.more
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'shutter-status-action shutter-status-more',
                    disabled: details.loading,
                    onClick: loadMore,
                  },
                  details.loading ? '正在加载…' : '加载更多',
                )
              : null,
          )
}

function footerStatistics(footer: UIFooterView) {
  const fields = [
    ['已封块数', 'total'],
    ['已摘要块数', 'processed'],
    ['reduced', 'reduced'],
    ['minimal', 'minimal'],
    ['distilled', 'distilled'],
    ['hidden', 'hidden'],
    ['压缩次数', 'compressions'],
  ] as const
  return h(
    'dl',
    { className: 'shutter-footer-details' },
    h(
      'dt',
      { title: '最近一次请求检查或压缩完成时的本地计量，已按当时的模型配置修正。' },
      '本地上下文',
    ),
    h(
      'dd',
      { 'data-shutter-stat': 'contextTokens' },
      footer.contextTokens === undefined ? '—' : footer.contextTokens.toLocaleString() + ' tokens',
    ),
    h(
      'dt',
      { title: '最近一次自动决策检查。严格超过 100% 才满足经济条件，实际压缩还要复核模型选择。' },
      '压缩阈值已用',
    ),
    h(
      'dd',
      { 'data-shutter-stat': 'decisionThreshold' },
      formatDecisionThreshold(footer.comparison),
    ),
    ...fields.map(([name, field]) =>
      h(
        Fragment,
        { key: field },
        h('dt', null, name),
        h('dd', { 'data-shutter-stat': field }, footer.statistics?.[field].toLocaleString() ?? '—'),
      ),
    ),
  )
}

/** Feedback belongs to this open panel and reader only. The runtime coalesces registrations. */
function RolloverButton({
  register,
  source,
}: {
  register: () => Promise<void>
  source: AbortSignal
}) {
  const [feedback, setFeedback] = useState<{
    source: AbortSignal
    message: string
    failed: boolean
  }>()
  const [waiting, setWaiting] = useState(false)
  const pending = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    setWaiting(false)
    return () => {
      pending.current?.abort()
      pending.current = undefined
    }
  }, [source])
  const submit = async () => {
    if (pending.current || source.aborted) return
    const request = new AbortController()
    pending.current = request
    setWaiting(true)
    setFeedback(undefined)
    const signal = AbortSignal.any([source, request.signal])
    try {
      await waitForExecution(register(), signal)
      if (!signal.aborted)
        setFeedback({ source, message: '已登记，下次请求时处理。', failed: false })
    } catch (cause: unknown) {
      if (!signal.aborted)
        setFeedback({
          source,
          message: '压缩请求未确认：' + (cause instanceof Error ? cause.message : String(cause)),
          failed: true,
        })
    } finally {
      if (pending.current === request) {
        pending.current = undefined
        setWaiting(false)
      }
    }
  }
  return h(
    Fragment,
    null,
    h(
      'button',
      {
        type: 'button',
        className: 'shutter-footer-rollover',
        disabled: waiting,
        onClick: () => void submit(),
      },
      waiting ? '登记中…' : '手动压缩',
    ),
    feedback?.source === source && !source.aborted
      ? h('span', { role: feedback.failed ? 'alert' : 'status' }, feedback.message)
      : null,
  )
}

interface FooterPanelProps {
  readonly rollover: ReturnType<typeof h> | null
  readonly footer: UIFooterView
  readonly panel: RefObject<HTMLDivElement>
  readonly title: string
  readonly display: ReturnType<typeof footerDisplay>
  readonly openDetails: () => void
  readonly control: ReturnType<typeof h>
  readonly description: string | undefined
  readonly failure: string | undefined
}

function footerPanel({
  rollover,
  footer,
  panel,
  title,
  display,
  openDetails,
  control,
  description,
  failure,
}: FooterPanelProps) {
  const { managed, state } = display
  return h(
    'div',
    {
      ref: panel,
      className: 'shutter-footer-panel',
      role: 'dialog',
      'aria-labelledby': title,
    },
    h(
      'div',
      { className: 'shutter-footer-title' },
      h(
        'span',
        { className: 'shutter-footer-title-name', id: title },
        h(ShutterIcon),
        'dsh-shutter',
      ),
      rollover,
      managed
        ? h(
            'button',
            {
              type: 'button',
              className: 'shutter-footer-details-button',
              onClick: openDetails,
            },
            '详细状态',
          )
        : null,
    ),
    managed ? h('div', { className: 'shutter-footer-rule', 'aria-hidden': true }) : null,
    managed ? footerStatistics(footer) : null,
    state === 'disabled' || state === 'subscription-error'
      ? h('p', { className: 'shutter-footer-note', role: 'alert' }, footer.message)
      : null,
    h(
      'div',
      { className: `shutter-footer-state${managed ? '' : ' shutter-footer-state-only'}` },
      h('span', null, '运行状态'),
      description === undefined
        ? control
        : h(Tooltip, {
            label: description,
            side: 'top',
            portal: true,
            children: h('span', null, control),
          }),
    ),
    failure === undefined
      ? null
      : h('p', { className: 'shutter-footer-note', role: 'alert' }, '恢复请求未确认：', failure),
  )
}

function footerDetailsModal(
  details: FooterDetails,
  closeDetails: () => void,
  detailContent: ReturnType<typeof footerDetailContent>,
) {
  return h(
    Modal,
    {
      open: true,
      headless: true,
      title: 'dsh-shutter 详细状态',
      onClose: closeDetails,
      className: 'shutter-status-modal',
    },
    h(
      'div',
      { className: 'shutter-status-modal-header' },
      h('h2', null, 'dsh-shutter 详细状态'),
      h(StatusCopyButton, {
        text:
          details.state === 'ready'
            ? details.text + (details.sources ? '\n\n### 数据来源\n\n' + details.sources : '')
            : undefined,
      }),
      h(
        'button',
        {
          type: 'button',
          className: 'shutter-status-action shutter-status-close',
          'aria-label': '关闭',
          onClick: closeDetails,
        },
        h(IconCloseOutlineRegular, { size: 14 }),
      ),
    ),
    h('div', { className: 'shutter-status-modal-content' }, detailContent),
  )
}

function openFooterDetails(
  sourceSignal: AbortSignal | undefined,
  readDetails: (signal: AbortSignal) => Promise<StatusDocument>,
  detailOwner: { current: AbortController | undefined },
  detailSource: { current: AbortSignal | undefined },
  setOpen: (value: boolean) => void,
  setDetails: (value: FooterDetails | undefined) => void,
): void {
  if (sourceSignal?.aborted) return
  detailSource.current = sourceSignal
  loadFooterDetails(readDetails, detailOwner, setOpen, setDetails)
}

function closeFooterDetails(
  detailOwner: { current: AbortController | undefined },
  detailSource: { current: AbortSignal | undefined },
  setDetails: (value: FooterDetails | undefined) => void,
): void {
  detailOwner.current?.abort(new Error('Status modal closed'))
  detailOwner.current = undefined
  detailSource.current = undefined
  setDetails(undefined)
}

function footerPill(open: boolean, setOpen: (value: (open: boolean) => boolean) => void) {
  return h(
    'button',
    {
      type: 'button',
      className: 'shutter-footer-pill',
      'aria-label': 'dsh-shutter 统计',
      'aria-haspopup': 'dialog',
      'aria-expanded': open,
      onClick: () => setOpen((value) => !value),
    },
    h(ShutterIcon),
    h('span', null, 'dsh-shutter'),
  )
}

function footerFailure(
  failure: FooterActionFailure | undefined,
  footer: UIFooterView,
  sourceSignal: AbortSignal | undefined,
): string | undefined {
  return failure?.owner === footer.owner &&
    failure.sourceSignal === sourceSignal &&
    failure.instructionActivityId === footer.maintenanceInstructionActivityId &&
    !sourceSignal?.aborted &&
    footer.state === 'silenced' &&
    footer.retryable &&
    !footer.retryActive
    ? failure.message
    : undefined
}

/** Native-style statistics pill and anchored dialog. All displayed business state comes from watch. */
export function ShutterFooter({
  footer,
  requestRollover,
  retry,
  readDetails,
  sourceSignal,
}: {
  footer: UIFooterView
  requestRollover: () => Promise<void>
  retry: () => Promise<void>
  readDetails: (signal: AbortSignal) => Promise<StatusDocument>
  sourceSignal?: AbortSignal | undefined
}) {
  const [open, setOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [failure, setFailure] = useState<FooterActionFailure>()
  const [details, setDetails] = useState<FooterDetails>()
  const locked = useRef(false)
  const root = useRef<HTMLSpanElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const title = useId()
  const detailOwner = useRef<AbortController | undefined>(undefined)
  const detailSource = useRef<AbortSignal | undefined>(undefined)
  const actionOwner = useRef(new AbortController())
  // Transient diagnostics belong to their exact reader and current recovery state. True
  // normal/disabled/retry admission retires an old failure, never a business silence fact.
  useEffect(() => {
    actionOwner.current.abort(new Error('Footer operation target changed'))
    actionOwner.current = new AbortController()
    setFailure(undefined)
  }, [footer.owner, sourceSignal, footer.maintenanceInstructionActivityId])
  useEffect(() => {
    if (footer.state !== 'silenced' || footer.retryActive || !footer.retryable)
      setFailure(undefined)
  }, [footer.state, footer.retryActive, footer.retryable])
  // Only the actual reader owns a selection. A range refresh keeps the same signal.
  useEffect(() => {
    const revoke = () => {
      detailOwner.current?.abort(new Error('Status reader retired'))
      detailOwner.current = undefined
      setDetails(undefined)
    }
    sourceSignal?.addEventListener('abort', revoke, { once: true })
    return () => {
      sourceSignal?.removeEventListener('abort', revoke)
      detailOwner.current?.abort(new Error('Status footer unmounted'))
      detailOwner.current = undefined
      actionOwner.current.abort(new Error('Footer action retired'))
    }
  }, [footer.owner, sourceSignal])
  useLayoutEffect(() => {
    if (open && root.current && panel.current) return positionPanel(root.current, panel.current)
  }, [open])
  useDismissOnOutsidePointer(root, open, setOpen, panel)
  useEffect(() => listenFooterDismissals(open, root, panel, setOpen), [open])
  const attempt = () =>
    submitFooterRetry(
      footer,
      locked,
      retry,
      setSubmitting,
      setFailure,
      sourceSignal,
      sourceSignal === undefined
        ? actionOwner.current.signal
        : AbortSignal.any([actionOwner.current.signal, sourceSignal]),
    )
  const currentFailure = footerFailure(failure, footer, sourceSignal)
  const display = footerDisplay(footer, submitting)
  const { control, description } = footerControl(footer, display, attempt)
  const openDetails = () =>
    openFooterDetails(sourceSignal, readDetails, detailOwner, detailSource, setOpen, setDetails)
  const closeDetails = () => closeFooterDetails(detailOwner, detailSource, setDetails)
  const detailContent = footerDetailContent(details, detailOwner.current, setDetails)
  const currentDetails =
    detailSource.current === sourceSignal && !sourceSignal?.aborted ? details : undefined
  return h(
    'span',
    { ref: root, className: 'shutter-footer-anchor', 'data-composer-stat': 'dsh-shutter' },
    footerPill(open, setOpen),
    open
      ? createPortal(
          footerPanel({
            footer,
            panel,
            title,
            display,
            openDetails,
            control,
            description,
            failure: currentFailure,
            rollover:
              footer.canRequestRollover && sourceSignal !== undefined && !sourceSignal.aborted
                ? h(RolloverButton, { register: requestRollover, source: sourceSignal })
                : null,
          }),
          document.body,
        )
      : null,
    currentDetails === undefined
      ? null
      : footerDetailsModal(currentDetails, closeDetails, detailContent),
  )
}
