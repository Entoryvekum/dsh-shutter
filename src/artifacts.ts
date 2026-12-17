import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ContextMeterOptions } from './measurement/types.js'
import type { SearchIndexOptions } from './retrieval/search-index.js'

export interface ShutterArtifactPaths {
  readonly meter: ContextMeterOptions
  readonly search: SearchIndexOptions
}

/** Resolve native assets beside the installed package; explicit config can override each path. */
export function defaultArtifactPaths(moduleUrl: string = import.meta.url): ShutterArtifactPaths {
  const packageRoot = resolve(dirname(fileURLToPath(moduleUrl)), '..')
  const nativeRoot = join(packageRoot, 'native', 'context-meter')
  const suffix = process.platform === 'win32' ? '.exe' : ''
  return Object.freeze({
    meter: Object.freeze({
      executablePath: join(nativeRoot, 'target', 'release', 'shutter-context-meter' + suffix),
      tokenizerPath: join(nativeRoot, 'data', 'deepseek-v41-tokenizer.json'),
    }),
    search: Object.freeze({
      executablePath: join(nativeRoot, 'target', 'release', 'shutter-search' + suffix),
    }),
  })
}
