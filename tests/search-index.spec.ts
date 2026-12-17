import { fixtureDirectory } from './fixture-directory.js'
import { writeNodeScript } from './fixtures/node-script-executables.js'
import { nativeArtifacts } from './fixtures/native-artifacts.mjs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SearchIndex } from '../src/retrieval/search-index.js'
import type { IndexedSearchDocument, SearchCorpus, SearchDocumentIdentity } from '../src/retrieval/search-index.js'

const options = nativeArtifacts.search
const signal = () => new AbortController().signal
function identity(number: number): SearchDocumentIdentity {
  return { number, hash: Buffer.alloc(32, number % 256).toString('base64url'), sealActivityId: 1000 + number }
}
const borrowed = new WeakMap<SearchIndex, Map<string, SearchCorpus>>()
function corpus(index: SearchIndex, name: string): SearchCorpus {
  let corpora = borrowed.get(index)
  if (corpora === undefined) { corpora = new Map(); borrowed.set(index, corpora) }
  let value = corpora.get(name)
  if (value === undefined) { value = index.borrowCorpus({}); corpora.set(name, value) }
  return value
}
function document(number: number, text: string, seq = 10): IndexedSearchDocument {
  return { ...identity(number), text, spans: [{ seq, start: 0, end: [...text].length }] }
}

