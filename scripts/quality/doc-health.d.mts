export interface DocumentHealthInput {
  readonly path: string
  readonly text: string
}

export interface DocumentHealthDiagnostic {
  readonly file: string
  readonly line: number
  readonly message: string
}

export function inspectDocumentHealth(
  documents: readonly DocumentHealthInput[],
  existingFiles: ReadonlySet<string>,
): DocumentHealthDiagnostic[]
