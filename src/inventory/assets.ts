import { posix } from 'node:path'
import type { Project, Proposal, SourceFile } from '../model.js'
import { decodeEscapes } from './literals.js'

// Keep the removable set narrow. Data, translations, templates, executables and
// configuration are commonly loaded by convention or through directory APIs.
export const media = new Set(
  'avif bmp gif ico jpeg jpg png svg tif tiff webp apng svgz otf ttf woff woff2 eot aac flac m4a mp3 ogg opus wav m4v mov mp4 webm ogv'
    .split(' ')
    .map((ext) => '.' + ext),
)
const convention =
  /(?:^|\/)(?:favicon(?:[.-]|$)|apple-touch-icon|mstile-|browserconfig|android-chrome-|safari-pinned-tab|(?:icon|apple-icon|opengraph-image|twitter-image)\d*\.|splash[.-])/i
const external =
  /(?:^|\/)(?:public|static|resources?|res|wwwroot|fixtures?|__fixtures__|examples?|docs?|samples?|snapshots?|__snapshots__|vendor|.*\.xcassets|\.github|\.storybook|branding|screenshots?|logos?)(?:\/|$)/i
const consumer =
  /^\.(?:[cm]?[jt]sx?|s?css|sass|less|styl|vue|svelte|astro|e?html?|mdx?|py|rb|php|rs|go|java|swift|kt|cs|dart)$/i
const packageMetadata =
  /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|.*\.lockb?)$/i
