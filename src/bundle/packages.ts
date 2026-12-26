import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path'
import { digest } from '../edits.js'

export const supported = new Set(['zod', 'zod/v4', 'zod/mini', 'zod/v4/mini', 'lucide-react'])
export interface Provider {
  name: string
  version: string
  hash: string
  /** The installed entry explicitly aliases the same namespace as its default. */
  defaultZod?: boolean
  /** Matched icon name to direct implementation. Only selected icons are read. */
  icons?: ReadonlyMap<string, string>
  iconRoot?: string
}

interface InstalledFile {
  text: string
  hash: string
}

/** One cache per inspection, shared across importers and Zod entry points.
 * A fresh plan must read the files again. Never execute installed code. */
class EvidenceFiles {
  private cache = new Map<string, Promise<InstalledFile | undefined>>()
  private bytes = 0

  get(path: string) {
    const known = this.cache.get(path)
    if (known) return known
    if (this.cache.size >= 256) throw new Error('Too many installed proof files')
    const result = this.read(path)
    this.cache.set(path, result)
    return result
  }

  private async read(path: string) {
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!stat) return
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024 || (await realpath(path)) !== path)
      throw new Error('Unsupported installed package evidence')
    this.bytes += stat.size
    if (this.bytes > 8 * 1024 * 1024) throw new Error('Installed proof exceeds byte budget')
    const handle = await open(path, 'r')
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(stat.size + 1), 0, stat.size + 1, 0)
      if (bytesRead !== stat.size) throw new Error('Package changed during inspection')
      const data = buffer.subarray(0, bytesRead)
      return { text: data.toString('utf8'), hash: digest(data) }
    } finally {
      await handle.close()
    }
  }
}

/** Prove that the member and the named export lead back to the same module. */
function iconExports(source: string, prefix: string) {
  const result = new Map<string, string>()
  const repeated = new Set<string>()
  for (const match of source.matchAll(
    /^[ \t]*export\s*\{([^}]{1,2048})\}\s*from\s*["']\.\/([a-z0-9/-]+\.m?js)["'];?[ \t]*\r?$/gm,
  )) {
    if (!match[2].startsWith(prefix)) continue
    for (const name of match[1].split(',')) {
      const value = /^default\s+as\s+([A-Z][a-zA-Z0-9]*)$/.exec(name.trim())?.[1]
      if (!value) continue
      if (result.has(value)) repeated.add(value)
      result.set(value, match[2].slice(prefix.length))
    }
  }
  for (const name of repeated) result.delete(name)
  return result
}

/** Only accept the entry we inspected. Conditional redirects for browsers,
 * development environments or custom loaders need independent evidence. */
function esmEntry(exports: unknown, subpath: string, file: string): boolean {
  if (exports === undefined) return true
  let target: unknown = exports
  if (
    typeof target === 'object' &&
    target &&
    !Array.isArray(target) &&
    Object.keys(target).some((k) => k.startsWith('.'))
  ) {
    const key = subpath ? './' + subpath : '.'
    if (!Object.hasOwn(target, key)) return false
    target = (target as Record<string, unknown>)[key]
  } else if (subpath) return false
  if (typeof target === 'string') return target === './' + file
  if (!target || typeof target !== 'object' || Array.isArray(target)) return false
  let matched = false
  for (const [condition, value] of Object.entries(target)) {
    if (condition === 'types' || condition === 'require' || condition === '@zod/source') continue
    if (value !== './' + file) return false
    if (condition === 'import' || condition === 'default') matched = true
  }
  return matched
}

function pointsTo(value: unknown, file: string) {
  return value === file || value === './' + file
}

// With no export map, a directory manifest can redirect its own entry.
// Only the canonical barrel is covered by the namespace comparison below.
function plainZodEntry(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return (
    entry.exports === undefined &&
    entry.browser === undefined &&
    (entry.type === undefined || entry.type === 'module') &&
    (entry.main === undefined || pointsTo(entry.main, 'index.js')) &&
    (entry.module === undefined || pointsTo(entry.module, 'index.js'))
  )
}

