import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { fixRequestControlSource, historicalRequestControls } from '../call/request-controls.js'
import type { FixedSourceRequestControls } from '../call/request-controls.js'
import { readRuntimePrice } from './runtime-prices.js'
import type { RuntimePrices } from './runtime-prices.js'

/** Configuration rejection only; never an IO/Native/source failure or retry permission. */
export class RuntimeRoutePriceUnavailable extends TypeError {}

/** The real admitted step's controls/whole position. Ordinary I uses this fixed selection;
 * manual recovery explicitly uses the current public selection, never actual send options. */
export class RuntimeRequestControls {
  private selected:
    Readonly<Pick<GenerateOptions, 'provider' | 'model' | 'reasoningEffort'>> | undefined
  private admittedPosition: { readonly turn: number; readonly step: number } | undefined

  constructor(
    private readonly agent: Agent,
    private readonly prices: RuntimePrices,
  ) {}

  get selection() {
    return this.selected
  }
  get position() {
    return this.admittedPosition
  }

  /** Transient ownership only. Actual SSI step/start/end remains the durable position source. */
  admit(turn: number, step: number, selection: NonNullable<RuntimeRequestControls['selection']>) {
    if (!Number.isSafeInteger(turn) || turn < 1 || !Number.isSafeInteger(step) || step < 1) {
      throw new TypeError('Runtime step position is not real')
    }
    this.admittedPosition = Object.freeze({ turn, step })
    this.selected = fixRequestControlSource(selection)
  }

  /** Pure control-source selection; no call identity or measurement is allocated. */
  ordinary(
    historical: Parameters<typeof historicalRequestControls>[0],
    selection = this.selected,
  ): FixedSourceRequestControls {
    if (selection === undefined) throw new Error('Ordinary context has no real pre-step selection')
    const { purpose: _purpose, ...defaults } = historicalRequestControls(historical)
    return fixRequestControlSource({ ...defaults, ...selection })
  }

  /** Fix a new manual observation's public route before issuing IO. */
  manual(): FixedSourceRequestControls {
    const controls = this.ordinary(
      {
        loggedHeader: this.agent.session.requestHeader(),
        loggedToolHistory: this.agent.session.toolHistory(),
      },
      this.agent.model.current(),
    )
    if (
      readRuntimePrice(this.prices, {
        provider: controls.provider!,
        model: controls.model!,
      }) === undefined
    )
      throw new RuntimeRoutePriceUnavailable('Maintenance route has no configured price')
    return controls
  }
}
