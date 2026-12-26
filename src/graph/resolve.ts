import path from 'node:path/posix'
import { parse, type ParseError } from 'jsonc-parser'
import type { Project } from '../model.js'
import { isCode, withoutBom } from '../semantic/compiler.js'
import { compilerConfigs, resolutionHints } from '../semantic/resolution.js'
import { Module, Scope } from './model.js'

const pkg = /(?:^|\/)package\.json$/i
const extension = /(?:\.d)?\.(?:[cm]?[jt]s|[jt]sx)$/i
const platform = /\.(?:web|native|android|ios|windows|macos|browser|node)$/i
// Conventional package-local aliases may be supplied by a framework plugin,
// absent from the source tsconfig. Include possible roots and directory
// indexes without treating these guesses as exact named imports.
const frameworkAliases = new Map([
  ['$lib', ['src/lib']],
  ['#shared', ['shared', 'src/shared']],
  ['@', ['src', 'app', 'src/app', '.']],
  ['~', ['src', 'app', 'src/app', '.']],
  ['@@', ['.']],
  ['~~', ['.']],
])
const stem = (name: string) => path.normalize(name).replace(/\/$/, '').replace(extension, '').toLowerCase()
const metadata = [
  'main',
  'module',
  'source',
  'types',
  'typings',
  'exports',
  'typesVersions',
  'browser',
  'bin',
  'react-native',
  'jsnext:main',
  'unpkg',
  'jsdelivr',
  'sideEffects',
]

function strings(value: unknown): string[] {
  const values = [value]
  const found: string[] = []
  while (values.length) {
    const item = values.pop()
    if (typeof item === 'string') found.push(item.replaceAll('\\', '/'))
    else if (item && typeof item === 'object') for (const child of Object.values(item)) values.push(child)
  }
  return found
}

