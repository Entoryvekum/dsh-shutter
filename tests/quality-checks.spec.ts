import { describe, expect, it } from 'vitest'
import { inspectQuality } from '../scripts/quality/index.mjs'
import type { QualityInput } from '../scripts/quality/index.mjs'

const rootDirectory = '/quality-fixtures'
const source = (path: string, text: string): QualityInput => ({ path, text, area: 'source' })
const test = (text: string): QualityInput => ({ path: 'tests/fixture.ts', text, area: 'test' })
const rules = (files: readonly QualityInput[]) => inspectQuality(files, { rootDirectory })
const prototypeRules = (text: string) => rules([test(text)])
  .filter(item => item.rule === 'shared-prototype-mutation')

describe('whole-source dependency quality rules', () => {
  it('reports value and complete cycles with each actual edge and source position', () => {
    const found = rules([
      source('src/a.ts', "import { b } from './b.js'\nexport const a = () => b"),
      source('src/b.ts', "import { a } from './a.js'\nexport const b = () => a"),
    ])
    expect(found.filter(item => item.rule === 'import-cycle-value')).toHaveLength(2)
    expect(found.filter(item => item.rule === 'import-cycle-complete')).toHaveLength(2)
    expect(found[0]).toMatchObject({ line: 1, column: 1 })
    expect(found.every(item => item.component?.length === 2)).toBe(true)
  })

  it.each([
    ["import and re-export", "import type { B } from './b.js'\nexport type A = B", "export type { A as B } from './a.js'"],
    ["import type expression", "export type A = import('./b.js').B", "export type B = import('./a.js').A"],
  ])('rejects a type-only cycle through %s in the complete graph', (_case, a, b) => {
    const found = rules([source('src/a.ts', a), source('src/b.ts', b)])
    expect(found.filter(item => item.rule === 'import-cycle-complete')).toHaveLength(2)
    expect(found.filter(item => item.rule === 'import-cycle-value')).toEqual([])
  })

  it('includes literal dynamic imports and UI sources independent of server excludes', () => {
    const found = rules([
      source('src/a.ts', "export const load = () => import('./ui/client.js')"),
      source('src/ui/client.ts', "export { load } from '../a.js'"),
    ])
    expect(found.filter(item => item.rule === 'import-cycle-value')).toHaveLength(2)
    expect(found.some(item => item.file === 'src/ui/client.ts')).toBe(true)
  })

  it('retains execution of named-type imports under verbatimModuleSyntax', () => {
    const found = rules([
      source('src/a.ts', "import { type B } from './b.js'\nexport type A = B"),
      source('src/b.ts', "import './a.js'\nexport type B = string"),
    ])
    expect(found.filter(item => item.rule === 'import-cycle-value')).toHaveLength(2)
  })

  it('includes import-equals and literal require edges', () => {
    const found = rules([
      source('src/a.cts', "import b = require('./b.cjs'); export const a = b"),
      source('src/b.cts', "const a = require('./a.cjs'); export const b = a"),
    ])
    expect(found.filter(item => item.rule === 'import-cycle-complete')).toHaveLength(2)
    expect(found.filter(item => item.rule === 'import-cycle-value')).toHaveLength(2)
  })

  it('keeps acyclic type/value dependencies and comments or strings legal', () => {
    expect(rules([
      source('src/a.ts', "export type A = string; export const a = 1"),
      source('src/b.ts', "import type { A } from './a.js'; export const text = `import('./b.js')`; // require('./b.js')"),
    ])).toEqual([])
  })

  it('reports a source self-cycle', () => {
    expect(rules([source('src/a.ts', "import './a.js'")]).map(item => item.rule))
      .toEqual(['import-cycle-complete', 'import-cycle-value'])
  })

  it('parses inert input rather than importing or executing inspected source', () => {
    expect(rules([source('src/inert.ts', 'throw new Error("This module must never execute")')])).toEqual([])
  })
})

describe('business procedure review threshold', () => {
  it('reports long nested callbacks and their enclosing owner instead of moving the debt', () => {
    const body = Array.from({ length: 101 }, () => '    work()').join('\n')
    const found = rules([source('src/long.ts', `function owner() {\n  run(() => {\n${body}\n  })\n}`)])
    expect(found.filter(item => item.rule === 'long-procedure')).toHaveLength(2)
    expect(found.every(item => item.lines! > 100)).toBe(true)
  })

  it('permits exactly 100 body lines and static protocol declarations without an executable body', () => {
    const statements = Array.from({ length: 98 }, () => '  work()').join('\n')
    const fields = Array.from({ length: 140 }, (_, i) => `  readonly field${i}: string`).join('\n')
    expect(rules([source('src/bounded.ts', `function bounded() {\n${statements}\n}\ninterface Protocol {\n${fields}\n}`)]))
      .toEqual([])
  })

  it('reports malformed source with file and line instead of silently accepting an incomplete AST', () => {
    const found = rules([source('src/bad.ts', 'export function broken( {')])
    expect(found.some(item => item.rule === 'syntax' && item.file === 'src/bad.ts' && item.line === 1)).toBe(true)
  })
})

