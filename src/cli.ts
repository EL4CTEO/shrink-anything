#!/usr/bin/env node
import { Command, CommanderError, Help, InvalidArgumentError } from 'commander'
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { createRequire } from 'node:module'
import {
  check,
  deliver,
  kinds,
  report,
  scan,
  summarize,
  VERSION,
  type Analysis,
  type ScanOptions,
} from './engine.js'
import { select } from './edits.js'
import {
  clean,
  colorDiff,
  evidence,
  fit,
  heading,
  listing,
  palette,
  patch,
  size,
  ttyColor,
  verdict,
  warnings,
} from './display.js'
import { history, recover, undo } from './transaction/index.js'
import type { Kind } from './model.js'
import { profile } from './scope.js'
import { newFile, registerInspections } from './inspect-cli.js'

const raw = process.argv.slice(2)
const split = raw.indexOf('--')
const flags = split < 0 ? raw : raw.slice(0, split)
const argv = split < 0 ? [] : raw.slice(split + 1)
const json = flags.includes('--json')
const p = palette(ttyColor() && !json)
const cli = new Command('shrink-anything')
const write = (s: string) => process.stdout.write(s.endsWith('\n') ? s : s + '\n')
const output = (data: unknown, text: string) => write(json ? JSON.stringify(data) : text)
const controller = new AbortController()
const interactive = process.stdin.isTTY && process.stdout.isTTY && !json && process.env.TERM !== 'dumb'
function numberIn(min: number, max: number) {
  return (value: string) => {
    const n = Number(value)
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max)
      throw new InvalidArgumentError('Expected ' + min + ' through ' + max + '.')
    return n
  }
}
function collect(value: string, all: string[] = []) {
  return [...all, value]
}
function selectedKinds(value: string) {
  const values = value.split(',').map((s) => s.trim()) as Kind[]
  for (const name of values)
    if (!kinds.includes(name)) throw new InvalidArgumentError('Choose from ' + kinds.join(', ') + '.')
  return [...new Set(values)]
}
const progress = (message: string) => {
  if (process.stderr.isTTY && !json && !cli.opts().quiet) process.stderr.write('  · ' + clean(message) + '\n')
}
function scanOptions(): ScanOptions {
  const { exclude, only, deep, graph, entry, deps, assets, full } = cli.opts()
  return {
    exclude,
    only,
    ...profile({ deep, graph, entries: entry, deps, assets, full }),
    signal: controller.signal,
    progress,
  }
}
function verifyOptions() {
  const { timeout, maxRuns } = cli.opts()
  return { argv, maxRuns, timeoutMs: 1000 * timeout, signal: controller.signal, onProgress: progress }
}
async function buildOptions(opts: { measure?: string; minSaved?: string; minGzipSaved?: string }) {
  const { measure, minSaved, minGzipSaved } = opts
  if (measure === undefined && (minSaved !== undefined || minGzipSaved !== undefined))
    throw new Error('Savings thresholds require --measure <path>.')
  if (measure === undefined) return {}
  const { byteLimit } = await import('./budget.js')
  return {
    measure,
    minSaved: minSaved !== undefined ? byteLimit(minSaved, '--min-saved', true) : 0,
    minGzipSaved: minGzipSaved !== undefined ? byteLimit(minGzipSaved, '--min-gzip-saved', true) : undefined,
  }
}
function root() {
  return resolve(cli.opts().dir)
}
function ids(): string[] | undefined {
  const ids: string[] | undefined = cli.opts().id?.flatMap((id: string) => id.split(','))
  if (ids?.some((id) => !/^[a-f0-9]{12}$/.test(id))) throw new Error('Use the 12-character ID from scan.')
  return ids
}
async function selectedIds(a: Analysis, file?: string) {
  if (file === undefined) return ids()
  if (cli.opts().id !== undefined) throw new Error('Choose --from-plan or --id.')
  return (await import('./handoff.js')).fromPlan(file, a)
}
function needCheck() {
  if (!argv.length)
    throw new Error(
      'Supply a trusted check after --, for example -- npm test. Use plan for a read-only preview.',
    )
}
function validateThreshold(value?: string) {
  if (value !== undefined && !['safe', 'any'].includes(value))
    throw new Error('--fail-on must be safe or any.')
}
async function inspectSurface() {
  const options = scanOptions()
  if (options.only && (options.only.length !== 1 || options.only[0] !== 'code'))
    throw new Error('Surface inspects JS/TS exports. Omit --only or use --only code.')
  const { surface } = await import('./surface/index.js')
  return surface(root(), options)
}

