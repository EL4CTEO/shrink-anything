import { dirname } from 'node:path/posix'
import type { ScanOptions } from '../engine.js'
import type { Project, Proposal } from '../model.js'
import { inspect, isCode, withoutBom } from '../semantic/compiler.js'
import { collect } from './collect.js'
import { findings, SurfaceModule } from './graph.js'
import { resolver } from './resolve.js'

export async function trace(project: Project, options: ScanOptions): Promise<Proposal[]> {
  const { warnings } = project
  function incomplete() {
    warnings.push('Surface withheld findings because the module graph is incomplete.')
    return []
  }
  const sources = new Map<string, string>()
  const files = new Map<string, SurfaceModule>()
  const packages = new Set<string>()
  const withheld = new Map<string, string>()
  function gap(file: string, reason: string) {
    let base = dirname(file)
    while (base !== '.' && !packages.has(base)) base = dirname(base)
    if (!withheld.has(base)) withheld.set(base, reason)
  }
  for (const { path, text } of project.files) {
    if (/(?:^|\/)package\.json$/i.test(path)) packages.add(dirname(path))
    if (!isCode(path)) continue
    if (text === null) return incomplete()
    sources.set(path, text)
    files.set(path, new SurfaceModule(path))
  }
  if (!sources.size) return []
  if (warnings.length) return incomplete()
  options.progress?.('Resolving entrypoints and module paths')
  const resolve = resolver(project, files, gap)
  // Embedded script consumers have no TS source file in this snapshot.
  // Protect any identifiable targets without guessing their imported names.
  for (const { path, text } of project.files) {
    if (!text || !/\.(?:vue|svelte|astro|mdx|html?)$/i.test(path)) continue
    for (const match of text.matchAll(
      /(?:\b(?:from|import)|\b(?:import|require)\s*\(|\bsrc\s*=)\s*['"]([^'"]+)['"]/g,
    )) {
      const target = resolve(path, match[1])
      if (target) target.open = true
    }
  }
  if (warnings.length) return incomplete()
  options.signal?.throwIfAborted()
  options.progress?.('Tracing JavaScript and TypeScript exports')
  return inspect(
    sources,
    async (program, issues) => {
      if (issues.length) {
        const paths = [...new Set(issues.map((issue) => issue.path))].slice(0, 5)
        warnings.push(`Surface found TypeScript syntax or binding errors in ${paths.join(', ')}.`)
        return incomplete()
      }
      const modules = [...files.values()]
      // Computed paths can still select fixed properties. Protect every
      // occurrence of those names. An escape closes the containing package.
      const unknownNames = new Set<string>()
      for (let start = 0; start < modules.length; start += 32) {
        options.signal?.throwIfAborted()
        const batch = modules.slice(start, start + 32)
        const parsed = await Promise.all(batch.map((file) => program.getSourceFile(file.path)))
        for (const [index, file] of batch.entries()) {
          const source = parsed[index]
          if (
            !source ||
            source.text !== withoutBom(sources.get(file.path)!) ||
            source.end !== source.text.length
          ) {
            warnings.push(`Surface could not parse ${file.path} with matching source offsets.`)
            return incomplete()
          }
          const unknown = new SurfaceModule('')
          collect(file, source, resolve, gap, unknown)
          for (const name of unknown.bindings.keys()) unknownNames.add(name)
          if (withheld.has('.')) {
            warnings.push(withheld.get('.')!)
            return incomplete()
          }
        }
      }
      options.signal?.throwIfAborted()
      // Keep package exports and their upstream aliases live. Continue
      // counting ordinary imports even from a package with opaque loaders.
      for (const [base, reason] of withheld) {
        warnings.push(`${reason} Surface withheld findings under ${base}/.`)
        for (const file of modules) if (file.path.startsWith(base + '/')) file.open = true
      }
      if (unknownNames.size) {
        warnings.push('Surface protected names read from computed module paths across the project.')
        for (const file of modules) {
          for (const binding of file.bindings.values()) {
            if (unknownNames.has(binding.name)) binding.used = true
          }
        }
      }
      return findings(modules, warnings)
    },
    true,
  )
}
