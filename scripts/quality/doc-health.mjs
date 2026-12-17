import path from 'node:path'

function markdownText(source) {
  const lines = source.split(/\r?\n/)
  const kept = []
  let fence
  for (const line of lines) {
    const match = line.match(/^\s{0,3}(`{3,}|~{3,})/)
    if (fence === undefined) {
      if (match !== null) fence = { marker: match[1][0], size: match[1].length }
      else kept.push(line)
    } else if (match !== null && match[1][0] === fence.marker && match[1].length >= fence.size) {
      fence = undefined
    }
  }
  return kept.join('\n').replace(/<!--[\s\S]*?-->/g, '')
}

function headingSlug(value) {
  const text = value
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, '')
    .normalize('NFKC')
    .toLowerCase()
  return text
    .replace(/[^\p{L}\p{N}\p{M}\p{Pc}\-\s]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
}

function anchorsFor(source) {
  const anchors = new Set()
  const duplicateCounts = new Map()
  for (const line of markdownText(source).split('\n')) {
    const explicit = [...line.matchAll(/<a\s+[^>]*id=["']([^"']+)["'][^>]*>/gi)]
    for (const match of explicit) anchors.add(match[1])
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/)
    if (heading === null) continue
    const base = headingSlug(heading[2])
    const count = duplicateCounts.get(base) ?? 0
    duplicateCounts.set(base, count + 1)
    anchors.add(count === 0 ? base : `${base}-${count}`)
  }
  return anchors
}

function markdownLinks(source) {
  const text = markdownText(source).replace(/(`+)[^`]*?\1/g, '')
  return [...text.matchAll(/!?\[[^\]]*\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+[^)]*)?\)/g)].map((match) => ({
    target: match[1].replace(/^<|>$/g, ''),
    index: match.index,
  }))
}

function lineAt(source, index) {
  return source.slice(0, index).split('\n').length
}

/**
 * Check current-document links against the provided Markdown and file inventory.
 * Inputs are repository-relative POSIX paths so this remains deterministic in tests.
 */
export function inspectDocumentHealth(documents, existingFiles) {
  const markdown = new Map(documents.map((document) => [document.path, document.text]))
  const diagnostics = []

  for (const document of documents.filter((value) => value.path.startsWith('docs/current/'))) {
    for (const link of markdownLinks(document.text)) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(link.target)) continue
      let decoded
      try {
        decoded = decodeURIComponent(link.target)
      } catch {
        diagnostics.push({
          file: document.path,
          line: lineAt(document.text, link.index),
          message: `invalid URL encoding in ${link.target}`,
        })
        continue
      }
      const hashIndex = decoded.indexOf('#')
      const queryIndex = decoded.indexOf('?')
      const pathEnd = [hashIndex, queryIndex]
        .filter((index) => index >= 0)
        .reduce((left, right) => Math.min(left, right), decoded.length)
      const targetPath = decoded.slice(0, pathEnd)
      const anchor = hashIndex < 0 ? undefined : decoded.slice(hashIndex + 1).split('?')[0]
      let resolved =
        targetPath === ''
          ? document.path
          : path.posix.normalize(path.posix.join(path.posix.dirname(document.path), targetPath))
      if (existingFiles.has(`${resolved}/README.md`)) resolved = `${resolved}/README.md`
      else if (existingFiles.has(`${resolved}/index.md`)) resolved = `${resolved}/index.md`

      if (!existingFiles.has(resolved)) {
        diagnostics.push({
          file: document.path,
          line: lineAt(document.text, link.index),
          message: `missing relative target ${targetPath}`,
        })
        continue
      }
      if (anchor === undefined || anchor === '') continue
      const targetMarkdown = markdown.get(resolved)
      if (targetMarkdown === undefined) {
        diagnostics.push({
          file: document.path,
          line: lineAt(document.text, link.index),
          message: `cannot validate anchor #${anchor} in non-Markdown target ${resolved}`,
        })
        continue
      }
      if (!anchorsFor(targetMarkdown).has(anchor))
        diagnostics.push({
          file: document.path,
          line: lineAt(document.text, link.index),
          message: `missing anchor #${anchor} in ${resolved}`,
        })
    }
  }

  for (const document of documents) {
    if (!document.path.startsWith('docs/') || document.path.startsWith('docs/archive/')) continue
    if (/\b20\d{2}(?:-?\d{2}){2}\b/.test(path.posix.basename(document.path)))
      diagnostics.push({
        file: document.path,
        line: 1,
        message: 'date-stamped process documents belong in docs/archive/',
      })
  }
  return diagnostics
}
