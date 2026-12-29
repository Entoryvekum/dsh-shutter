import { isRecord, hasSortedEnumerableKeys } from '../validation.js'
import { canonicalJson } from '../storage/core/canonical-json.js'
import { validatePriceRuleInput } from '../storage/accounting/price-rule.js'
import type { PriceRuleInput } from '../storage/accounting/economic-model.js'
import type { RouteIdentity } from '../storage/accounting/economic-model.js'

/** Current installation configuration only. Historical calls keep their adopted SQL rules. */
export interface RuntimePrices {
  readonly models?: Readonly<Record<string, PriceRuleInput>>
  readonly providers?: Readonly<Record<string, Readonly<Record<string, PriceRuleInput>>>>
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('Prices require an explicit dictionary')
  return value as Record<string, unknown>
}
function name(value: string): void {
  if (value.length === 0 || !value.isWellFormed())
    throw new TypeError('Price route names must be nonempty well-formed strings')
}
function rules(value: unknown): Readonly<Record<string, PriceRuleInput>> {
  const result: [string, PriceRuleInput][] = []
  for (const [model, candidate] of Object.entries(record(value))) {
    name(model)
    const shape = record(candidate)
    if (
      !hasSortedEnumerableKeys(shape, 'fixedCost,tiers') &&
      !hasSortedEnumerableKeys(shape, 'fixedCost,tiers,tokenCorrection')
    )
      throw new TypeError(
        'Configured prices contain fixedCost, complete tiers and optional tokenCorrection',
      )
    // The sole price validator owns all numeric, tier and whole-input rules. This
    // boundary only excludes unrelated historical identities from configuration.
    const candidateRule = candidate as PriceRuleInput
    validatePriceRuleInput(candidateRule)
    const rule = structuredClone(candidateRule)
    for (const tier of rule.tiers) Object.freeze(tier)
    Object.freeze(rule.tiers)
    Object.freeze(rule)
    result.push([model, rule])
  }
  return Object.freeze(Object.fromEntries(result))
}

/** Pure external ingress: reject old flat/rate dictionaries, validate complete rules once,
 * and detach/freeze before any installation IO or later caller mutation. No price is adopted. */
export function validateRuntimePrices(original: unknown): RuntimePrices {
  canonicalJson(original)
  const input = record(original)
  if (Object.keys(input).some((key) => key !== 'models' && key !== 'providers'))
    throw new TypeError('Prices require only models/provider dictionaries')
  const models = Object.hasOwn(input, 'models') ? rules(input.models) : undefined
  let providers: RuntimePrices['providers']
  if (Object.hasOwn(input, 'providers'))
    providers = Object.freeze(
      Object.fromEntries(
        Object.entries(record(input.providers)).map(([provider, value]) => {
          name(provider)
          return [provider, rules(value)]
        }),
      ),
    )
  if (
    (models === undefined || Object.keys(models).length === 0) &&
    (providers === undefined ||
      Object.values(providers).every((value) => Object.keys(value).length === 0))
  ) {
    throw new TypeError('Prices require at least one actual configured route/model rule')
  }
  return Object.freeze({
    ...(models === undefined ? {} : { models }),
    ...(providers === undefined ? {} : { providers }),
  })
}

/** Pure exact own-route lookup. Provider-specific rows override model rows; absent actual
 * routes remain absent. This never re-evaluates a historical call or supplies a zero rule. */
export function readRuntimePrice(
  prices: RuntimePrices,
  route: RouteIdentity,
): PriceRuleInput | undefined {
  if (
    typeof route.provider !== 'string' ||
    route.provider.length === 0 ||
    typeof route.model !== 'string' ||
    route.model.length === 0
  )
    return undefined
  if (prices.providers !== undefined && Object.hasOwn(prices.providers, route.provider)) {
    const provider = prices.providers[route.provider]!
    if (Object.hasOwn(provider, route.model)) return provider[route.model]
  }
  return prices.models !== undefined && Object.hasOwn(prices.models, route.model)
    ? prices.models[route.model]
    : undefined
}