describe('source variable declaration boundaries', () => {
  it.each(['const', 'let', 'var'])('reports multiple %s declarations, including an export', kind => {
    const found = rules([source('src/variables.ts', `export ${kind} first = 1, second = 2`)])
      .filter(item => item.rule === 'multiple-variable-declarations')
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ file: 'src/variables.ts', line: 1, column: 1 })
  })

  it('permits related for controls and a single destructuring declaration', () => {
    expect(rules([source('src/variables.ts', `
      for (let index = 0, limit = 2; index < limit; index++) {}
      for (const [key, value] of entries) {}
      const { first, second } = input
    `)])).toEqual([])
  })

  it('does not impose source declaration style on compiled output or test bodies', () => {
    expect(rules([
      { path: 'dist/variables.js', area: 'dist', text: 'const first = 1, second = 2' },
      test('let first = 1, second = 2'),
    ])).toEqual([])
  })
})

const sessionContract = source('src/session-contract.d.ts', `
declare module '@deepseek-ai/dsh-session' {
  export class Session {
    append(type: string, data: unknown): void
    deriveModelContext(): unknown
    /** @deprecated */ eventAt(seq: number): unknown
    /** @deprecated */ snapshotEvents(): unknown[]
    /** @deprecated */ ownEvents(): unknown[]
  }
}`)

describe('deprecated Session read calls in source and emitted JS', () => {
  it.each([
    "session.eventAt(1)",
    "session['snapshotEvents']()",
    "const alias = session.ownEvents; alias()",
    "const { eventAt: read } = session; read(1)",
    "const key = 'eventAt'; session[key](1)",
    "const read = session.eventAt.bind(session); read(1)",
    "session.eventAt.call(session, 1)",
    "Reflect.apply(session.eventAt, session, [1])",
    "const reader = () => session.eventAt; reader()(1)",
  ])('finds direct, computed, destructured, bound or renamed actual calls: %s', expression => {
    const found = rules([sessionContract, source('src/consumer.ts',
      `import { Session } from '@deepseek-ai/dsh-session'\nconst session = new Session()\n${expression}`)])
    expect(found.filter(item => item.rule === 'deprecated-session-read')).toHaveLength(1)
    expect(found.find(item => item.rule === 'deprecated-session-read')?.certainty).toBe('resolved-session')
  })

  it('also rejects deprecated reads on the 0.3 concrete Session class', () => {
    const store = { ...sessionContract, text: sessionContract.text.replace('dsh-session', 'dsh-session-store') }
    const found = rules([store, source('src/consumer.ts',
      "import { Session } from '@deepseek-ai/dsh-session-store'; new Session().snapshotEvents()")])
    expect(found).toMatchObject([{rule: 'deprecated-session-read', certainty: 'resolved-session'}])
  })

  it('cannot pass an erased any receiver in dist, but preserves ordinary same-named JSON methods', () => {
    const found = rules([
      { path: 'dist/erased.js', area: 'dist', text: 'export function read(session) { return session.eventAt(0) }' },
      { path: 'dist/json.js', area: 'dist', text: 'const json = { eventAt() { return 1 } }; json.eventAt()' },
      source('src/json.ts', 'const json = { snapshotEvents() { return [] } }; json.snapshotEvents()'),
    ])
    expect(found.filter(item => item.rule === 'deprecated-session-read')).toHaveLength(1)
    expect(found[0]).toMatchObject({ file: 'dist/erased.js', certainty: 'unresolved-receiver' })
  })

  it('does not treat a mere interface method shape or an uninvoked method reference as a read', () => {
    expect(rules([sessionContract, source('src/shape.ts',
      "import { Session } from '@deepseek-ai/dsh-session'; interface Shape { eventAt(): number }; const ref = Session.prototype.eventAt")]))
      .toEqual([])
  })

  it('resolves real Session legal methods without broadening the three-method prohibition', () => {
    expect(rules([sessionContract, source('src/legal-session.ts',
      "import { Session } from '@deepseek-ai/dsh-session'; const s = new Session(); s.append('user/message', {}); s.deriveModelContext()")]))
      .toEqual([])
  })

  it('resolves installed SDK signatures for all three banned readers while allowing append and derive', () => {
    const found = inspectQuality([source('src/quality-sdk-fixture.ts', `
      import { Session } from '@deepseek-ai/dsh-session'
      declare const session: Session
      session.append('user/message', {} as never)
      session.deriveModelContext()
      session.eventAt(0 as never)
      session.snapshotEvents()
      session.ownEvents()
    `)], { rootDirectory: process.cwd() })
    expect(found).toHaveLength(3)
    expect(found.every(item => item.rule === 'deprecated-session-read' && item.certainty === 'resolved-session')).toBe(true)
  })
})

