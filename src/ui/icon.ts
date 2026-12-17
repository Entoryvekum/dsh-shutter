import { createElement as h } from 'react'

/** User-supplied shutter mark; currentColor follows the surrounding native controls. */
export function ShutterIcon() {
  return h(
    'svg',
    { viewBox: '24 24 464 464', 'aria-hidden': true, focusable: false },
    h(
      'g',
      { fill: 'none', stroke: 'currentColor', strokeWidth: 10.5, strokeLinejoin: 'miter' },
      h('rect', { x: 46, y: 46, width: 420, height: 420 }),
      h('rect', {
        x: 103.8066,
        y: 103.8066,
        width: 304.3867,
        height: 304.3867,
        transform: 'rotate(-30 256 256)',
      }),
      h('rect', { x: 147, y: 147, width: 218, height: 218, transform: 'rotate(-60 256 256)' }),
      h('rect', {
        x: 179.2,
        y: 179.2,
        width: 153.6,
        height: 153.6,
        transform: 'rotate(-90 256 256)',
      }),
    ),
  )
}
