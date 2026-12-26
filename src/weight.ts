import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { compare, digest } from './edits.js'

export interface WeighOptions {
  gzip?: boolean
  /** Include a deterministic digest of relative paths and complete contents. */
  attest?: boolean
  signal?: AbortSignal
}
interface Weight {
  bytes: number
  gzipBytes?: number
}
interface Item extends Weight {
  path: string
  hash: string
}
export interface BuildGroup extends Weight {
  kind: BuildKind
  files: number
}
export const buildKinds = [
  'Archives',
  'CSS',
  'Data',
  'Fonts',
  'HTML',
  'Images',
  'JavaScript',
  'Media',
  'Other',
  'Source maps',
  'WebAssembly',
] as const
export type BuildKind = (typeof buildKinds)[number]

function groupOf(path: string): BuildKind {
  const ext = extname(path).toLowerCase()
  if (/^\.[cm]?js$/.test(ext)) return 'JavaScript'
  if (ext === '.css') return 'CSS'
  if (ext === '.map') return 'Source maps'
  if (ext === '.wasm') return 'WebAssembly'
  if (/^\.(?:html?|xhtml)$/.test(ext)) return 'HTML'
  if (/^\.(?:json|jsonl|webmanifest|xml|csv)$/.test(ext)) return 'Data'
  if (/^\.(?:woff2?|otf|ttf|eot)$/.test(ext)) return 'Fonts'
  if (/^\.(?:ico|jpe?g|avif|png|gif|webp|svgz?|bmp)$/.test(ext)) return 'Images'
  if (/^\.(?:webm|mov|mp[34]|ogg|wav|flac|m4a|aac)$/.test(ext)) return 'Media'
  if (/^\.(?:zip|tar|gz|br|tgz|rar|7z|xz|zst)$/.test(ext)) return 'Archives'
  return 'Other'
}

// Hash all bytes and optionally measure one independent gzip stream per file.
// Read-only, including hidden files inside the selected build output.
export async function weigh(root: string, options: WeighOptions = {}) {
  return measureArtifacts(root, options)
}

/** The verifier also needs a private file inventory. Keep it out of reports. */
export async function measureArtifacts(
  root: string,
  options: WeighOptions,
  onFile?: (path: string, bytes: number) => void,
) {
  const { gzip, signal } = options
  const queue: { abs: string; path: string; size: number }[] = []
  async function visit(abs: string, rel: string) {
    signal?.throwIfAborted()
    const st = await lstat(abs)
    if (st.isSymbolicLink())
      throw new Error('Links are not supported in build output: ' + (rel || basename(abs)))
    if (st.isDirectory()) {
      for (const name of (await readdir(abs)).sort()) {
        if (['.git', '.shrink'].includes(name)) continue
        await visit(join(abs, name), rel ? rel + '/' + name : name)
      }
    } else if (st.isFile()) queue.push({ abs, path: rel || basename(abs), size: st.size })
    else throw new Error('Special file in build output: ' + rel)
  }
  await visit(root, '')
  const files: Item[] = new Array(queue.length)
  let cursor = 0
  async function readNext() {
    while (cursor < queue.length) {
      signal?.throwIfAborted()
      const i = cursor++
      const { abs, path, size } = queue[i]
      const digest = createHash('sha256')
      const input = createReadStream(abs, { signal })
      let bytes = 0
      let gzipBytes = 0
      if (gzip) {
        input.on('data', (chunk) => {
          digest.update(chunk)
          bytes += chunk.length
        })
        const count = new Writable({
          write(chunk, _encoding, done) {
            gzipBytes += chunk.length
            done()
          },
        })
        await pipeline(input, createGzip({ level: 6 }), count, { signal })
      } else {
        for await (const data of input) {
          digest.update(data)
          bytes += data.length
        }
      }
      if (bytes !== size) throw new Error('Build changed while reading ' + path)
      files[i] = { path, bytes, hash: digest.digest('hex'), ...(gzip ? { gzipBytes } : {}) }
    }
  }
  await Promise.all(Array.from({ length: Math.min(queue.length, 4) }, readNext))
  const seen = new Map<string, string>()
  const groups = new Map<BuildKind, BuildGroup>()
  const duplicates = []
  for (const f of files) {
    onFile?.(f.path, f.bytes)
    const original = seen.get(f.hash)
    if (original && f.bytes) duplicates.push({ path: f.path, original, bytes: f.bytes })
    else seen.set(f.hash, f.path)
    const kind = groupOf(f.path)
    const group: BuildGroup = groups.get(kind) ?? { kind, bytes: 0, files: 0 }
    group.bytes += f.bytes
    group.files++
    if (gzip) group.gzipBytes = (group.gzipBytes ?? 0) + (f.gzipBytes ?? 0)
    groups.set(kind, group)
  }
  return {
    files: files.length,
    ...(options.attest ? { fingerprint: digest(JSON.stringify(files.map((f) => [f.path, f.hash]))) } : {}),
    bytes: files.reduce((s, f) => s + f.bytes, 0),
    ...(gzip ? { gzipBytes: files.reduce((s, f) => s + (f.gzipBytes ?? 0), 0) } : {}),
    groups: [...groups.values()].sort((a, b) => b.bytes - a.bytes || compare(a.kind, b.kind)),
    duplicates,
    duplicateBytes: duplicates.reduce((s, f) => s + f.bytes, 0),
    largest: files
      .sort((a, b) => b.bytes - a.bytes || compare(a.path, b.path))
      .slice(0, 12)
      .map(({ hash: _, ...f }) => f),
  }
}
export type BuildWeight = Awaited<ReturnType<typeof weigh>>
export function compareBuilds(current: BuildWeight, baseline: BuildWeight) {
  if ((current.gzipBytes === undefined) !== (baseline.gzipBytes === undefined))
    throw new Error('Use the same compression setting for both builds.')
  const names = new Set([...current.groups, ...baseline.groups].map((g) => g.kind))
  const delta = (a?: Weight, b?: Weight) => ({
    bytes: (a?.bytes ?? 0) - (b?.bytes ?? 0),
    ...(current.gzipBytes !== undefined ? { gzipBytes: (a?.gzipBytes ?? 0) - (b?.gzipBytes ?? 0) } : {}),
  })
  return {
    ...delta(current, baseline),
    files: current.files - baseline.files,
    duplicateBytes: current.duplicateBytes - baseline.duplicateBytes,
    groups: [...names]
      .map((kind) => ({
        kind,
        ...delta(
          current.groups.find((g) => g.kind === kind),
          baseline.groups.find((g) => g.kind === kind),
        ),
      }))
      .sort((a, b) => Math.abs(b.bytes) - Math.abs(a.bytes) || compare(a.kind, b.kind)),
  }
}
