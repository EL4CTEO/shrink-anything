import { posix } from 'node:path'
import { decodeEscapes, isRecord } from '../inventory/literals.js'
import type { PackFile } from './model.js'
import { readText } from './snapshot.js'

const publicFields = new Set([
  'main',
  'module',
  'types',
  'typings',
  'exports',
  'imports',
  'bin',
  'browser',
  'typesVersions',
  'man',
  'directories',
  'sideEffects',
  'style',
  'sass',
  'less',
  'source',
  'react-native',
  'svelte',
  'unpkg',
  'jsdelivr',
  'es2015',
  'esm',
  'umd',
  'deno',
  'config',
  'publishConfig',
])
const required = new Set(['main', 'module', 'types', 'typings', 'bin', 'exports'])
const legalText =
  /(?:SPDX-License-Identifier|copyright\s*(?:©|\(c\)|\d{4})|permission is hereby granted|redistribution and use in source and binary forms|(?:mit|apache|gnu|bsd|public|software|community|isc|mozilla)\s+licen[cs]e|all rights reserved)/i
const code = /\.[cm]?[jt]sx?$/i
const script = (file: PackFile) =>
  code.test(file.path) || (file.category === 'entry points' && !posix.extname(file.path))
const textFile =
  /(?:\.(?:[cm]?[jt]sx?|jsonc?|map|mdx?|markdown|rst|adoc|s?css|less|sass|vue|svelte|astro|e?html?|xml|ya?ml|toml|sh|py|rb|rs|go|[ch](?:pp)?|java|cmd|ps1)|^bin\/[^.]+)$/i
