import { parseEntryYaml, stringifyEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { readFile, mkdir, mkdtemp, symlink, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'
import { createInterface } from 'node:readline'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const cli = join(repo, 'node_modules/@deepseek-ai/dsh/lib/bin.js')

export async function webHome({ fixedCost = 0, tokenCorrection = 1, priced = true, contextWindow = 1_048_576, pressureTokens } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'shutter-web-'))
  const profile = join(root, 'profiles/web')
  const workspace = join(root, 'project')
  const directory = join(root, 'model')
  const patch = [
    { id: 'agent-default-model', config: { provider: 'browser-test', model: 'fixed' } },
    {
      insert: [
        {
          id: 'browser-model',
          name: new URL('./model.mjs', import.meta.url).href,
          config: { directory, contextWindow },
        },
      ],
    },
    {
      id: 'shutter',
      config: {
        rolloverPrices: {
          models: {
            [priced ? 'fixed' : 'another-model']: {
              fixedCost,
              tokenCorrection,
              tiers: [
                { tierOrdinal: 0, lowerBoundTokens: 0, hitPrice: 1, missPrice: 1, outputPrice: 2 },
              ],
            },
          },
        },
      },
    },
  ]
  try {
    await mkdir(join(profile, 'node_modules'), { recursive: true })
    await mkdir(workspace)
    await mkdir(directory)
    await symlink(repo, join(profile, 'node_modules/dsh-shutter'), 'junction')
    await writeFile(
      join(profile, 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-web',
        private: true,
        dsh: {
          profile: {
            bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-shutter'],
          },
        },
      }),
    )
    if (pressureTokens) {
      // The Web profile replaces a whole preset config. Keep the official
      // standard topology, including expression nodes and the isolated group.
      const preset = join(repo, 'node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml')
      const [{ insert: [{ id, config }] }] = parseEntryYaml(await readFile(preset, 'utf8'))
      const group = config.plugins.find((entry) => entry.id === 'compaction')
      const engine = group.config.find((entry) => entry.id === 'compaction-basic')
      engine.config = { headroomTokens: contextWindow - pressureTokens, quoteTokens: 4000, maxTokens: 4096 }
      patch.push({ id, config })
    }
    await writeFile(join(profile, 'cordis.patch.yml'), stringifyEntryYaml(patch))
    return { root, workspace, directory, dispose: () => rm(root, { recursive: true, force: true }) }
  } catch (e) {
    await rm(root, { recursive: true, force: true })
    throw e
  }
}

export function startWeb({ root, workspace }) {
  return startWebProcess(
    process.execPath,
    [cli, '--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'],
    {
      cwd: workspace,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        DSH_HOME: root,
        LANG: 'en_US.UTF-8',
        NO_COLOR: '1',
        DSH_DISABLE_TELEMETRY: '1',
      },
    },
  )
}

// Test-only subprocess boundary, also exercised with small real Node children.
export async function startWebProcess(command, args, options = {}) {
  const { startupTimeoutMs = 30000, shutdownTimeoutMs = 12000, ...spawnOptions } = options
  const child = spawn(command, args, { ...spawnOptions, stdio: ['ignore', 'pipe', 'pipe'] })
  const launch = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const failed = Promise.withResolvers()
  const output = []
  let stopping = false
  let stopped
  let failure
  let spawnError
  let exitError
  let killed = false
  function fail(error) {
    // First observed failure is retained; this is transient test ownership only.
    failure ??= error
    launch.reject(failure)
  }
  const diagnostic = (message, cause) => new Error(message + '\n' + output.join('\n'), { cause })
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input }).on('line', (line) => {
      const text = stripVTControlCharacters(line)
      const match = text.match(/^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S+)/)
      output.push(text.replace(/https?:\/\/\S+/g, '[URL]'))
      if (output.length > 50) output.shift()
      if (match) launch.resolve(match[1])
    })
  }
  child.on('error', (error) => {
    spawnError = error
    fail(new Error('DSH Web failed to spawn: ' + error.message, { cause: error }))
  })
  child.on('exit', (code, signal) => {
    if (!stopping || (signal !== null && signal !== 'SIGTERM') || (code !== null && code !== 0)) {
      exitError = new Error('DSH Web exited unexpectedly: code=' + code + ', signal=' + signal)
      fail(exitError)
    }
  })
  child.on('close', () => {
    // close follows stdio completion. Resolve the failure only after capturing
    // its final output, so exit/read event ordering cannot truncate diagnostics.
    if (failure) failed.resolve(diagnostic(failure.message, failure))
    closed.resolve()
  })
  function stop() {
    // One promise owns termination and reaping; repeat cleanup awaits that result.
    return (stopped ??= (async () => {
      stopping = true
      if (child.exitCode === null && child.signalCode === null && !spawnError) child.kill('SIGTERM')
      const timer = setTimeout(() => {
        killed = true
        child.kill('SIGKILL')
      }, shutdownTimeoutMs)
      try {
        await closed.promise
        if (killed) throw diagnostic('DSH Web did not shut down after SIGTERM')
        if (exitError) throw diagnostic(exitError.message, exitError)
      } finally {
        clearTimeout(timer)
      }
    })())
  }
  const timer = setTimeout(() => fail(new Error('DSH Web startup timed out')), startupTimeoutMs)
  try {
    const url = await launch.promise
    return {
      url,
      stop,
      output,
      failure: failed.promise,
      assertRunning() {
        if (failure) throw diagnostic(failure.message, failure)
      },
    }
  } catch (error) {
    try {
      await stop()
    } catch (cleanupError) {
      if (cleanupError.cause === error) throw cleanupError
      const startupError = diagnostic(error.message, error)
      throw new AggregateError(
        [startupError, cleanupError],
        startupError.message + '\nCleanup: ' + cleanupError.message,
      )
    }
    throw diagnostic(error.message, error)
  } finally {
    clearTimeout(timer)
  }
}
