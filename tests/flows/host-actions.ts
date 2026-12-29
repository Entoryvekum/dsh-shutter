import { generator } from '../economic-reference.js'

// Only one uncompressed sealed block at a time. It is always due (L0), well below
// automatic preparation and far below the configured cost for auto compression.
// No production scheduler, runtime mode, or observed response drives the next step.
export type HostAction =
  | 'seal'
  | 'send'
  | 'tool'
  | 'cancel'
  | 'switch'
  | 'restart'
  | 'fork'
  | 'force'
  | 'recover'
  | 'summary-error'
  | 'decision-error'
  | 'repair'
  | 'retry-summary'

export interface Expected {
  route: 'fixed' | 'costly'
  block: 'none' | 'raw' | 'prepared'
  intent: 'none' | 'force' | 'recover'
  instructions: ('silence' | 'resume')[]
  compressed: number
  foreground: number
  tools: number
}

export const initial: Expected = {
  route: 'fixed',
  block: 'none',
  intent: 'none',
  instructions: [],
  compressed: 0,
  foreground: 0,
  tools: 0,
}

export const silent = (state: Expected) => state.instructions.at(-1) === 'silence'

function choices(s: Expected): HostAction[] {
  const options: HostAction[] = ['send', 'switch', 'restart', 'force', 'recover', 'tool']
  if (!silent(s)) options.push('fork')
  if (s.intent === 'none') {
    options.push('cancel')
    if (s.block === 'none') options.push('seal', 'seal', 'seal', 'seal')
    else if (silent(s)) options.push('recover', 'recover', 'recover')
    else options.push('force', 'force', 'force')
  } else {
    options.push('send', 'send')
    if (s.block === 'raw') {
      options.push('summary-error', 'summary-error', 'repair')
      if (s.intent === 'force') options.push('retry-summary')
    }
    if (s.intent === 'force' && s.block !== 'none') options.push('decision-error', 'decision-error')
  }
  return options
}

// One action can cause multiple requests. Predict their order, not just the
// end state: a duplicated repair or an unexpected decision must be observable.
export function predict(previous: Expected, action: HostAction) {
  const state = structuredClone(previous)
  const calls: ('foreground' | 'preparation' | 'decision')[] = []
  const prompts: ('summary' | 'decision')[] = []
  const result = { state, calls, prompts }
  if (action === 'restart') {
    state.intent = 'none'
    // DSH persists model/selection immediately. Only the unconsumed intent retires.
    return result
  }
  if (action === 'switch') {
    state.route = state.route === 'fixed' ? 'costly' : 'fixed'
    return result
  }
  if (action === 'force' || action === 'recover') {
    if (silent(state) === (action === 'recover')) state.intent = action
    return result
  }
  if (action === 'fork') {
    calls.push('foreground')
    return result // independent child, no parent effect
  }
  const pending = state.intent
  state.intent = 'none'
  if (pending !== 'none' && state.block === 'raw') {
    calls.push('preparation')
    if (action === 'repair' || action === 'retry-summary') calls.push('preparation')
    if (action === 'retry-summary') prompts.push('summary')
    if (action !== 'summary-error') state.block = 'prepared'
  }
  if (pending === 'recover') {
    if (action !== 'summary-error') state.instructions.push('resume')
  } else if (pending === 'force' && state.block !== 'none') {
    if (action !== 'summary-error') calls.push('decision')
    if (action === 'summary-error' || action === 'decision-error') {
      prompts.push(action === 'summary-error' ? 'summary' : 'decision')
      state.instructions.push('silence')
    } else {
      state.compressed++
      state.block = 'none'
    }
  }
  if (action === 'seal') state.block = 'raw'
  if (action === 'tool') state.tools++
  const sends = action === 'seal' ? 3 : action === 'tool' ? 2 : 1
  state.foreground += sends
  for (let i = 0; i < sends; i++) calls.push('foreground')
  return result
}

export function trajectory(seed: number) {
  const random = generator(seed)
  const actions: HostAction[] = []
  let state = initial
  function add(action: HostAction) {
    actions.push(action)
    state = predict(state, action).state
  }
  add('seal')
  for (let i = 0; i < 36; i++) {
    const options = choices(state)
    add(options[random(options.length)]!)
  }
  // Drain an outstanding intent, recover if needed, and prove that a fresh
  // explicit request, a regular send and a cold send still work at the end.
  add('send')
  if (silent(state)) {
    add('recover')
    add('send')
  }
  if (state.block !== 'none') {
    add('force')
    add('send')
  }
  add('send')
  add('restart')
  add('send')
  return actions
}

export function replayActions(input: string): HostAction[] {
  const actions: unknown = JSON.parse(input)
  if (!Array.isArray(actions) || actions.length === 0 || actions[0] !== 'seal')
    throw new Error('A replay must start by sealing a block')
  let state = initial
  for (const action of actions) {
    if (!choices(state).includes(action))
      throw new Error('Invalid action in this state: ' + String(action))
    state = predict(state, action).state
  }
  return actions
}
