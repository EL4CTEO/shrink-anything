import { clean, size } from '../display.js'
import { compare } from '../edits.js'
import { isRecord } from '../inventory/literals.js'
import { nodeNpm, packArchive } from './archive.js'
import { classify } from './classify.js'
import { parseManifest } from './manifest.js'
import { packReviewKinds, type PackFile, type PackGroup, type PackOptions, type PackReport } from './model.js'
import { matchesPlan, planPatch } from './plan.js'
import { protect } from './protect.js'
import { inPackageCopy, readText, writeTrial } from './snapshot.js'

export { packReviewKinds }
export type { PackFile, PackGroup, PackOptions, PackReport, PackReviewKind, PackSize } from './model.js'

function groups(files: PackFile[]) {
  const grouped = new Map<string, PackGroup>()
  for (const { action, category, bytes } of files) {
    const key = action + '/' + category
    const group = grouped.get(key) ?? { action, category, files: 0, bytes: 0 }
    group.files++
    group.bytes += bytes
    grouped.set(key, group)
  }
  return [...grouped.values()].sort(
    (a, b) => b.bytes - a.bytes || compare(a.category, b.category) || compare(a.action, b.action),
  )
}

/** Pack an already built npm package, trial a packaging-only patch, and
 * return the proposal only if npm confirms exactly the expected exclusions. */
export async function optimizePack(directory: string, options: PackOptions = {}): Promise<PackReport> {
  if (
    options.review !== undefined &&
    (!Array.isArray(options.review) || options.review.some((kind) => !packReviewKinds.includes(kind)))
  )
    throw new Error('Review kinds must be selected from ' + packReviewKinds.join(', ') + '.')
  if (
    options.timeoutMs !== undefined &&
    (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 2_147_483_647)
  )
    throw new Error('Expected a positive npm pack timeout in milliseconds.')
  const review = new Set(options.review)
  const { signal } = options
  signal?.throwIfAborted()
  const npm = await nodeNpm()
  return inPackageCopy(directory, signal, async (copy) => {
    const text = await readText(copy.cwd, 'package.json')
    const pkg = parseManifest(text)
    const { manifest } = pkg
    const { name, version, scripts } = manifest
    const warnings: string[] = []
    if (manifest.private === true) warnings.push('This package is marked private.')
    if (
      isRecord(scripts) &&
      ['prepack', 'prepare', 'postpack', 'prepublishOnly'].some((key) => Object.hasOwn(scripts, key))
    )
      warnings.push('Packaging hooks are disabled. They may change what a release ships.')
    const before = await packArchive(copy, npm, manifest, 'before', options)
    const files = before.files.map((file) => classify(file, review))
    const missing = await protect(copy.cwd, files, manifest, signal)
    const start = {
      name,
      version,
      npmVersion: npm.version,
      warnings,
      files,
      before: before.size,
      beforeIntegrity: before.integrity,
    }

    function unchanged(reason?: string): PackReport {
      if (reason) {
        warnings.push(reason)
        for (const file of files) if (file.action === 'exclude') file.action = 'review'
      }
      return {
        ...start,
        status: reason ? 'blocked' : 'unchanged',
        groups: groups(files),
        patch: '',
        after: before.size,
        afterIntegrity: before.integrity,
        saved: { files: 0, bytes: 0, gzipBytes: 0 },
      }
    }
    if (missing.length)
      return unchanged('Missing entry points for ' + missing.join(', ') + '. Build the package first.')
    if (!files.some((file) => file.action === 'exclude')) return unchanged()
    const plan = await planPatch(copy, files, text, pkg)
    if (!plan) return unchanged('Too many individual packaging rules. Try fewer review categories.')
    if (plan.fallback)
      warnings.push('The new .npmignore copies active .gitignore rules. Keep both lists in sync.')
    await writeTrial(copy, plan.target, plan.after, signal)
    const after = await packArchive(copy, npm, manifest, 'after', options)
    const manifestBytes = plan.target === 'package.json' ? Buffer.byteLength(plan.after) : undefined
    if (!matchesPlan(after, files, manifestBytes))
      return unchanged(
        'npm packed a different set of files, sizes or modes than expected. No patch exported.',
      )
    const saved = {
      files: before.size.files - after.size.files,
      bytes: before.size.bytes - after.size.bytes,
      gzipBytes: before.size.gzipBytes - after.size.gzipBytes,
    }
    if (saved.bytes <= 0 || saved.gzipBytes <= 0)
      return unchanged('The proposal did not shrink both the tarball and its unpacked contents.')
    if (manifestBytes !== undefined)
      files.find((file) => file.path === 'package.json')!.afterBytes = manifestBytes
    return {
      ...start,
      status: 'proposed',
      groups: groups(files),
      patch: plan.patch,
      target: plan.target,
      after: after.size,
      afterIntegrity: after.integrity,
      saved,
    }
  })
}

export function renderPack(report: PackReport, limit = 12): string {
  const { name, version, npmVersion, before, after, saved, status } = report
  const change = (key: 'bytes' | 'gzipBytes') => {
    const percent = saved[key] > 0 ? ', ' + ((100 * saved[key]) / before[key]).toFixed(1) + '%' : ''
    return size(before[key]) + ' → ' + size(after[key]) + '  (' + size(saved[key]) + ' saved' + percent + ')'
  }
  const lines = [
    clean(name + '@' + version) + '  ·  npm ' + clean(npmVersion) + '  ·  offline, scripts disabled',
    'Tarball   ' + change('gzipBytes'),
    'Unpacked  ' + change('bytes'),
    'Files     ' + before.files + ' → ' + after.files,
    '',
    status === 'proposed'
      ? 'Review the proposed ' + clean(report.target!) + ' patch. No project files changed.'
      : status === 'blocked'
        ? 'Patch withheld.'
        : 'No eligible exclusions selected.',
  ]
  for (const group of report.groups)
    if (group.action !== 'keep')
      lines.push(
        '  ' +
          group.action +
          '  ' +
          clean(group.category) +
          '  ·  ' +
          group.files +
          (group.files === 1 ? ' file  ·  ' : ' files  ·  ') +
          size(group.bytes),
      )
  const changes = report.files
    .filter((file) => file.action !== 'keep')
    .sort((a, b) => compare(a.action, b.action) || b.bytes - a.bytes || compare(a.path, b.path))
  if (changes.length && limit > 0) lines.push('')
  for (const file of changes.slice(0, Math.max(0, limit)))
    lines.push(
      '  ' + file.action + '  ' + size(file.bytes) + '  ' + clean(file.path) + '  ·  ' + clean(file.reason),
    )
  if (changes.length > limit) lines.push('  Use --json for the full inventory and reasons.')
  const referenced = report.files.filter((file) => file.category === 'referenced')
  if (referenced.length)
    lines.push(
      '  Kept ' +
        referenced.length +
        (referenced.length === 1 ? ' file. ' : ' files. ') +
        clean(referenced[0].reason),
    )
  const kinds = packReviewKinds.filter((kind) =>
    report.groups.some((g) => g.action === 'review' && g.category === kind),
  )
  if (kinds.length && status !== 'blocked')
    lines.push('', 'To measure selected review categories, use --review ' + kinds.join(',') + '.')
  for (const warning of report.warnings) lines.push('Warning  ' + clean(warning))
  return lines.join('\n')
}
