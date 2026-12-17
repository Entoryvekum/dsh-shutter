import type { CompilerOptions } from 'typescript'

export interface QualityInput {
  readonly path: string
  readonly text: string
  readonly area: 'source' | 'test' | 'dist'
}
export interface QualityDiagnostic {
  readonly rule: string
  readonly file: string
  readonly line: number
  readonly column: number
  readonly message: string
  readonly lines?: number
  readonly dependency?: string
  readonly component?: readonly string[]
  readonly method?: string
  readonly certainty?: string
}
export function inspectQuality(files: readonly QualityInput[], options: {
  readonly rootDirectory: string
  readonly compilerOptions?: CompilerOptions
}): QualityDiagnostic[]