describe('real Tantivy archive index', () => {
  it('filters corpus ownership before top-k, orders equal hits by block number and deduplicates immutable keys', async () => {
    const index = new SearchIndex(options)
    try {
      await corpus(index, 'other').search([document(1, 'needle'), document(2, 'needle')], 'needle', 1, signal())
      const docs = [document(9, 'needle'), document(3, 'needle')]
      expect((await corpus(index, 'owner').search(docs, 'needle', 1, signal())).map(hit => hit.number)).toEqual([3])
      expect((await corpus(index, 'owner').search(docs, 'needle', 5, signal())).map(hit => hit.number)).toEqual([3, 9])
      expect(corpus(index, 'owner').has(identity(3))).toBe(true)
      expect(await corpus(index, 'empty-owner').search([], 'needle', 5, signal())).toEqual([])
    } finally { await index.dispose() }
  })

  it('finds English/code identifiers and Chinese phrases, preserving a maximum of 50 Unicode characters', async () => {
    const index = new SearchIndex(options)
    const text = `${'前😀'.repeat(60)} 上下文恢复 rollback_state 原始细节 ${'后😀'.repeat(60)}`
    try {
      for (const query of ['"上下文恢复"', 'ROLLBACK_STATE', '恢复 rollback_state']) {
        const hits = await corpus(index, 'unicode').search([document(1, text, 77)], query, 5, signal())
        expect(hits).toHaveLength(1)
        expect([...hits[0]!.window.text].length).toBeLessThanOrEqual(50)
        expect(hits[0]!.window.text.isWellFormed()).toBe(true)
        expect(text).toContain(hits[0]!.window.text)
        expect(hits[0]!.window.sourceSeqs).toEqual([77])
      }
      expect(await corpus(index, 'unicode').search([], 'nonexistent_word', 5, signal())).toEqual([])
    } finally { await index.dispose() }
  })

  it('does not let another corpus change relevance statistics or ranking', async () => {
    const index = new SearchIndex(options)
    try {
      const before = await corpus(index, 'owner').search([document(1, 'alpha'), document(2, 'beta')], 'alpha OR beta', 5, signal())
      await corpus(index, 'foreign').search(Array.from({ length: 50 }, (_, n) => document(n + 1, 'alpha')), 'alpha', 1, signal())
      const after = await corpus(index, 'owner').search([], 'alpha OR beta', 5, signal())
      expect(after).toEqual(before)
    } finally { await index.dispose() }
  })

  it('rejects immutable document body changes for the same real corpus identity instead of silently ignoring them', async () => {
    const index = new SearchIndex(options), source = corpus(index, 'immutable-body')
    try {
      const first = source.search([document(1, 'alpha')], 'alpha', 5, signal())
      expect(await first).toHaveLength(1); await first.actual
      const inconsistent = source.search([document(1, 'omega')], 'omega', 5, signal())
      await expect(inconsistent).rejects.toThrow()
      await expect(inconsistent.actual).rejects.toThrow()
    } finally { await index.dispose() }
  })

  it('rejects changed span boundaries even when the immutable text and searchable seq set are identical', async () => {
    const index = new SearchIndex(options), source = corpus(index, 'immutable-geometry')
    const original = { ...identity(1), text: 'alpha beta', spans: [{ seq: 10, start: 0, end: 5 }, { seq: 20, start: 5, end: 10 }] }
    try {
      await source.search([original], 'beta', 5, signal())
      const changed = { ...original, spans: [{ seq: 10, start: 0, end: 6 }, { seq: 20, start: 6, end: 10 }] }
      const inconsistent = source.search([changed], 'beta', 5, signal())
      await expect(inconsistent).rejects.toThrow()
      await expect(inconsistent.actual).rejects.toThrow()
    } finally { await index.dispose() }
  })

  it('fails a mixed new/existing native batch atomically without publishing any new JS identity', async () => {
    const index = new SearchIndex(options), source = corpus(index, 'immutable-batch')
    try {
      await source.search([document(1, 'alpha')], 'alpha', 5, signal())
      const inconsistent = source.search([document(2, 'newneedle'), document(1, 'omega')], 'newneedle', 5, signal())
      await expect(inconsistent).rejects.toThrow()
      await expect(inconsistent.actual).rejects.toThrow()
      // The native invariant failure really exits its process; no successful acknowledgement
      // authorizes publishing the new identity. Rust tests also inspect the still-live index
      // after this exact domain error to prove no partial native insertion occurred.
      expect(() => source.readIndexed()).toThrow()
    } finally { await index.dispose() }
  })

  it('keeps exact duplicate bytes/geometry idempotent and different originals isolated by actual corpus', async () => {
    const index = new SearchIndex(options), a = corpus(index, 'duplicate-a'), b = corpus(index, 'duplicate-b')
    const first = document(1, 'alpha'), other = document(1, 'omega')
    try {
      const expected = await a.search([first], 'alpha', 5, signal())
      expect(await a.search([first], 'alpha', 5, signal())).toEqual(expected)
      expect((await b.search([other], 'omega', 5, signal()))[0]!.window.text).toBe('omega')
      expect(await a.search([], 'omega', 5, signal())).toEqual([])
      expect(await a.search([first], 'alpha', 5, signal())).toEqual(expected)
    } finally { await index.dispose() }
  })

  it('rebuilds an identical index from original documents after process disposal', async () => {
    const docs = [document(1, 'original needle evidence', 20), document(2, 'second needle reference', 40)]
    const first = new SearchIndex(options)
    let expected
    try {
      expected = await corpus(first, 'restored-owner').search(docs, 'needle', 5, signal())
    } finally { await first.dispose() }
    const restarted = new SearchIndex(options)
    try {
      expect(corpus(restarted, 'restored-owner').has(identity(1))).toBe(false)
      expect(await corpus(restarted, 'restored-owner').search(docs, 'needle', 5, signal())).toEqual(expected)
    } finally { await restarted.dispose() }
  })

  it('reports only message positions intersecting the selected late hit window', async () => {
    const index = new SearchIndex(options), first = 'prefix '.repeat(150), second = `${'context '.repeat(20)} target_identifier ${'tail '.repeat(20)}`
    try {
      const hits = await corpus(index, 'spans').search([{ ...identity(1), text: first + second, spans: [
        { seq: 10, start: 0, end: first.length }, { seq: 90, start: first.length, end: first.length + second.length },
      ] }], 'target_identifier', 5, signal())
      expect(hits[0]!.window.text).toContain('target_identifier')
      expect(hits[0]!.window.sourceSeqs).toEqual([90])
    } finally { await index.dispose() }
  })

  it('keeps committed documents after query errors without marking the process failed', async () => {
    const index = new SearchIndex(options)
    try {
      await expect(corpus(index, 'query').search([document(1, 'needle')], '"unclosed', 5, signal())).rejects.toThrow('Invalid search query')
      expect(corpus(index, 'query').has(identity(1))).toBe(true)
      expect(await corpus(index, 'query').search([], 'needle', 5, signal())).toHaveLength(1)
      await expect(corpus(index, 'query').search([], 'session:query', 5, signal())).rejects.toThrow('Invalid search query')
      await expect(corpus(index, 'query').search([document(2, 'unrelated')], 'needle OR *', 5, signal())).rejects.toThrow('Invalid search query')
      expect(await corpus(index, 'query').search([], 'needle', 5, signal())).toHaveLength(1)
    } finally { await index.dispose() }
  })

  it('really retires one Binding corpus, checks empty query syntax and rebuilds fresh identities without disturbing another', async () => {
    const index = new SearchIndex(options), token = {}, owner = index.borrowCorpus(token), other = index.borrowCorpus({})
    try {
      await expect(owner.search([], '"unclosed', 5, signal())).rejects.toThrow('Invalid search query')
      expect(owner.readIndexed()).toEqual([])
      await owner.search([document(1, 'oldneedle')], 'oldneedle', 5, signal())
      const expected = await other.search([document(1, 'otherneedle', 99)], 'otherneedle', 5, signal())
      expect(Object.isFrozen(owner.readIndexed())).toBe(true)
      expect(Object.isFrozen(owner.readIndexed()[0])).toBe(true)
      await owner.release()
      expect(() => index.borrowCorpus(token)).toThrow('retired')
      const fresh = index.borrowCorpus({}), changed = { ...document(1, 'freshneedle', 88), hash: Buffer.alloc(32, 90).toString('base64url'), sealActivityId: 9000 }
      expect(await fresh.search([changed], 'oldneedle', 5, signal())).toEqual([])
      expect((await fresh.search([], 'freshneedle', 5, signal()))[0]!.window.sourceSeqs).toEqual([88])
      expect(await other.search([], 'otherneedle', 5, signal())).toEqual(expected)
      await fresh.release(); await other.release()
    } finally { await index.dispose() }
  })
})

