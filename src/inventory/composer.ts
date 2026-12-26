import { findNodeAtLocation, parseTree, type ParseError } from 'jsonc-parser'
import type { Project, Proposal, SourceFile } from '../model.js'
import { isRecord } from './literals.js'

function namespaces(lock: SourceFile) {
  const result = new Map<string, string[]>()
  if (!lock.text) return result
  try {
    const packages: unknown = JSON.parse(lock.text).packages
    if (!Array.isArray(packages)) return result
    for (const pkg of packages) {
      if (!isRecord(pkg) || typeof pkg.name !== 'string' || pkg.type !== 'library') continue
      // Files and classmaps may have side effects or provide non-PSR classes.
      // Plugins and virtual package providers can matter without PHP imports.
      if (pkg.provide || pkg.replace || pkg.extra || !isRecord(pkg.autoload)) continue
      const psr = pkg.autoload['psr-4']
      if (Object.keys(pkg.autoload).length !== 1 || !isRecord(psr)) continue
      const prefixes = Object.keys(psr)
      if (prefixes.length && prefixes.every((prefix) => /^[a-z_]\w*(?:\\\w+)*\\$/i.test(prefix))) {
        result.set(pkg.name, prefixes)
      }
    }
  } catch {
    /* No trustworthy mapping. */
  }
  return result
}

export function analyzeComposer(project: Project): Proposal[] {
  const locks = new Map(
    project.files
      .filter((file) => /(?:^|\/)composer\.lock$/.test(file.path))
      .map((file) => [file.path, file]),
  )
  if (!locks.size) return []
  const roots = new Set<string>()
  let sources = 0
  for (const file of project.files) {
    if (!file.text) continue
    if (/^\.(?:php\d?|inc|phtml)$/.test(file.ext)) sources++
    else if (!/^\.(?:twig|xml|json|ya?ml|neon|md|rst)$/.test(file.ext)) continue
    // Keep on a mention of even the first namespace component. This covers
    // grouped imports, quoted FQCNs, aliasing and config-based service wiring.
    for (const token of file.text.matchAll(/\b([a-z_]\w*)(?=\\)|\buse\s+([a-z_]\w*)/gi))
      roots.add((token[1] ?? token[2]).toLowerCase())
  }
  if (!sources) return []
  const findings: Proposal[] = []
  for (const file of project.files) {
    if (!file.text || file.protected || !/(?:^|\/)composer\.json$/.test(file.path)) continue
    const lock = locks.get(file.path.replace(/\.json$/, '.lock'))
    if (!lock) continue
    const errors: ParseError[] = []
    let manifest
    try {
      manifest = parseTree(file.text, errors, { disallowComments: true })
    } catch {
      continue
    }
    if (!manifest || errors.length) continue
    const table = findNodeAtLocation(manifest, ['require'])
    if (table?.type !== 'object') continue
    const locked = namespaces(lock)
    let line = 1
    let cursor = 0
    for (const entry of table.children ?? []) {
      const name: string = entry.children![0].value
      const prefixes = locked.get(name)
      if (!prefixes || prefixes.some((prefix) => roots.has(prefix.split('\\')[0].toLowerCase()))) continue
      while (cursor < entry.offset) if (file.text[cursor++] === '\n') line++
      findings.push({
        kind: 'dep',
        rule: 'inventory.unused-composer',
        risk: 'review',
        path: file.path,
        line,
        name,
        title: 'Possibly unused Composer dependency ' + name,
        bytes: Buffer.byteLength(file.text.slice(entry.offset, entry.offset + entry.length)),
        evidence: [
          'No reference to the PSR-4 namespaces ' +
            prefixes.join(', ') +
            ' from ' +
            lock.path +
            ' in ' +
            sources +
            ' PHP files or scanned configuration.',
          'Check dynamic service loading and transitive consumers. Size covers the declaration only.',
        ],
      })
    }
  }
  return findings
}
