import { hash } from 'node:crypto'
import { posix } from 'node:path'
import { decodeEscapes } from '../inventory/literals.js'
import type { Project } from '../model.js'

const sidecar = /\.(?:asc|sig|(?:md5|sha(?:1|224|256|384|512)?)(?:sum)?|minisig)$/i
const manifest =
  /(?:^|\/)(?:sw\.[cm]?[jt]s|(?:precache|service[-_]?worker|(?:asset|build)[-_]?manifest|integrity)[^/]*\.(?:[cm]?[jt]s|json|txt|ya?ml)|(?:checksums?|(?:md5|sha\d*)sums?)(?:\.(?:json|txt))?)$/i
const marker =
  /(?:\b(?:revision|integrity|checksum|sha(?:1|256|384|512)|md5)["']?\s*[:=]|__precacheManifest|precacheAndRoute\s*\()/i

/** Skip common hex and mixed-case bundler digests in file or directory names. */
function hashedPath(path: string) {
  if (/(?:^|[-_./])[a-f0-9]{8,}(?:[-_./]|$)/i.test(path)) return true
  for (const match of path.matchAll(/(?:^|[./-])([A-Za-z0-9_-]{8,16})(?=[./]|$)/g)) {
    const token = match[1]
    if (/[A-Z]/.test(token) && /[a-z]/.test(token) && /\d/.test(token)) return true
  }
  return false
}

function filenames(text: string, names: Set<string>, protectedNames: Set<string>) {
  const decoded = decodeEscapes(text)
    .replace(/(?:%[0-9a-f]{2})+/gi, (value) => {
      try {
        return decodeURIComponent(value)
      } catch {
        return value
      }
    })
    .normalize()
    .toLowerCase()
  for (const match of decoded.matchAll(/[^/\\<>"'\x60?&#=()\[\]{},:\r\n]+/g)) {
    const token = match[0].trim().replace(/^[a-f0-9]{32,128}\s+\*?/, '')
    if (names.has(token)) protectedNames.add(token)
  }
}

/** Retain references from protected consumers too. Index them once rather
 * than searching the project again for each candidate. Limit SRI storage. */
export function integrityGuard(project: Project, protectedPaths: Set<string>) {
  const names = new Set(project.files.map((file) => posix.basename(file.path).normalize().toLowerCase()))
  const digests = new Set(project.files.map((file) => file.hash))
  const protectAll = () => {
    for (const { path } of project.files) protectedPaths.add(path)
    return undefined
  }
  const protectedNames = new Set<string>()
  const signed = new Set<string>()
  const referenced = new Set<string>()
  const sha384 = new Set<string>()
  const sha512 = new Set<string>()
  for (const { path, ext, text } of project.files) {
    if (sidecar.test(path)) signed.add(path.slice(0, -ext.length).toLowerCase())
    const knownManifest = manifest.test(path)
    if (text === null) {
      if (knownManifest) return protectAll()
      continue
    }
    if (knownManifest || marker.test(text)) filenames(text, names, protectedNames)
    for (const m of text.matchAll(/\b(?:sha(256|384|512)-([a-z0-9+/_-]{43,86})={0,2}|([a-f0-9]{64})\b)/gi)) {
      if (m[3]) {
        const hex = m[3].toLowerCase()
        if (digests.has(hex)) referenced.add(hex)
      } else {
        const bytes = Buffer.from(m[2], 'base64')
        if (bytes.length * 8 !== Number(m[1])) continue
        if (m[1] === '256') {
          const hex = bytes.toString('hex')
          if (digests.has(hex)) referenced.add(hex)
        } else {
          const set = m[1] === '384' ? sha384 : sha512
          set.add(bytes.toString('base64'))
          if (sha384.size + sha512.size > 32768) return protectAll()
        }
      }
    }
  }
  for (const { path, hash: digest } of project.files) {
    if (
      hashedPath(path) ||
      signed.has(path.toLowerCase()) ||
      protectedNames.has(posix.basename(path).normalize().toLowerCase()) ||
      referenced.has(digest)
    )
      protectedPaths.add(path)
  }
  if (!sha384.size && !sha512.size) return {}
  const matches = (bytes: Buffer) =>
    (sha384.size > 0 && sha384.has(hash('sha384', bytes, 'base64'))) ||
    (sha512.size > 0 && sha512.has(hash('sha512', bytes, 'base64')))
  return { matches }
}