/** Isolated real child: permit files gate replies/exit, never elapsed time. Raw IO is retained. */
async function controlled(mode = 'controlled') {
  const parent = join(fixtureDirectory, 'search-corpus')
  await mkdir(parent, { recursive: true })
  const root = await mkdtemp(join(parent, 'run-'))
  const executablePath = join(root, 'child.mjs'), log = join(root, 'inputs'), permit = join(root, 'permit')
  const outputs = join(root, 'outputs'), events = join(root, 'events'), errors = join(root, 'stderr')
  await Promise.all([writeFile(log, ''), writeFile(permit, '0'), writeFile(outputs, ''), writeFile(events, ''), writeFile(errors, ''),
    writeFile(join(root, 'config.json'), JSON.stringify({ mode, node: process.version, execPath: process.execPath, root }, null, 2))])
  await writeNodeScript(executablePath, `import { closeInheritedPipe } from ${JSON.stringify(new URL('./fixtures/child-stdio.mjs', import.meta.url).href)};
import { readFileSync, appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const mode = ${JSON.stringify(mode)}, corpora = new Map();
let ordinal = 0, previousReply;
const writeOutput = line => { appendFileSync(${JSON.stringify(outputs)}, line); process.stdout.write(line); };
const emit = value => writeOutput(JSON.stringify(value) + '\\n');
appendFileSync(${JSON.stringify(events)}, JSON.stringify({pid:process.pid,node:process.version}) + '\\n');
process.on('exit', code => appendFileSync(${JSON.stringify(events)}, 'exit:' + code + '\\n'));
process.on('SIGTERM', () => {
  appendFileSync(${JSON.stringify(events)}, 'SIGTERM\\n');
  if (!mode.startsWith('hold-')) { process.exit(0); return; }
  const exit = setInterval(() => {
    if (Number(readFileSync(${JSON.stringify(permit)}, 'utf8')) !== 999) return;
    clearInterval(exit); process.exit(0);
  }, 5);
});
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line), current = ++ordinal;
  appendFileSync(${JSON.stringify(log)}, line + '\\n');
  if (mode === 'exit') { appendFileSync(${JSON.stringify(errors)}, 'intentional search failure'); process.stderr.write('intentional search failure', () => process.exit(2)); return; }
  if (mode === 'oversized') { emit({ requestId: request.requestId, hits: [{ number: 1, window: { text: 'x'.repeat(51), sourceSeqs: [10] } }] }); return; }
  const timer = setInterval(async () => {
    if (Number(readFileSync(${JSON.stringify(permit)}, 'utf8')) < current) return;
    clearInterval(timer);
    if (request.op === 'drop-corpus') {
      corpora.delete(request.corpusId);
      emit(mode === 'wrong-drop' || mode === 'hold-wrong-drop' ? {requestId:request.requestId,hits:[]} : {requestId:request.requestId,dropped:true}); return;
    }
    if (mode === 'wrong-search') { emit({requestId:request.requestId,dropped:true}); return; }
    if (mode === 'hold-eof') { await closeInheritedPipe(1); return; }
    if (mode === 'hold-malformed' || (mode === 'hold-second-malformed' && current > 1)) { writeOutput('malformed\\n'); return; }
    let known = corpora.get(request.corpusId);
    if (!known) { known = new Map(); corpora.set(request.corpusId, known); }
    for (const document of request.documents) if (!known.has(document.number)) known.set(document.number, document);
    const document = known.values().next().value;
    const reply = {requestId:request.requestId,hits: document ? [{number:document.number,window:{text:request.query,
      sourceSeqs: mode === 'out-of-source' ? [999999] : document.spans.map(span => span.seq)}}] : []};
    if (mode === 'partial') {
      writeOutput('{');
      const eof = setInterval(() => {
        if (Number(readFileSync(${JSON.stringify(permit)}, 'utf8')) < 2) return;
        clearInterval(eof); process.exit(0);
      }, 5); return;
    }
    if (mode === 'split-duplicate' && current === 2) { emit(previousReply); return; }
    previousReply = reply;
    if (mode === 'double') { const line = JSON.stringify(reply) + '\\n'; writeOutput(line + line); return; }
    emit(reply);
  }, 5);
});\n`, mode.startsWith('hold-') ? {
    permitPath: permit, permitValue: '999',
    noticePath: events, noticeText: 'kill-request\n', appendNotice: true,
  } : undefined)

  const index = new SearchIndex({ executablePath })
  return { index, root,
    async inputs(): Promise<{op: string; corpusId: string; requestId: string; query?: string; documents?: IndexedSearchDocument[]}[]> {
      const text = await readFile(log, 'utf8'); return text.trim() === '' ? [] : text.trim().split('\n').map(line => JSON.parse(line))
    },
    async outputs() { return readFile(outputs, 'utf8') },
    async killed() { return (await readFile(events, 'utf8')).includes(process.platform === 'win32' ? 'kill-request' : 'SIGTERM') },
    async allow(n: number) { await writeFile(permit, String(n)) },
    // Artifacts belong to the test file; cleanup joins actual child termination.
    async dispose() { await writeFile(permit, '999'); await index.dispose() },
  }
}

