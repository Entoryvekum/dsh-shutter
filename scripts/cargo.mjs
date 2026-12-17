import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cargoName = process.platform === 'win32' ? 'cargo.exe' : 'cargo'
const localCargo = join(repoRoot, '.tools', 'cargo', 'bin', cargoName)
const cargo = existsSync(localCargo) ? localCargo : 'cargo'
const env = { ...process.env }

if (cargo === localCargo) {
  env.CARGO_HOME = join(repoRoot, '.tools', 'cargo')
  env.RUSTUP_HOME = join(repoRoot, '.tools', 'rustup')
}

const result = spawnSync(cargo, process.argv.slice(2), { env, stdio: 'inherit' })
if (result.error !== undefined) throw result.error
if (result.status === null) throw new Error('Cargo terminated without an exit status')
process.exit(result.status)
