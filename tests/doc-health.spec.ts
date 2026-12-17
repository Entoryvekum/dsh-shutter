import { describe, expect, it } from 'vitest'
import { inspectDocumentHealth } from '../scripts/quality/doc-health.mjs'

const current = 'docs/current/design.md'
const module = 'docs/current/modules/example.md'

describe('current documentation health gate', () => {
  it('checks relative targets and GitHub-style Unicode heading anchors', () => {
    const diagnostics = inspectDocumentHealth(
      [
        { path: current, text: '[rules](modules/example.md#2-文档锚点)\n' },
        { path: module, text: '# Example\n\n## 2. 文档锚点\n' },
      ],
      new Set([current, module]),
    )

    expect(diagnostics).toEqual([])
  })

  it('accepts links to existing non-document repository files', () => {
    const diagnostics = inspectDocumentHealth(
      [{ path: current, text: '[implementation](../../src/runtime/startup.ts)\n' }],
      new Set([current, 'src/runtime/startup.ts']),
    )

    expect(diagnostics).toEqual([])
  })

  it('reports missing paths and anchors at their source lines', () => {
    const diagnostics = inspectDocumentHealth(
      [
        {
          path: current,
          text: '[missing file](modules/missing.md)\n[missing heading](modules/example.md#gone)\n',
        },
        { path: module, text: '# Present\n' },
      ],
      new Set([current, module]),
    )

    expect(diagnostics).toEqual([
      { file: current, line: 1, message: 'missing relative target modules/missing.md' },
      {
        file: current,
        line: 2,
        message: 'missing anchor #gone in docs/current/modules/example.md',
      },
    ])
  })

  it('ignores code examples and allows dated historical documents only in archive', () => {
    const diagnostics = inspectDocumentHealth(
      [
        { path: current, text: '`[inline](missing.md)`\n\n```md\n[example](missing.md)\n```\n' },
        { path: 'docs/2026-12-12-process.md', text: '# Process\n' },
        { path: 'docs/archive/plans/2026-12-12-process.md', text: '# Historical process\n' },
      ],
      new Set([current, 'docs/2026-12-12-process.md', 'docs/archive/plans/2026-12-12-process.md']),
    )

    expect(diagnostics).toEqual([
      {
        file: 'docs/2026-12-12-process.md',
        line: 1,
        message: 'date-stamped process documents belong in docs/archive/',
      },
    ])
  })
})