describe('search actual IO and corpus retirement', () => {
  it.each(['exit', 'oversized'])('propagates %s and waits for actual process termination', async mode => {
    const f = await controlled(mode), owner = corpus(f.index, 'owner')
    try {
      const first = owner.search([document(1, 'evidence')], 'first', 5, signal())
      const failure = await first.catch(error => error)
      expect(failure).toBeInstanceOf(Error)
      await expect(first.actual).rejects.toBe(failure)
      await expect(owner.search([], 'second', 5, signal())).rejects.toBe(failure)
      await expect(owner.release()).rejects.toBe(failure)
    } finally { await f.dispose() }
  })

  it('sent cancellation keeps actual pending and publishes coherent cache metadata on its real reply', async () => {
    const f = await controlled(), cancellation = new AbortController(), reason = new Error('cancel search')
    const owner = corpus(f.index, 'owner')
    try {
      const first = owner.search([document(1, 'original')], 'first', 5, cancellation.signal)
      const rejected = first.catch(error => error)
      let exited = false
      void first.actual.then(() => { exited = true })
      expect(Object.getOwnPropertyDescriptor(first, 'actual')).toMatchObject({ writable: false, configurable: false })
      await expect.poll(async () => (await f.inputs()).length).toBe(1)
      cancellation.abort(reason)
      expect(await rejected).toBe(reason)
      expect(exited).toBe(false)
      expect(owner.has(identity(1))).toBe(false)
      const second = owner.search([], 'second', 5, signal())
      expect(await f.inputs()).toHaveLength(1)
      await f.allow(1)
      await first.actual
      expect(owner.has(identity(1))).toBe(true)
      expect(owner.readIndexed()).toEqual([identity(1)])
      await expect.poll(async () => (await f.inputs()).length).toBe(2)
      await f.allow(2)
      expect((await second)[0]!.window.text).toBe('second')
      await second.actual
    } finally { await f.dispose() }
  })

  it('queued cancellation proves no send, while an unused corpus releases without spawning', async () => {
    const unused = new SearchIndex({ executablePath: '/never-spawn-unused-corpus' }), token = {}
    const handle = unused.borrowCorpus(token)
    expect(unused.borrowCorpus(token)).toBe(handle)
    const releasing = handle.release()
    expect(handle.release()).toBe(releasing)
    await releasing
    expect(() => unused.borrowCorpus(token)).toThrow('retired')
    await unused.dispose()
    const f = await controlled(), queued = new AbortController(), owner = corpus(f.index, 'owner')
    try {
      const first = owner.search([], 'first', 5, signal())
      await expect.poll(async () => (await f.inputs()).length).toBe(1)
      const other = corpus(f.index, 'queued'), second = other.search([document(1, 'not sent')], 'queued', 5, queued.signal)
      const rejected = second.catch(error => error)
      queued.abort(new Error('cancel queued'))
      expect(await rejected).toBe(queued.signal.reason)
      await second.actual
      await other.release()
      expect(await f.inputs()).toHaveLength(1)
      await f.allow(1); await first
    } finally { await f.dispose() }
  })

  it('release seals one corpus, joins its cancelled sent IO and waits for exact drop ack, keeping another corpus alive', async () => {
    const f = await controlled(), token = {}, owner = f.index.borrowCorpus(token), other = f.index.borrowCorpus({})
    const cancellation = new AbortController()
    try {
      const first = owner.search([document(1, 'evidence')], 'first', 5, cancellation.signal)
      const rejected = first.catch(error => error)
      await expect.poll(async () => (await f.inputs()).length).toBe(1)
      cancellation.abort(new Error('caller left')); await rejected
      const releasing = owner.release()
      expect(owner.release()).toBe(releasing)
      let returned = false
      void releasing.then(() => { returned = true })
      await expect(owner.search([], 'late', 5, signal())).rejects.toThrow('returning')
      const second = other.search([document(1, 'other evidence', 77)], 'other', 5, signal())
      expect(await f.inputs()).toHaveLength(1)
      await f.allow(1)
      await first.actual
      await expect.poll(async () => (await f.inputs()).length).toBe(2)
      expect(returned).toBe(false)
      await f.allow(2)
      expect((await second)[0]!.window.sourceSeqs).toEqual([77])
      await expect.poll(async () => (await f.inputs()).length).toBe(3)
      const inputs = await f.inputs()
      expect(inputs.map(input => input.op)).toEqual(['search', 'search', 'drop-corpus'])
      expect(inputs[0]!.corpusId).toBe(inputs[2]!.corpusId)
      expect(inputs[0]!.corpusId).not.toBe(inputs[1]!.corpusId)
      expect(returned).toBe(false)
      await f.allow(3); await releasing
      expect(() => owner.readIndexed()).toThrow('retired')
      expect(() => f.index.borrowCorpus(token)).toThrow('retired')
      expect(other.has(identity(1))).toBe(true)
      const third = other.search([], 'still alive', 5, signal())
      await expect.poll(async () => (await f.inputs()).length).toBe(4)
      await f.allow(4); expect((await third)[0]!.window.text).toBe('still alive')
    } finally { await f.dispose() }
  })

  it.each(['wrong-search', 'wrong-drop', 'double', 'partial', 'out-of-source'])('rejects %s protocol without acknowledging another queued job', async mode => {
    const f = await controlled(mode), owner = corpus(f.index, 'owner')
    try {
      const first = owner.search([document(1, 'evidence')], 'first', 5, signal())
      const firstOutcome = first.catch(error => error)
      await expect.poll(async () => (await f.inputs()).length).toBe(1)
      if (mode === 'wrong-drop') {
        await f.allow(1); await first
        const releasing = owner.release(), result = releasing.catch(error => error)
        await expect.poll(async () => (await f.inputs()).length).toBe(2)
        await f.allow(2)
        expect(await result).toBeInstanceOf(Error)
      } else {
        const queued = corpus(f.index, 'queued').search([], 'never sent', 5, signal())
        const next = queued.catch(error => error)
        await f.allow(1)
        if (mode === 'partial') { await expect.poll(() => f.outputs()).toBe('{'); await f.allow(2) }
        await firstOutcome
        const failure = await next
        expect(failure).toBeInstanceOf(Error)
        const actual = await queued.actual.then(() => ({sent:false as const}), cause => ({sent:true as const,cause}))
        const issued = await f.inputs()
        if (issued.length === 1) expect(actual.sent).toBe(false)
        else {
          expect(mode).toBe('double'); expect(issued).toHaveLength(2)
          expect(actual).toEqual({sent:true,cause:failure})
        }
      }
    } finally { await f.dispose() }
  })

  it('late malformed reply after cancellation holds actual/release until real close, preserving its original cause', async () => {
    const f = await controlled('hold-malformed'), owner = corpus(f.index, 'owner'), cancellation = new AbortController()
    try {
      const first = owner.search([document(1, 'evidence')], 'first', 5, cancellation.signal)
      const result = first.catch(error => error)
      await expect.poll(async () => (await f.inputs()).length).toBe(1)
      cancellation.abort(new Error('waiter cancelled'))
      expect(await result).toBe(cancellation.signal.reason)
      let exited = false
      const actual = first.actual.catch(error => { exited = true; return error })
      const releasing = owner.release(), releaseResult = releasing.catch(error => error)
      await f.allow(1)
      await expect.poll(() => f.killed()).toBe(true)
      expect(exited).toBe(false)
      await f.allow(999)
      const failure = await actual
      expect(failure).toBeInstanceOf(Error)
      expect(failure.message).toBe('Invalid search index reply')
      expect(failure).not.toBe(cancellation.signal.reason)
      expect(await releaseResult).toBe(failure)
    } finally { await f.dispose() }
  })

  it('a separately delivered old duplicate cannot acknowledge the next same-corpus search with otherwise valid hits', async () => {
    const f = await controlled('split-duplicate'), owner = corpus(f.index, 'owner')
    try {
      const first = owner.search([document(1, 'evidence')], 'first', 5, signal())
      await f.allow(1); expect((await first)[0]!.number).toBe(1)
      await first.actual
      const second = owner.search([], 'second', 5, signal()), rejected = second.catch(error => error)
      await expect.poll(async () => (await f.inputs()).length).toBe(2)
      const inputs = await f.inputs()
      expect(inputs[0]!.corpusId).toBe(inputs[1]!.corpusId)
      expect(inputs[0]!.requestId).not.toBe(inputs[1]!.requestId)
      await f.allow(2)
      const failure = await rejected
      expect(failure).toBeInstanceOf(Error)
      expect(failure.cause.message).toContain('another protocol request')
      await expect(second.actual).rejects.toBe(failure)
    } finally { await f.dispose() }
  })

  it.each([false, true])('a sibling failure waits for real RAM exit when this corpus has no pending query (queued-drop=%s)', async queuedDrop => {
    const f = await controlled('hold-second-malformed'), owner = corpus(f.index, 'owner'), other = corpus(f.index, 'other')
    try {
      await f.allow(1); await owner.search([document(1, 'evidence')], 'first', 5, signal())
      const failing = other.search([document(2, 'other evidence')], 'bad', 5, signal()), result = failing.catch(error => error)
      await expect.poll(async () => (await f.inputs()).length).toBe(2)
      let releasing = queuedDrop ? owner.release() : undefined
      let settled = false
      if (releasing !== undefined) void releasing.then(() => { settled = true }, () => { settled = true })
      await f.allow(2)
      const failure = await result
      await expect.poll(() => f.killed()).toBe(true)
      if (releasing === undefined) {
        releasing = owner.release()
        void releasing.then(() => { settled = true }, () => { settled = true })
      }
      const released = releasing.catch(error => error)
      await Promise.resolve()
      expect(settled).toBe(false)
      expect(await f.inputs()).toHaveLength(2) // The queued drop was never sent.
      await f.allow(999)
      expect(await released).toBe(failure)
      await expect(failing.actual).rejects.toBe(failure)
    } finally { await f.dispose() }
  })

  it('wrong drop ack cannot return a corpus before real child close', async () => {
    const f = await controlled('hold-wrong-drop'), owner = corpus(f.index, 'owner')
    try {
      const first = owner.search([document(1, 'evidence')], 'first', 5, signal())
      await f.allow(1); await first
      const releasing = owner.release(), result = releasing.catch(error => error)
      let retired = false
      void releasing.then(() => { retired = true }, () => { retired = true })
      await expect.poll(async () => (await f.inputs()).length).toBe(2)
      await f.allow(2)
      await expect.poll(() => f.killed()).toBe(true)
      expect(retired).toBe(false)
      await f.allow(999)
      expect(await result).toBeInstanceOf(Error)
    } finally { await f.dispose() }
  })

  it('stdout EOF rejects immediately but preserves actual responsibility until its real close proof', async () => {
    const f = await controlled('hold-eof'), owner = corpus(f.index, 'owner')
    try {
      const first = owner.search([document(1, 'evidence')], 'first', 5, signal()), result = first.catch(error => error)
      await expect.poll(async () => (await f.inputs()).length).toBe(1)
      let exited = false
      const actual = first.actual.catch(error => { exited = true; return error })
      await f.allow(1)
      const failure = await result
      expect(failure.message).toContain('closed its output')
      await expect.poll(() => f.killed()).toBe(true)
      expect(exited).toBe(false)
      const releasing = owner.release(), released = releasing.catch(error => error)
      await f.allow(999)
      expect(await actual).toBe(failure)
      expect(await released).toBe(failure)
    } finally { await f.dispose() }
  })

  it('global dispose rejects waiters immediately but joins sent actual before closing', async () => {
    const f = await controlled('hold-dispose'), owner = corpus(f.index, 'owner')
    try {
      const first = owner.search([document(1, 'evidence')], 'first', 5, signal()), result = first.catch(error => error)
      await expect.poll(async () => (await f.inputs()).length).toBe(1)
      const closing = f.index.dispose()
      expect(f.index.dispose()).toBe(closing)
      const failure = await result
      let exited = false
      const actual = first.actual.catch(error => { exited = true; return error })
      await expect.poll(() => f.killed()).toBe(true)
      expect(exited).toBe(false)
      await f.allow(999)
      expect(await actual).toBe(failure)
      await closing
    } finally { await f.dispose() }
  })

  it('detaches documents before send and rejects invalid identities/ranges before any native IO', async () => {
    const f = await controlled(), owner = corpus(f.index, 'owner')
    try {
      const bad = owner.search([{ ...document(1, 'wrong'), hash: 'bad' }], 'wrong', 5, signal())
      await expect(bad).rejects.toThrow()
      await bad.actual
      const empty = owner.search([{ ...document(1, 'wrong'), spans: [] }], 'wrong', 5, signal())
      await expect(empty).rejects.toThrow('cover')
      await empty.actual
      expect(await f.inputs()).toHaveLength(0)
      const original = document(1, 'evidence'), first = owner.search([original], 'first', 5, signal())
      ;(original as { text: string }).text = 'changed later'
      ;(original.spans[0] as { seq: number }).seq = 999
      await expect.poll(async () => (await f.inputs()).length).toBe(1)
      expect((await f.inputs())[0]!.documents![0]!.text).toBe('evidence')
      await f.allow(1); expect((await first)[0]!.window.sourceSeqs).toEqual([10])
      expect(() => owner.has({ ...identity(1), sealActivityId: 9000 })).toThrow('identity changed')
      expect(() => owner.has({ ...identity(1), hash: Buffer.alloc(32, 88).toString('base64url') })).toThrow('identity changed')
      expect(owner.has(identity(2))).toBe(false)
      const changed = owner.search([{ ...document(1, 'evidence'), sealActivityId: 9000 }], 'wrong', 5, signal())
      await expect(changed).rejects.toThrow('identity changed')
      await changed.actual
      expect(await f.inputs()).toHaveLength(1)
    } finally { await f.dispose() }
  })

  it('rejects a conflicting queued identity before send after the first real reply publishes its key', async () => {
    const f = await controlled(), owner = corpus(f.index, 'owner')
    try {
      const first = owner.search([document(1, 'original')], 'first', 5, signal())
      await expect.poll(async () => (await f.inputs()).length).toBe(1)
      const conflict = owner.search([{ ...document(1, 'other'), hash: Buffer.alloc(32, 88).toString('base64url') }], 'bad queued identity', 5, signal())
      const rejected = conflict.catch(error => error)
      const next = corpus(f.index, 'other').search([], 'other', 5, signal())
      await f.allow(1); await first
      expect((await rejected).message).toContain('identity changed')
      await conflict.actual
      expect(owner.readIndexed()).toEqual([identity(1)])
      await expect.poll(async () => (await f.inputs()).length).toBe(2)
      expect((await f.inputs())[1]!.query).toBe('other')
      await f.allow(2); await next
    } finally { await f.dispose() }
  })
})
