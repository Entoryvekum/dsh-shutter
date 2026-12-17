import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson } from '../storage/core/canonical-json.js'

export interface SearchIndexOptions {
  executablePath: string
}
export interface SearchDocument {
  readonly number: number
  readonly text: string
  readonly spans: readonly { readonly seq: number; readonly start: number; readonly end: number }[]
}
/** Immutable archive identity, not a cache generation or a business completion. */
export interface SearchDocumentIdentity {
  readonly number: number
  readonly hash: string
  readonly sealActivityId: number
}
export interface IndexedSearchDocument extends SearchDocument, SearchDocumentIdentity {}
export interface SearchOperation<T> extends Promise<T> {
  readonly actual: Promise<void>
}

const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const wellFormed = z.string().refine((value) => value.isWellFormed(), 'Invalid Unicode')
const IdentitySchema = z.strictObject({
  number: integer.positive(),
  sealActivityId: integer.positive(),
  hash: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .refine((value) => Buffer.from(value, 'base64url').toString('base64url') === value),
})
const DocumentSchema = IdentitySchema.extend({
  text: wellFormed,
  spans: z.array(z.strictObject({ seq: integer, start: integer, end: integer })),
})
const ReplySchema = z.union([
  z.strictObject({
    requestId: z.string().min(1),
    hits: z.array(
      z.strictObject({
        number: integer.positive(),
        window: z.strictObject({
          text: wellFormed.refine(
            (text) => [...text].length <= 50,
            'Search window exceeds 50 characters',
          ),
          sourceSeqs: z.array(integer).min(1),
        }),
      }),
    ),
  }),
  z.strictObject({ requestId: z.string().min(1), error: z.string() }),
  z.strictObject({ requestId: z.string().min(1), dropped: z.literal(true) }),
])
type Reply = z.infer<typeof ReplySchema>
export type SearchHit = Extract<Reply, { hits: unknown }>['hits'][number]

/** One precise Binding borrows this transient corpus. No body or business result is retained. */
export interface SearchCorpus {
  has(identity: SearchDocumentIdentity): boolean
  readIndexed(): readonly SearchDocumentIdentity[]
  search(
    documents: readonly IndexedSearchDocument[],
    query: string,
    limit: number,
    signal: AbortSignal,
  ): SearchOperation<readonly SearchHit[]>
  release(): Promise<void>
}
interface IndexedDocument {
  readonly identity: SearchDocumentIdentity
  readonly searchableSeqs: ReadonlySet<number>
}
interface Corpus {
  readonly id: string
  readonly handle: SearchCorpus
  readonly indexed: Map<number, IndexedDocument>
  readonly issued: Set<Promise<void>>
  // Instantaneous IO ownership only: set when a search line is actually issued. Queued
  // cancellation proves no creation; a real reply/drop/child close settles issued IO.
  sent: boolean
  retired: boolean
  releasing?: Promise<void>
}
interface Job {
  /** Correlates one transient protocol line only; never a call/activity or completion fact. */
  readonly requestId: string
  readonly kind: 'search' | 'drop-corpus'
  readonly corpus: Corpus
  line: string
  readonly additions: ReadonlyMap<number, IndexedDocument>
  readonly limit: number
  readonly signal: AbortSignal | undefined
  readonly returned: ReturnType<typeof Promise.withResolvers<readonly SearchHit[] | void>>
  readonly exited: ReturnType<typeof Promise.withResolvers<void>>
  onAbort: () => void
  settled: boolean
  sent: boolean
}

/** Pure IO-result construction. actual is non-replaceable, observed but still rejecting. */
function operation<T>(result: Promise<T>, actual: Promise<void>): SearchOperation<T> {
  void actual.catch(() => {})
  return Object.defineProperty(result, 'actual', {
    value: actual,
    enumerable: true,
  }) as SearchOperation<T>
}
function notIssued<T>(cause: unknown): SearchOperation<T> {
  return operation(Promise.reject<T>(cause), Promise.resolve())
}

/** Pure immutable-source check, also repeated when a previously queued job reaches the FIFO. */
function sameIndexedSource(
  existing: IndexedDocument | undefined,
  incoming: IndexedDocument,
): boolean {
  return (
    existing === undefined ||
    (existing.identity.hash === incoming.identity.hash &&
      existing.identity.sealActivityId === incoming.identity.sealActivityId &&
      existing.searchableSeqs.size === incoming.searchableSeqs.size &&
      [...incoming.searchableSeqs].every((seq) => existing.searchableSeqs.has(seq)))
  )
}

