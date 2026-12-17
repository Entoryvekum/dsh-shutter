import { fixtureDirectory } from '../fixture-directory.js'
import { fileURLToPath } from 'node:url'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { targetConstructionFixture } from './target-construction-fixture.js'
const { runLoggedConstructionChild } = await import(
  new URL('./fixtures/construction-logged-child.mjs', import.meta.url).href
)
const root = fileURLToPath(new URL('../../', import.meta.url))

/** Explicit installation-only tools; ordinary tests require no machine-local paths. */
function installationTool(name: string): string {
  const path = process.env[name]
  if (path === undefined || path.length === 0)
    throw new TypeError(`Explicit packed installation acceptance requires ${name}`)
  return path
}
// Installation is explicit/low frequency; the normal worker suite does not silently
// install packages. The supplied cache is an isolated writable copy, never shared.
describe.skipIf(process.env.SHUTTER_CONSTRUCTION_INSTALL_CACHE === undefined)(
  'actual packed production construction worker',
  () => {
    it.each(['', '.exe'])(
      'includes exact native filenames with suffix %j without debug sidecars',
      async (suffix) => {
        const packCli = installationTool('SHUTTER_CONSTRUCTION_PACK_CLI')
        // Filename/packlist contract only: these sentinel bytes are not executable
        // artifacts and do not prove Windows compilation, spawn or resource behavior.
        const logs = join(fixtureDirectory, 'native-package-files-' + randomUUID()),
          fixture = join(logs, 'fixture')
        const directory = 'native/context-meter/target/release',
          names = ['shutter-context-meter', 'shutter-search']
        await mkdir(join(fixture, directory), { recursive: true })
        const debugDirectory = 'native/context-meter/target/debug'
        await mkdir(join(fixture, debugDirectory), { recursive: true })
        const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
        await writeFile(
          join(fixture, 'package.json'),
          JSON.stringify({
            name: 'shutter-native-files-contract',
            version: '1.0.0',
            private: true,
            files: pkg.files,
          }),
        )
        for (const name of names) {
          await writeFile(
            join(fixture, directory, name + suffix),
            'formal filename sentinel ' + name + suffix,
          )
          await writeFile(
            join(fixture, debugDirectory, name + suffix),
            'must not ship development executable',
          )
          for (const sidecar of ['.d', '.pdb'])
            await writeFile(join(fixture, directory, name + sidecar), 'must stay outside the tar')
        }
        const version = (
          await runLoggedConstructionChild(
            process.execPath,
            [packCli, '--version'],
            fixture,
            join(logs, 'version'),
          )
        ).trim()
        expect(version).toMatch(/^11\./)
        const packed = JSON.parse(
          await runLoggedConstructionChild(
            process.execPath,
            [
              packCli,
              'pack',
              '--ignore-scripts',
              '--offline',
              '--json',
              '--pack-destination',
              logs,
            ],
            fixture,
            join(logs, 'pack'),
          ),
        )
        const files = packed[0].files.map((file: { path: string }) => file.path)
        await writeFile(
          join(logs, 'scope.json'),
          JSON.stringify(
            {
              node: process.version,
              npm: version,
              hostPlatform: process.platform,
              suffix,
              scope: 'npm filenames only; no executable/platform validation',
              packed,
            },
            null,
            2,
          ),
        )
        for (const name of names) {
          expect(files).toContain(directory + '/' + name + suffix)
          expect(files).not.toContain(debugDirectory + '/' + name + suffix)
          for (const sidecar of ['.d', '.pdb'])
            expect(files).not.toContain(directory + '/' + name + sidecar)
        }
      },
    )
    it('constructs and reopens from the actual installed artifact on both supported Node majors', async () => {
      const f = await targetConstructionFixture(),
        logs = join(fixtureDirectory, 'construction-install-' + randomUUID())
      await mkdir(logs, { recursive: true })
      const material = join(logs, 'material.json')
      await writeFile(material, JSON.stringify(f.material(undefined, 'child')))
      let failed = false,
        primary: unknown
      try {
        await runLoggedConstructionChild(
          process.execPath,
          [
            fileURLToPath(new URL('./fixtures/target-construction-install.mjs', import.meta.url)),
            JSON.stringify({
              root,
              material,
              logs,
              cache: process.env.SHUTTER_CONSTRUCTION_INSTALL_CACHE,
              artifact: process.env.SHUTTER_CONSTRUCTION_INSTALL_ARTIFACT,
              node22: installationTool('SHUTTER_CONSTRUCTION_NODE22'),
              npmCli: installationTool('SHUTTER_CONSTRUCTION_NPM_CLI'),
              packCli: installationTool('SHUTTER_CONSTRUCTION_PACK_CLI'),
            }),
          ],
          root,
          join(logs, 'runner'),
        )
        const result = JSON.parse(await readFile(join(logs, 'result.json'), 'utf8'))
        expect(result.results.map((value: { node: string }) => value.node.slice(0, 3))).toEqual([
          'v26',
          'v22',
        ])
        expect(
          result.results.every(
            (value: { installedBase: string; release: string; reopened: boolean }) =>
              value.installedBase
                .replaceAll('\\', '/')
                .includes('/node_modules/dsh-shutter/dist/storage') &&
              value.release === 'released' &&
              value.reopened,
          ),
        ).toBe(true)
        expect(result.files).toContain('dist/storage/target-construction.js')
        expect(result.files).toContain('dist/storage/worker.js')
        const packed = await readFile(result.artifactPath)
        expect(createHash('sha256').update(packed).digest('hex')).toBe(result.sha256)
        expect('sha512-' + createHash('sha512').update(packed).digest('base64')).toBe(
          result.integrity,
        )
      } catch (cause) {
        failed = true
        primary = cause
      } finally {
        try {
          await f.close()
        } catch (cause) {
          if (failed) console.error('Secondary packed source cleanup diagnostic', cause)
          else {
            failed = true
            primary = cause
          }
        }
      }
      if (failed) throw primary
    }, 180000)
  },
)