describe('shared class prototype interposition', () => {
  it.each([
    "vi.spyOn(Shared.prototype, 'read')",
    "const prototype = Shared.prototype; vi.spyOn(prototype, 'read')",
    "const Alias = Shared, { prototype: p } = Alias; const { spyOn: spy } = vi; spy(p, 'read')",
    "let p; p = Shared.prototype; p.read = replacement",
    "const key = 'prototype'; Shared[key].read = replacement",
    "Object.defineProperty(Shared.prototype, 'read', { value: replacement })",
    "const { defineProperties: define } = Object; define(Shared.prototype, { read: { value: replacement } })",
    "Object.assign(Shared.prototype, { read: replacement })",
    "Reflect.set(Shared.prototype, 'read', replacement)",
    "Reflect.deleteProperty(Shared.prototype, 'read')",
    "Object.setPrototypeOf(Shared.prototype, {})",
    "Object.defineProperty(Shared, 'prototype', { value: {} })",
    "const p = Object.getPrototypeOf(new Shared()); p.read = replacement",
    "delete Shared.prototype.read",
    "Shared.prototype.count++",
    "Shared.prototype = {}",
    "vi.spyOn.call(vi, Shared.prototype, 'read')",
    "Reflect.apply(vi.spyOn, vi, [Shared.prototype, 'read'])",
    "const spy = vi.spyOn.bind(vi, Shared.prototype); spy('read')",
    "Object.assign(Shared, { prototype: {} })",
    "Object.defineProperties(Shared, { prototype: { value: {} } })",
  ])('finds class writes and real interposition through aliases: %s', expression => {
    expect(prototypeRules(`class Shared { read() {} count = 0 }; const replacement = () => {}; declare const vi: any; ${expression}`))
      .toHaveLength(1)
  })

  it('keeps JSON prototype safety, public interface reflection and exact-instance spies legal', () => {
    expect(prototypeRules(`
      class Shared { read() {} }
      declare const vi: any, expect: any
      const json = { prototype: {}, own: true }, p = { inherited: true }
      const data = Object.create(p)
      Object.defineProperty(data, 'own', { value: 1 })
      Object.setPrototypeOf(json, null)
      json.prototype.extra = 1
      const instance = new Shared()
      vi.spyOn(instance, 'read')
      expect(typeof Shared.prototype.read).toBe('function')
      expect(Object.getPrototypeOf(instance)).toBe(Shared.prototype)
      Object.getOwnPropertyDescriptor(Shared.prototype, 'read')
      Reflect.ownKeys(Shared.prototype)
    `)).toEqual([])
  })

  it('resolves local binding identity without confusing a shadowed JSON alias', () => {
    expect(prototypeRules(`
      class Shared { read() {} }
      const p = Shared.prototype
      let alias; alias = p
      alias = { read() {} }
      function check(p: { read: () => void }) { p.read = () => {} }
      check({ read() {} })
      Object.getOwnPropertyNames(p)
    `)).toEqual([])
  })

  it('reports a prototype spy whose actual class instance was erased to object', () => {
    const found = prototypeRules(`
      class Shared { read() {} }
      declare const vi: any
      function lookup(): object { return new Shared() }
      const prototype = Object.getPrototypeOf(lookup())
      vi.spyOn(prototype, 'read')
    `)
    expect(found).toHaveLength(1)
    expect(found[0]?.certainty).toBe('unproven-origin')
  })
})

it('routes regression artifacts through the temporary run owner, while allowing explicit experiments', () => {
  const direct = "new URL('../data/log/session/', import.meta.url)"
  const findings = rules([
    test([direct, "path.join(root, 'data', 'log', key)", "resolve('data\\\\log', name)",
      "new URL(`../../data/log/${id}/`, import.meta.url)", "join(fixtureDirectory, 'session-')",
      "const description = 'data/log/manual'"].join('\n')),
    { ...test(direct), path: 'tests/regression-workspace.ts' },
    { ...test(direct), path: 'tests/run-profile-smoke.ts' },
  ])
  expect(findings.filter(item => item.rule === 'test-artifact-root').map(item => item.line)).toEqual([1, 2, 3, 4])
})