/** Lazy plugin-owned process. Corpora share one search FIFO, separate from metering. */
export class SearchIndex {
  private readonly executablePath: string
  private readonly borrowed = new WeakMap<object, Corpus>()
  private readonly corpora = new Set<Corpus>()
  private child: ChildProcessWithoutNullStreams | undefined
  private close: Promise<void> | undefined
  private closed = false
  private disposed = false
  private failure: Error | undefined
  private readonly pending: Job[] = []
  private active: Job | undefined
  private output = ''
  private stderr = ''

  /** Configuration boundary only; a borrowed but unused corpus never starts a child. */
  constructor(options: SearchIndexOptions) {
    this.executablePath = z
      .strictObject({
        executablePath: z
          .string()
          .min(1)
          .refine((path) => !path.includes('\0')),
      })
      .parse(options).executablePath
  }

  /** Transient exact-Binding ownership. Weak lookup does not retain retired tokens or bodies. */
  borrowCorpus(bindingToken: object): SearchCorpus {
    this.assertUsable()
    if (bindingToken === null || typeof bindingToken !== 'object')
      throw new TypeError('Search corpus requires a Binding token')
    const prior = this.borrowed.get(bindingToken)
    if (prior !== undefined) {
      this.assertOpen(prior)
      return prior.handle
    }
    const corpus: Corpus = {
      id: randomUUID(),
      indexed: new Map(),
      issued: new Set(),
      sent: false,
      retired: false,
      handle: Object.freeze({
        has: (identity: SearchDocumentIdentity) => this.has(corpus, identity),
        readIndexed: () => {
          this.assertOpen(corpus)
          return Object.freeze([...corpus.indexed.values()].map((value) => value.identity))
        },
        search: (
          documents: readonly IndexedSearchDocument[],
          query: string,
          limit: number,
          signal: AbortSignal,
        ) => this.search(corpus, documents, query, limit, signal),
        release: () => this.release(corpus),
      }),
    }
    this.borrowed.set(bindingToken, corpus)
    this.corpora.add(corpus)
    return corpus.handle
  }

  /** Pure immutable-key lookup; absent validation metadata means genuinely not indexed. */
  private has(corpus: Corpus, identity: SearchDocumentIdentity): boolean {
    this.assertOpen(corpus)
    canonicalJson(identity)
    const fixed = IdentitySchema.parse(identity)
    const existing = corpus.indexed.get(fixed.number)?.identity
    if (existing === undefined) return false
    if (existing.hash !== fixed.hash || existing.sealActivityId !== fixed.sealActivityId)
      throw new Error('Indexed block source identity changed within a Binding')
    return true
  }

  /** Validate and detach before IO. A document owns both its text and source-seq geometry. */
  private search(
    corpus: Corpus,
    documents: readonly IndexedSearchDocument[],
    query: string,
    limit: number,
    signal: AbortSignal,
  ): SearchOperation<readonly SearchHit[]> {
    try {
      this.assertOpen(corpus)
      signal.throwIfAborted()
      canonicalJson(documents)
      const fixed = z.array(DocumentSchema).parse(documents)
      const fixedQuery = wellFormed.refine((value) => value.trim().length > 0).parse(query)
      integer.min(1).max(50).parse(limit)
      const additions = new Map<number, IndexedDocument>()
      const wire: SearchDocument[] = []
      for (const document of fixed) {
        if (additions.has(document.number)) throw new TypeError('Search document repeats a block')
        const seqs = new Set<number>()
        const length = [...document.text].length
        let end = 0
        let previous = -1
        for (const span of document.spans) {
          if (
            span.start !== end ||
            span.end <= span.start ||
            span.end > length ||
            span.seq <= previous
          )
            throw new TypeError('Search spans must cover original text in source order')
          seqs.add(span.seq)
          end = span.end
          previous = span.seq
        }
        if (end !== length) throw new TypeError('Search spans do not cover original text')
        const identity = Object.freeze({
          number: document.number,
          hash: document.hash,
          sealActivityId: document.sealActivityId,
        })
        const metadata = { identity, searchableSeqs: seqs }
        if (!sameIndexedSource(corpus.indexed.get(document.number), metadata))
          throw new Error('Indexed block source identity changed within a Binding')
        additions.set(document.number, metadata)
        wire.push({ number: document.number, text: document.text, spans: document.spans })
      }
      return this.enqueue(
        corpus,
        'search',
        { op: 'search', corpusId: corpus.id, documents: wire, query: fixedQuery, limit },
        additions,
        limit,
        signal,
      ) as SearchOperation<readonly SearchHit[]>
    } catch (cause: unknown) {
      return notIssued(cause)
    }
  }

