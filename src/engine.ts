import { basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { discover, type DiscoveryOptions } from './discover.js'
import { changesFor, digest, fingerprint, normalize, select } from './edits.js'
import { languageFor, languages } from './languages/registry.js'
import type { Finding, Kind, Project, Proposal, Session, Verification, VerifyOptions } from './model.js'
import { verify } from './verify/index.js'
import { supplementalInputs } from './verify/workspace.js'
import { commit } from './transaction/index.js'
import { profile, profileKey, type ScanProfile } from './scope.js'

export const VERSION = '1.5.0'
export const kinds: Kind[] = ['code', 'file', 'dep', 'asset', 'duplicate', 'simplify']
export interface ScanOptions extends DiscoveryOptions, ScanProfile {
  only?: Kind[]
  progress?: (message: string) => void
  cache?: boolean
}
export interface Summary {
  name: string
  files: number
  bytes: number
  protected: number
  languages: Record<string, number>
  eligible: number
  estimatedBytes: number
  review: number
}
export interface Analysis {
  /** Dedicated export analysis is review-only and uses separate ID lookup. */
  mode?: 'surface'
  project: Project
  fingerprint: string
  summary: Summary
  findings: Finding[]
  elapsedMs: number
  cached: boolean
  options: ScanOptions
}

export function summarize(project: Project, findings: Finding[]): Summary {
  const selected = select(findings)
  const counts = new Map<string, number>()
  let bytes = 0,
    protectedFiles = 0
  for (const f of project.files) {
    bytes += f.bytes
    if (f.protected) protectedFiles++
    const lang = languageFor(f.path)
    const name = lang
      ? languages[lang].name
      : /^\.[cm]?tsx?$/.test(f.ext)
        ? 'TypeScript'
        : /^\.[cm]?jsx?$/.test(f.ext)
          ? 'JavaScript'
          : undefined
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return {
    name: basename(project.root),
    files: project.files.length,
    bytes,
    protected: protectedFiles,
    languages: Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1])),
    eligible: selected.length,
    estimatedBytes: selected.reduce((n, f) => n + f.bytes, 0),
    review: findings.filter((f) => f.risk === 'review').length,
  }
}

