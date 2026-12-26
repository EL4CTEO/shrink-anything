import path from 'node:path/posix'
import { parse, type ParseError } from 'jsonc-parser'
import type { Project } from '../model.js'

interface Alias {
  prefix: string
  suffix?: string
  base: string
  targets: string[]
}

/** Treat all matching path mappings in the workspace as possible edges.
 * This intentionally over-approximates tsconfig inheritance. No config
 * plugins, package loaders or host filesystem resolution are involved. */
export function resolutionHints(project: Project) {
  const aliases: Alias[] = []
  const publicRoots = new Set<string>()
  for (const file of project.files) {
    if (!file.text || !/(?:^|\/)(?:package|[jt]sconfig(?:\.[^/]+)?)\.json$/i.test(file.path)) continue
    const base = path.dirname(file.path)
    const errors: ParseError[] = []
    const config = parse(file.text.replace(/^\uFEFF/, ''), errors, { allowTrailingComma: true })
    if (path.basename(file.path).toLowerCase() === 'package.json') {
      // Wildcards in scripts, dependencies and workspaces are unrelated to
      // published entrypoints. Scope uncertainty to this package's subtree.
      if (errors.length || JSON.stringify(config?.exports ?? null).includes('*'))
        publicRoots.add(base === '.' ? '' : base + '/')
      continue
    }
    const options = config?.compilerOptions
    if (!options?.paths || errors.length) continue
    const directory =
      typeof options.baseUrl === 'string' ? path.join(base, options.baseUrl.replaceAll('\\', '/')) : base
    for (const [key, paths] of Object.entries(options.paths)) {
      if (!Array.isArray(paths)) continue
      const [prefix, suffix, ...extra] = key.split('*')
      if (extra.length) continue
      aliases.push({
        prefix,
        suffix,
        base: directory,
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