cli
  .version(VERSION, '-V, --version')
  .description('Find unused code, test changes and measure what ships.')
  .option('--help-all', 'list every command and shared option')
  .option('-C, --dir <path>', 'project directory', '.')
  .option('--json', 'machine-readable output')
  .option('-q, --quiet', 'hide progress')
  .option('--exclude <glob>', 'protect matches but keep them as usage evidence, repeatable', collect)
  .option('--only <kinds>', 'comma-separated ' + kinds.join(', '), selectedKinds)
  .option('--full', 'run all static passes, including graph, deps and assets')
  .option('--deep', 'check private code, imports and near duplicates across languages')
  .option('--graph', 'trace JS/TS entry points and unreachable module groups')
  .option('--entry <path>', 'add a JS/TS entry point, repeatable, implies --graph', collect)
  .option('--deps', 'check private npm projects with lockfile updates')
  .option('--assets', 'try lossless PNG and JSON data reductions')
  .option('--id <ids>', 'select one or more comma-separated IDs, repeatable', collect)
  .option('--max-runs <n>', 'maximum trials after the baseline', numberIn(1, 1000), 20)
  .option('--timeout <seconds>', 'time limit per check', numberIn(1, 86400), 120)
  .showHelpAfterError(false)
  .exitOverride()
  .configureOutput({ writeErr: () => {} })
  .addHelpText('before', '\n  ' + heading(p) + '\n')

cli
  .command('scan')
  .description('List findings without running project code')
  .option('--limit <n>', 'number of rows to display', numberIn(1, 1000000), 15)
  .option('--cache', 'reuse the last report in .shrink/v1 after hashing all inputs')
  .option('--save-baseline <file>', 'create a CI baseline, e.g. .shrink-baseline.json')
  .option('--baseline <file>', 'show only new findings since this CI baseline')
  .option('--fail-on <risk>', 'exit 2 for eligible edits (safe) or any findings (any)')
  .action(async (opts) => {
    validateThreshold(opts.failOn)
    if (opts.failOn !== undefined && opts.cache)
      throw new Error('CI thresholds require a fresh scan. Omit --cache.')
    if (
      [opts.baseline !== undefined, opts.saveBaseline !== undefined, !!opts.cache].filter(Boolean).length > 1
    )
      throw new Error('Choose one of --cache, --baseline or --save-baseline.')
    const a = await scan(root(), { ...scanOptions(), cache: opts.cache })
    let baseline: { unchanged: number; resolved: number } | undefined
    let info = ''
    if (opts.saveBaseline !== undefined) {
      const { encodeBaseline } = await import('./baseline.js')
      await writeFile(opts.saveBaseline, encodeBaseline(a), { flag: 'wx' })
      info = 'Saved baseline to ' + clean(opts.saveBaseline)
    }
    if (opts.baseline !== undefined) {
      const { compareBaseline } = await import('./baseline.js')
      const file = await lstat(opts.baseline)
      if (!file.isFile() || file.size > 32 * 1024 * 1024)
        throw new Error('Expected a regular baseline file up to 32 MiB.')
      const { added, unchanged, resolved } = compareBaseline(a, await readFile(opts.baseline, 'utf8'))
      baseline = { unchanged, resolved }
      a.findings = added
      a.summary = summarize(a.project, added)
      info = added.length + ' new · ' + unchanged + ' unchanged · ' + resolved + ' resolved'
    }
    if (json) write(JSON.stringify({ ...report(a), baseline, savedBaseline: opts.saveBaseline }))
    else write(listing(a, p, opts.limit, process.stdout.columns ?? 100) + (info ? '\n' + info : ''))
    if ((opts.failOn === 'safe' && a.summary.eligible) || (opts.failOn === 'any' && a.findings.length))
      process.exitCode = 2
  })
