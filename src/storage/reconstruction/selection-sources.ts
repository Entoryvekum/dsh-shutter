import type { JsonValue } from '../primitives.js'
import type { ReconstructionFact } from './reconstruction-types.js'
import type { Fact } from './selection-material.js'
import type { SelectionIndex } from './selection-index.js'

/** Read only this operation's indexed source relationships, never current SQL projections. */
export function selectedParent<K extends ReconstructionFact['kind']>(
  index: SelectionIndex,
  id: number,
  kinds: readonly K[],
  before?: number,
): Fact<K> {
  const { facts } = index
  const source = facts.get(id)
  if (
    source === undefined ||
    !kinds.includes(source.kind as K) ||
    (before !== undefined && id >= before)
  )
    throw new Error('Selected reconstruction fact lost a permanent parent/kind/order')
  return source as Fact<K>
}

export function selectedPayload(index: SelectionIndex, id: string): JsonValue {
  const { payloads } = index
  const value = payloads.get(id)
  if (value === undefined) throw new Error('Selected reconstruction fact lost its promised payload')
  return value.value
}

export function selectedRoute(index: SelectionIndex, id: number): void {
  const { routes, neededRoutes } = index
  if (!routes.has(id)) throw new Error('Selected reconstruction fact lost its actual route')
  neededRoutes.add(id)
}

export function selectedBlock(index: SelectionIndex, id: number): void {
  const { blocks } = index
  if (!blocks.has(id)) throw new Error('Selected reconstruction fact lost its original block')
}

export function selectedRating(index: SelectionIndex, id: number, number: number): void {
  const { ratingGroups } = index
  const source = selectedParent(index, id, ['raw-event', 'summary-batch-end', 'decision'])
  if (!ratingGroups.get(source.activityId)?.has(number))
    throw new Error('Selected reconstruction fact lost its same-block rating')
}

export function selectedPrice(
  index: SelectionIndex,
  id: number,
  routeId: number,
  tier: number | null,
): void {
  const { priceTiers } = index
  const source = selectedParent(index, id, ['price-adoption'])
  selectedRoute(index, routeId)
  if (source.rule.routeId !== routeId || (tier !== null && !priceTiers.get(id)?.has(tier)))
    throw new Error('Selected reconstruction fact changed its original route/price/tier')
}

export function selectedRepresentation(
  index: SelectionIndex,
  number: number,
  basis: number,
): string {
  const { receipts, choiceGroups } = index
  const values = receipts.get(number) ?? []
  let low = 0
  let high = values.length
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2)
    if (values[middle]!.activityId <= basis) low = middle + 1
    else high = middle
  }
  const received = values[low - 1]
  if (received === undefined) return 'raw'
  const decision = selectedParent(index, received.receipt!.decisionActivityId, ['decision'])
  const choice = choiceGroups.get(decision.activityId)?.get(number)
  if (choice === undefined) throw new Error('Receipt lost its immutable choice')
  return choice.targetRepresentation
}

export function selectedTaskInput(
  index: SelectionIndex,
  task: Fact<'summary-batch-start'> | Fact<'decision-task-start'>,
) {
  const { taskInputs } = index
  let input = taskInputs.get(task.activityId)
  if (input === undefined) {
    if (task.kind === 'summary-batch-start') {
      const seal = selectedParent(index, task.sourceEndActivityId, ['block-seal'])
      input = { basis: task.basisActivityId, rawEnd: seal.endRaw.seq + 1 }
    } else {
      const context = selectedParent(index, task.contextMeasurementActivityId, [
        'local-measurement',
      ]).measurement
      const raw = selectedParent(index, context.dependsOnActivityId, ['raw-event'])
      input = { basis: context.basisActivityId, rawEnd: raw.raw.seq + 1 }
    }
    taskInputs.set(task.activityId, input)
  }
  return input
}

export function selectedEntry(
  index: SelectionIndex,
  endId: number,
  priceId: number | null,
  tier: number | null,
  local: boolean,
): void {
  const { bindings } = index
  const end = selectedParent(index, endId, [
    'raw-event',
    'foreground-request-end',
    'maintenance-call-end',
  ])
  if (end.resultOfActivityId === null) {
    if (
      local ||
      end.kind !== 'raw-event' ||
      end.settlement === null ||
      end.settlement.priceActivityId !== null ||
      priceId !== null ||
      tier !== null
    )
      throw new Error('Unassociated entry invented a local input/original price')
  } else {
    const observed =
      end.kind === 'raw-event'
        ? end.foregroundEnd?.pullObserved
        : end.kind === 'foreground-request-end'
          ? end.end.pullObserved
          : end.pullObserved
    if (observed === false) throw new Error('Accepted no-pull end cannot own a call entry')
    const start = selectedParent(index, end.resultOfActivityId, [
      'foreground-request-start',
      'maintenance-call-start',
    ])
    const original = bindings.get(start.activityId)
    if (original === undefined || priceId !== original.priceActivityId)
      throw new Error('Entry changed its real start original price')
    selectedPrice(index, priceId, start.routeId, tier)
  }
}
