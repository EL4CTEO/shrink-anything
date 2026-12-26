import type { dependencyImpact } from '../deps/index.js'
import { installPath, manifestPath, nameOf, readLock } from '../deps/lock.js'
import type { Analysis } from '../engine.js'

type Impact = Awaited<ReturnType<typeof dependencyImpact>>
interface Declaration {
  name: string
  manifest: string
  line: number
  install: number
}

interface Group {
  id: string
  bytes: number
  declarations: Declaration[]
  paths: number
}

function reason(evidence: string[]) {
  // Reasons can include private paths. Export only a classification.
  const text = evidence.at(-1) ?? ''
  if (/incomplete|unreadable|no readable/i.test(text)) return 'Incomplete scan'
  if (/\bscripts?\b|command|install hook/i.test(text)) return 'Script or command'
  if (/peer|optional|platform/i.test(text)) return 'Peer or special install'
  if (/private|published/i.test(text)) return 'Published package'
  if (/workspace|hoisted|shared|still needs/i.test(text)) return 'Shared install'
  if (/computed|convention/i.test(text)) return 'Indirect loading'
  if (/lock|package manager/i.test(text)) return 'Lockfile or package manager'
  return 'Usage requires review'
}

/** Do not serialize source, raw warnings, patches or the checkout root. An ID
 * selection can contain fewer groups than the original dependency scan. */
export function dependencyData(analysis: Analysis, impact: Impact) {
  const groups: Group[] = []
  const paths = new Map<string, number>()
  const packages = impact.packages.map((pkg, index) => {
    const valid = installPath(pkg.path)
    if (valid) paths.set(pkg.path, index)
    return {
      name: valid ? nameOf(pkg.path) : 'Unknown package',
      version: /^[\w.+-]+$/.test(pkg.version) ? pkg.version : '',
      path: valid ? pkg.path : '',
      bytes: pkg.installedBytes,
      group: -1,
      parent: -1,
      direct: false,
    }
  })
  const review = []
  const roots: number[] = []
  // Two workspaces can declare the same name at different locked versions.
  // Resolve by owning manifest and edge, never by package name alone.
  const lock = packages.length ? readLock(analysis.project) : undefined
  const declarationsByOwner = new Map<string, Map<string, number>>()
  if (lock) {
    for (const owner of lock.owners.keys()) {
      const installs = new Map<string, number>()
      for (const edge of lock.packages.get(owner)!.edges) {
        const index = paths.get(edge.target)
        if (index !== undefined) installs.set(edge.name, index)
      }
      declarationsByOwner.set(owner ? owner + '/package.json' : 'package.json', installs)
    }
  }
  for (const f of analysis.findings) {
    if (f.kind !== 'dep' || !manifestPath(f.path)) continue
    const id = /^[a-f0-9]{12}$/.test(f.id) ? f.id : ''
    if (f.risk === 'review' && f.rule === 'inventory.unused-npm') {
      const name =
        f.name && f.name.split(', ').every((item) => /^(?:@[\w.-]+\/)?[\w.-]+$/.test(item))
          ? f.name
          : 'Unnamed declaration'
      review.push({ name, path: f.path, line: f.line, id, reason: reason(f.evidence) })
      continue
    }
    if (f.risk !== 'safe' || f.rule !== 'deps.npm-prune') continue
    const direct = new Set<number>()
    const declarations: Declaration[] = []
    for (const location of [f, ...(f.related ?? [])]) {
      if (!manifestPath(location.path)) continue
      const install = declarationsByOwner.get(location.path)?.get(location.name?.split(', ', 1)[0] ?? '')
      if (install === undefined) continue
      direct.add(install)
      declarations.push({
        name: packages[install].name,
        manifest: location.path,
        line: location.line,
        install,
      })
    }
    if (!direct.size) continue
    for (const index of direct) {
      packages[index].direct = true
      packages[index].group = groups.length
      roots.push(index)
    }
    groups.push({ id, bytes: f.bytes, declarations, paths: 0 })
  }

  // Multi-source BFS gives one shortest dependency chain. Keep a single
  // parent index per path, even in cyclic or highly shared dependency graphs.
  const direct = roots.length
  if (lock && direct && direct < packages.length) {
    for (const index of roots) {
      const current = packages[index]
      for (const edge of lock.packages.get(current.path)?.edges ?? []) {
        const child = paths.get(edge.target)
        if (child === undefined || packages[child].group !== -1) continue
        packages[child].parent = index
        packages[child].group = current.group
        roots.push(child)
      }
    }
  }
  for (const pkg of packages) if (pkg.group !== -1) groups[pkg.group].paths++
  return { packages, groups, review, direct, measuredBytes: impact.measuredBytes }
}
