import type { EconomicAmount } from '../economics/amount.js'
import { validateAmount } from '../economics/amount.js'
import type { Overview } from '../storage/reads/overview.js'

/** Pure amount formatting. A known subtotal is NEVER displayed as a complete bill, and
 * local/provider observations are never added or filled from today's configured price. */
export function formatEconomicAmount(value: EconomicAmount): string {
  validateAmount(value)
  if (value.status === 'not-applicable') return '不适用'
  if (value.status === 'unknown' || value.status === 'omitted-positive')
    return `未知（已知小计 ${value.knownSubtotal}${value.status === 'omitted-positive' ? '；其余已证非负可略' : ''}）`
  return `${value.amount}${value.status === 'approximate' ? '（生产近似）' : ''}`
}
/** This ratio already has one same-view local source. No Native, history scan or fee model. */
export function formatSummaryCostRatio(value: Overview['summaryCostRatio']): string {
  if (value.status === 'not-applicable') return '不适用'
  if (value.status === 'unknown') return '未知'
  if (value.value === null || !Number.isFinite(value.value))
    throw new Error('Known summary ratio has no accepted value')
  return `${(value.value * 100).toFixed(1)}%`
}
