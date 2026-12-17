import type { Node } from 'typescript'
import type { QualityProject } from './project.mjs'

export interface ReachabilityBaselineEntry {
  readonly id: string
  readonly fingerprint: string
  readonly file: string
}

export interface ReachabilityCandidate {
  readonly id: string
  readonly fingerprint: string
  readonly node: Node
  readonly message: string
}

export interface ReachabilityDiagnostic {
  readonly rule: string
  readonly file: string
  readonly line: number
  readonly column: number
  readonly message: string
  readonly dependency?: string
}

export function reachabilityCandidates(
  project: QualityProject,
  rootDirectory: string,
): ReachabilityCandidate[]
export function checkProductionReachability(
  project: QualityProject,
  baseline: readonly ReachabilityBaselineEntry[],
  rootDirectory: string,
): ReachabilityDiagnostic[]
