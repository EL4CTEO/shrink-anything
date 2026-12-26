import { createReadStream } from 'node:fs'
import { basename, join } from 'node:path'

// Preserve the logical names of chunks even when Rollup, esbuild or webpack
// rotates a content hash. Never conflate different directories or extensions.
// Unknown schemes stay exact. Matching all other paths is intentionally strict.
function identity(path: string) {
  if (/\.(?:x?html?|webmanifest)$/i.test(path)) return path
  return path.replace(
    /([.-])([0-9a-f]{8,64}|[\w-]{8})(?=\.\w+(?:\.(?:map|gz|br))?$)/i,
    (match: string, sep: string, token: string) =>
      /^[a-f\d]+$/i.test(token) ||
      /^[A-Z2-7]{8}$/.test(token) ||
      (/[A-Z]/.test(token) && /[a-z0-9]/.test(token))
        ? sep + '\0'
        : match,
  )
}

export async function checkArtifacts(
  root: string,
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
  signal?: AbortSignal,
) {
  // Reserve exact path matches before permitting a renamed chunk to replace
  // a missing one. Two former chunks cannot spend the same new file.
  const remaining = new Map<string, { files: number; nonempty: number }>()
  for (const [path, bytes] of after) {
    if (before.has(path)) continue
    const name = identity(path)
    const group = remaining.get(name) ?? { files: 0, nonempty: 0 }
    group.files++
    if (bytes) group.nonempty++
    remaining.set(name, group)
  }
  const gone = new Set<string>()
  for (const [path, size] of before) {
    const current = after.get(path)
    if (current !== undefined) {
      if (size && !current) throw new Error('Build artifact became empty: ' + path)
      continue
    }
    const group = remaining.get(identity(path))
    if (!group?.files || (size && !group.nonempty)) throw new Error('Missing build artifact: ' + path)
    if (size || group.nonempty === group.files) group.nonempty--
    group.files--
    gone.add(basename(path))
  }
  if (!gone.size) return
  for (const path of after.keys()) gone.delete(basename(path))
  if (!gone.size) return

  // Changing a chunk name without updating its literal consumers would still
  // break the build. Inspect literal names with bounded memory. Dynamic imports,
  // URLs built at runtime and network behavior still need application tests.
  let overlap = 1
  for (const name of gone) overlap = Math.max(overlap, name.length + 1)
  for (const path of after.keys()) {
    if (!/\.(?:x?html?|webmanifest|json|css|[cm]?js)$/i.test(path)) continue
    let tail = ''
    for await (const chunk of createReadStream(join(root, path), { encoding: 'utf8', signal })) {
      const text = tail + chunk
      for (const token of text.matchAll(/[\w.-]+/g)) {
        if (gone.has(token[0])) throw new Error('Stale build reference in ' + path + ': ' + token[0])
      }
      tail = text.slice(-overlap)
    }
  }
}
