import { dirname, extname, join } from 'node:path'
import { defaultArtifactPaths } from '../../dist/artifacts.js'

// Pure repository-local paths only. Build preparation owns their creation;
// each test still owns its processes, IO and cleanup independently.
const artifacts = defaultArtifactPaths(new URL('../../dist/index.js', import.meta.url).href)
export const nativeArtifacts = Object.freeze({
  ...artifacts,
  textReferenceExecutable: join(
    dirname(artifacts.meter.executablePath),
    'examples',
    'text_reference' + extname(artifacts.meter.executablePath),
  ),
})