// An explicit export can override a star export. Match the complete Zod
// entry, allowing only the standalone line comments in published barrels.
function zodStatements(source: string) {
  if (source.length > 8192) return []
  return source
    .replace(/^[ \t]*\/\/[^\r\n\u2028\u2029]*/gm, '')
    .replaceAll("'", '"')
    .split(/[;\r\n\u2028\u2029]+/)
    .map((s) => s.trim().replace(/[ \t]+/g, ' '))
    .filter(Boolean)
}

// The namespace and the named export meet in external.js. Record its own
// targets (including schemas, coerce and iso) and the shared core factories.
// Do not walk locales, recursively follow arbitrary imports, or load a resolver.
function zodTargets(external: string, text: string) {
  if (text.length > 64 * 1024) throw new Error('Unsupported Zod export module')
  const targets = new Set<string>()
  // Also recognize relative string literals separated from "from" by comments.
  const requests = /\b(?:from|import)\s*["']([^"'\r\n]*)["']|["'](\.{1,2}\/[^"'\r\n]*)["']/g
  for (const [, direct, literal] of text.matchAll(requests)) {
    const request = direct ?? literal
    if (request.length > 256 || !/^(?:\.\/|\.\.\/(?:core|locales)\/)(?:[\w-]+\/)*[\w-]+\.js$/.test(request))
      throw new Error('Unsupported Zod target')
    const file = posix.join(posix.dirname(external), request)
    if (file.startsWith('../') || targets.size >= 32) throw new Error('Unsupported Zod export layout')
    targets.add(file)
  }
  if (targets.has('v4/core/index.js')) {
    for (const name of ['api', 'schemas', 'checks', 'core']) targets.add('v4/core/' + name + '.js')
  }
  return [...targets].sort()
}