export async function analyze(project: Project, options: ScanOptions) {
  const { graph, assets, deps, deep, entries } = profile(options)
  const include = (...names: Kind[]) => !options.only || names.some((k) => options.only!.includes(k))
  const stage = (message: string) => {
    options.signal?.throwIfAborted()
    options.progress?.(message)
  }
  const findings: Proposal[][] = []
  if (include('code', 'file')) {
    if (project.files.some((f) => /\.[cm]?[jt]sx?$/.test(f.ext))) {
      stage('Tracing JavaScript and TypeScript symbols')
      const { analyzeSemantic, withCompiler } = await import('./semantic/index.js')
      if (graph) {
        const { analyzeGraph } = await import('./graph/index.js')
        const config = { entries, only: options.only, signal: options.signal }
        if (include('code')) {
          await withCompiler(project, async (session) => {
            const local = await analyzeSemantic(project, ['code'], session)
            stage('Tracing entry points and module reachability')
            const linked = await analyzeGraph(project, config, session)
            const removed = new Set(
              linked.flatMap((f) => f.edits?.filter((e) => 'delete' in e).map((e) => e.path) ?? []),
            )
            findings.push(
              linked,
              local.filter((f) => !removed.has(f.path)),
            )
          })
        } else findings.push(await analyzeGraph(project, config))
      } else findings.push(await analyzeSemantic(project, options.only))
    } else if (graph && entries?.length) {
      throw new Error('No matching JS/TS entry points found. Check --entry paths.')
    }
    if (project.files.some((f) => languageFor(f.path))) {
      stage('Mapping functions and modules')
      const { analyzeLanguages } = await import('./languages/index.js')
      findings.push(await analyzeLanguages(project, deep))
    }
  }
  if (include('asset', 'dep', 'duplicate')) {
    stage('Checking manifests and assets')
    const { analyzeInventory } = await import('./inventory/index.js')
    let inventory = analyzeInventory(project, options.only)
    if (deps && include('dep')) {
      stage('Resolving npm lockfile dependencies')
      const { analyzeDependencies } = await import('./deps/index.js')
      const npm = inventory.filter((f) => f.rule === 'inventory.unused-npm')
      findings.push(analyzeDependencies(project, npm))
      inventory = inventory.filter((f) => f.rule !== 'inventory.unused-npm')
    }
    const optimize = assets && include('asset')
    if (optimize || inventory.some((f) => f.edits?.some((edit) => 'delete' in edit))) {
      stage(optimize ? 'Checking lossless image and data savings' : 'Checking asset integrity')
      const { analyzeAssetOptimizations, protectedAssets } = await import('./assets/index.js')
      const protectedPaths = optimize ? new Set<string>() : await protectedAssets(project, options.signal)
      const optimized = optimize
        ? await analyzeAssetOptimizations(
            project,
            { signal: options.signal, progress: options.progress },
            protectedPaths,
          )
        : []
      const optimizedPaths = new Set(optimized.map((f) => f.path))
      inventory = inventory
        .filter((f) => !f.edits?.some((e) => 'delete' in e && optimizedPaths.has(e.path)))
        .map((finding) => {
          if (!finding.edits?.some((edit) => 'delete' in edit && protectedPaths.has(edit.path)))
            return finding
          const { edits: _, ...rest } = finding
          return {
            ...rest,
            risk: 'review',
            evidence: [...rest.evidence, 'Asset integrity protection prevents automatic removal.'],
          }
        })
      findings.push(optimized)
    }
    findings.push(inventory)
  }
  if (include('duplicate', 'simplify')) {
    stage('Comparing function bodies')
    const { analyzeReductions } = await import('./reduce/index.js')
    findings.push(
      await analyzeReductions(project, {
        similar: deep && include('duplicate'),
        concise: deep && include('simplify'),
        signal: options.signal,
      }),
    )
  }
  stage('Ranking independent changes')
  return normalize(
    project,
    findings.flat().filter((p) => include(p.kind)),
  )
}

/** Reads the tree once. Cache hits are allowed for presentation only. */
export async function scan(directory: string, options: ScanOptions = {}): Promise<Analysis> {
  options = { ...options, ...profile(options) }
  const start = performance.now()
  options.progress?.('Reading project files')
  const project = await discover(directory, options)
  const key = fingerprint(project)
  let cached = false
  let findings: Finding[] | undefined
  if (options.cache) {
    const { readCache, writeCache } = await import('./cache.js')
    const cacheKey = digest(
      JSON.stringify([VERSION, key, project.warnings, options.only, profileKey(options)]),
    )
    const value = readCache(project.root, cacheKey)
    if (value) {
      project.warnings = value.warnings
      findings = value.findings
      cached = true
    } else {
      findings = await analyze(project, options)
      writeCache(project.root, cacheKey, { findings, warnings: project.warnings })
    }
  } else findings = await analyze(project, options)
  project.warnings = [...new Set(project.warnings)]
  return {
    project,
    summary: summarize(project, findings),
    findings,
    options,
    fingerprint: key,
    cached,
    elapsedMs: Math.round(performance.now() - start),
  }
}

/** Return only public evidence and metadata. No file contents or internal edit instructions. */
export function report(analysis: Analysis) {
  const {
    fingerprint,
    summary,
    findings,
    elapsedMs,
    cached,
    project: { warnings },
  } = analysis
  return {
    version: VERSION,
    ...(analysis.mode ? { mode: analysis.mode } : {}),
    ...profile(analysis.options),
    fingerprint,
    summary,
    findings: findings.map(({ edits: _, ...f }) => f),
    warnings,
    elapsedMs,
    cached,
  }
}

export interface CheckedPlan {
  verification: Verification
  accepted: Finding[]
  bytes: number
  receipt: string
}
// Receipts are single-use, in-process capabilities. Never accept a deserialized plan.
const verified = new WeakMap<
  CheckedPlan,
  { token: string; supplement: ReturnType<typeof supplementalInputs> }
