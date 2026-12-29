import type { PreparationAudit } from '../src/maintenance/preparation-records.js'

/** Canonical storage fixture. The model itself never supplies the target hash. */
export function auditFixture(
  block: number,
  hash: string,
  reduced = 'reduced',
  minimal = 'minimal',
  retentionLevel = 0,
  sources: readonly { source: string }[] = [{ source: block + '.1' }],
): PreparationAudit {
  return [
    {
      kind: 'reduced',
      block,
      hash: hash.slice(0, 8),
      entries: sources.map(({ source }, index) => ({ source, text: index === 0 ? reduced : '' })),
    },
    { kind: 'minimal', block, text: minimal },
    { kind: 'rating', block, retentionLevel },
  ]
}

export function summaryRecords(...args: Parameters<typeof auditFixture>) {
  const [{ hash: _, ...reduced }, minimal, rating] = auditFixture(...args)
  return [reduced, minimal, rating] as const
}