  /** One instantaneous native responsibility per protocol line, not a business completion. */
  private enqueue(
    corpus: Corpus,
    kind: Job['kind'],
    input: object,
    additions: ReadonlyMap<number, IndexedDocument>,
    limit: number,
    signal?: AbortSignal,
  ): SearchOperation<readonly SearchHit[] | void> {
    const returned = Promise.withResolvers<readonly SearchHit[] | void>()
    const exited = Promise.withResolvers<void>()
    const result = operation(returned.promise, exited.promise)
    const requestId = randomUUID()
    const job: Job = {
      corpus,
      kind,
      requestId,
      line: JSON.stringify({ ...input, requestId }) + '\n',
      additions,
      limit,
      signal,
      returned,
      exited,
      onAbort: () => {},
      settled: false,
      sent: false,
    }
    corpus.issued.add(result.actual)
    void result.actual.then(
      () => corpus.issued.delete(result.actual),
      () => corpus.issued.delete(result.actual),
    )
    job.onAbort = () => {
      this.settle(job, signal!.reason)
      if (this.active !== job) {
        const position = this.pending.indexOf(job)
        if (position !== -1) this.pending.splice(position, 1)
        exited.resolve() // Removed queued work demonstrably issued no native IO.
      }
    }
    signal?.addEventListener('abort', job.onAbort, { once: true })
    this.pending.push(job)
    this.dispatch()
    return result
  }

  /** Seal this corpus now, join its actual IO, then remove only its native RAM index. */
  private release(corpus: Corpus): Promise<void> {
    if (corpus.releasing !== undefined) return corpus.releasing
    const issued = [...corpus.issued]
    corpus.releasing = Promise.allSettled(issued).then(async (outcomes) => {
      const errors = [
        ...new Set(
          outcomes.filter((value) => value.status === 'rejected').map((value) => value.reason),
        ),
      ]
      if (errors.length !== 0)
        throw errors.length === 1
          ? errors[0]
          : new AggregateError(errors, 'Search corpus IO failed during retirement')
      if (this.failure !== undefined) {
        await this.joinFailedCorpus(corpus)
        throw this.failure
      }
      if (corpus.retired) return
      if (!corpus.sent) {
        this.retire(corpus)
        return
      }
      const dropping = this.enqueue(
        corpus,
        'drop-corpus',
        { op: 'drop-corpus', corpusId: corpus.id },
        new Map(),
        0,
      )
      try {
        await dropping
      } finally {
        await dropping.actual
        // A drop queued behind another corpus may fail before being sent. Its unissued
        // proof does not remove this already-created RAM corpus; actual process close does.
        if (this.failure !== undefined) await this.joinFailedCorpus(corpus)
      }
    })
    void corpus.releasing.catch(() => {})
    return corpus.releasing
  }

  /** A real drop ack, unused proof, or child close alone authorizes cache retirement. */
  private retire(corpus: Corpus): void {
    corpus.retired = true
    corpus.indexed.clear()
    this.corpora.delete(corpus)
  }

  /** A sibling's failure can kill this corpus without any still-pending query of its own. */
  private async joinFailedCorpus(corpus: Corpus): Promise<void> {
    if (!corpus.sent || corpus.retired) return
    if (this.close === undefined)
      throw new Error('Issued search corpus has no actual process-close owner')
    await this.close
  }

