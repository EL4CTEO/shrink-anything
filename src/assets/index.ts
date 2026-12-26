import { lstatSync } from 'node:fs'
import { join, posix } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { digest } from '../edits.js'
import { media } from '../inventory/assets.js'
import type { Project, Proposal, SourceFile } from '../model.js'
import { read, validatePaths } from '../transaction/files.js'
import { integrityGuard } from './integrity.js'
import { compactJson } from './json.js'
import { MAX_PNG_BYTES, parsePng } from './png-codec.js'
import { optimizeImage } from './png.js'

export { compactJson }
export { optimizePng } from './png.js'

const MiB = 1024 * 1024
const MAX_EDITS_BYTES = 32 * MiB
const MAX_FILES = 4096
const MAX_INPUT_BYTES = 128 * MiB
const dataDirectory = /(?:^|\/)(?:data|datasets?|locales?|lang|translations?|i18n|l10n)\//i
const metadata =
  /(?:^|[-_./])(?:package|npm|lock(?:file)?|composer|bower|config(?:uration)?|[a-z]+config|manifest|settings|metadata|schema|openapi|swagger|policy|credentials?|secrets?|appsettings|firebase|vercel|netlify|robots|checksums?|deno|biome|eslint|tslint|stylelint|prettier)(?:[-_./]|$)/i

function eligible(file: SourceFile) {
  const { path, ext, text, bytes } = file
  if (file.protected || bytes <= 0 || /(?:^|\/)\./.test(path)) return false
  if (ext === '.png') return text === null && bytes <= MAX_PNG_BYTES && !/\.9\.png$/i.test(path)
  if (text === null || metadata.test(path)) return false
  return (ext === '.json' && dataDirectory.test(path)) || ['.geojson', '.topojson', '.gltf'].includes(ext)
}

async function loadAsset(project: Project, file: SourceFile) {
  validatePaths([file])
  if (file.text !== null) {
    const bytes = Buffer.from(file.text)
    if (bytes.length !== file.bytes || digest(bytes) !== file.hash)
      throw new Error('Stale asset: ' + file.path)
    return bytes
  }
  const full = join(project.root, file.path)
  if (project.readBinary) {
    const data = await project.readBinary(file.path)
    if (data.length === file.bytes && digest(data) === file.hash) return data
  } else {
    // The transaction reader rejects links, aliases and changes during the read.
    const st = lstatSync(full, { throwIfNoEntry: false })
    if (st?.isFile() && st.size === file.bytes) {
      const current = read(full)
      if (current?.hash === file.hash && current.bytes.length === file.bytes) return current.bytes
    }
  }
  throw new Error('Asset changed since discovery: ' + file.path)
}

interface AssetOptions {
  signal?: AbortSignal
  progress?: (message: string) => void
}

/** Protect inventory deletions even when no optimization was requested.
 * Discovery already records SHA-256. Only other SRI digests need a read.
 * Retain any media we cannot check within a separate fixed work budget. */
export async function protectedAssets(
  project: Project,
  signal?: AbortSignal,
  paths = new Set<string>(),
): Promise<Set<string>> {
  signal?.throwIfAborted()
  const guard = integrityGuard(project, paths)
  if (!guard)
    project.warnings.push('Skipped asset optimization. Integrity references could not be fully checked.')
  if (!guard?.matches) return paths
  const seen = new Map<string, boolean>()
  let input = 0
  let skipped = 0
  for (const file of project.files) {
    if (file.protected || paths.has(file.path) || (!media.has(file.ext) && !eligible(file))) continue
    let keep = seen.get(file.hash)
    if (keep === undefined) {
      if (seen.size >= MAX_FILES || file.bytes > MAX_PNG_BYTES || input + file.bytes > MAX_INPUT_BYTES) {
        paths.add(file.path)
        skipped++
        continue
      }
      if (seen.size % 20 === 0) await setImmediate()
      signal?.throwIfAborted()
      keep = guard.matches(await loadAsset(project, file))
      signal?.throwIfAborted()
      seen.set(file.hash, keep)
      input += file.bytes
    }
    if (keep) paths.add(file.path)
  }
  if (skipped)
    project.warnings.push('Asset integrity limits reached. Protected ' + skipped + ' unchecked file(s).')
  return paths
}

/** Read-only planning. Reuse compression work for byte-identical assets while
 * still checking each input against the project snapshot. Bound decoded work
 * and retained edits separately, independent of CPU speed and wall time. */
export async function analyzeAssetOptimizations(
  project: Project,
  options: AssetOptions = {},
  protectedPaths = new Set<string>(),
): Promise<Proposal[]> {
  await protectedAssets(project, options.signal, protectedPaths)
  const targets = project.files.filter((file) => eligible(file) && !protectedPaths.has(file.path))
  if (!targets.length) return []
  const edits: Proposal[] = []
  const results = new Map<string, { bytes: Buffer; evidence: string } | null>()
  let decoded = 0
  let input = 0
  let retained = 0
  let skipped = 0
  for (const [i, file] of targets.entries()) {
    if (i >= MAX_FILES || input + file.bytes > MAX_INPUT_BYTES || retained >= MAX_EDITS_BYTES) {
      skipped += targets.length - i
      break
    }
    if (i % 20 === 0) options.progress?.('Checking lossless assets ' + (i + 1) + '/' + targets.length)
    if (file.ext === '.png' || i % 20 === 0) await setImmediate()
    options.signal?.throwIfAborted()
    input += file.bytes
    const { path, text, hash } = file
    const before = await loadAsset(project, file)
    options.signal?.throwIfAborted()
    if (text === null) {
      let result = results.get(hash)
      if (result === undefined) {
        const image = parsePng(before)
        if (!image) {
          results.set(hash, null)
          continue
        }
        if (decoded + image.size > 256 * MiB) {
          skipped++
          continue
        }
        decoded += image.size
        const bytes = optimizeImage(image)
        const evidence =
          image.width +
          ' × ' +
          image.height +
          ' PNG. Decoded sample bytes, palette and metadata match. All chunk CRCs verified.'
        result = bytes ? { bytes, evidence } : null
      }
      if (result && retained + result.bytes.length > MAX_EDITS_BYTES) {
        skipped++
        continue
      }
      results.set(hash, result)
      if (!result) continue
      retained += result.bytes.length
      edits.push({
        path,
        line: 1,
        kind: 'asset',
        rule: 'assets.png',
        risk: 'safe',
        title: 'Recompress PNG ' + posix.basename(path),
        evidence: [result.evidence, before.length + ' → ' + result.bytes.length + ' bytes.'],
        edits: [{ path, binary: result.bytes.toString('base64') }],
      })
    } else {
      const after = compactJson(before, file.ext)
      if (!after) continue
      if (retained + after.length > MAX_EDITS_BYTES) {
        skipped++
        continue
      }
      retained += after.length
      edits.push({
        path,
        line: 1,
        kind: 'asset',
        rule: 'assets.json',
        risk: 'safe',
        title: 'Compact JSON data ' + posix.basename(path),
        evidence: [
          'Valid UTF-8 JSON before and after. Only whitespace outside strings removed.',
          before.length +
            ' → ' +
            after.length +
            ' bytes. Key order, duplicates and number spellings preserved.',
        ],
        edits: [{ path, start: 0, end: text.length, replacement: after.toString('utf8') }],
      })
    }
  }
  if (options.signal) await setImmediate()
  options.signal?.throwIfAborted()
  if (skipped) project.warnings.push('Asset optimization limits reached. Skipped ' + skipped + ' file(s).')
  return edits
}
