import { prepareInitialization } from './initialize.js'
import { prepareReconstructionFact } from './reconstruction-ingress.js'
import type {
  CallPriceBinding,
  ReconstructionFact,
  TargetReconstructionInput,
} from './reconstruction-types.js'
import { equal, merge } from './selection-material.js'
import type { Fact, SelectionMaterial } from './selection-material.js'

/** Select immutable source facts only. Mutable maps belong to this operation; source input
 * and activity identities are never edited, and no source query or target write is issued. */
export function selectFactClosure(input: TargetReconstructionInput, material: SelectionMaterial) {
  const facts = summaryFacts(material)
  const inherited = material.boundary.T >= material.boundary.source.enrollmentActivityId
  const { originalPrices, pricesByRoute } = originalPriceIndex(input, material)
  retainInitialization(input, material, facts, inherited)
  const selectedBindings = retainCallPrices(material, facts, pricesByRoute)
  for (const [id, fact] of facts)
    if (
      fact.kind === 'block-measurement' &&
      fact.interval !== null &&
      fact.interval.exitActivityId !== null &&
      !facts.has(fact.interval.exitActivityId)
    ) {
      facts.set(id, { ...fact, interval: { ...fact.interval, exitActivityId: null } })
    }
  return { facts, originalPrices, inherited, selectedBindings }
}

function summaryFacts(material: SelectionMaterial) {
  const { boundary, all } = material
  const facts = new Map<number, ReconstructionFact>()
  for (const fact of all.values())
    if (fact.activityId <= boundary.T) facts.set(fact.activityId, fact)
  const roots = new Set(
    [...facts.values()]
      .filter((fact): fact is Fact<'summary-batch-start'> => fact.kind === 'summary-batch-start')
      .map((fact) => fact.activityId),
  )
  const calls = new Set<number>()
  const ends = new Set<number>()
  for (const fact of all.values())
    if (
      fact.activityId <= boundary.S &&
      fact.kind === 'maintenance-call-start' &&
      roots.has(fact.taskStartActivityId)
    ) {
      calls.add(fact.activityId)
      facts.set(fact.activityId, fact)
    }
  for (const fact of all.values())
    if (
      fact.activityId <= boundary.S &&
      fact.kind === 'maintenance-call-end' &&
      calls.has(fact.startActivityId)
    ) {
      ends.add(fact.activityId)
      facts.set(fact.activityId, fact)
    }
  for (const fact of all.values())
    if (
      fact.activityId <= boundary.S &&
      ((fact.kind === 'summary-batch-end' && roots.has(fact.batchStartActivityId)) ||
        (fact.kind === 'summary-validation' && ends.has(fact.callEndActivityId)) ||
        (fact.kind === 'local-measurement' &&
          fact.measurement.kind === 'call' &&
          ends.has(fact.measurement.dependsOnActivityId)) ||
        (fact.kind === 'provider-measurement' && ends.has(fact.dependsOnActivityId)))
    )
      facts.set(fact.activityId, fact)
  return facts
}

function originalPriceIndex(input: TargetReconstructionInput, material: SelectionMaterial) {
  const { boundary, all } = material
  const root = input.initializationRoot
  for (const fact of [root.enrollment, root.price])
    if (all.has(fact.activityId) && !equal(all.get(fact.activityId), fact))
      throw new Error('Initialization root conflicts with the same actual source')
  const originalPrices = new Map<number, Fact<'price-adoption'>>([
    [root.price.activityId, root.price],
  ])
  for (const fact of all.values())
    if (fact.kind === 'price-adoption' && fact.activityId <= boundary.S)
      originalPrices.set(fact.activityId, fact)
  if ([...originalPrices.keys()].some((id) => id < root.price.activityId))
    throw new Error('Initialization root is not the earliest actual price')
  const pricesByRoute = new Map<number, Fact<'price-adoption'>[]>()
  for (const price of [...originalPrices.values()].sort(
    (left, right) => left.activityId - right.activityId,
  )) {
    const values = pricesByRoute.get(price.rule.routeId) ?? []
    values.push(price)
    pricesByRoute.set(price.rule.routeId, values)
  }
  return { originalPrices, pricesByRoute }
}

function retainInitialization(
  input: TargetReconstructionInput,
  material: SelectionMaterial,
  facts: Map<number, ReconstructionFact>,
  inherited: boolean,
): void {
  const { all, publicEvents, routes } = material
  const root = input.initializationRoot
  if (inherited || input.mode === 'same-session') {
    if (input.initialRoutes !== null)
      throw new TypeError(
        'Inherited reconstruction cannot replace its original prices with configuration',
      )
    for (const fact of [root.enrollment, root.price]) {
      if (inherited && !facts.has(fact.activityId))
        throw new Error('Selected prefix lost its complete original initialization')
      const previous = all.get(fact.activityId)
      if (previous !== undefined && !equal(previous, fact))
        throw new Error('Initialization root conflicts with the same actual source')
      facts.set(fact.activityId, prepareReconstructionFact(fact))
    }
    merge(routes, root.route.routeId, root.route)
  } else {
    if (
      publicEvents.some((event) => event.tag !== undefined) ||
      [...facts.values()].some(
        (fact) =>
          fact.kind !== 'raw-event' ||
          fact.original !== null ||
          fact.userInput !== null ||
          fact.openedTools.length !== 0 ||
          fact.closedTools.length !== 0 ||
          fact.foregroundEnd !== null ||
          fact.settlement !== null ||
          fact.receipt !== null ||
          fact.ratings.length !== 0 ||
          fact.tierBoundaries.length !== 0,
      )
    )
      throw new Error('Early child prefix contains managed block/task facts')
    if (input.initialRoutes === null)
      throw new TypeError('An early child requires its fixed initial priced routes')
    prepareInitialization({ rawEvents: [], routes: input.initialRoutes })
  }
}

function retainCallPrices(
  material: SelectionMaterial,
  facts: Map<number, ReconstructionFact>,
  pricesByRoute: ReadonlyMap<number, readonly Fact<'price-adoption'>[]>,
) {
  const { boundary, all, bindings } = material
  const selectedBindings: CallPriceBinding[] = []
  for (const fact of [...facts.values()])
    if (fact.kind === 'foreground-request-start' || fact.kind === 'maintenance-call-start') {
      const binding = bindings.get(fact.activityId)
      const price = binding === undefined ? undefined : all.get(binding.priceActivityId)
      if (
        binding === undefined ||
        price?.kind !== 'price-adoption' ||
        price.activityId >= fact.activityId ||
        price.activityId > boundary.S ||
        price.rule.routeId !== fact.routeId
      )
        throw new Error('Selected call start lost its original full price binding')
      const adopted = pricesByRoute.get(fact.routeId) ?? []
      let low = 0
      let high = adopted.length
      while (low < high) {
        const middle = low + Math.floor((high - low) / 2)
        if (adopted[middle]!.activityId < fact.activityId) low = middle + 1
        else high = middle
      }
      if (adopted[low - 1]?.activityId !== binding.priceActivityId)
        throw new Error('Selected call changed its last actual pre-start price adoption')
      facts.set(price.activityId, price)
      selectedBindings.push(binding)
    }
  return selectedBindings
}