const dynamic =
  /\b(?:import\.meta\.glob(?:Eager)?|require\.context|glob(?:Sync)?|readdir(?:Sync)?|opendir(?:Sync)?)\s*\(|\b(?:import|require(?:\.resolve)?|readFile(?:Sync)?)\s*\(\s*(?!\d+\s*\))(?:[^'"\x60\s)]|["'\x60][^"'\x60\n]{0,256}(?:\$\{|["'\x60]\s*\+))/

function strings(data: unknown, keys = false): string[] {
  const result: string[] = []
  const pending = [data]
  while (pending.length) {
    const item = pending.pop()
    if (typeof item === 'string') result.push(item)
    if (item && typeof item === 'object')
      for (const [key, child] of Object.entries(item)) {
        if (keys && key.startsWith('.')) result.push(key)
        pending.push(child)
      }
  }
  return result
}

function aliases(path: string) {
  return [
    path,
    ...['.js', '.cjs', '.mjs', '.json', '.ts', '.d.ts', '.node'].flatMap((ext) => [
      path + ext,
      path + '/index' + ext,
    ]),
  ]
}

function hasPrefix(paths: string[], prefix: string) {
  let low = 0
  let high = paths.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (paths[mid] < prefix) low = mid + 1
    else high = mid
  }
  return paths[low]?.startsWith(prefix)
}

function references(text: string) {
  return decodeEscapes(text)
    .replace(/(?:%[\da-f]{2})+/gi, (s) => {
      try {
        return decodeURIComponent(s)
      } catch {
        return s
      }
    })
    .replaceAll('\\', '/')
}

// Reduce only fully literal paths relative to this module. This lets a CLI
// read its own package.json without labelling every candidate a computed load.
function literalPaths(text: string) {
  return text
    .replace(
      /\b(?:path\.)?(?:join|resolve)\s*\(\s*(?:__dirname|import\.meta\.dirname)((?:\s*,\s*['"][\w./@-]+['"]){1,16})\s*\)(?=\s*[,);])/g,
      (_, parts: string) => "'./" + (parts.match(/[\w./@-]+/g) ?? []).join('/') + "'",
    )
    .replace(/\bnew\s+URL\s*\(\s*['"]([\w./@-]+)['"]\s*,\s*import\.meta\.url\s*\)(?=\s*[,);])/g, "'$1'")
}

/** Follow known consumer paths to a fixed point. A file rescued from an
 * exclusion can itself import a second test helper or link to a guide. */
export async function protect(
  cwd: string,
  files: PackFile[],
  manifest: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const inventory = new Map(files.map((file) => [file.path, file]))
  const paths = [...inventory.keys()].sort()
  const candidates = files.filter((file) => file.action !== 'keep')
  let remaining = candidates.length
  let excluding = candidates.filter((file) => file.action === 'exclude').length
  const pending = files.filter(
    (file) => file.action === 'keep' || file.category === 'docs' || (excluding && file.action === 'review'),
  )
  const missing = new Set<string>()
  const index = new Map<string, PackFile[]>()
  const guardedPrefixes = new Set<string>()

  function protectFile(file: PackFile, reason: string, category = 'referenced') {
    if (file.action === 'keep') {
      if (category === 'entry points' && file.category !== 'metadata' && file.category !== 'entry points') {
        file.category = category
        file.reason = reason
      }
      return
    }
    remaining--
    if (file.action === 'exclude') excluding--
    file.action = 'keep'
    file.category = category
    file.reason = reason
    pending.push(file)
  }

  for (const file of candidates) {
    const path = file.path.toLowerCase()
    const names = new Set([path, posix.basename(path)])
    // Keep extensionless aliases relative to the owning directory. Matching
    // the bare identifier "parse" would retain every test/parse.js in a parser.
    if (code.test(path)) {
      names.add(path.replace(code, ''))
      names.add(path.replace(/\.([cm]?)tsx?$/, '.$1js'))
    }
    let dir = posix.dirname(path)
    while (dir !== '.') {
      names.add(dir)
      dir = posix.dirname(dir)
    }
    for (const name of names) {
      const targets = index.get(name) ?? []
      targets.push(file)
      index.set(name, targets)
    }
  }

  function consume(source: PackFile, text: string) {
    if (!remaining || (source.action === 'review' && !excluding)) return
    const executable = script(source)
    if (executable) text = literalPaths(text)
    if (executable && dynamic.test(text)) {
      for (const file of candidates) {
        if (source.action !== 'review' || file.action === 'exclude')
          protectFile(file, 'Computed file or module loading in ' + source.path + '.')
      }
      return
    }
    const dir = posix.dirname(source.path)
    // Include links, CSS URLs, escaped module names and path.join segments.
    for (const match of text.matchAll(/['"\x60(=\s]([\w.@/-]+)(?=["'\x60)#?\s])/g)) {
      const token = match[1].replace(/\/$/, '')
      if (!/[\w@-]/.test(token)) continue
      if (!token.includes('.') && !token.includes('/')) {
        // A bare word in prose or in a JSON fixture is not a path. Check
        // quoted directory arguments such as path.join(root, 'test', name).
        if (!executable || !/['"\x60]/.test(match[0][0])) continue
        const context = text.slice(Math.max(0, match.index - 256), match.index)
        if (!/\b(?:join|resolve|readFile(?:Sync)?|require|import|URL)\s*\([^()\n]*$/.test(context)) continue
      }
      const path = posix.join(dir, token).toLowerCase()
      const targets = index.get(path) ?? (!token.startsWith('.') ? index.get(token.toLowerCase()) : undefined)
      if (!targets) continue
      for (const file of targets)
        if (file !== source && (source.action !== 'review' || file.action === 'exclude'))
          protectFile(file, 'Possible reference from ' + source.path + '.')
    }
  }

  function lifecycle(source: PackFile, scripts: Record<string, unknown>) {
    const queue = new Set([
      'preinstall',
      'install',
      'postinstall',
      'prestart',
      'start',
      'poststart',
      'prepare',
    ])
    for (const name of queue) {
      const command = scripts[name]
      if (typeof command !== 'string') continue
      consume(source, ' ' + references(command) + ' ')
      for (const match of command.matchAll(/\b(?:npm|yarn|pnpm|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)) {
        const key = match[1]
        if (Object.hasOwn(scripts, key)) for (const prefix of ['pre', '', 'post']) queue.add(prefix + key)
      }
    }
  }

  function contracts(source: PackFile, data: Record<string, unknown>) {
    const dir = posix.dirname(source.path)
    const root = source.path === 'package.json'
    for (const [key, value] of Object.entries(data)) {
      if (key === 'license' && typeof value === 'string') {
        const path = /^SEE\s+LICEN[CS]E\s+IN\s+(.+)$/i.exec(value.trim())?.[1]
        if (path)
          for (const file of index.get(posix.join(dir, path).toLowerCase()) ?? [])
            protectFile(file, 'License text specified by ' + source.path + '.', 'metadata')
      }
      if (key === 'scripts' && isRecord(value)) lifecycle(source, value)
      if (!publicFields.has(key) && key !== 'files') continue
      for (const raw of strings(value, key === 'browser' || key === 'react-native')) {
        if (raw.startsWith('!') || raw.includes('://')) continue
        const path = posix.join(dir, references(raw)).replace(/\/$/, '')
        if (key === 'files') {
          // A literal file in an allowlist is a deliberate publication choice.
          for (const file of index.get(path.toLowerCase()) ?? [])
            if (file.path === path) protectFile(file, 'Explicitly listed in ' + source.path + '.', 'metadata')
          continue
        }
        const wildcard = path.search(/[*?{[(]/)
        const reason = key + ' in ' + source.path + ' can expose this path.'
        if (wildcard >= 0) {
          if (root && required.has(key) && !hasPrefix(paths, path.slice(0, wildcard))) missing.add(key)
          // Guard the entire static directory prefix once. A manifest can
          // contain thousands of generated subpath patterns for the same tree.
          const prefix = path.slice(0, Math.max(0, path.lastIndexOf('/', wildcard))).toLowerCase()
          if (guardedPrefixes.has(prefix)) continue
          guardedPrefixes.add(prefix)
          for (const file of prefix ? (index.get(prefix) ?? []) : candidates)
            protectFile(file, reason, 'entry points')
          continue
        }
        const choices = aliases(path)
        for (const alias of choices) {
          const direct = inventory.get(alias)
          if (direct) protectFile(direct, reason, 'entry points')
          for (const file of index.get(alias.toLowerCase()) ?? []) protectFile(file, reason, 'entry points')
        }
        if (root && required.has(key) && !choices.some((name) => inventory.has(name))) missing.add(key)
      }
    }
  }

  const root = files.find((file) => file.path === 'package.json')!
  contracts(root, manifest)
  const visited = new Map<PackFile, PackFile['action']>()
  while (pending.length && remaining) {
    signal?.throwIfAborted()
    const file = pending.pop()!
    if (file === root || visited.get(file) === file.action || (!textFile.test(file.path) && !script(file)))
      continue
    visited.set(file, file.action)
    let text
    try {
      text = await readText(cwd, file.path, 8 * 1024 * 1024)
    } catch {
      for (const candidate of candidates)
        protectFile(candidate, 'Could not check references from ' + file.path + '.')
      break
    }
    if (file.category === 'docs' && legalText.test(text))
      protectFile(file, 'Contains license or attribution text.', 'metadata')
    if (file.action === 'exclude') continue
    if (posix.basename(file.path) === 'package.json') {
      try {
        const data = JSON.parse(text.replace(/^\uFEFF/, ''))
        if (isRecord(data)) contracts(file, data)
      } catch {
        const dir = posix.dirname(file.path)
        for (const candidate of index.get(dir.toLowerCase()) ?? [])
          protectFile(candidate, 'Unreadable nested manifest at ' + file.path + '.')
      }
    } else consume(file, references(text))
  }
  return [...missing].sort()
}