registerInspections(cli, { root, scanOptions, output, p, limit: numberIn(1, 1000000) })
cli
  .command('watch')
  .description('Rescan after local changes and show what appeared or cleared')
  .option('--debounce <ms>', 'wait for a quiet period before rescanning', numberIn(50, 60000), 500)
  .option('--limit <n>', 'number of rows to display', numberIn(1, 1000000), 15)
  .addHelpText('after', '\nUse Ctrl+C to stop. With --json, each result occupies one line.\n')
  .action(async (opts) => {
    const { watch } = await import('./watch.js')
    if (!json) write(p.muted('  Watching ' + clean(root()) + '   ·   Ctrl+C to stop'))
    await watch(root(), { ...scanOptions(), debounceMs: opts.debounce }, ({ analysis, ...delta }) => {
      if (json) write(JSON.stringify({ ...report(analysis), ...delta }))
      else {
        if (!delta.initial)
          write(
            '  ' +
              p.warn('+' + delta.added + ' new') +
              '   ·   ' +
              p.accent(delta.resolved + ' resolved') +
              '   ·   ' +
              delta.unchanged +
              ' unchanged',
          )
        write(listing(analysis, p, opts.limit, process.stdout.columns ?? 100))
      }
    })
  })
cli
  .command('since [ref]')
  .description('Compare this working tree with a Git revision, defaulting to HEAD')
  .option('--limit <n>', 'number of rows to display', numberIn(1, 1000000), 15)
  .option('--fail-on <risk>', 'exit 2 for added or changed findings matching safe or any')
  .action(async (ref, opts) => {
    validateThreshold(opts.failOn)
    const { since, formatSince } = await import('./revision.js')
    const result = await since(root(), ref, scanOptions())
    if (json) write(JSON.stringify(result))
    else write(formatSince(result, p, opts.limit, process.stdout.columns ?? 100))
    if (opts.failOn) {
      const current = [...result.added, ...result.changed.map((pair) => pair.after)]
      if (current.some((item) => opts.failOn === 'any' || item.risk === 'safe')) process.exitCode = 2
    }
  })
cli
  .command('surface')
  .description('Review JS/TS exports without visible consumers')
  .option('--limit <n>', 'number of rows to display', numberIn(1, 1000000), 15)
  .option('--format <kind>', 'html, svg, markdown, sarif, json or agent')
  .option('--out <file>', 'create a new report file, defaulting to Markdown')
  .action(async (opts) => {
    if (opts.format === undefined && opts.out === undefined && !json) {
      const a = await inspectSurface()
      write(listing(a, p, opts.limit, process.stdout.columns ?? 100))
    } else await exportReport(opts, inspectSurface)
  })
cli
  .command('explain <finding>')
  .description('Show evidence, related symbols and diff')
  .option('--surface', 'look up a review ID from surface')
  .action(async (id, opts) => {
    const a = opts.surface ? await inspectSurface() : await scan(root(), scanOptions())
    const f = a.findings.find((f) => f.id === id)
    if (!f) throw new Error('Unknown or stale ID. Run ' + (opts.surface ? 'surface' : 'scan') + ' again.')
    const { edits: _, ...finding } = f
    output({ finding, diff: f.risk === 'safe' ? patch(a, [f]) : null }, evidence(a, f, p))
  })
cli
  .command('plan')
  .description('Preview independent edits without executing anything')
  .option('--from-plan <file>', 'reopen a saved selection and inspect the proposed diff')
  .option('--save-plan <file>', 'save selected IDs and project fingerprint outside this tree')
  .option('--patch <file>', 'export the proposed Git patch without running checks')
  .action(async (opts) => {
    if (opts.savePlan !== undefined && opts.patch !== undefined)
      throw new Error('Choose --save-plan or --patch.')
    if (opts.savePlan !== undefined && opts.fromPlan !== undefined)
      throw new Error('Choose --save-plan or --from-plan.')
    const a = await scan(root(), scanOptions())
    const items = select(a.findings, await selectedIds(a, opts.fromPlan))
    const diff = patch(a, items)
    const bytes = items.reduce((sum, f) => sum + f.bytes, 0)
    const selection = items.map((f) => f.id)
    if (opts.savePlan !== undefined) await (await import('./handoff.js')).savePlan(opts.savePlan, a, items)
    if (opts.patch !== undefined) await (await import('./handoff.js')).savePatch(opts.patch, a, items)
    const followup = selection.length
      ? '\nProject  ' +
        a.fingerprint +
        '\n' +
        (selection.length <= 24
          ? 'Selection  ' + selection.join(',')
          : 'Repeat this plan with the same filters and IDs plus --json to see all ' +
            selection.length +
            ' IDs.') +
        (opts.savePlan !== undefined
          ? '\nSaved plan to ' +
            clean(opts.savePlan) +
            '. Keep your scan options and use verify --from-plan <file> -- <check>.\n'
          : '\nFor the same selection, keep your scan options and use verify --expect <project> --id <selection> -- <check>.\n')
      : ''
    output(
      {
        fingerprint: a.fingerprint,
        ids: selection,
        bytes,
        diff,
        warnings: a.project.warnings,
        savedPlan: opts.savePlan,
        patch: opts.patch,
      },
      '\n' +
        heading(p) +
        '    ' +
        items.length +
        (items.length === 1 ? ' change · ' : ' changes · ') +
        size(bytes) +
        '\n\n' +
        (diff ? colorDiff(diff, p) : 'No eligible changes.') +
        '\n' +
        warnings(a, p).join('\n') +
        followup +
        (opts.patch !== undefined ? '\nSaved unverified patch to ' + clean(opts.patch) + '.' : '') +
        '\nOriginal files unchanged.',
    )
  })

