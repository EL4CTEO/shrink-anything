import { posix } from 'node:path'
import { decodeEscapes, isRecord } from '../inventory/literals.js'
import type { Project } from '../model.js'
import { ensure, read, type Row } from './json.js'
import { nameOf, type Lock } from './lock.js'

const code = /^\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx)$/
const scripts = /^\.(?:sh|bash|zsh|ps1|cmd|bat|html?)$/
const indirect =
  /\b(?:createRequire|_load|_resolveFilename|registerHooks)\b|\b(?:eval|Function)\s*\(|\b(?:require|import(?:\s*\.\s*meta)?|module)\s*(?:\?\.|\[)|\b(?:require|import)\s*\/[*/]|\brequire\s*\.\s*(?:bind|call|apply|context)/
const alias =
  /(?:=|:)\s*(?:[\w$]+\s*\.\s*)?require\b(?!\s*(?:[.(]|===?))|\brequire\s*[,;)}:]|\b(?:require|import\s*\.\s*meta)\s*\.\s*resolve\b(?!\s*\()|\bresolve\b[^{};]{0,256}}\s*=\s*import\s*\.\s*meta\b/
const preload = /(?:^|[=\s'"])(?:--(?:require|loader|experimental-loader|import)|-r)(?:\s+|=)["']?[$%\x60]/
const escapedSpecifier = /\b(?:import|from)\s*['"][^'"\r\n]*\\/
const loader = /\b(?:require(?:\s*\.\s*resolve)?|import(?:\s*\.\s*meta\s*\.\s*resolve)?)\s*\(\s*/g
const literal = /(?:"[^"\r\n\\]*"|'[^'\r\n\\]*'|\x60[^\x60$\\]*\x60)\s*[,)]/y

function dynamic(text: string) {
  if (indirect.test(text) || alias.test(text) || preload.test(text) || escapedSpecifier.test(text))
    return true
  for (const call of text.matchAll(loader)) {
    literal.lastIndex = call.index + call[0].length
    if (!literal.test(text)) return true
  }
  return false
}

/** Inventory has already checked each declaration's own package. Unlike a
 * declaration, a physical install may supply a sibling or an undeclared,
 * hoisted transitive import. Look across the entire project, including tests. */
export function usage(project: Project, lock: Lock) {
  const sources = new Set<string>()
  const references = new Map<string, string>()
  const names = new Set<string>()
  const peers = new Set<string>()
  const declared = new Set<string>()
  let ambientTypes = false
  for (const [path, { data }] of lock.packages) {
    if (!lock.owners.has(path)) names.add(nameOf(path).toLowerCase())
    else
      for (const edge of lock.packages.get(path)!.edges) {
        declared.add(edge.target)
        if (edge.name === 'typescript') ambientTypes = true
      }
    for (const table of [data.peerDependencies, data.peerDependenciesMeta])
      if (isRecord(table)) for (const name of Object.keys(table)) peers.add(name.toLowerCase())
  }
  for (const file of project.files) {
    if (file === lock.doc.file) continue
    if (/\.[cm]?tsx?$|(?:^|\/)[jt]sconfig[^/]*\.json$/i.test(file.path)) ambientTypes = true
    const source = code.test(file.ext)
    const manifest = posix.basename(file.path) === 'package.json'
    if (file.text === null) {
      ensure(
        !(
          source ||
          manifest ||
          scripts.test(file.ext) ||
          /^\.(?:s?css|less|jsonc?|ya?ml|toml)$/.test(file.ext)
        ),
        'Unreadable source or configuration at ' + file.path + '.',
      )
      continue
    }
    let text = file.text
    if (manifest) {
      const owner = lock.owners.get(posix.dirname(file.path) === '.' ? '' : posix.dirname(file.path))
      const data = (owner ?? read(file)).data
      const { dependencies, devDependencies, ...metadata } = data
      if (data.scripts !== undefined) {
        ensure(isRecord(data.scripts), 'Invalid npm scripts in ' + file.path + '.')
        for (const script of Object.values(data.scripts)) {
          ensure(
            typeof script === 'string' && !dynamic(decodeEscapes(script)),
            'Computed module loading in ' + file.path + '.',
          )
        }
      }
      // Only declarations represented by the root lock have graph edges.
      // Keep other manifests' declarations as evidence of possible hoisting.
      text = JSON.stringify(owner ? metadata : data)
    }
    if (source && text.trim()) {
      sources.add('')
      let dir = posix.dirname(file.path)
      while (dir !== posix.dirname(dir)) {
        if (lock.owners.has(dir)) sources.add(dir)
        dir = posix.dirname(dir)
      }
    }
    const decoded = decodeEscapes(text.replace(/\\\r?\n/g, ''))
    if (
      /@ts-check|\bcheckJs\b|<reference\s+types\b/.test(decoded) ||
      (manifest && /\b(?:tsc|typescript)\b/.test(decoded))
    )
      ambientTypes = true
    if (source || scripts.test(file.ext))
      ensure(!dynamic(decoded), 'Computed module loading in ' + file.path + '.')
    const prose = /^\.(?:md|markdown|txt|rst)$/.test(file.ext)
    for (const token of decoded.matchAll(/(?:@[\w.-]+\/)?[\w.-]+/g)) {
      // Node can resolve differently cased imports on Windows and macOS.
      // In plain documentation fold only paths and literal strings. A bare
      // acronym in prose (e.g. CSS) rarely means the lowercase npm package.
      const raw = token[0].replace(/\.$/, '')
      const name = raw.toLowerCase()
      if (!names.has(name)) continue
      if (prose && raw !== name && !/['"\x60/\\]/.test(decoded[token.index - 1] ?? '')) continue
      references.set(name, file.path)
    }
  }
  return { sources, references, peers, declared, ambientTypes }
}

export type Usage = ReturnType<typeof usage>

// These can be selected by a setting such as "dialect": "postgres", or
// discovered at runtime without the module's actual name in application code.
const conventions =
  /^(?:pg|pg-native|mysql2?|mariadb|tedious|oracledb|better-sqlite3|sqlite3|mongodb|redis|ioredis|bufferutil|utf-8-validate|canvas|sharp|fsevents|sass-embedded|lightningcss|source-map-support|tsconfig-paths|electron|pnpapi|graphql|@types\/.*|@swc\/.*|@tailwindcss\/.*|react-native-.+|expo-.+)$/
const injected = new Set([
  'react',
  'react-dom',
  'react-native',
  'vue',
  'svelte',
  'preact',
  'solid-js',
  'tslib',
  'core-js',
  'reflect-metadata',
  'regenerator-runtime',
  '@babel/runtime',
])

export function protect(path: string, data: Row, usage: Usage): string | undefined {
  const name = nameOf(path).toLowerCase()
  const ref = usage.references.get(name)
  if (ref) return name + ' appears in ' + ref + ', possibly through a hoisted dependency.'
  // All retained consumers have concrete lock edges (including optional
  // peers). For direct declarations also keep the broader name-based guard.
  const direct = usage.declared.has(path)
  if (direct && (usage.peers.has(name) || data.peer)) return name + ' is a peer or optional peer.'
  if (
    injected.has(name) ||
    (conventions.test(name) && (direct || !name.startsWith('@types/') || usage.ambientTypes))
  )
    return name + ' can be loaded by convention.'
  if (data.bin || data.hasInstallScript) return name + ' provides a command or install hook.'
  if (typeof data.version !== 'string' || !/^\d+(?:\.\d+){0,2}(?:[-+][\w.+-]+)?$/.test(data.version))
    return name + ' has an unsupported package version.'
  if (
    data.link ||
    data.inBundle ||
    data.bundled ||
    data.bundleDependencies ||
    data.bundledDependencies ||
    data.optional ||
    data.devOptional ||
    data.os ||
    data.cpu ||
    data.libc
  )
    return name + ' has linked, bundled, peer or platform-specific install semantics.'
  if (
    (data.name && data.name !== name) ||
    (data.resolved !== undefined &&
      (typeof data.resolved !== 'string' || !/^https?:\/\//.test(data.resolved)))
  )
    return name + ' is an alias or non-registry package.'
}
