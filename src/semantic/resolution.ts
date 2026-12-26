import path from 'node:path/posix'
import { parse, type ParseError } from 'jsonc-parser'
import type { Project } from '../model.js'

interface Alias {
  prefix: string
  suffix?: string
  base: string
  targets: string[]
}

interface Config {
  options?: Record<string, unknown>
  parents: string[]
}

function workspaceConfigs(json: Map<string, string>) {
  const packages = new Map<string, { base: string; entry: string }[]>()
  for (const [file, text] of json) {
    if (!/(?:^|\/)package\.json$/i.test(file)) continue
    const data = parse(text.replace(/^\uFEFF/, ''), [], { allowTrailingComma: true })
    if (typeof data?.name !== 'string') continue
    const entry = typeof data.tsconfig === 'string' ? data.tsconfig : 'tsconfig.json'
    if (!packages.has(data.name)) packages.set(data.name, [])
    packages.get(data.name)!.push({ base: path.dirname(file), entry })
  }
  return packages
}

/** Follow relative extends, workspace packages and references only inside the supplied
 * snapshot. A Set bounds cycles, including self-references and diamonds. */
export function compilerConfigs(project: Project): Map<string, Config> {
  const configs = new Map<string, Config>()
  const json = new Map<string, string>()
  const pending = new Set<string>()
  let packages: ReturnType<typeof workspaceConfigs> | undefined
  for (const file of project.files) {
    if (!/\.jsonc?$/i.test(file.path)) continue
    json.set(file.path, file.text ?? '')
    if (/(?:^|\/)[jt]sconfig[^/]*\.jsonc?$/i.test(file.path)) pending.add(file.path)
  }
  for (const name of pending) {
    const data = parse(json.get(name)!.replace(/^\uFEFF/, ''), [], { allowTrailingComma: true })
    const parents: string[] = []
    function link(target: string, parent: boolean) {
      for (const candidate of [target, target + '.json', path.join(target, 'tsconfig.json')]) {
        if (!json.has(candidate)) continue
        pending.add(candidate)
        if (parent) parents.push(candidate)
      }
    }
    for (const ref of Array.isArray(data?.extends) ? data.extends : [data?.extends]) {
      if (typeof ref !== 'string') continue
      const request = ref.replaceAll('\\', '/')
      if (/^\.{1,2}\//.test(request)) {
        link(path.join(path.dirname(name), request), true)
      } else {
        packages ??= workspaceConfigs(json)
        const parts = request.split('/')
        const key = parts.splice(0, request.startsWith('@') ? 2 : 1).join('/')
        for (const { base, entry } of packages.get(key) ?? [])
          link(path.join(base, parts.join('/') || entry.replaceAll('\\', '/')), true)
      }
    }
    if (Array.isArray(data?.references)) {
      for (const ref of data.references)
        if (typeof ref?.path === 'string')
          link(path.join(path.dirname(name), ref.path.replaceAll('\\', '/')), false)
    }
    configs.set(name, { options: data?.compilerOptions, parents })
  }
  return configs
}

export function compilerConfigPaths(project: Project): Set<string> {
  return new Set(compilerConfigs(project).keys())
}

function aliasBases(name: string, configs: Map<string, Config>): Set<string> {
  const bases = new Set<string>()
  const pending = new Set([name])
  for (const file of pending) {
    const { options, parents } = configs.get(file)!
    if (typeof options?.baseUrl === 'string') {
      bases.add(path.join(path.dirname(file), options.baseUrl.replaceAll('\\', '/')))
    } else {
      if (file === name) bases.add(path.dirname(file))
      for (const parent of parents) pending.add(parent)
    }
  }
  return bases
}

/** Treat all matching path mappings in the workspace as possible edges.
 * This intentionally over-approximates tsconfig inheritance. No config
 * plugins, package loaders or host filesystem resolution are involved. */
export function resolutionHints(project: Project) {
  const aliases: Alias[] = []
  const publicRoots = new Set<string>()
  for (const file of project.files) {
    if (!file.text || !/(?:^|\/)package\.json$/i.test(file.path)) continue
    const base = path.dirname(file.path)
    const errors: ParseError[] = []
    const config = parse(file.text.replace(/^\uFEFF/, ''), errors, { allowTrailingComma: true })
    // Wildcards in scripts, dependencies and workspaces are unrelated to
    // published entrypoints. Scope uncertainty to this package's subtree.
    if (errors.length || JSON.stringify(config?.exports ?? null).includes('*'))
      publicRoots.add(base === '.' ? '' : base + '/')
  }
  const configs = compilerConfigs(project)
  for (const [name, { options }] of configs) {
    if (!options?.paths || typeof options.paths !== 'object') continue
    const bases = aliasBases(name, configs)
    for (const [key, paths] of Object.entries(options.paths)) {
      if (!Array.isArray(paths)) continue
      const [prefix, suffix, ...extra] = key.split('*')
      if (extra.length) continue
      for (const base of bases)
        aliases.push({
          prefix,
          suffix,
          base,
          targets: paths.filter((value): value is string => typeof value === 'string'),
        })
    }
  }
  return {
    publicRoots,
    *resolve(request: string) {
      if (request.startsWith('.')) return
      for (const { prefix, suffix, base, targets } of aliases) {
        if (
          suffix === undefined
            ? request !== prefix
            : !request.startsWith(prefix) ||
              !request.endsWith(suffix) ||
              request.length < prefix.length + suffix.length
        )
          continue
        const part = request.slice(prefix.length, request.length - (suffix?.length ?? 0))
        for (const target of targets)
          yield path.join(base, target.replace('*', () => part).replaceAll('\\', '/'))
      }
    },
  }
}