>()
function seal(analysis: Analysis, accepted: Finding[]) {
  const changes = changesFor(analysis.project, accepted)
  return digest(
    JSON.stringify([
      analysis.project.root,
      analysis.fingerprint,
      accepted.map((f) => [f.id, f.bytes]),
      changes.map((c) => [c.path, c.hash, c.after === null ? null : digest(c.after)]),
    ]),
  )
}

export async function check(
  analysis: Analysis,
  ids: string[] | undefined,
  options: VerifyOptions,
): Promise<CheckedPlan> {
  if (analysis.cached) throw new Error('Verification needs a fresh scan. Omit --cache.')
  // Progress callbacks and UI code can still hold references to the original scan.
  const candidates = structuredClone(select(analysis.findings, ids))
  const project = {
    ...analysis.project,
    files: analysis.project.files.map((file) => ({ ...file })),
    warnings: [...analysis.project.warnings],
  }
  analysis = { ...analysis, project }
  if (fingerprint(project) !== analysis.fingerprint)
    throw new Error('Project changed before verification. Rescan first.')
  if (candidates.length) {
    const changes = changesFor(analysis.project, candidates)
    if (changes.some((c) => /\.[cm]?[jt]sx?$/i.test(c.path))) {
      options.onProgress?.('Checking proposed edits with the TypeScript compiler')
      const { checkSyntax } = await import('./semantic/index.js')
      const issues = await checkSyntax(analysis.project, changes)
      if (issues.length)
        throw new Error('Proposed edits introduce compiler errors: ' + issues.slice(0, 5).join('\n'))
    }
    for (const change of changes) {
      if (change.after && languageFor(change.path)) {
        const { visitSyntax } = await import('./languages/parser.js')
        await visitSyntax(change.path, change.after.toString('utf8'), () => {})
      }
      if (change.after && /(?:^|\/)package\.json$/.test(change.path))
        JSON.parse(change.after.toString('utf8').replace(/^\uFEFF/, ''))
    }
  }
  const supplement = supplementalInputs(project, options.signal)
  const verification = await verify(analysis.project, candidates, options, supplement)
  const accepted = select(candidates, verification.accepted)
  const bytes = accepted.reduce((n, f) => n + f.bytes, 0)
  const plan = { verification, accepted, bytes, receipt: randomUUID() }
  if (verification.baseline.ok && accepted.length)
    verified.set(plan, { token: seal(analysis, accepted), supplement })
  return plan
}

/** Recheck the project including protected files between verification and delivery. */
export async function deliver(analysis: Analysis, checked: CheckedPlan): Promise<Session> {
  const { verification, bytes } = checked
  const accepted = structuredClone(checked.accepted)
  const expected = verified.get(checked)
  verified.delete(checked)
  if (
    analysis.cached ||
    !verification.baseline.ok ||
    !accepted.length ||
    !verification.trials.some(
      (t) => t.check.ok && JSON.stringify(t.ids) === JSON.stringify(accepted.map((f) => f.id)),
    )
  )
    throw new Error('No verified changes to apply.')
  if (
    !expected ||
    seal(analysis, accepted) !== expected.token ||
    bytes !== accepted.reduce((n, f) => n + f.bytes, 0)
  )
    throw new Error('Verified plan changed or receipt already used. Verify again.')
  const current = await discover(analysis.project.root, analysis.options)
  if (fingerprint(current) !== analysis.fingerprint)
    throw new Error('Project changed after scan. Rescan and verify again.')
  const changes = changesFor(current, accepted)
  if (seal({ ...analysis, project: current }, accepted) !== expected.token)
    throw new Error('Verified changes no longer match. Verify again.')
  await expected.supplement.assertCurrent()
  analysis.options.signal?.throwIfAborted()
  return commit(current.root, changes, accepted.length + ' verified change(s), ' + bytes + ' bytes removed')
}
