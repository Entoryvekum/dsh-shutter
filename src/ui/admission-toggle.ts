import { createElement as h, useRef, useState } from 'react'
import { submissionFailure } from './view.js'
import { ShutterIcon } from './icon.js'

/** Host-confirmed pending choice; browser state only owns the current request and its error. */
export function ShutterAdmissionToggle({
  enabled,
  setEnabled,
}: {
  enabled: boolean
  setEnabled: (enabled: boolean) => Promise<void>
}) {
  const locked = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const [failure, setFailure] = useState<string>()
  const choose = async () => {
    if (locked.current) return
    // Transient browser request ownership only. Explicit host assignment is idempotent;
    // the subscription, rather than this request's response, supplies the displayed choice.
    locked.current = true
    setSubmitting(true)
    setFailure(undefined)
    try {
      await setEnabled(!enabled)
    } catch (cause: unknown) {
      setFailure(submissionFailure(cause))
    } finally {
      locked.current = false
      setSubmitting(false)
    }
  }
  return h(
    'span',
    { className: 'shutter-admission' },
    h(
      'button',
      {
        type: 'button',
        className: 'shutter-admission-toggle',
        disabled: submitting,
        title: `dsh-shutter${enabled ? '将会' : '不会'}管理这个对话`,
        'aria-pressed': enabled,
        'aria-label': `dsh-shutter：${enabled ? '开启' : '关闭'}`,
        onClick: choose,
      },
      h(ShutterIcon),
      h('span', null, enabled ? '开启' : '关闭'),
    ),
    failure === undefined
      ? null
      : h('span', { className: 'shutter-admission-error', role: 'alert' }, failure),
  )
}