for (const command of ['verify', 'cut']) {
  const apply = command === 'cut'
  const cmd = cli
    .command(command)
    .description(
      apply ? 'Verify and apply passing edits with undo' : 'Check proposed edits in disposable copies only',
    )
    .option('--expect <fingerprint>', 'require a matching project fingerprint from scan or plan')
    .option('--from-plan <file>', 'recheck the saved selection against this exact project and scope')
    .option('--measure <path>', 'require a fresh build output and reject raw size increases')
    .option('--min-saved <size>', 'require a minimum raw build reduction, e.g. 10KiB')
    .option('--min-gzip-saved <size>', 'require a minimum gzip reduction, e.g. 1KiB')
    .addHelpText('after', '\nExample  shrink-anything ' + command + ' -- npm test\n')
  if (apply) cmd.alias('go')
  else cmd.option('--patch <file>', 'export a Git patch containing only edits that passed')
  cmd.action(async (opts) => {
    needCheck()
    const gates = await buildOptions(opts)
    const a = await scan(root(), scanOptions())
    if (opts.expect !== undefined && opts.expect !== a.fingerprint)
      throw new Error('Project changed. Review a new plan.')
    if (!json) for (const w of warnings(a, p)) process.stderr.write(w + '\n')
    const selection = await selectedIds(a, opts.fromPlan)
    const plan = await check(a, selection, { ...verifyOptions(), ...gates })
    controller.signal.throwIfAborted()
    const session = apply && plan.accepted.length ? await deliver(a, plan) : undefined
    const v = plan.verification
    const savedPatch = v.baseline.ok && plan.accepted.length ? opts.patch : undefined
    if (savedPatch !== undefined) await (await import('./handoff.js')).savePatch(savedPatch, a, plan.accepted)
    if (json)
      write(
        JSON.stringify({
          version: VERSION,
          applied: !!session,
          session,
          bytes: plan.bytes,
          ...v,
          patch: savedPatch,
        }),
      )
    else {
      write(verdict(plan, p, session))
      if (plan.accepted.length && !apply) write(colorDiff(patch(a, plan.accepted), p))
      if (!a.summary.eligible) write('No eligible edits. Only the baseline was checked.')
      if (opts.patch !== undefined)
        write(
          savedPatch !== undefined
            ? 'Saved checked patch to ' + clean(savedPatch) + '.'
            : 'No edits passed. No patch written.',
        )
    }
    if (
      !v.baseline.ok ||
      v.rejected.length ||
      v.skipped.length ||
      ((gates.minSaved || gates.minGzipSaved) && !plan.accepted.length)
    )
      process.exitCode = 1
  })
}

