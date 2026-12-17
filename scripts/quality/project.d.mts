import type { CompilerHost, CompilerOptions, Node, SourceFile, TypeChecker } from 'typescript'

export interface QualityInput {
  readonly path: string
  readonly text: string
  readonly area: 'source' | 'test' | 'dist'
}

export interface QualitySource {
  readonly source: SourceFile
  readonly input: QualityInput
}

export interface QualityProject {
  readonly sources: readonly QualitySource[]
  readonly checker: TypeChecker
  readonly host: CompilerHost
  readonly compilerOptions: CompilerOptions
}

export function createProject(
  files: readonly QualityInput[],
  root: string,
  options?: CompilerOptions,
): QualityProject

export function absolute(path: string): string
export function walk(node: Node, visit: (node: Node) => void): void
export function relativeDiagnostics<T extends { readonly file: string }>(
  diagnostics: readonly T[],
  root: string,
): T[]
