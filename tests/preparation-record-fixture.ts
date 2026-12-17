import type { PreparationAudit } from '../src/maintenance/preparation-records.js'
import type { PreparationSource } from '../src/maintenance/preparation-source.js'

/** Scripted current-format completion, not a model-quality claim or a production writer. */
export function auditFixture(id: number, hash: string, reduced = 'reduced', minimal = 'minimal', retentionLevel = 0,
  sources: readonly PreparationSource['hint'][] = [{ source: 1, kind: 'user_text', start_excerpt: 'Fixture source' }],
): PreparationAudit {
  const entries: PreparationAudit[0]['entries'] = []
  for (const source of sources) {
    if (source.source === 1 && reduced !== '') entries.push({ id: '1.1',
      anchor: Array.from(source.original_content ?? source.arguments_excerpt ?? source.start_excerpt!).slice(0, 64).join(''), text: reduced })
    entries.push({ check_source: source.source, changes: [],
      ...(source.source === 1 && reduced !== '' ? {} : { empty: { reason: 'no_substantive_information' as const, note: 'No additional content in this scripted test output.' } }) })
  }
  return [
    { type: 'inventory', id, hash: hash.slice(0, 8), entries },
    { type: 'reduced', id, hash: hash.slice(0, 8), paragraphs: reduced === '' ? [] : [['1.1']] },
    { type: 'minimal', id, hash: hash.slice(0, 8), text: minimal },
    { type: 'rating', id, hash: hash.slice(0, 8), rating: { retentionLevel } },
    { type: 'submit', id, hash: hash.slice(0, 8) },
  ]
}