async function evidence(
  path: string,
  specifier: string,
  installed: EvidenceFiles,
  location: string,
): Promise<Provider | undefined> {
  const files: [string, string | null][] = []
  async function load(entry: string, optional = false) {
    const file = await installed.get(join(path, entry))
    if (!file && !optional) throw new Error('Missing installed package entry')
    // Minimal installations can omit a target. Its appearance or disappearance
    // must also change the proof, independently of an empty file's contents.
    files.push([entry, file?.hash ?? null])
    return file?.text ?? ''
  }
  const manifest = await load('package.json')
  const pkg = JSON.parse(manifest)
  const { name, version, module: moduleEntry, exports, browser } = pkg
  if (name !== specifier.split('/')[0] || typeof version !== 'string') return
  if (browser !== undefined) return
  let icons: Map<string, string> | undefined
  let defaultZod = false
  if (name === 'lucide-react' && /^[01]\.\d+\.\d+$/.test(version)) {
    const extension = version.startsWith('1.') ? 'mjs' : 'js'
    const entry = 'dist/esm/lucide-react.' + extension
    if (!pointsTo(moduleEntry, entry)) return
    if (!esmEntry(exports, '', entry)) return
    // Older Lucide distributions have a separate, canonical CommonJS build.
    if (
      exports === undefined &&
      pkg.main !== undefined &&
      !pointsTo(pkg.main, entry) &&
      !(version.startsWith('0.') && pointsTo(pkg.main, 'dist/cjs/lucide-react.js'))
    )
      return
    const main = await load(entry)
    if (
      /import \* as index from ['"]\.\/icons\/index\.(m?js)['"]/.exec(main)?.[1] !== extension ||
      !/export \{ index as icons \}/.test(main)
    )
      return
    const direct = iconExports(main, 'icons/')
    const table = iconExports(await load('dist/esm/icons/index.' + extension), '')
    icons = new Map(
      [...table].filter(([key, value]) => direct.get(key) === value && /^[a-z0-9-]+\.m?js$/.test(value)),
    )
    if (!icons.size) return
  } else if (name === 'zod' && /^4\.\d+\.\d+$/.test(version)) {
    const subpath = specifier.slice(4)
    if (!esmEntry(exports, subpath, (subpath ? subpath + '/' : '') + 'index.js')) return
    if (!subpath && moduleEntry !== undefined && !pointsTo(moduleEntry, 'index.js')) return
    if (exports === undefined) {
      if (!plainZodEntry(pkg)) return
      if (subpath) {
        const file = subpath + '/package.json'
        const nested = await installed.get(join(path, file))
        if (nested) {
          if (!plainZodEntry(JSON.parse(nested.text))) return
          files.push([file, nested.hash])
        }
      }
    }
    let entry = posix.join(subpath, 'index.js')
    let lines = zodStatements(await load(entry))
    if (subpath === 'v4') {
      if (
        lines.length !== 3 ||
        lines[0] !== 'import * as z4 from "./classic/external.js"' ||
        lines[1] !== 'export * from "./classic/index.js"' ||
        lines[2] !== 'export { z4 as default }'
      )
        return
      entry = 'v4/classic/index.js'
      lines = zodStatements(await load(entry))
      defaultZod = true
    }
    if (lines.length !== 3) return
    const from = lines[0].slice('import * as z from '.length)
    if (lines[0] !== 'import * as z from ' + from || lines[1] !== 'export * from ' + from) return
    if (subpath === 'mini') {
      if (from !== '"../v4/mini/external.js"') return
    } else if (from !== '"./external.js"' && (subpath || from !== '"./v4/classic/external.js"')) return
    if (lines[2] === 'export { z, z as default }' && !subpath.includes('mini')) defaultZod = true
    else if (lines[2] !== 'export { z }') return
    const external = posix.join(posix.dirname(entry), from.slice(1, -1))
    const text = await load(external, true)
    for (const target of zodTargets(external, text)) await load(target, true)
  } else return
  return {
    name,
    version,
    // A closer copy creates another module instance even with identical bytes.
    // Keep root IDs stable and never include the absolute checkout location.
    hash: digest(JSON.stringify(location === 'node_modules/' + name ? files : [location, files])),
    icons,
    defaultZod,
    iconRoot: icons ? join(path, 'dist/esm/icons') : undefined,
  }
}

export class InstalledProof {
  private cache = new Map<string, Promise<Provider | undefined>>()
  private files = new EvidenceFiles()
  constructor(private readonly root: string) {}

  async bind(provider: Provider, members: readonly string[]) {
    if (!provider.icons || !provider.iconRoot) return provider
    if (members.length > 128) return
    const hashes: [string, string | null][] = []
    try {
      for (const member of members) {
        const target = provider.icons.get(member)
        if (!target) return
        const file = await this.files.get(join(provider.iconRoot, target))
        hashes.push([target, file?.hash ?? null])
      }
    } catch {
      return
    }
    return { ...provider, hash: digest(JSON.stringify([provider.hash, hashes])) }
  }

  async get(source: string, specifier: string) {
    if (!supported.has(specifier)) return
    const name = specifier.split('/')[0]
    let base = dirname(join(this.root, source))
    const local = relative(this.root, base)
    if (isAbsolute(local) || local.split(sep)[0] === '..') return
    while (true) {
      const path = join(base, 'node_modules', name)
      const key = path + '\0' + specifier
      if (this.cache.has(key)) return this.cache.get(key)
      try {
        const stat = await lstat(path)
        const entry =
          stat.isDirectory() && (await realpath(path)) === path
            ? evidence(path, specifier, this.files, relative(this.root, path).split(sep).join('/')).catch(
                () => undefined,
              )
            : Promise.resolve(undefined)
        this.cache.set(key, entry)
        return entry
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
      }
      if (!relative(this.root, base)) return
      base = dirname(base)
    }
  }
}
