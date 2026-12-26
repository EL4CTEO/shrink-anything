import type { Command } from 'commander'
import { basename } from 'node:path'
import { clean, fit, heading, listing, size, type Palette } from './display.js'
import { report, scan, VERSION, type ScanOptions } from './engine.js'
import { select } from './edits.js'
import type { GraphExplanation, GraphReport } from './graph/index.js'
import type { PackReviewKind } from './pack/index.js'

interface Context {
  root: () => string
  scanOptions: () => ScanOptions
  output: (data: unknown, text: string) => void
  p: Palette
  limit: (s: string) => number
}

export function renderGraph(data: GraphReport, p: Palette, limit: number, explanation?: GraphExplanation) {
  const { reachable, modules, roots, edges, groups, warnings, exports } = data
  const lines = [
    '',
    heading(p) + '    ' + p.bold('Module graph'),
    '',
    '  ' +
      p.accent(reachable + ' / ' + modules + ' reachable') +
      '   ·   ' +
      roots.length +
      ' roots   ·   ' +
      edges.length +
      ' links',
  ]
  if (explanation) {
    const { path, chain, root, group, dependents, imports } = explanation
    lines.push('', '  ' + p.bold(clean(path)), '')
    if (root) {
      lines.push(
        '  ' + p.accent('Root  ') + clean(root.path),
        ...root.reasons.map((r) => '        ' + clean(r)),
      )
      for (const step of chain)
        lines.push(
          '      →  ' +
            clean(step.to) +
            p.muted('  ·  ' + clean(step.kind) + ' at ' + clean(step.from) + ':' + step.line),
        )
    } else {
      lines.push(p.warn('  No path from known entries.'))
      if (group)
        lines.push(
          '  Review together  ' + size(group.bytes),
          ...group.paths.slice(0, limit).map((s) => '    ' + clean(s)),
        )
      else lines.push('  No automatic removal proposed.')
    }
    lines.push(
      '',
      '  ' + dependents.length + ' transitive importers   ·   ' + imports.length + ' direct imports',
    )
    for (const s of dependents.slice(0, limit)) lines.push('    ←  ' + clean(s))
    for (const s of imports.slice(0, limit)) lines.push('    →  ' + clean(s.to))
  } else {
    const n = groups.reduce((s, g) => s + g.paths.length, 0)
    const bytes = groups.reduce((s, g) => s + g.bytes, 0)
    lines.push(
      '',
      '  ' + p.bold(n + ' files in ' + groups.length + ' isolated groups') + '   ·   ' + size(bytes),
      '  ' + exports.length + ' export changes to review',
    )
    for (const g of groups.slice(0, limit))
      lines.push(
        '  ' +
          size(g.bytes).padStart(10) +
          '    ' +
          fit(g.paths[0], 76) +
          (g.paths.length > 1 ? '  +' + (g.paths.length - 1) : ''),
      )
    for (const f of exports.slice(0, Math.max(0, limit - groups.length)))
      lines.push('  ' + f.action.padStart(10) + '    ' + fit(f.path + ':' + f.line + '  ·  ' + f.name, 83))
    if (groups.length + exports.length > limit) lines.push(p.muted('  More in --json or --html <file>.'))
    if (roots.length) {
      lines.push('', p.muted('  Entry points'))
      for (const r of roots.slice(0, Math.min(4, limit)))
        lines.push('    ' + fit(r.path + '   ·   ' + r.reasons.join(', '), 96))
      if (roots.length > Math.min(4, limit))
        lines.push('    +' + (roots.length - Math.min(4, limit)) + ' more')
    }
    lines.push('', p.muted('  Next   ') + 'graph <path>  ·  plan --graph  ·  graph --html ../graph.html')
  }
  for (const w of warnings.slice(0, 4)) lines.push(p.warn('  ! ' + clean(w)))
  if (warnings.length > 4) lines.push(p.warn('  More warnings in --json.'))
  return lines.join('\n')
}

export async function newFile(file: string, root: string, content: string) {
  const { outsideBuild } = await import('./budget.js')
  const { createPrivate } = await import('./transaction/files.js')
  createPrivate(await outsideBuild(file, root), content)
}