cli
  .command('bundle <output>')
  .description('Try smaller imports against your real build and confirm the result twice')
  .option('--min-saved <size>', 'minimum raw reduction, at least one byte', '1')
  .option('--min-gzip-saved <size>', 'minimum gzip reduction', '0')
  .option('--expect <fingerprint>', 'require the reviewed inputs, accepted changes, tests and build outputs')
  .option('--patch <file>', 'save only a verified import patch outside the project')
  .option('--html <file>', 'save an offline build comparison outside the project')
  .option('--write', 'apply the verified result with undo')
  .addHelpText(
    'after',
    '\nExample  shrink-anything bundle dist -- npm run test-and-build\nUse a trusted command that emits a fresh output in each private copy.\n',
  )
  .action(async (measure, opts) => {
    needCheck()
    const flags = cli.opts()
    if (opts.html !== undefined && (opts.write || opts.patch !== undefined))
      throw new Error('Choose --html, --patch or --write per run.')
    if (flags.id || flags.only || flags.entry)
      throw new Error('Bundle verifies import groups together. Use --exclude to protect specific files.')
    const gates = await buildOptions({ ...opts, measure })
    if (!gates.minSaved) throw new Error('Bundle needs --min-saved of at least one byte.')
    const { optimizeBundle } = await import('./bundle/index.js')
    const result = await optimizeBundle(root(), {
      ...verifyOptions(),
      ...gates,
      measure,
      exclude: flags.exclude,
      expect: opts.expect,
      write: !!opts.write,
      patch: opts.patch,
    })
    if (opts.html !== undefined) {
      const { bundlePage } = await import('./explorer/bundle.js')
      await newFile(opts.html, root(), bundlePage(basename(root()), result))
    }
    if (json) write(JSON.stringify({ version: VERSION, ...result, html: opts.html }))
    else {
      const { bundleVerdict } = await import('./bundle/display.js')
      write(bundleVerdict(result, p) + (opts.html !== undefined ? '\n  Saved ' + clean(opts.html) : ''))
    }
    if (result.status !== 'verified' && result.status !== 'unchanged') process.exitCode = 1
    else if (result.status === 'unchanged' && (opts.patch !== undefined || opts.write)) process.exitCode = 1
  })

cli
  .command('report')
  .description('Export an HTML, SVG, Markdown, SARIF, JSON or compact agent report')
  .option('--format <kind>', 'html, svg, markdown (default), sarif, json or agent')
  .option('--out <file>', 'create a new file without overwriting existing work')
  .action(async (opts) => exportReport(opts, () => scan(root(), scanOptions())))
async function exportReport(opts: { format?: string; out?: string }, inspect: () => Promise<Analysis>) {
  if (json && opts.out === undefined && opts.format !== undefined && opts.format !== 'json')
    throw new Error('Use --out with --json to export a different report format.')
  const format = opts.format ?? (json ? 'json' : 'markdown')
  if (!['html', 'svg', 'markdown', 'sarif', 'json', 'agent'].includes(format))
    throw new Error('Unknown format. Use html, svg, markdown, sarif, json or agent.')
  const a = await inspect()
  const { markdown, sarif } = await import('./reports.js')
  let text: string
  switch (format) {
    case 'html':
      text = (await import('./html.js')).html(a)
      break
    case 'svg':
      text = (await import('./card.js')).card(a)
      break
    case 'agent':
      text = (await import('./brief.js')).brief(a)
      break
    case 'markdown':
      text = markdown(a)
      break
    default:
      text = JSON.stringify(
        format === 'sarif' ? sarif(a) : report(a),
        null,
        json && opts.out === undefined ? 0 : 2,
      )
  }
  if (opts.out !== undefined) {
    await writeFile(opts.out, text, { flag: 'wx' })
    output({ format, path: opts.out }, 'Saved ' + format + ' report to ' + clean(opts.out))
  } else write(text)
}
cli
  .command('task')
  .description('Prepare a compact agent brief without launching another program')
  .option('--out <file>', 'create a new brief file')
  .option('--limit <n>', 'maximum findings in the brief, up to 12 KiB', numberIn(1, 1000), 12)
  .action(async (opts) => {
    const { brief } = await import('./brief.js')
    const a = await scan(root(), scanOptions())
    const content = brief(a, opts.limit)
    if (opts.out !== undefined) {
      await writeFile(opts.out, content, { flag: 'wx' })
      output({ path: opts.out }, 'Saved agent brief to ' + clean(opts.out))
    } else output({ brief: content }, content)
  })