function add<T>(map: Map<string, T[]>, key: string, value: T) {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

function* ancestors(name: string) {
  for (let base = path.dirname(name); ; base = path.dirname(base)) {
    yield base
    if (base === '.' || base === path.dirname(base)) break
  }
}

export type Resolver = ReturnType<typeof createResolver>

/** All matching paths are possible consumers. Never execute configuration,
 * consult node_modules or probe the host filesystem. */
export function createResolver(project: Project) {
  const files = new Map<string, Module>()
  const scopes = new Map<string, Scope>([['.', new Scope('.')]])
  const names = new Map<string, Module[]>()
  const indexNames = new Map<string, Module[]>()
  const paths = new Map<string, Module[]>()
  const workspaces = new Map<string, Scope[]>()
  const configs = new Set<string>()
  const bases = new Set<string>()
  const roots: string[][] = []
  const aliases: { key: string; targets: string[] }[] = []
  const suffixes = new Set<string>()
  const hints = resolutionHints(project)
  const compilerPaths = compilerConfigs(project)
  for (const file of project.files) {
    if (pkg.test(file.path)) {
      const base = path.dirname(file.path)
      scopes.set(base, new Scope(base))
    }
    if (!isCode(file.path)) configs.add(stem(file.path))
  }

  function scopeOf(name: string) {
    for (const dir of ancestors(name)) {
      const scope = scopes.get(dir)
      if (scope) return scope
    }
    return scopes.get('.')!
  }
  for (const file of project.files) {
    if (!isCode(file.path)) continue
    const node = new Module(file, scopeOf(file.path))
    files.set(file.path, node)
    const key = stem(file.path)
    for (const name of new Set([key, key.replace(platform, '')])) {
      add(paths, name, node)
      add(names, path.basename(name), node)
      if (path.basename(name) === 'index') add(indexNames, path.basename(path.dirname(name)), node)
    }
  }

  function match(name: string, targets: Set<Module>) {
    const key = stem(name)
    for (const file of paths.get(key) ?? []) targets.add(file)
    for (const file of paths.get(stem(path.join(key, 'index'))) ?? []) targets.add(file)
    for (const file of scopes.get(path.normalize(name))?.main ?? []) targets.add(file)
  }
  function entry(base: string, request: string, reason: string, main?: Set<Module>) {
    const targets = new Set<Module>()
    const target = path.join(base, request)
    match(target, targets)
    // An output such as dist/foo.js may correspond to src/foo.ts.
    if (!targets.size || /\.d\.[cm]?ts$/i.test(request)) {
      for (const file of names.get(path.basename(stem(target))) ?? []) {
        if (base === '.' || file.path.startsWith(base + '/')) targets.add(file)
      }
    }
    for (const file of targets) {
      file.keep(reason, !file.file.protected)
      main?.add(file)
    }
    return targets.size > 0
  }

  for (const { path: name, text } of project.files) {
    const scope = scopeOf(name)
    if (/(?:^|\/)nuxt\.config\./i.test(name)) scope.nuxt = true
    if (!pkg.test(name) && !compilerPaths.has(name)) continue
    const base = path.dirname(name)
    const errors: ParseError[] = []
    const data = parse(withoutBom(text ?? ''), errors, { allowTrailingComma: true })
    if (errors.length || !data || typeof data !== 'object' || Array.isArray(data)) {
      scope.block('invalid configuration', name)
      continue
    }
    if (!pkg.test(name)) {
      // Another module's inferred public type can require a locally used
      // export by name (TS4023) even without a direct import of that name.
      const pending = new Set([name])
      for (const file of pending) {
        const { options, parents } = compilerPaths.get(file)!
        if (options?.declaration || options?.composite || options?.emitDeclarationOnly)
          scope.declarations = true
        for (const parent of parents) pending.add(parent)
      }
      const compiler = data.compilerOptions
      if (typeof compiler?.baseUrl === 'string')
        bases.add(path.join(base, compiler.baseUrl.replaceAll('\\', '/')))
      if (Array.isArray(compiler?.rootDirs))
        roots.push(strings(compiler.rootDirs).map((dir) => path.join(base, dir)))
      for (const suffix of strings(compiler?.moduleSuffixes)) if (suffix) suffixes.add(suffix.toLowerCase())
      for (const target of strings(data.files)) entry(base, target, 'Compiler entry')
      continue
    }
    if (typeof data.name === 'string') add(workspaces, data.name, scope)
    for (const [script, command] of Object.entries(data.scripts ?? {})) {
      if (!/^(?:start|serve|dev|preview)(?::|$)/.test(script) || typeof command !== 'string') continue
      for (const match of command.matchAll(
        /(?:^|[\s;&|])(?:node|bun|deno|tsx|ts-node|babel-node)(?:\s+(?:--[\w-]+(?:=[^\s]+)?|watch|run))*\s+["']?([\w@./#-]+)/g,
      ))
        if (!match[1].startsWith('-')) entry(base, match[1], 'Package startup script')
    }
    if (data.dependencies?.nuxt || data.devDependencies?.nuxt) scope.nuxt = true
    if (data.dependencies?.['expo-router'] || data.devDependencies?.['expo-router']) scope.appRoutes = true
    for (const [key, value] of Object.entries(data.imports ?? {})) {
      aliases.push({
        key,
        targets: strings(value)
          .filter((s) => s.startsWith('./'))
          .map((s) => path.join(base, s)),
      })
    }
    const published =
      data.private !== true &&
      (typeof data.name === 'string' ||
        data.private === false ||
        metadata.some((field) => field !== 'sideEffects' && data[field] != null))
    let closed = strings(data.exports).length > 0
    if (
      published ||
      data.types ||
      data.typings ||
      strings(data.scripts).some((script) => /--(?:declaration|emitDeclarationOnly|dts)\b/.test(script))
    )
      scope.declarations = true
    let wildcard = false
    // Keep every conditional provider and expose its actual source path to
    // workspace consumers, including renamed package subpaths.
    for (const map of [data.exports, data.publishConfig?.exports]) {
      const named = map && typeof map === 'object' && Object.keys(map).some((key) => key.startsWith('.'))
      for (const [key, value] of Object.entries(named ? map : { '.': map })) {
        const sub = key.slice(2)
        const targets = key === '.' ? scope.main : (scope.subpaths.get(sub) ?? new Set<Module>())
        if (key !== '.') scope.subpaths.set(sub, targets)
        for (const request of strings(value)) {
          if (request.includes('*')) wildcard = true
          else if (
            !entry(base, request, 'Package entry', targets) &&
            (!path.extname(request) || extension.test(request))
          )
            closed = false
        }
      }
    }
    for (const field of metadata) {
      if (field === 'exports') continue
      for (const request of strings([data[field], data.publishConfig?.[field]])) {
        if (request.includes('*')) {
          if (field !== 'sideEffects' || /(?:[cm]?[jt]sx?|\*|\})$/i.test(request)) wildcard = true
          continue
        }
        entry(
          base,
          request,
          'Package entry',
          /^(?:main|module|source|types|typings|react-native)$/.test(field) ? scope.main : undefined,
        )
      }
    }
    if ((published && !closed) || wildcard || hints.publicRoots.has(base === '.' ? '' : base + '/'))
      for (const file of scope.files) file.keep('Open package API')
  }

  function resolve(from: string, raw: string) {
    const request = raw.replaceAll('\\', '/').replace(/(?<=.)[?#].*$/, '')
    const targets = new Set<Module>()
    const dir = path.dirname(from)
    const local = /^(?:\.{1,2}(?:\/|$)|\/)/.test(request)
    let known = false
    const tryPath = (target: string) => {
      if (configs.has(stem(target)) || scopes.has(target)) known = true
      match(target, targets)
      for (const suffix of suffixes) match(stem(target) + suffix, targets)
    }
    if (request.startsWith('/')) {
      for (const base of ancestors(from)) tryPath(path.join(base, request.slice(1)))
    } else if (local) {
      const target = path.join(dir, request)
      tryPath(target)
      for (const directories of roots) {
        for (const base of directories) {
          const relative = path.relative(base, target)
          if (relative.startsWith('..')) continue
          for (const other of directories) tryPath(path.join(other, relative))
        }
      }
    } else {
      if (!isCode(from)) tryPath(path.join(dir, request))
      for (const target of hints.resolve(request)) tryPath(target)
      for (const base of bases) tryPath(path.join(base, request))
      if (request.startsWith('#')) {
        for (const { key, targets: mapped } of aliases) {
          const [prefix, suffix] = key.split('*')
          if (
            suffix === undefined ? request !== key : !request.startsWith(prefix) || !request.endsWith(suffix)
          )
            continue
          const part = request.slice(prefix.length, request.length - (suffix?.length ?? 0))
          for (const target of mapped) tryPath(target.replace('*', () => part))
        }
      }
      const parts = request.split('/')
      const dependency = parts.splice(0, request.startsWith('@') ? 2 : 1).join('/')
      for (const scope of workspaces.get(dependency) ?? []) {
        known = true
        const sub = parts.join('/') || 'index'
        tryPath(path.join(scope.base, sub))
        tryPath(path.join(scope.base, 'src', sub))
        const mapped = parts.length ? scope.subpaths.get(sub) : scope.main
        for (const file of mapped ?? []) targets.add(file)
      }
    }
    const inferred = targets.size === 0 && !known
    if (inferred && request && !request.includes(':')) {
      const name = path.basename(stem(request))
      const scope = scopeOf(from)
      for (const file of names.get(name) ?? []) if (file.scope === scope) targets.add(file)
      for (const file of indexNames.get(name) ?? []) if (file.scope === scope) targets.add(file)
    }
    const slash = request.indexOf('/')
    const alias = slash < 0 ? request : request.slice(0, slash)
    const candidates = frameworkAliases.get(alias)
    if (candidates) {
      const base = scopeOf(from).base
      for (const candidate of candidates) tryPath(path.join(base, candidate, request.slice(alias.length + 1)))
    }
    const missing =
      !targets.size &&
      !known &&
      (local || candidates !== undefined || /^(?:#|[@~$]\/)/.test(request)) &&
      (!path.extname(request) || extension.test(request))
    return { targets, missing, opaque: inferred || targets.size !== 1 || request.length !== raw.length }
  }

  // Deployment templates can rebase a handler with CodeUri or point to a
  // compiled output. Retain all matching source names under that package.
  function handlerTargets(from: string, request: string) {
    const { targets } = resolve(from, request)
    const base = scopeOf(from).base
    const name = path.basename(stem(request))
    for (const index of [names, indexNames])
      for (const file of index.get(name) ?? [])
        if (base === '.' || file.path.startsWith(base + '/')) targets.add(file)
    return targets
  }
  return { files, scopes, scopeOf, resolve, handlerTargets }
}
