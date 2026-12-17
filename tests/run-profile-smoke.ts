import { spawn } from 'node:child_process'
import { cp, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

interface InitializeReply {
  readonly jsonrpc: '2.0'
  readonly id: 1
  readonly result: { readonly serverInfo: { readonly name: 'deepseek-harness-sdk-runtime'; readonly version: string } }
}

/** CLI diagnostics remain attached to the actual exit; an error notification,
 * timeout or failed write does not stand in for child/stdio termination. */
export class ProfileSmokeFailure extends Error {
  constructor(readonly code: number | null, readonly stdout: string, readonly stderr: string,
    readonly logs: string, readonly actualClose: boolean, readonly cause: unknown) {
    super('DSH CLI profile failed; see ' + logs, { cause })
  }
}

/** Load the actual installed DSH CLI/sdk-minimal profile. Only a successful public
 * initialize reply permits stdin EOF. This helper owns no Session or model call;
 * the normal EOF path joins actual exit, close and both output stream EOFs.
 * Temporary module links are removed only after that close, while real configuration
 * and diagnostic material stays in this checkout's data/log directory. */
export async function runProfileSmoke(
  builtPluginPath: string,
  profilePatchPath: string,
  overridePatch?: string,
  linkPlugin = true,
): Promise<{ stdout: string; stderr: string; exitCode: number; reply: InitializeReply; logs: string;
  stdoutEOF: boolean; stderrEOF: boolean; actualClose: boolean; adapter: { streamCalls: number; llm: string } }> {
  const packageDir = dirname(dirname(await realpath(builtPluginPath)))
  const logBase = join(packageDir, 'data/log/profile-smoke'); await mkdir(logBase, { recursive: true })
  const logs = await mkdtemp(join(logBase, 'run-')), home = await mkdtemp(join(tmpdir(), 'shutter-profile-smoke-'))
  let stdout = '', stderr = '', pendingLine = '', reply: InitializeReply | undefined
  let status: { code: number | null; signal: NodeJS.Signals | null } | undefined
  let exit: typeof status, stdoutEOF = false, stderrEOF = false, actualClose = false
  let failed = false, primary: unknown, result: Awaited<ReturnType<typeof runProfileSmoke>> | undefined
  const secondary: unknown[] = []
  const record = (cause: unknown) => { if (!failed) { failed = true; primary = cause } else secondary.push(cause) }
  try {
    const profileDir = join(home, 'profiles', 'shutter-smoke'), modulesDir = join(profileDir, 'node_modules')
    await mkdir(modulesDir, { recursive: true })
    if (linkPlugin) await symlink(packageDir, join(modulesDir, 'dsh-shutter'), process.platform === 'win32' ? 'junction' : 'dir')
    const graph: Record<string, string> = {}
    for (const name of ['dsh-agent', 'dsh-agent-loop', 'dsh-session', 'dsh-llm', 'dsh-session-format-v3-to-v4']) {
      const directory = dirname(await realpath(fileURLToPath(import.meta.resolve('@deepseek-ai/' + name + '/package.json'))))
      await mkdir(join(modulesDir, '@deepseek-ai'), { recursive: true })
      await symlink(directory, join(modulesDir, '@deepseek-ai', name), process.platform === 'win32' ? 'junction' : 'dir')
      graph[name] = directory
    }
    await cp(new URL('./fixtures/profile-smoke-adapter.mjs', import.meta.url), join(profileDir, 'profile-smoke-adapter.mjs'))
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-shutter-smoke', private: true,
      dependencies: { 'dsh-shutter': `file:${packageDir}` }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-sdk-minimal'] } } }))
    const patch = await readFile(profilePatchPath, 'utf8')
    await writeFile(join(profileDir, 'cordis.patch.yml'), overridePatch === undefined ? patch : `${patch}\n${overridePatch}`)
    const cli = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/lib/bin.js'))
    const request = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { cwd: home, provider: 'shutter-profile-smoke', model: 'fixed' } }
    await writeFile(join(logs, 'runtime.json'), JSON.stringify({ node: process.version, execPath: process.execPath,
      cli, home, packageDir, graph, request, linkPlugin, profilePatchPath }, null, 2))
    const child = spawn(process.execPath, [cli, '--profile', 'shutter-smoke'], {
      cwd: home, env: { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' }, stdio: ['pipe', 'pipe', 'pipe'],
    })
    const closed = new Promise<void>(resolve => {
      child.on('error', record)
      child.once('exit', (code, signal) => { exit = { code, signal } })
      child.once('close', (code, signal) => { actualClose = true; status = { code, signal }; resolve() })
    })
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.once('end', () => { stdoutEOF = true }); child.stderr.once('end', () => { stderrEOF = true })
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', record)
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk; pendingLine += chunk
      try {
        while (pendingLine.includes('\n')) {
          const newline = pendingLine.indexOf('\n'), line = pendingLine.slice(0, newline); pendingLine = pendingLine.slice(newline + 1)
          const frame: unknown = JSON.parse(line)
          if (reply !== undefined || frame === null || typeof frame !== 'object' || !('jsonrpc' in frame) || frame.jsonrpc !== '2.0'
            || !('id' in frame) || frame.id !== 1 || !('result' in frame) || frame.result === null || typeof frame.result !== 'object'
            || !('serverInfo' in frame.result) || frame.result.serverInfo === null || typeof frame.result.serverInfo !== 'object'
            || !('name' in frame.result.serverInfo) || frame.result.serverInfo.name !== 'deepseek-harness-sdk-runtime'
            || !('version' in frame.result.serverInfo) || typeof frame.result.serverInfo.version !== 'string') throw new Error('Unexpected SDK initialize response: ' + line)
          reply = frame as InitializeReply
          child.stdin.end() // The real SDK handshake fulfilled; EOF belongs to the app's actual shutdown.
        }
      } catch (cause: unknown) { record(cause); child.stdin.end() }
    })
    const watchdog = setTimeout(() => {
      record(new Error('DSH CLI did not finish its initialize/EOF lifecycle within 30 seconds'))
      child.kill('SIGKILL') // Failure-only termination; never the successful readiness/exit proof.
    }, 30_000)
    child.stdin.write(JSON.stringify(request) + '\n', cause => { if (cause !== null && cause !== undefined) record(cause) })
    await closed; clearTimeout(watchdog)
    await writeFile(join(logs, 'process.json'), JSON.stringify({ status, exit, actualClose, stdoutEOF, stderrEOF,
      reply: reply ?? null, pendingLine, primary: failed ? String(primary) : null, secondary: secondary.map(String) }, null, 2))
    if (status?.code !== 0 || exit?.code !== 0 || !stdoutEOF || !stderrEOF || reply === undefined || pendingLine !== '') {
      if (!failed) record(new Error('The CLI did not complete a successful initialize, EOF and real process exit'))
    }
    if (!failed) {
      const adapter: { streamCalls: number; llm: string } = JSON.parse(await readFile(join(home, 'profile-smoke-adapter.json'), 'utf8'))
      result = { stdout, stderr, exitCode: 0, reply: reply!, logs, stdoutEOF, stderrEOF, actualClose, adapter }
    }
  } catch (cause: unknown) { record(cause)
  } finally {
    let retained = false
    try {
      await writeFile(join(logs, 'stdout.log'), stdout); await writeFile(join(logs, 'stderr.log'), stderr)
      await cp(home, join(logs, 'home'), { recursive: true, filter: source => basename(source) !== 'node_modules' })
      retained = true
    } catch (cause: unknown) { record(cause) }
    if (retained) { try { await rm(home, { recursive: true, force: true }) } catch (cause: unknown) { record(cause) } }
  }
  if (failed) throw new ProfileSmokeFailure(status?.code ?? null, stdout, stderr, logs, actualClose,
    secondary.length === 0 ? primary : new AggregateError([primary, ...secondary], 'CLI work and cleanup diagnostics'))
  return result!
}