cli
  .command('weigh <path>')
  .description('Measure build output, spot duplicates and compare two builds')
  .option('--gzip', 'measure each file compressed independently at gzip level 6')
  .option('--against <path>', 'compare with an earlier output directory')
  .option('--budget <file>', 'enforce build limits and exit 2 if exceeded')
  .option('--save-budget <file>', 'create limits from this build outside the measured tree')
  .option('--html <file>', 'create an offline build report outside the measured directories')
  .action(async (path, opts) => {
    if (opts.budget !== undefined && opts.saveBudget !== undefined)
      throw new Error('Choose --budget or --save-budget.')
    if (opts.html !== undefined && opts.saveBudget !== undefined)
      throw new Error('Choose --html or --save-budget.')
    const { weigh, compareBuilds } = await import('./weight.js')
    const { readBudget, saveBudget, requiresGzip, checkBudget, formatBudget, outsideBuild } =
      await import('./budget.js')
    const limits = opts.budget !== undefined ? await readBudget(opts.budget) : undefined
    const config = { gzip: !!opts.gzip || requiresGzip(limits), signal: controller.signal }
    const target = resolve(root(), path)
    const targetBefore = opts.against !== undefined ? resolve(root(), opts.against) : undefined
    let destination: string | undefined
    if (opts.html !== undefined || opts.saveBudget !== undefined) {
      destination = await outsideBuild(opts.html ?? opts.saveBudget, target)
      if (targetBefore) destination = await outsideBuild(destination, targetBefore)
    }
    const result = await weigh(target, config)
    const baseline = targetBefore ? await weigh(targetBefore, config) : undefined
    const change = baseline ? compareBuilds(result, baseline) : undefined
    const budget = limits ? checkBudget(result, limits) : undefined
    const savedBudget =
      opts.saveBudget !== undefined ? await saveBudget(destination!, result, target) : undefined
    if (opts.html !== undefined) {
      const { weightReport } = await import('./weight-report.js')
      await writeFile(destination!, weightReport(result, change, budget), { flag: 'wx' })
    }
    const signed = (n: number) => (n === 0 ? '0 B' : n < 0 ? p.accent('−' + size(-n)) : p.warn('+' + size(n)))
    const row = (f: { bytes: number; gzipBytes?: number }, label: string) =>
      '  ' +
      size(f.bytes).padStart(10) +
      (f.gzipBytes === undefined ? '' : '  ' + size(f.gzipBytes).padStart(10)) +
      '    ' +
      clean(label)
    const changes = new Map(change?.groups.map((g) => [g.kind, g]))
    const lost = change?.groups.filter((g) => !result.groups.some((r) => r.kind === g.kind)) ?? []
    const lines = [
      '',
      heading(p) +
        '    ' +
        size(result.bytes) +
        (result.gzipBytes === undefined ? '' : ' · ' + size(result.gzipBytes) + ' gzip') +
        ' · ' +
        result.files +
        ' files',
      ...(change
        ? [
            '  ' +
              signed(change.bytes) +
              (change.gzipBytes === undefined ? '' : ' · ' + signed(change.gzipBytes) + ' gzip') +
              ' vs ' +
              clean(opts.against),
          ]
        : []),
      '  ' + size(result.duplicateBytes) + ' in duplicate copies',
      '',
      p.muted('         Raw' + (config.gzip ? '        Gzip' : '') + '    By kind'),
      ...result.groups.map((g) => row(g, g.kind) + (change ? '  ' + signed(changes.get(g.kind)!.bytes) : '')),
      ...lost.map(
        (g) => row({ bytes: 0, gzipBytes: config.gzip ? 0 : undefined }, g.kind) + '  ' + signed(g.bytes),
      ),
      '',
      p.muted('         Raw' + (config.gzip ? '        Gzip' : '') + '    Largest files'),
      ...result.largest.map((f) => row(f, f.path)),
      ...(result.duplicates.length
        ? [
            '',
            p.muted('  Identical files'),
            ...result.duplicates.slice(0, 8).map((d) => '  ' + clean(d.path) + ' = ' + clean(d.original)),
            ...(result.duplicates.length > 8 ? ['  See --json for all copies.'] : []),
          ]
        : []),
    ]
    if (budget) lines.push('', formatBudget(budget))
    if (savedBudget) lines.push('', 'Saved budget to ' + clean(opts.saveBudget))
    if (opts.html !== undefined) lines.push('', 'Saved HTML report to ' + clean(opts.html))
    output({ ...result, change, budget, savedBudget, html: opts.html }, lines.join('\n'))
    if (budget && !budget.ok) process.exitCode = 2
  })
cli
  .command('status')
  .description('Inspect available undo sessions')
  .action(async () => {
    const sessions = await history(await realpath(root()))
    output(
      { sessions },
      sessions.length
        ? sessions.map((s) => s.id + '  ' + s.createdAt + '  ' + clean(s.summary)).join('\n')
        : 'No changes to undo.',
    )
  })
cli
  .command('undo')
  .description('Restore the latest change, refusing conflicts')
  .option('--session <id>', 'only if the named session is the latest')
  .action(async (opts) => {
    const restored = await undo(await realpath(root()), opts.session)
    output({ restored }, 'Restored ' + restored.paths.length + ' file(s) from ' + restored.id + '.')
  })
