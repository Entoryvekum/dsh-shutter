import { appendFile, mkdir, readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { LlmAdapter, LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import { maintenanceTask } from '../maintenance-context.ts'
import { readPreparationHints } from '../preparation-hints.ts'
import { summaryRecords } from '../preparation-record-fixture.ts'

export const name = 'browser-test-model'
export const inject = ['llm']

// The adapter is the sole model boundary. Each request takes an atomic snapshot
// of control.json. Maintenance pauses before delivery, foreground after the first
// visible delta. Each release marker belongs to one scripted interruption.
class BrowserTestAdapter extends LlmAdapter {
  constructor(directory, contextWindow, defaultMaxTokens, sequence = 0) {
    super()
    this.directory = directory
    this.contextWindow = contextWindow
    this.defaultMaxTokens = defaultMaxTokens
    // Transient request allocation and tool ownership only; no business state.
    this.sequence = sequence
    this.toolKeys = new Set()
    this.logTail = Promise.resolve()
  }

  providerInfo(provider) {
    return { id: provider, name: 'Browser test' }
  }

  async listModels(provider) {
    return [{ provider, id: 'fixed', name: 'Fixed browser test', inputModalities: ['text'] }]
  }

  async resolveModel(provider, model, signal) {
    signal?.throwIfAborted()
    if (provider !== 'browser-test' || model !== 'fixed')
      throw new LlmError('Unknown browser test route', 'MODEL_NOT_FOUND')
    return {
      ...(await this.listModels(provider))[0],
      context: { contextWindow: this.contextWindow },
      defaultMaxTokens: this.defaultMaxTokens,
    }
  }

  log(record) {
    // One serialized append per observation; evidence is not a completion proof.
    const operation = this.logTail.then(() =>
      appendFile(
        join(this.directory, 'requests.jsonl'),
        JSON.stringify({ time: new Date().toISOString(), ...record }) + '\n',
      ),
    )
    this.logTail = operation
    return operation
  }

  async pause(marker, signal, record) {
    if (marker === undefined) return
    if (typeof marker !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(marker))
      throw new TypeError('pause must be a nonempty filename-safe marker')
    await this.log({ ...record, event: 'paused', marker })
    for (;;) {
      signal?.throwIfAborted()
      try {
        await stat(join(this.directory, `release-${marker}`))
        break
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      await delay(40, undefined, { signal })
    }
    await this.log({ ...record, event: 'released', marker })
  }

  async *stream(request) {
    const sequence = ++this.sequence
    // DSH and Shutter both use purpose=compaction. Identify the official engine
    // by its final instruction, never by arbitrary text earlier in the history.
    const last = request.messages.at(-1)
    const native =
      request.purpose === 'compaction' &&
      last?.role === 'user' &&
      last.content[0]?.type === 'text' &&
      last.content[0].text.startsWith('You are performing a CONTEXT CHECKPOINT COMPACTION')
    const task = native ? undefined : maintenanceTask(request)
    const kind = native
      ? 'native'
      : request.purpose === 'session-title'
        ? 'title'
        : task?.kind ?? 'foreground'
    const record = { sequence, kind, sessionId: request.sessionId }
    let terminal = false
    try {
      request.signal?.throwIfAborted()
      const control = (await readOptionalJson(join(this.directory, 'control.json'))) ?? {}
      const settings = control[kind] ?? {}
      if (typeof settings !== 'object' || settings === null || Array.isArray(settings))
        throw new TypeError(`control.${kind} must be an object`)
      const { signal, ...input } = request
      await this.log({ ...record, event: 'started', request: input, settings })
      if (kind !== 'foreground') await this.pause(settings.pause, signal, record)
      if (settings.fail !== undefined) {
        const failure =
          typeof settings.fail === 'string' ? { message: settings.fail } : settings.fail
        throw new LlmError(failure.message, failure.code ?? 'AUTH')
      }

      let text
      if (kind === 'foreground') {
        text = (settings.text ?? 'Browser test reply.').repeat(
          integer(settings.repeat ?? 1, 1, 'repeat'),
        )
      } else if (kind === 'title') {
        text = settings.text ?? 'Saved test session'
      } else if (kind === 'native') {
        text = 'Native summary of the ordinary conversation.'
      } else {
        text = settings.text ?? maintenanceResponse(task.instruction, kind, settings)
      }
      const chunkChars = integer(
        settings.chunkChars ?? (kind === 'foreground' ? 8 : 65536),
        1,
        'chunkChars',
      )
      const delayMs = integer(settings.delayMs ?? (kind === 'foreground' ? 30 : 0), 0, 'delayMs')
      yield { type: 'block-start', index: 0, blockType: 'text' }
      for (let offset = 0; offset < text.length; offset += chunkChars) {
        signal?.throwIfAborted()
        yield { type: 'text-delta', index: 0, text: text.slice(offset, offset + chunkChars) }
        if (kind === 'foreground' && offset === 0) await this.pause(settings.pause, signal, record)
        if (delayMs > 0) await delay(delayMs, undefined, { signal })
      }
      signal?.throwIfAborted()
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }

      let toolCall
      if (kind === 'foreground' && settings.tool !== undefined &&
          (settings.tool.sessionId === undefined || settings.tool.sessionId === request.sessionId)) {
        const tool = settings.tool
        if (typeof tool.key !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(tool.key))
          throw new TypeError('tool.key must be a nonempty filename-safe key')
        const key = `${request.sessionId ?? 'one-shot'}:${tool.key}`
        if (!this.toolKeys.has(key)) {
          if (!request.tools?.some((schema) => schema.name === tool.name))
            throw new Error(`The actual request does not expose ${tool.name}`)
          toolCall = {
            type: 'tool-call',
            id: ToolCallId(`browser-${sequence}-${tool.key}`),
            name: tool.name,
            arguments: JSON.stringify(tool.arguments),
          }
          // Only transient at-most-once fixture dispatch ownership; the actual
          // tool/result and Session log are exclusively owned by official DSH.
          this.toolKeys.add(key)
          await this.log({ ...record, event: 'tool', tool: toolCall })
          yield { type: 'block-end', index: 1, block: toolCall }
        }
      }
      signal?.throwIfAborted()
      const reason = toolCall === undefined ? 'stop' : 'tool-calls'
      await this.log({ ...record, event: 'finished', reason, outputCharacters: text.length })
      terminal = true
      yield { type: 'finish', reason: { kind: reason } }
    } catch (error) {
      terminal = true
      await this.log({
        ...record,
        event: request.signal?.aborted ? 'aborted' : 'failed',
        error: { name: error.name, message: error.message, code: error.code },
      })
      throw error
    } finally {
      if (!terminal) await this.log({ ...record, event: 'returned' })
    }
  }
}

function integer(value, minimum, name) {
  if (!Number.isSafeInteger(value) || value < minimum)
    throw new TypeError(`${name} must be a safe integer >= ${minimum}`)
  return value
}

async function readOptionalJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

function maintenanceResponse(instruction, kind, settings) {
  if (kind === 'preparation') {
    const level = integer(settings.level ?? 0, 0, 'preparation.level')
    if (level > 4) throw new TypeError('preparation.level must be 0..4')
    return JSON.stringify({
      records: readPreparationHints(instruction).flatMap((target) =>
        summaryRecords(
          target.id,
          target.hash,
          settings.reduced ?? `Prepared browser summary for block ${target.id}.`,
          settings.minimal ?? `Browser memory for block ${target.id}.`,
          level,
          target.source_units,
        ),
      ),
    })
  }
  const targets = JSON.parse(
    instruction.split('Targets (locate each block by its number and hash):\n')[1],
  )
  return JSON.stringify({
    decisions: targets.map((target) => {
      const selected = settings.representation ?? 'next'
      const representation =
        selected === 'next'
          ? { raw: 'reduced', reduced: 'minimal', minimal: 'hidden', distilled: 'hidden' }[target.representation]
          : selected === 'keep'
            ? target.representation
            : selected
      if (!['raw', 'reduced', 'minimal', 'distilled', 'hidden'].includes(representation))
        throw new TypeError('Unknown decision representation')
      const minimum = { raw: 1, reduced: 2, minimal: 3, distilled: 4, hidden: 1 }[representation]
      const level = integer(settings.level ?? minimum, 1, 'decision.level')
      if (level > 4) throw new TypeError('decision.level must be 1..4')
      return {
        id: target.id,
        hash: target.hash,
        representation,
        ...(target.representation === 'minimal' && representation === 'distilled' ? { text: settings.lesson } : {}),
        ...(representation === 'hidden' ? {} : { rating: { retentionLevel: level } }),
      }
    }),
  })
}

export async function apply(ctx, config) {
  if (typeof config?.directory !== 'string' || !isAbsolute(config.directory))
    throw new TypeError('browser-test-model requires an absolute config.directory')
  // mkdir is idempotent; controls/evidence live in an isolated test directory.
  await mkdir(config.directory, { recursive: true })
  let sequence = 0
  try {
    const previous = await readFile(join(config.directory, 'requests.jsonl'), 'utf8')
    for (const line of previous.split('\n').filter(Boolean))
      sequence = Math.max(sequence, JSON.parse(line).sequence ?? 0)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const adapter = new BrowserTestAdapter(config.directory, integer(config.contextWindow, 1, 'contextWindow'), integer(config.defaultMaxTokens ?? 65536, 1, 'defaultMaxTokens'), sequence)
  // Registration is scoped/disposed by official Cordis; no durable state changes.
  ctx.llm.registerAdapter(['browser-test'], adapter)
  await adapter.log({
    event: 'ready',
    provider: 'browser-test',
    model: 'fixed',
    node: process.version,
  })
}
