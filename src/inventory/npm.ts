import { posix } from 'node:path'
import { parseTree, type Node, type ParseError } from 'jsonc-parser'
import type { Project, Proposal, SourceFile } from '../model.js'
import { decodeEscapes } from './literals.js'
import { Peers } from './peers.js'

const lock =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|deno\.lock)$/i
const source = /^\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx)$/
const dynamic =
  /\b(?:require(?:\.resolve)?|import(?:\.meta\.resolve)?)\s*\(\s*(?![\s"'])|\b(?:require(?:\.resolve)?|import)\s*\(\s*["'][^"'()\n]*["']\s*\+|\b(?:createRequire|eval|require\.context)\s*\(/
const manifestName = /(?:^|\/)package\.json$/
const sections = ['dependencies', 'devDependencies'] as const
type Section = (typeof sections)[number]

// These packages can be selected by a compiler, JSX, runtime or framework
// conventions, even if the package name never occurs in project source.
const implicit = new Set(
  [
    'react react-dom react-native react-scripts next nuxt vue svelte astro expo gatsby electron',
    'typescript tslib ts-node vite vitest webpack rollup parcel babel babel-core core-js reflect-metadata',
    'regenerator-runtime eslint prettier jest mocha postcss tailwindcss autoprefixer sass less sharp esbuild',
    'husky lint-staged dotenv node-gyp ts-jest jsdom happy-dom tsx turbo nx concurrently nodemon',
  ].flatMap((group) => group.split(' ')),
)
const framework =
  /^@(?:types|babel|angular|next|nuxt|sveltejs|vitejs|vitest|vue|nestjs|typescript-eslint|swc|jest|storybook|react-native|expo)\//
const plugin =
  /(?:^|[-/])(?:plugin|preset|loader|eslint|oxlint|babel|config|cli|polyfill|adapter|transformer|middleware)(?:$|[-/])/

interface Package {
  file: SourceFile
  data: Record<string, unknown>
  tables: Map<Section, Node[]>
  references: string
  used: Set<string>
  prefixes: Set<string>
  sources: number
  ambiguity?: string
}

function key(node: Node): string {
  return node.children![0].value
}

function unique(nodes: Node[]) {
  return new Set(nodes.map(key)).size === nodes.length
}

function readPackage(file: SourceFile): Package | undefined {
  if (!file.text) return
  // Preserve all offsets, including a possible UTF-8 BOM. Never fix invalid
  // JSON, duplicate keys, or non-string dependency values incidentally.
  const text = file.text.replace(/^\uFEFF/, ' ')
  const errors: ParseError[] = []
  try {
    const data = JSON.parse(text) as Record<string, unknown>
    const root = parseTree(text, errors, { disallowComments: true })
    if (errors.length || root?.type !== 'object' || !unique(root.children ?? [])) return
    const tables = new Map<Section, Node[]>()
    const metadata = { ...data }
    for (const section of sections) {
      const table = root.children?.find((node) => key(node) === section)?.children?.[1]
      if (!table) continue
      const entries = table.children ?? []
      if (
        table.type !== 'object' ||
        !unique(entries) ||
        entries.some((node) => node.children?.[1].type !== 'string')
      )
        return
      tables.set(section, entries)
      delete metadata[section]
    }
    return {
      file,
      data,
      tables,
      references: JSON.stringify(metadata),
      used: new Set(),
      prefixes: new Set(),
      sources: 0,
    }
  } catch {
    return
  }
}

// A manifest's executable name need not match its registry key. Only read bin
// and peer metadata, never treat a lockfile entry itself as usage.
function commandNames(project: Project, names: Set<string>, peers: Peers) {
  const commands = new Map<string, Set<string>>()
  function add(alias: string, name: string) {
    const packages = commands.get(alias) ?? new Set<string>()
    packages.add(name)
    commands.set(alias, packages)
  }
  for (const name of names) {
    const base = posix.basename(name)
    add(base, name)
    const parts = base.split('-')
    if (parts.length >= 3) add(parts.map((part) => part[0]).join(''), name)
    if (name === 'npm-run-all' || name === 'npm-run-all2') {
      for (const alias of ['run-s', 'run-p', 'npm-run-all']) add(alias, name)
    }
    if (name === '@stryker-mutator/core') add('stryker', name)
  }
  for (const file of project.files) {
    if (!file.text) continue
    if (/(?:^|\/)(?:pnpm-lock\.yaml|yarn\.lock)$/.test(file.path)) peers.readBlocks(file.text)
    if (!/(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/.test(file.path)) continue
    try {
      const { packages } = JSON.parse(file.text)
      for (const [path, metadata] of Object.entries(packages ?? {})) {
        const name = path.split('node_modules/').at(-1)!
        if (!names.has(name) || !metadata || typeof metadata !== 'object') continue
        if ('peerDependencies' in metadata) peers.metadata(name, metadata.peerDependencies)
        if ('bin' in metadata && typeof metadata.bin === 'object' && metadata.bin) {
          for (const executable of Object.keys(metadata.bin)) add(executable, name)
        }
      }
    } catch {
      /* An unreadable lock still prevents automatic edits. */
    }
  }
  return commands
}

function markUsage(project: Project, packages: Map<string, Package>, names: Set<string>) {
  const peers = new Peers()
  const commands = commandNames(project, names, peers)
  const scriptNames = new Set<string>()
  for (const pkg of packages.values()) {
    peers.metadata(pkg.data.name, pkg.data.peerDependencies)
    if (!pkg.data.scripts) continue
    for (const token of JSON.stringify(pkg.data.scripts).matchAll(/(?:@[\w.-]+\/)?[\w.-]+/g)) {
      if (names.has(token[0])) scriptNames.add(token[0])
      for (const name of commands.get(token[0]) ?? []) scriptNames.add(name)
    }
  }
  for (const pkg of packages.values()) {
    for (const entries of pkg.tables.values())
      for (const node of entries) {
        const name = key(node)
        if (scriptNames.has(name)) pkg.used.add(name)
        for (const peer of peers.get(name)) pkg.used.add(peer)
        // Tool ecosystems such as @size-limit discover their plugins by scope.
        if (name.startsWith('@')) {
          const owner = name.slice(1, name.indexOf('/'))
          if (
            scriptNames.has(owner) &&
            sections.some((section) => Object.hasOwn(pkg.data[section] ?? {}, owner))
          )
            pkg.used.add(name)
        }
      }
  }
  for (const file of project.files) {
    if (lock.test(file.path)) continue
    const scopes: Package[] = []
    let dir = posix.dirname(file.path)
    while (true) {
      const scope = packages.get(dir)
      if (scope) scopes.push(scope)
      if (dir === posix.dirname(dir)) break
      dir = posix.dirname(dir)
    }
    if (!scopes.length) continue
    // Child source counts for dependencies hoisted at an ancestor. Sibling
    // packages must supply their own usage evidence, even for the same name.
    const text = manifestName.test(file.path) ? packages.get(posix.dirname(file.path))?.references : file.text
    if (text == null) {
      if (manifestName.test(file.path) || source.test(file.ext)) {
        for (const pkg of scopes) pkg.ambiguity ??= 'Unreadable source or manifest at ' + file.path + '.'
      }
      continue
    }
    if (source.test(file.ext)) {
      const computed = dynamic.test(text)
      for (const pkg of scopes) {
        pkg.sources++
        if (computed) pkg.ambiguity ??= 'Computed module loading in ' + file.path + '.'
      }
      // Tools often compute a platform or grammar suffix, as in
      // require.resolve("@vendor/engine-" + platform). Keep all matches.
      for (const match of text.matchAll(
        /\b(?:require(?:\.resolve)?|import(?:\.meta\.resolve)?)\s*\(\s*["'\x60]((?:@[\w.-]+\/)?[\w.-]+|@[\w.-]+\/)(?:\$\{|["']\s*\+)/g,
      )) {
        for (const pkg of scopes) pkg.prefixes.add(match[1])
      }
    }
    // An occurrence anywhere suffices to keep a package, including scripts,
    // side-effect imports, subpath imports, config, CSS and protected files.
    const config = /^\.?([\w-]+)(?:\.config|rc)(?:\.|$)/.exec(posix.basename(file.path))
    if (config) for (const name of commands.get(config[1]) ?? []) for (const pkg of scopes) pkg.used.add(name)
    const configData = config || (!manifestName.test(file.path) && /^\.(?:ya?ml|jsonc?|toml)$/.test(file.ext))
    const decoded = decodeEscapes(text)
    for (const token of decoded.matchAll(/(?:@[\w.-]+\/)?[\w.-]+/g)) {
      const name = token[0].endsWith('.') ? token[0].slice(0, -1) : token[0]
      if (names.has(name)) for (const pkg of scopes) pkg.used.add(name)
      // Configurations can name scoped plugins by their unqualified key.
      if (configData)
        for (const alias of commands.get(name) ?? []) {
          if (alias.startsWith('@')) for (const pkg of scopes) pkg.used.add(alias)
        }
    }
  }
}

function reviewReason(project: Project, pkg: Package, monorepo: boolean, lockfile?: SourceFile) {
  if (lockfile) return 'Use the package manager to update the declaration and ' + lockfile.path + ' together.'
  if (project.warnings.length) return 'The project scan was incomplete.'
  if (monorepo || pkg.data.workspaces)
    return 'Workspace consumers or hoisted dependencies may rely on this declaration.'
  if (pkg.ambiguity) return pkg.ambiguity
  if (pkg.data.private !== true)
    return 'A published package may supply this dependency to downstream consumers.'
  if (!pkg.sources) return 'No readable JavaScript or TypeScript consumers were found.'
  if (pkg.data.scripts && Object.keys(pkg.data.scripts).length)
    return 'A package script might invoke a binary with a different name.'
}

function eligible(node: Node, pkg: Package, locals: Set<string>) {
  const name = key(node)
  const version: string = node.children![1].value
  if (name.length > 214) return false
  if (pkg.prefixes.size)
    for (let i = 1; i <= name.length; i++) {
      if (pkg.prefixes.has(name.slice(0, i))) return false
    }
  return (
    /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) &&
    !implicit.has(name) &&
    !framework.test(name) &&
    !plugin.test(name) &&
    !pkg.used.has(name) &&
    !locals.has(name) &&
    !/[:/\\#]/.test(version) &&
    !sections.every((section) => Object.hasOwn(pkg.data[section] ?? {}, name))
  )
}

function analyzeTable(
  pkg: Package,
  section: Section,
  entries: Node[],
  locals: Set<string>,
  reason?: string,
): Proposal[] {
  const text = pkg.file.text!
  const path = pkg.file.path
  const unused = entries.map((node) => eligible(node, pkg, locals))
  const retained = unused.indexOf(false)
  const review =
    reason ?? (section === 'devDependencies' ? 'Development tools may be loaded by convention.' : undefined)
  // With a retained property as the anchor, every possible subset of edits is
  // valid JSON. When all properties are removable the commas cannot be split
  // into independent edits, so propose clearing the entire table atomically.
  const clear = retained === -1 && !review
  const findings: Proposal[] = []
  let line = 1
  let cursor = 0
  for (let i = 0; i < entries.length; i++) {
    if (!unused[i]) continue
    const node = entries[i]
    const previous = entries[i - 1]
    while (cursor < node.offset) if (text[cursor++] === '\n') line++
    let start = i < retained || !previous ? node.offset : previous.offset + previous.length
    let end = i < retained ? entries[i + 1].offset : node.offset + node.length
    if (clear) {
      const table = node.parent!
      start = table.offset + 1
      end = table.offset + table.length - 1
    }
    const name = clear ? entries.map(key).join(', ') : key(node)
    const evidence = [
      'No package-name reference in source, scripts, configuration or protected files under ' +
        (posix.dirname(path) === '.' ? 'the project root' : posix.dirname(path)) +
        '.',
      'Declared in ' + section + '. The byte estimate covers manifest text only.',
    ]
    if (review) evidence.push(review)
    findings.push({
      path,
      line,
      name,
      evidence,
      kind: 'dep',
      rule: 'inventory.unused-npm',
      title: 'Unreferenced npm ' + (clear && entries.length > 1 ? 'dependencies ' : 'dependency ') + name,
      bytes: Buffer.byteLength(text.slice(start, end)),
      risk: review ? 'review' : 'safe',
      ...(!review ? { edits: [{ path, start, end, replacement: '' }] } : {}),
    })
    if (clear) break
  }
  return findings
}

export function analyzeNpm(project: Project): Proposal[] {
  const packages = new Map<string, Package>()
  const locals = new Set<string>()
  const names = new Set<string>()
  const manifests = project.files.filter((file) => manifestName.test(file.path))
  for (const file of manifests) {
    const pkg = readPackage(file)
    if (!pkg) continue
    packages.set(posix.dirname(file.path), pkg)
    if (typeof pkg.data.name === 'string') locals.add(pkg.data.name)
    for (const entries of pkg.tables.values()) for (const node of entries) names.add(key(node))
  }
  if (!names.size) return []
  markUsage(project, packages, names)
  const lockfile = project.files.find((file) => lock.test(file.path))
  const monorepo =
    manifests.length > 1 ||
    project.files.some((file) => /(?:^|\/)(?:pnpm-workspace\.yaml|lerna\.json)$/.test(file.path))
  const findings: Proposal[] = []
  for (const pkg of packages.values()) {
    if (pkg.file.protected) continue
    const reason = reviewReason(project, pkg, monorepo, lockfile)
    for (const [section, entries] of pkg.tables)
      findings.push(...analyzeTable(pkg, section, entries, locals, reason))
  }
  return findings
}