cli
  .command('recover')
  .description('Roll back an interrupted transaction')
  .action(async () => {
    const message = await recover(await realpath(root()))
    output({ message }, clean(message))
  })
cli
  .command('languages')
  .description('Show language coverage and which edits require --deep')
  .action(async () => {
    const { coverage, describeCoverage } = await import('./coverage.js')
    output({ version: VERSION, languages: coverage() }, describeCoverage(p))
  })
cli
  .command('doctor')
  .description('Check the local runtime and analyzers')
  .action(async () => {
    const require = createRequire(import.meta.url)
    const { languages } = await import('./languages/registry.js')
    const { visitSyntax } = await import('./languages/parser.js')
    const unavailable: string[] = []
    for (const lang of Object.values(languages)) {
      try {
        const probe = lang.extensions[0] === 'ps1' ? 'Write-Output 1\n' : ''
        await visitSyntax('sample.' + lang.extensions[0], probe, () => {})
      } catch {
        unavailable.push(lang.name)
      }
    }
    for (const [name, path, source] of [
      ['JavaScript reductions', 'sample.js', 'export const id = v => v'],
      ['TypeScript reductions', 'sample.ts', 'type Token = string'],
      ['TSX reductions', 'sample.tsx', 'const View = () => <div />'],
    ]) {
      try {
        if (!(await visitSyntax(path, source, () => {}))) unavailable.push(name)
      } catch {
        unavailable.push(name)
      }
    }
    const { analyzeSemantic } = await import('./semantic/index.js')
    let compilerError: string | undefined
    try {
      const findings = await analyzeSemantic({
        root: root(),
        warnings: [],
        files: [
          {
            path: 'probe.ts',
            ext: '.ts',
            protected: false,
            hash: '',
            bytes: 0,
            text: 'export const live=1; function unused(){}',
          },
        ],
      })
      if (!findings.some((f) => f.risk === 'safe')) unavailable.push('TypeScript')
    } catch (error) {
      unavailable.push('TypeScript')
      compilerError = clean(error instanceof Error ? error.message : String(error))
    }
    const health = {
      version: VERSION,
      node: process.version,
      platform: process.platform,
      typescript: require('typescript/package.json').version,
      languages: ['JavaScript', 'TypeScript', ...Object.values(languages).map((l) => l.name)],
      unavailable,
      compilerError,
    }
    output(
      health,
      [
        heading(p),
        'Node ' + health.node + ' · ' + health.platform + ' · TypeScript ' + health.typescript,
        health.languages.join(', '),
        unavailable.length
          ? p.warn('Unavailable: ' + unavailable.join(', '))
          : p.accent('All analyzer probes passed.'),
        ...(compilerError
          ? [
              'TypeScript  ' + compilerError,
              'Confirm that npm installed optional dependencies for this operating system.',
            ]
          : []),
      ].join('\n'),
    )
    if (unavailable.length) process.exitCode = 1
  })
cli
  .command('demo')
  .description('Run tests, apply changes and restore a disposable sample')
  .action(async () => {
    const { demo } = await import('./demo.js')
    const d = await demo(progress)
    output(
      d,
      [
        '',
        heading(p) + '   Orchard / demo',
        '',
        ...d.findings.map(
          (f) => '  ' + (f.risk === 'safe' ? p.accent('TEST  ') : p.warn('REVIEW')) + '  ' + f.title,
        ),
        '',
        '  ' + d.tests + ' tests passed before and after · ' + d.accepted + ' changes verified',
        '  ' + size(d.before) + ' → ' + size(d.after) + '   ' + p.accent('−' + size(d.before - d.after)),
        '  Restored byte for byte. Your files were untouched.',
      ].join('\n'),
    )
  })
cli
  .command('mcp')
  .description('Serve two MCP tools over stdio in this project')
  .option('--allow-write', 'allow verified receipts and named undo')
  .option('--allow-pack', 'allow the inspector to run npm pack offline without lifecycle scripts')
  .option('--measure <path>', 'require fresh build measurements on every verification')
  .option('--min-saved <size>', 'minimum raw build reduction')
  .option('--min-gzip-saved <size>', 'minimum gzip build reduction')
  .action(async (opts) => {
    const { serve } = await import('./mcp.js')
    await serve({
      root: await realpath(root()),
      ...verifyOptions(),
      ...(await buildOptions(opts)),
      ...scanOptions(),
      allowWrite: !!opts.allowWrite,
      allowPack: !!opts.allowPack,
    })
  })

