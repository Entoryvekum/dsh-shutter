import { createElement as h, useEffect, useState } from 'react'
import {
  TextShimmer,
  IconApiOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  MarkdownText,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { activityCopy } from './activity.js'
import type { Activity } from './activity.js'
import type { UIPriceWarning } from './protocol.js'

const markdownLabels = {
  code: {
    copyLabel: '复制',
    copiedLabel: '已复制',
    toolbarLabels: { codeLabel: '代码', wrapLabel: '自动换行', unwrapLabel: '取消自动换行' },
  },
  footnotes: '脚注',
}

/** Native primitives and compaction layout; presentation state never enters core maintenance. */
export function ShutterActivityRow({
  activity,
  expandedTasks,
  readDetails,
}: {
  activity: Activity
  expandedTasks: Set<number>
  readDetails: (signal: AbortSignal) => Promise<string>
}) {
  const task = activity.reference.taskStartActivityId
  const [expanded, setExpanded] = useState(expandedTasks.has(task))
  const [detail, setDetail] = useState<
    { state: 'loading' } | { state: 'ready'; text: string } | { state: 'failed'; message: string }
  >()
  useEffect(() => {
    if (!expanded) {
      setDetail(undefined)
      return
    }
    const owner = new AbortController()
    setDetail({ state: 'loading' })
    void readDetails(owner.signal).then(
      (text) => {
        if (!owner.signal.aborted) setDetail({ state: 'ready', text })
      },
      (cause) => {
        if (!owner.signal.aborted)
          setDetail({
            state: 'failed',
            message: cause instanceof Error ? cause.message : String(cause),
          })
      },
    )
    // Collapse/unmount revokes only this selected row's update qualification. The original
    // public reader owns actual SQL/IO exit; no body is kept for another row or generation.
    return () => owner.abort(new Error('Selected maintenance row was closed'))
  }, [expanded, activity.id, readDetails])
  const running = activity.status === 'running'
  const label = activityCopy[activity.reference.kind][activity.status]
  return h(
    'div',
    { className: 'shutter-row', 'data-shutter-stage': activity.reference.kind },
    h(
      'button',
      {
        type: 'button',
        className: 'shutter-button',
        'aria-expanded': expanded,
        // Transient reader selection only. Repositioning keeps the same task ID.
        onClick: () => {
          if (expanded) expandedTasks.delete(task)
          else expandedTasks.add(task)
          setExpanded(!expanded)
        },
      },
      h(
        'span',
        { className: 'shutter-leading', 'aria-hidden': true },
        h('span', { className: 'shutter-icon' }, h(IconApiOutlineRegular)),
        h(
          'span',
          { className: 'shutter-chevron' },
          h(expanded ? IconChevronDownOutlineRegular : IconChevronRightOutlineRegular),
        ),
      ),
      h('span', { className: 'shutter-label' }, 'dsh-shutter'),
      h('span', { className: 'shutter-dot', 'aria-hidden': true }),
      h('span', { className: 'shutter-label' }, running ? h(TextShimmer, null, label) : label),
    ),
    expanded
      ? h(
          'div',
          { className: 'shutter-body' },
          detail?.state === 'ready'
            ? h(MarkdownText, { text: detail.text, labels: markdownLabels })
            : detail?.state === 'failed'
              ? h('p', { role: 'alert' }, '读取失败：', detail.message)
              : h('p', { role: 'status' }, '正在读取所选任务…'),
        )
      : null,
  )
}

/** Transient pricing fallback notice; it is intentionally red and never persisted. */
export function ShutterPriceWarningRow({ warning }: { warning: UIPriceWarning }) {
  return h(
    'div',
    { className: 'shutter-row shutter-price-warning', role: 'status' },
    warning.message,
  )
}