const suffix = new RegExp('\\.(?:' + [...media].map((ext) => ext.slice(1)).join('|') + ')\\b', 'i')
const dynamicPaths = [
  /\b(?:require\.context|import\.meta\.glob(?:Eager)?|glob(?:Sync)?|readdir(?:Sync)?|listdir|walkdir|include_dir!)\s*\(/i,
  /\b(?:express\.static|serveStatic|send_from_directory|StaticFiles|FileServer|copyDirectory|copyAssets)\s*\(/i,
  /(?:\/|\\)(?:\$\{|#\{|{{|["']\s*\+|\{\w+\})/,
  /\b(?:require|import|readFile(?:Sync)?|open|fetch|new\s+URL|path\.join|path\.resolve|asset)\s*\(\s*(?![\s"'])/i,
  /\b(?:require|import|url|readFile(?:Sync)?|open|fetch|new\s+URL|path\.join|path\.resolve|asset)\s*\([^()\n]{0,300}["']\s*\+/i,
  /\bpath\.(?:join|resolve)\s*\([^()\n]{0,300}["']\s*,\s*(?![\s"'])|\burl\(\s*(?:var\(|[#@$]\{)/i,
  /\b(?:src|srcset|href|poster)\s*=\s*(?:\{|["']\s*[{%])/i,
  /(?:go:embed|(?:copy|assets)\s*["']?\s*:\s*(?:\[|\n\s*-)|(?:assets|images|fonts)\/\*)/i,
  new RegExp('\\*' + suffix.source, 'i'),
  new RegExp(/["'\x60]/.source + suffix.source + /["'\x60]/.source, 'i'),
  new RegExp(/(?:\$\{|#\{|{{|["']\s*\+|\+\s*["']|\{\w+\})[^\n]{0,120}/.source + suffix.source, 'i'),
]

function publishedDirectories(file: SourceFile, dirs: Set<string>) {
  const { files, exports, ...metadata } = JSON.parse(file.text!.replace(/^\uFEFF/, ''))
  const patterns: unknown[] = Array.isArray(files) ? [...files] : []
  const pending = [exports]
  while (pending.length) {
    const value = pending.pop()
    if (typeof value === 'string') patterns.push(value)
    else if (value && typeof value === 'object') for (const item of Object.values(value)) pending.push(item)
  }
  for (const raw of patterns) {
    if (typeof raw !== 'string' || raw.startsWith('!')) continue
    const pattern = raw.replaceAll('\\', '/')
    // A directory in npm's files or exports is a public contract, even
    // when there is no internal consumer. Keep the static prefix of globs.
    const wildcard = pattern.search(/[*?{[(]/)
    const prefix = wildcard === -1 ? pattern : pattern.slice(0, pattern.lastIndexOf('/', wildcard) + 1)
    dirs.add(posix.join(posix.dirname(file.path), prefix).replace(/\/$/, ''))
  }
  return JSON.stringify(metadata)
}

function published(path: string, dirs: Set<string>) {
  while (true) {
    if (dirs.has(path)) return true
    const dir = posix.dirname(path)
    if (path === dir) return false
    path = dir
  }
}

function decodeReferences(text: string): string {
  // Decode each contiguous run independently, so a stray % in CSS does not
  // invalidate other percent-encoded URLs in the same file.
  return decodeEscapes(text)
    .replace(/\\([ ()\[\]#!&$%+,_-])/g, '$1')
    .replace(/&amp;/gi, '&')
    .replace(/(?:%[\da-f]{2})+/gi, (value) => {
      try {
        return decodeURIComponent(value)
      } catch {
        return value
      }
    })
    .toLowerCase()
}

function assetUsage(project: Project, assets: SourceFile[]) {
  // Index names once. Each extension occurrence requires a small set of suffix
  // lookups, independent of how many assets have each name length.
  const index = new Map<string, Map<number, Set<string>>>()
  const stems = new Map<string, Set<string>>()
  for (const asset of assets) {
    const name = posix.basename(asset.path).normalize().toLowerCase()
    const stem = name.slice(0, -asset.ext.length).replace(/\.9$/, '')
    const variants = stems.get(stem) ?? new Set<string>()
    variants.add(name)
    stems.set(stem, variants)
    const lengths = index.get(asset.ext) ?? new Map<number, Set<string>>()
    const names = lengths.get(name.length) ?? new Set<string>()
    names.add(name)
    lengths.set(name.length, names)
    index.set(asset.ext, lengths)
  }
  const used = new Set<string>()
  const dirs = new Set<string>()
  // A separate media license alongside artwork is evidence of a maintained
  // distribution. Do not blanket-protect a whole repo or its subdirectories.
  const licensed = new Set(
    project.files
      .filter((file) => /\/(?:licen[cs]e|copying|attribution|credits)(?:\.[\w.-]+)?$/i.test(file.path))
      .map((file) => posix.dirname(file.path)),
  )
  for (const asset of assets) if (licensed.has(posix.dirname(asset.path))) dirs.add(asset.path)
  let dynamic: string | undefined
  let opaque: string | undefined
  let consumers = 0
  let searched = 0
  for (const file of project.files) {
    if (file.text === null) {
      if (consumer.test(file.ext)) opaque ??= file.path
      continue
    }
    if (consumer.test(file.ext)) consumers++
    searched++
    const text = decodeReferences(file.text).normalize()
    let pathEvidence = text
    if (posix.basename(file.path) === 'package.json') {
      try {
        pathEvidence = publishedDirectories(file, dirs)
      } catch {
        opaque ??= file.path
      }
    }
    if (!dynamic && dynamicPaths.some((re) => re.test(pathEvidence))) dynamic = file.path
    // Components often take a logo or icon name and supply the extension.
    // Android also resolves @mipmap/foo or R.drawable.foo at the device DPI.
    if (!media.has(file.ext) && !packageMetadata.test(file.path)) {
      for (const token of text.matchAll(
        /(?:["'\x60]|\/)([\w.-]+)(?=["'\x60])|(?:@(?:mipmap|drawable|raw|font)\/|\br\.(?:mipmap|drawable|raw|font)\.)(\w+)/g,
      )) {
        const variants = stems.get(token[1] ?? token[2])
        if (variants) for (const name of variants) used.add(name)
      }
    }
    for (const token of text.matchAll(/\.[a-z0-9]{2,6}/g)) {
      const lengths = index.get(token[0])
      if (!lengths) continue
      const end = token.index + token[0].length
      for (const [length, names] of lengths) {
        if (length > end) continue
        const name = text.slice(end - length, end)
        // A basename match anywhere (including in protected files) is evidence
        // for every matching path. This also covers aliases, URLs and srcset.
        if (names.has(name)) used.add(name)
      }
    }
  }
  const uncertainty = project.warnings.length
    ? 'The project scan was incomplete.'
    : opaque
      ? 'Unreadable source may reference assets in ' + opaque + '.'
      : dynamic
        ? 'Dynamic paths or directory rules detected in ' + dynamic + '.'
        : !consumers
          ? 'No readable source or document establishes the asset consumers.'
          : undefined
  return { used, uncertainty, searched, dirs }
}

function canCompare(file: SourceFile) {
  // Repeated stubs, marker files, package metadata and empty content are
  // generally poor deduplication targets. Retain all nonempty media.
  return (
    !!file.hash &&
    file.bytes > 0 &&
    (media.has(file.ext) ||
      (file.bytes >= 256 &&
        !/(?:^|\/)(?:\.[^/]+|package(?:-lock)?\.json|.*\.lock|pnpm-lock\.yaml|LICENSE.*|NOTICE.*|COPYING.*|CODE_OF_CONDUCT.*|Cargo\.toml|go\.mod)$/i.test(
          file.path,
        )))
  )
}

export function analyzeAssets(project: Project): Proposal[] {
  const assets = project.files.filter((file) => media.has(file.ext))
  const usage = assets.length ? assetUsage(project, assets) : undefined
  const dirs = usage?.dirs ?? new Set<string>()
  const unreferenced = (file: SourceFile) => {
    if (
      !usage ||
      !media.has(file.ext) ||
      file.protected ||
      convention.test(file.path) ||
      published(file.path, dirs)
    )
      return false
    const name = posix.basename(file.path).normalize().toLowerCase()
    // Platform image resolvers select high-density image variants implicitly.
    return !usage.used.has(name) && !usage.used.has(name.replace(/@\d+(?:\.\d+)?x(?=\.)/, ''))
  }
  const priority = (file: SourceFile) =>
    file.protected ? 0 : !unreferenced(file) ? 1 : external.test(file.path) ? 2 : 3
  const canonical = new Map<string, SourceFile>()
  const shared = new Set<string>()
  const key = (file: SourceFile) => file.hash + ':' + file.bytes
  for (const file of project.files) {
    if (!canCompare(file)) continue
    const previous = canonical.get(key(file))
    if (previous) shared.add(key(file))
    if (
      !previous ||
      priority(file) < priority(previous) ||
      (priority(file) === priority(previous) && file.path < previous.path)
    ) {
      canonical.set(key(file), file)
    }
  }
  const findings: Proposal[] = []
  for (const file of project.files) {
    if (file.protected || (media.has(file.ext) && (convention.test(file.path) || published(file.path, dirs))))
      continue
    const first = canonical.get(key(file))
    const duplicate = first && first.path !== file.path && canCompare(file)
    const stale = unreferenced(file)
    if (!duplicate && !stale) continue
    const evidence: string[] = []
    if (duplicate)
      evidence.push('Identical SHA-256 and byte count to ' + first.path + ' (' + file.bytes + ' bytes).')
    if (stale)
      evidence.push(
        'No literal reference to the filename in ' +
          usage!.searched +
          ' readable project files, including URL-encoded paths.',
      )
    let review = usage?.uncertainty
    if (!stale) review = 'Both paths can be required. Review callers before consolidating copies.'
    else if (!duplicate && shared.has(key(file)))
      review = 'Keep one original while reviewing the identical copies.'
    else if (external.test(file.path)) review = 'This directory may be published or loaded by convention.'
    else if (!/^[\w.@-]+$/.test(posix.basename(file.path)))
      review = 'Special characters can be escaped differently in paths.'
    if (review) evidence.push(review)
    findings.push({
      path: file.path,
      line: 1,
      bytes: file.bytes,
      evidence,
      kind: duplicate ? 'duplicate' : 'asset',
      rule: duplicate ? 'inventory.identical-file' : 'inventory.unreferenced-asset',
      title: duplicate
        ? 'Byte-identical copy of ' + first.path
        : 'Unreferenced asset ' + posix.basename(file.path),
      risk: review ? 'review' : 'safe',
      ...(duplicate ? { related: [{ path: first.path, line: 1 }] } : {}),
      ...(!review ? { edits: [{ path: file.path, delete: true as const }] } : {}),
    })
  }
  return findings
}