  /** kill requests termination; only real child close settles failed sent IO. */
  private start(): void {
    const child = spawn(this.executablePath, [], { stdio: 'pipe', windowsHide: true })
    this.child = child
    this.close = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        this.closed = true
        if (this.failure === undefined)
          this.fail(new Error(`Search index exited (${code ?? signal}): ${this.stderr}`))
        if (this.active !== undefined) {
          this.active.exited.reject(this.failure!)
          this.active = undefined
        }
        // Actual process close proves all its RAM corpora are gone without requiring an ack.
        for (const corpus of this.corpora) this.retire(corpus)
        child.removeAllListeners()
        for (const stream of [child.stdin, child.stdout, child.stderr]) stream.removeAllListeners()
        resolve()
      })
    })
    child.on('error', (error) => this.fail(error))
    for (const stream of [child.stdin, child.stdout, child.stderr])
      stream.on('error', (error) => this.fail(error))
    child.stdout.once('end', () => {
      if (this.failure === undefined)
        this.fail(new Error('Search index closed its output before process exit'))
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      this.stderr += chunk
    })
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.failure !== undefined) return
      this.output += chunk
      let end: number
      while ((end = this.output.indexOf('\n')) !== -1) {
        const line = this.output.slice(0, end)
        this.output = this.output.slice(end + 1)
        this.accept(line)
        if (this.failure !== undefined) return
      }
      if (this.active === undefined && this.output.length !== 0) {
        this.fail(new Error('Search index emitted unsolicited partial output'))
        return
      }
      // Drain the read first: duplicate lines/partial output cannot satisfy the next job.
      this.dispatch()
    })
  }

  /** One search/drop FIFO shared by corpora; returning one does not dispose any other. */
  private dispatch(): void {
    if (this.active !== undefined || this.failure !== undefined || this.disposed) return
    let job: Job | undefined
    while ((job = this.pending.shift()) !== undefined) {
      // An earlier queued search may have published this number since validation. A source
      // conflict is an unissued caller invariant failure, not permission to overwrite Rust's key.
      if (
        [...job.additions].every(([number, metadata]) =>
          sameIndexedSource(job!.corpus.indexed.get(number), metadata),
        )
      )
        break
      this.settle(job, new Error('Indexed block source identity changed within a Binding'))
      job.exited.resolve()
    }
    if (job === undefined) return
    this.active = job
    try {
      if (this.child === undefined) this.start()
      job.sent = true
      if (job.kind === 'search') job.corpus.sent = true
      this.child!.stdin.write(job.line, (error) => {
        if (error !== null && error !== undefined) this.fail(error)
      })
      job.line = ''
    } catch (cause: unknown) {
      this.fail(cause instanceof Error ? cause : new Error('Search dispatch failed', { cause }))
    }
  }

  /** Strict current protocol. Immutable keys and their validation metadata publish atomically. */
  private accept(line: string): void {
    const job = this.active
    try {
      const reply = ReplySchema.parse(JSON.parse(line) as unknown)
      if (job === undefined) throw new Error('Search index replied without an outstanding request')
      if (reply.requestId !== job.requestId)
        throw new Error('Search reply belongs to another protocol request')
      if (job.kind === 'drop-corpus') {
        if (!('dropped' in reply))
          throw new Error('Search reply cannot acknowledge corpus retirement')
        this.retire(job.corpus)
      } else {
        if ('dropped' in reply) throw new Error('Corpus retirement cannot acknowledge a search')
        if ('hits' in reply) {
          if (
            reply.hits.length > job.limit ||
            new Set(reply.hits.map((hit) => hit.number)).size !== reply.hits.length
          )
            throw new Error('Search returned duplicate/excess hits')
          for (const hit of reply.hits) {
            const metadata = job.additions.get(hit.number) ?? job.corpus.indexed.get(hit.number)
            if (
              metadata === undefined ||
              hit.window.sourceSeqs.some(
                (seq, index, all) =>
                  !metadata.searchableSeqs.has(seq) || (index > 0 && seq <= all[index - 1]!),
              )
            )
              throw new Error('Search window is outside its indexed original sources')
          }
        }
        // Rust commits all additions before both success and query-syntax-error replies.
        for (const [number, metadata] of job.additions) job.corpus.indexed.set(number, metadata)
      }
      this.active = undefined
      job.exited.resolve()
      if ('error' in reply) this.settle(job, new Error(`Invalid search query: ${reply.error}`))
      else this.settle(job, undefined, 'hits' in reply ? reply.hits : undefined)
    } catch (cause: unknown) {
      this.fail(new Error('Invalid search index reply', { cause }))
    }
  }

  /** Fail waiters now. Unissued work exits; sent IO remains owned until actual child close. */
  private fail(error: Error): void {
    if (this.failure !== undefined) return
    this.failure = error
    if (this.active !== undefined) {
      this.settle(this.active, error)
      if (!this.active.sent) {
        this.active.exited.resolve()
        this.active = undefined
      }
    }
    for (const job of this.pending) {
      this.settle(job, error)
      job.exited.resolve()
    }
    this.pending.length = 0
    if (!this.closed) this.child?.kill()
  }

  /** One-shot caller settlement never settles actual IO or retires another corpus. */
  private settle(job: Job, cause?: unknown, hits?: readonly SearchHit[]): void {
    if (job.settled) return
    job.settled = true
    job.signal?.removeEventListener('abort', job.onAbort)
    if (cause !== undefined) job.returned.reject(cause)
    else job.returned.resolve(hits)
  }

  /** Pure transient admission checks, with no old-handle fallback to a new Binding. */
  private assertUsable(): void {
    if (this.failure !== undefined) throw this.failure
    if (this.disposed) throw new Error('Search index is disposed')
  }
  private assertOpen(corpus: Corpus): void {
    this.assertUsable()
    if (corpus.releasing !== undefined || corpus.retired)
      throw new Error('Search corpus is retired or returning')
  }

  /** Plugin-final close only. Repetition joins actual process termination, never just kill(). */
  dispose(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true
      this.fail(new Error('Search index is disposed'))
      if (this.child === undefined) for (const corpus of this.corpora) this.retire(corpus)
    }
    return this.close ?? Promise.resolve()
  }
}
