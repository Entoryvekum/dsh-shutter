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
/** Bill subtotals are display evidence only. An incomplete empty subtotal cannot
 * establish that a call was free. */
export function formatBill(value: EconomicAmount): string {
  if (value.status !== 'unknown') return formatEconomicAmount(value)
  validateAmount(value)
  return value.knownSubtotal > 0 ? `${value.knownSubtotal}（不完整）` : '未知'
}

/** Both subtotals come from the same local, original-price overview. The exact
 * ratio remains unknown when some calls cannot be priced. */
export function formatSummaryCostRatio(
  overview: Pick<Overview, 'summaryCostRatio' | 'local'>,
): string {
  const value = overview.summaryCostRatio
  if (value.status === 'not-applicable') return '不适用'
  if (value.status === 'unknown') {
    const { total, purposes } = overview.local
    validateAmount(total)
    validateAmount(purposes.summary)
    if (total.knownSubtotal === 0) return '未知'
    return (
      ((purposes.summary.knownSubtotal / total.knownSubtotal) * 100).toFixed(2) + '%（按已知费用）'
    )
  }
  if (value.value === null || !Number.isFinite(value.value))
    throw new Error('Known summary ratio has no accepted value')
  return `${(value.value * 100).toFixed(1)}%`
}
