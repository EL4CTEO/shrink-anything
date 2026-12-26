import path from 'node:path/posix'
import { parse, type ParseError } from 'jsonc-parser'
import type { Project } from '../model.js'
import { isCode, withoutBom } from '../semantic/compiler.js'
import { resolutionHints } from '../semantic/resolution.js'
import type { SurfaceModule } from './graph.js'

const conventional =
  /(?:^|\/)(?:bin|scripts?|pages|routes|api|examples?|migrations|workers?|plugins?|\.storybook)\/|(?:^|\/)(?:index|main|entry|server|app|cli|mod|middleware|worker|setup|bootstrap|page|layout|route|instrumentation|\+\w+)\.|\.(?:config|stories|setup|worker)\./i
const extension = /(?:\.d)?\.(?:[cm]?[jt]s|[jt]sx)$/i
const stem = (value: string) => path.normalize(value).replace(extension, '').toLowerCase().replace(/\/$/, '')
const entryFields = [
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
]

function strings(value: unknown): string[] {
  const pending = [value]
  const result: string[] = []
  while (pending.length) {
    const item = pending.pop()
    if (typeof item === 'string') result.push(item.replaceAll('\\', '/'))
    else if (item && typeof item === 'object') for (const child of Object.values(item)) pending.push(child)
  }
  return result
}

function add<T>(map: Map<string, T[]>, key: string, value: T) {
  const values = map.get(key)
  if (values) values.push(value)
  else map.set(key, [value])
}

export type Resolve = (from: string, request: string) => SurfaceModule | undefined
export type Gap = (file: string, reason: string) => void

/** Match only discovered sources. Ambiguous resolutions protect every
 * plausible target. A bare external dependency never becomes a consumer
 * just because a local file happens to have the same basename. */
export function resolver(project: Project, files: Map<string, SurfaceModule>, gap: Gap): Resolve {
  const hints = resolutionHints(project)
  const paths = new Map<string, SurfaceModule[]>()
  const names = new Map<string, SurfaceModule[]>()
  const workspaces = new Map<string, string[]>()
  const packageRoots = new Set<string>()
  const entries = new Set<string>()
  const bases = new Set<string>()
  const aliases: { key: string; targets: string[] }[] = []
  for (const file of files.values()) {
    add(paths, stem(file.path), file)
    add(names, path.basename(stem(file.path)), file)
    if (conventional.test(file.path)) file.open = true
  }
  for (const root of hints.publicRoots) {
    for (const file of files.values()) if (file.path.startsWith(root)) file.open = true
  }
  for (const { path: name, text, protected: protectedFile } of project.files) {
    if (protectedFile && files.has(name)) files.get(name)!.open = true
    if (text === null || !/(?:^|\/)(?:package|[jt]sconfig(?:\.[^/]+)?)\.json$/i.test(name)) continue
    const base = path.dirname(name)
    const errors: ParseError[] = []
    const config = parse(withoutBom(text), errors, { allowTrailingComma: true })
    if (errors.length || !config || typeof config !== 'object' || Array.isArray(config)) {
      project.warnings.push(`Surface could not interpret ${name}.`)
      continue
    }
    if (path.basename(name).toLowerCase() !== 'package.json') {
      const baseUrl = config.compilerOptions?.baseUrl
      if (typeof baseUrl === 'string') bases.add(path.join(base, baseUrl.replaceAll('\\', '/')))
      continue
    }
    packageRoots.add(stem(base))
    if (typeof config.name === 'string') add(workspaces, config.name, base)
    for (const [key, values] of Object.entries(config.imports ?? {})) {
      const targets = strings(values)
        .filter((value) => value.startsWith('./'))
        .map((value) => path.join(base, value))
      if (targets.length) aliases.push({ key, targets })
    }
    for (const field of entryFields) {
      for (const entry of strings(config[field])) {
        // A manifest often names emitted JS or a declaration file under dist.
        // Keep matching source basenames inside the same package as well.
        const key = stem(path.join(base, entry))
        entries.add(key)
        for (const file of paths.get(key) ?? []) file.open = true
        for (const file of names.get(path.basename(key)) ?? [])
          if (base === '.' || file.path.startsWith(base + '/')) file.open = true
        for (const file of paths.get(stem(path.join(key, 'index'))) ?? []) file.open = true
      }
    }
  }
  return (from, raw) => {
    const request = raw.replaceAll('\\', '/').replace(/(?<=.)[?#].*$/, '')
    const found = new Set<SurfaceModule>()
    let declared = false
    function match(candidate: string) {
      const key = stem(candidate)
      if (entries.has(key) || packageRoots.has(key)) declared = true
      for (const file of paths.get(key) ?? []) found.add(file)
      for (const file of paths.get(stem(path.join(key, 'index'))) ?? []) found.add(file)
      if (packageRoots.has(key))
        for (const file of paths.get(stem(path.join(key, 'src/index'))) ?? []) found.add(file)
    }
    const local = /^(?:\.{1,2}(?:\/|$)|\/)/.test(request)
    if (request.startsWith('/')) {
      // A Vite or similar app can serve its own workspace at /.
      for (let base = path.dirname(from); ; base = path.dirname(base)) {
        match(path.join(base, request.slice(1)))
        if (base === '.') break
      }
    } else if (local) match(path.join(path.dirname(from), request))
    else {
      if (!isCode(from)) match(path.join(path.dirname(from), request))
      for (const candidate of hints.resolve(request)) match(candidate)
      for (const base of bases) match(path.join(base, request))
      if (request.startsWith('#')) {
        for (const { key, targets } of aliases) {
          const [prefix, suffix] = key.split('*')
          if (
            suffix === undefined ? request !== key : !request.startsWith(prefix) || !request.endsWith(suffix)
          )
            continue
          const part = request.slice(prefix.length, request.length - (suffix?.length ?? 0))
          for (const target of targets) match(target.replace('*', () => part))
        }
      }
      const parts = request.split('/')
      const pkg = parts.splice(0, request.startsWith('@') ? 2 : 1).join('/')
      for (const base of workspaces.get(pkg) ?? []) {
        const subpath = parts.join('/') || 'index'
        match(path.join(base, subpath))
        match(path.join(base, 'src', subpath))
      }
    }
    if (found.size !== 1) {
      for (const target of found) target.open = true
      if (
        !found.size &&
        !declared &&
        isCode(from) &&
        (local || request.startsWith('#')) &&
        (!path.extname(request) || extension.test(request))
      ) {
        gap(from, `Surface could not resolve a local module in ${from}.`)
      }
      return
    }
    const [target] = found
    if (request.length !== raw.length) target.open = true
    if (target.path !== from) target.consumers.add(from)
    return target
  }
}