export function registerInspections(cli: Command, { root, scanOptions, output, p, limit }: Context) {
  cli
    .command('graph [path]')
    .description('Trace JS/TS entry points and explain why a module stays')
    .option('--limit <n>', 'maximum rows per section', limit, 12)
    .option('--html <file>', 'save an interactive offline module explorer outside the project')
    .action(async (path: string | undefined, opts) => {
      const options = scanOptions()
      const { discover } = await import('./discover.js')
      const { inspectGraph, explainGraph } = await import('./graph/index.js')
      const project = await discover(root(), options)
      const graph = await inspectGraph(project, options)
      graph.warnings = [...new Set([...project.warnings, ...graph.warnings])]
      const explanation =
        path !== undefined ? explainGraph(graph, path.replaceAll('\\', '/').replace(/^\.\//, '')) : undefined
      if (opts.html !== undefined) {
        const { graphPage } = await import('./explorer/index.js')
        await newFile(opts.html, root(), graphPage(basename(project.root), graph, explanation?.path))
      }
      output(
        {
          version: VERSION,
          ...(explanation ? { ...explanation, warnings: graph.warnings } : graph),
          html: opts.html,
        },
        renderGraph(graph, p, opts.limit, explanation) +
          (opts.html !== undefined ? '\n  Saved ' + clean(opts.html) : ''),
      )
    })

  cli
    .command('deps')
    .description('Estimate the installed footprint of removable npm dependencies')
    .option('--limit <n>', 'maximum rows per section', limit, 12)
    .option('--html <file>', 'save an offline dependency report outside the project')
    .action(async (opts) => {
      const analysis = await scan(root(), { ...scanOptions(), only: ['dep'], deps: true })
      const { dependencyImpact } = await import('./deps/index.js')
      const impact = await dependencyImpact(
        analysis.project,
        select(
          analysis.findings,
          cli.opts().id?.flatMap((s: string) => s.split(',')),
        ),
      )
      const { packages, measuredBytes, unmeasured, declarations } = impact
      if (opts.html !== undefined) {
        const { depsPage } = await import('./explorer/deps.js')
        await newFile(opts.html, root(), depsPage(basename(analysis.project.root), analysis, impact))
      }
      const rows = [
        listing(analysis, p, opts.limit, process.stdout.columns ?? 100),
        '  ' +
          p.bold('Install impact') +
          '   ' +
          declarations +
          ' lock-backed declarations   ·   ' +
          packages.length +
          ' package paths',
        '  ' +
          p.accent(size(measuredBytes)) +
          ' measured locally' +
          (unmeasured ? '   ·   ' + unmeasured + ' unknown' : ''),
        ...packages
          .toSorted((a, b) => (b.installedBytes ?? -1) - (a.installedBytes ?? -1))
          .slice(0, opts.limit)
          .map(
            (pkg) =>
              '  ' +
              (pkg.installedBytes === null ? 'unknown' : size(pkg.installedBytes)).padStart(10) +
              '    ' +
              fit(pkg.path + '@' + pkg.version, 92),
          ),
        p.muted(
          '  Source estimates and installed sizes are separate. Reinstall after applying lockfile changes.',
        ),
      ]
      if (opts.html !== undefined) rows.push('  Saved ' + clean(opts.html))
      output({ ...report(analysis), impact, html: opts.html }, rows.join('\n'))
    })

  cli
    .command('pack')
    .description('Compare actual npm tarballs offline with lifecycle scripts disabled')
    .option('--review <kinds>', 'also try excluding tests,benchmarks,examples,docs')
    .option('--limit <n>', 'number of rows to display', limit, 12)
    .option('--patch <file>', 'export the proposed packaging patch outside the project')
    .option('--html <file>', 'save the offline package explorer outside the project')
    .option('--fail-over <size>', 'exit 2 if the current .tgz exceeds this size, e.g. 200KiB')
    .action(async (opts) => {
      const { optimizePack, renderPack, packReviewKinds } = await import('./pack/index.js')
      const { byteLimit } = await import('./budget.js')
      const ceiling = opts.failOver === undefined ? undefined : byteLimit(opts.failOver, '--fail-over')
      const review = [
        ...new Set<string>((opts.review as string | undefined)?.split(',').map((s) => s.trim()) ?? []),
      ] as PackReviewKind[]
      if (review.some((r) => !packReviewKinds.includes(r)))
        throw new Error('Choose from ' + packReviewKinds.join(', ') + '.')
      if (opts.html !== undefined && opts.patch !== undefined)
        throw new Error('Choose --html or --patch per run.')
      const { signal, progress } = scanOptions()
      progress?.('Packing private copies with npm offline')
      const data = await optimizePack(root(), { review, signal, timeoutMs: 1000 * cli.opts().timeout })
      signal?.throwIfAborted()
      let saved: string | undefined
      if (opts.patch !== undefined && data.patch && data.status === 'proposed') {
        await newFile(opts.patch, root(), data.patch)
        saved = opts.patch
      }
      if (opts.html !== undefined) {
        const { packPage } = await import('./explorer/index.js')
        await newFile(opts.html, root(), packPage(data))
        saved = opts.html
      }
      const budget =
        ceiling === undefined
          ? undefined
          : { limit: ceiling, actual: data.before.gzipBytes, ok: data.before.gzipBytes <= ceiling }
      const lines = ['', heading(p) + '    ' + p.bold('npm package'), '', renderPack(data, opts.limit)]
      if (saved) lines.push('Saved ' + clean(saved))
      if (opts.patch !== undefined && !saved) lines.push('No patch written.')
      if (budget)
        lines.push(
          'Current tarball  ' +
            (budget.ok ? p.accent('PASS') : p.bad('OVER')) +
            '   ' +
            size(budget.actual) +
            ' / ' +
            size(budget.limit),
        )
      output({ ...data, budget, outputFile: saved }, lines.join('\n'))
      if (budget && !budget.ok) process.exitCode = 2
      else if (data.status === 'blocked') process.exitCode = 1
    })
}