async function open() {
  if (!interactive) {
    if (json) write(JSON.stringify(report(await scan(root(), scanOptions()))))
    else
      write(
        [
          heading(p),
          '',
          '  shrink-anything                 Open the interactive console',
          '  shrink-anything demo            Try a temporary project',
          '  shrink-anything scan            Find unused code and files',
          '  shrink-anything plan            Preview changes',
          '  shrink-anything verify -- npm test   Test on a copy',
          '',
          '  Try scan --full for all checks or -C <path> to choose a project.',
          '  Use --help for every command and option.',
        ].join('\n'),
      )
    return
  }
  const { interactive: consoleUI, finishTerminal } = await import('./ui/index.js')
  await consoleUI(await realpath(root()), { ...scanOptions(), ...verifyOptions() })
  await finishTerminal()
}
cli
  .command('completion <shell>')
  .description('Print completions for powershell, bash, zsh or fish')
  .action(async (shell) => {
    const { completion } = await import('./completion.js')
    const script = completion(cli, shell)
    output({ shell, script }, script)
  })
cli.command('ui').description('Open the interactive console').action(open)
cli.action(open)

// Keep help organized by task. Shell completion uses the same command inventory.
for (const command of cli.commands) {
  const name = command.name()
  const group = ['ui', 'demo', 'doctor', 'languages'].includes(name)
    ? 'Getting started'
    : ['scan', 'watch', 'since', 'surface', 'explain', 'graph', 'deps'].includes(name)
      ? 'Find and understand'
      : ['plan', 'verify', 'cut', 'status', 'undo', 'recover'].includes(name)
        ? 'Check and change'
        : 'Measure and share'
  command.helpGroup(p.accent(group))
}
cli.commandsGroup(p.accent('Getting started'))

// Keep the everyday path visible on a 24-line terminal. The complete reference
// and shell completion still come from Commander's registered options.
cli.configureHelp({
  formatHelp(command, helper) {
    if (command !== cli || flags.includes('--help-all'))
      return Help.prototype.formatHelp.call(helper, command, helper)
    const row = (name: string, description: string) => '  ' + p.ink(name.padEnd(27)) + description
    return [
      '  shrink-anything [command] [options]',
      '',
      p.accent('  Start here'),
      row('shrink-anything', 'Open the interactive console'),
      row('demo', 'Try a project you can safely change'),
      row('scan --full', 'Find unused code, packages and assets'),
      row('plan --full', 'Preview the proposed changes'),
      row('verify --full -- npm test', 'Run a trusted check in copies'),
      '',
      p.accent('  Measure'),
      row('graph [path]', 'Follow imports from entry points'),
      row('deps', 'See installed bytes you could remove'),
      row('pack', 'Compare offline npm tarballs'),
      row('bundle dist -- <check>', 'Try smaller imports against a build'),
      '',
      p.accent('  Apply and restore'),
      row('cut --id <id> -- <check>', 'Verify and write a selected edit'),
      row('status  ·  undo', 'List sessions or restore the latest'),
      '',
      '  -C <path>   Choose a folder     --json   Machine-readable output',
      '  Run <command> --help for details or --help-all for the full list.',
      '',
    ].join('\n')
  },
})
cli.on('option:help-all', () => cli.help())
for (const command of cli.commands) {
  const name = command.name()
  if (
    ['scan', 'watch', 'since', 'plan', 'verify', 'cut', 'report', 'explain', 'task', 'mcp'].includes(name)
  ) {
    command.addHelpText(
      'after',
      [
        '',
        'Scope  --full  or choose --deep, --graph, --deps and --assets',
        '       --entry <path>  ·  --exclude <glob>  ·  --only <kinds>',
        'Kinds  ' + kinds.join(', '),
        'Keep these flags when checking a saved selection. Use --help-all for all options.',
      ].join('\n'),
    )
  }
}

process.stdout.on('error', (e) => {
  if ((e as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0)
  throw e
})
const stop = () => controller.abort()
process.on('SIGINT', stop)
try {
  await cli.parseAsync(flags, { from: 'user' })
} catch (err) {
  if (!(err instanceof CommanderError && err.exitCode === 0)) {
    const message = clean(err instanceof Error ? err.message : String(err))
    if (json) write(JSON.stringify({ error: message }))
    else process.stderr.write(p.bad('  ! ') + fit(message, 1000) + '\n')
    process.exitCode = controller.signal.aborted ? 130 : 1
  }
}
