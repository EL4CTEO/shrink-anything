import { history, undo } from '../transaction/index.js'
import { chooseFolder } from './folder.js'
import { check, deliver, scan, type Analysis, type ScanOptions } from '../engine.js'
import { clean, evidence, palette, patch, size, verdict } from '../display.js'
import { demo } from '../demo.js'
import { select } from '../edits.js'
import type { Project } from '../model.js'
import { Terminal, Exit } from './keys.js'
import { breakdown, overview, overviewWindow } from './overview.js'
import { filters, reconcile, sorts, toggleEligible, visible, type BrowserState } from './results.js'
import { backspace } from './text.js'
import { actions, browse, home, pageSize } from './view.js'
import { profileFlags } from '../scope.js'

interface InteractiveOptions extends ScanOptions {
  timeoutMs: number
  maxRuns: number
  argv: string[]
}
const plain = palette(false)
const guide = [
  'Home   f  Full scan   p  Inspect npm package',
  'Full adds private code, module graphs, dependency and asset checks.',
  '',
  '↑ ↓    Move           ← →    Change category',
  'Enter  Evidence       /      Search',
  'i      Overview       r      Rescan',
  's      Sort           m      Marked only',
  'Space  Toggle mark    a      Mark ready',
  'd      Diff           v      Verify',
  'w      Warnings       ?      Guide',
  'g      Module path for a JavaScript or TypeScript file',
  'Esc    Clear or back  q      Leave view',
  '',
  'Search names, paths, rules or IDs.',
  'Use Ctrl+U to clear the search box.',
  'Sort by rank, size, path or rule.',
  'Overview covers the entire scan.',
  'Rescan keeps valid marks and filters.',
  '',
  'Ready edits can be tested.',
  'Review items have no automatic edit.',
  'Press a to toggle independent edits in view.',
  'Diff and verify include hidden marks.',
  'Explore runs no project code.',
  '',
  'Use a trusted check. Each run inherits your OS permissions.',
  'A successful check covers only what it exercises.',
  'Changes require a separate confirmation and can be undone from history.',
  '',
  'CLI  ·  shrink-anything scan --full',
  '       shrink-anything graph --html ../graph.html',
  '       shrink-anything pack --html ../package.html',
  '       shrink-anything bundle dist -- npm run test-and-build',
  '       shrink-anything plan --only code',
  '       shrink-anything verify -- npm test',
  '       shrink-anything report --format html --out shrink.html',
  '       shrink-anything --help',
].join('\n')
export function suggested(project: Project) {
  const files = new Map(project.files.map((f) => [f.path, f]))
  const manifest = files.get('package.json')?.text
  if (manifest)
    try {
      if (JSON.parse(manifest).scripts?.test) {
        const tool = files.has('pnpm-lock.yaml')
          ? 'pnpm'
          : files.has('yarn.lock')
            ? 'yarn'
            : files.has('bun.lock')
              ? 'bun'
              : 'npm'
        return tool + ' test'
      }
    } catch {
      /* Non-JSON manifest: do not infer a command. */
    }
  if (files.has('go.mod')) return 'go test -v ./...'
  if (files.has('Cargo.toml')) return 'cargo test'
  if (files.has('pyproject.toml') || project.files.some((f) => f.ext === '.py')) return 'python -m pytest -q'
  if (project.files.some((f) => /\.(?:test|spec)\.[cm]?js$/i.test(f.path))) return 'node --test'
  return ''
}

function explore(term: Terminal, root: string, options: InteractiveOptions, title: string) {
  return term.progress(title, (signal, progress) =>
    scan(root, { ...options, signal, progress, cache: false }),
  )
}

function warnings(term: Terminal, a: Analysis) {
  return term.page('Warnings', a.project.warnings.join('\n\n') || 'No scanner warnings.')
}

async function showOverview(term: Terminal, a: Analysis, stale = false) {
  const data = breakdown(a)
  let offset = 0
  while (true) {
    term.draw((screen) => {
      offset = Math.max(0, Math.min(offset, overviewWindow(screen, data).limit))
      return overview(screen, a, data, stale, offset)
    })
    const { name, str } = await term.key()
    if (['i', 'q', 'escape', 'return'].includes(name)) return
    if (name === 'up' || name === 'k') offset--
    if (name === 'down' || name === 'j') offset++
    if (name === 'pageup') offset -= overviewWindow(term.screen, data).step
    if (name === 'pagedown') offset += overviewWindow(term.screen, data).step
    if (name === 'home') offset = 0
    if (name === 'end') offset = Number.MAX_SAFE_INTEGER
    if (name === 'w') await warnings(term, a)
    if (str === '?') await term.page('Guide', guide)
  }
}

async function browser(term: Terminal, a: Analysis, options: InteractiveOptions) {
  const state: BrowserState = {
    cursor: 0,
    filter: 0,
    query: '',
    searching: false,
    marked: new Set(),
    note: '',
    sort: sorts[0],
  }
  let graph: { analysis: Analysis; data: import('../graph/index.js').GraphReport } | undefined
  // Rebuild only when the view changes. Arrow keys never re-sort the scan.
  let hits = visible(a, state.filter, state.query, state)
  function update(focus?: string) {
    hits = visible(a, state.filter, state.query, state)
    if (!focus) state.cursor = 0
    else {
      const position = hits.findIndex((f) => f.id === focus)
      if (position >= 0) state.cursor = position
    }
  }
  while (true) {
    state.cursor = Math.max(0, Math.min(state.cursor, hits.length - 1))
    term.draw((screen) => browse(screen, a, state, hits))
    const { name, str, ctrl } = await term.key(state.searching)
    const f = hits[state.cursor]
    state.note = ''
    if (state.searching) {
      if (name === 'escape') {
        state.query = ''
        state.searching = false
      } else if (name === 'return') state.searching = false
      else if (name === 'backspace') state.query = backspace(state.query)
      else if (ctrl && name === 'u') state.query = ''
      else if (!ctrl && str && clean(str) === str) {
        const next = state.query + str + term.takeText()
        if (next.length <= 128) state.query = next
        else state.note = 'Search is limited to 128 characters.'
      }
      update()
      continue
    }
    if (name === 'q') return false
    if (name === 'g') {
      if (!f || !/\.[cm]?[jt]sx?$/i.test(f.path)) {
        state.note = 'Select a JavaScript or TypeScript file.'
        continue
      }
      const { inspectGraph, explainGraph } = await import('../graph/index.js')
      const { renderGraph } = await import('../inspect-cli.js')
      if (graph?.analysis !== a) {
        const data = await term.progress('Tracing modules', (signal) =>
          inspectGraph(a.project, { entries: options.entries, signal }),
        )
        graph = { analysis: a, data }
      }
      if (!graph.data.nodes.some((n) => n.path === f.path)) {
        state.note = 'This file has no module path in the current graph.'
        continue
      }
      await term.page('Module path', renderGraph(graph.data, plain, 24, explainGraph(graph.data, f.path)))
      continue
    }
    if (name === 'escape') {
      if (state.query) state.query = ''
      else if (state.markedOnly) state.markedOnly = false
      else return false
      update(f?.id)
      continue
    }
    if (name === 'up' || name === 'k') state.cursor--
    if (name === 'down' || name === 'j') state.cursor++
    if (name === 'home') state.cursor = 0
    if (name === 'end') state.cursor = hits.length - 1
    if (name === 'pagedown') state.cursor += pageSize(term.screen)
    if (name === 'pageup') state.cursor -= pageSize(term.screen)
    if (name === 'right' || name === 'left' || name === 'tab') {
      state.filter = (state.filter + (name === 'left' ? -1 : 1) + filters.length) % filters.length
      update()
    }
    if (name === 's') {
      state.sort = sorts[(sorts.indexOf(state.sort ?? sorts[0]) + 1) % sorts.length]
      update(f?.id)
    }
    if (name === 'm') {
      state.markedOnly = !state.markedOnly
      update(f?.id)
    }
    if (name === 'r') {
      try {
        const fresh = await explore(term, a.project.root, options, 'Rescan project')
        if (fresh.project.root !== a.project.root || fresh.cached)
          throw new Error('Could not get a fresh scan of the same folder.')
        reconcile(state, fresh)
        a = fresh
        update(f?.id)
      } catch (error) {
        if (error instanceof Exit) throw error
        state.stale = true
        await term.page(
          'Rescan failed',
          (error as Error).message + '\n\nShowing previous results. Press r to retry.',
        )
      }
      continue
    }
    if (str === '/') state.searching = true
    if (str === '?') await term.page('Guide', guide)
    if (name === 'w') await warnings(term, a)
    if (name === 'i') await showOverview(term, a, state.stale)
    if (f && name === 'return') await term.page('Evidence', evidence(a, f, plain))
    if (name === 'space' && f) {
      if (f.risk === 'review') state.note = 'Review only. Press Enter to see why.'
      else if (!state.marked.delete(f.id)) {
        try {
          select(a.findings, [...state.marked, f.id])
          state.marked.add(f.id)
        } catch {
          state.note = 'Already covered by another selected edit.'
        }
      }
    }
    if (name === 'a') toggleEligible(a, state, hits)
    if (state.markedOnly && (name === 'space' || name === 'a')) update(f?.id)
    if (name !== 'd' && name !== 'v') continue
    if (state.stale && name === 'v') continue
    if (!state.marked.size) {
      state.note = 'Use Space to mark a change or a for ready.'
      continue
    }
    const selected = select(a.findings, [...state.marked])
    const diff = patch(a, selected)
    let impact = ''
    if (selected.some((f) => f.rule === 'deps.npm-prune')) {
      const { dependencyImpact } = await import('../deps/index.js')
      const info = await term.progress('Measuring local packages', () =>
        dependencyImpact(a.project, selected),
      )
      impact =
        '\nInstall impact  ' +
        info.packages.length +
        ' package paths · ' +
        size(info.measuredBytes) +
        ' measured' +
        (info.unmeasured ? ' · ' + info.unmeasured + ' unknown' : '') +
        '\nRun npm ci after applying the lockfile change.\n'
    }
    if (name === 'd') {
      await term.page(state.stale ? 'Stale scan / Diff' : 'Proposed diff', impact + diff)
      continue
    }
    const argv = options.argv.length ? options.argv : await term.command(suggested(a.project))
    if (!argv) continue
    if (
      !(await term.page(
        'Confirm trusted check',
        'Command  ' +
          JSON.stringify(argv) +
          '\n' +
          selected.length +
          ' selected across all filters.' +
          impact +
          '\nRuns in a copy with your permissions. Original files stay in place.\n\n' +
          diff,
        'Run checks',
      ))
    )
      continue
    const plan = await term.progress('Verifying', (signal, onProgress) =>
      check(a, [...state.marked], { ...options, argv, signal, onProgress }),
    )
    const result = verdict(plan, plain)
    if (!plan.accepted.length) {
      await term.page('No verified change', result)
      continue
    }
    const apply = await term.page(
      'Review verified changes',
      result + '\n' + patch(a, plan.accepted),
      'Apply ' + plan.accepted.length + ' verified',
    )
    if (apply) {
      const saved = await deliver(a, plan)
      await term.page('Applied', verdict(plan, plain, saved) + '\n' + saved.paths.join('\n'))
      return true
    }
  }
}

async function restore(term: Terminal, root: string) {
  const sessions = await history(root)
  const latest = sessions[0]
  if (!latest) {
    await term.page('History', 'No changes to undo in this project.')
    return
  }
  const text = sessions
    .map(
      (s, i) =>
        (i ? '' : 'LATEST  ') + s.createdAt + '   ' + s.id + '\n' + s.summary + '\n' + s.paths.join('\n'),
    )
    .join('\n\n')
  if (await term.page('Undo history', text, 'Review latest')) {
    const sure = await term.page(
      'Restore latest change?',
      latest.summary + '\n\n' + latest.paths.join('\n'),
      'Restore originals',
    )
    if (sure) {
      await undo(root, latest.id)
      await term.page('Restored', latest.paths.length + ' file(s) restored.')
    }
  }
}

/** End only the Windows command process, after the UI and any checks have
 * finished and the terminal restoration sequence has flushed. A pending
 * Windows console read can keep the event loop alive until another Enter. */
export async function finishTerminal() {
  if (process.platform !== 'win32') return
  await new Promise<void>((done) => process.stdout.write('', () => done()))
  process.exit(process.exitCode ?? 0)
}

export async function interactive(initial: string | undefined, options: InteractiveOptions) {
  const term = new Terminal()
  let cursor = 0
  const startedFull = profileFlags(options) === '--full'
  let full = startedFull
  const standard = startedFull
    ? { ...options, full: false, graph: !!options.entries?.length, deep: false, assets: false, deps: false }
    : options
  try {
    term.open()
    const start = initial ?? (await chooseFolder(term))
    if (!start) return
    let root = start
    const canSwitch = !options.argv.length
    while (true) {
      term.draw((screen) => home(screen, root, cursor, canSwitch, full))
      const { name, str } = await term.key()
      if (name === 'escape' || name === 'q') return
      if (name === 'f') {
        full = !full
        continue
      }
      if (name === 'p') {
        try {
          if (
            await term.page(
              'Inspect npm package',
              'Run npm pack offline in a private copy. Lifecycle scripts are disabled.\nYour original project remains unchanged.',
              'Inspect package',
            )
          ) {
            const { optimizePack, renderPack } = await import('../pack/index.js')
            const data = await term.progress('Packing offline', (signal) =>
              optimizePack(root, { signal, timeoutMs: options.timeoutMs }),
            )
            await term.page(
              'Package preview',
              renderPack(data, 30) + '\n\nUse pack --html ../package.html for a searchable report.',
            )
          }
        } catch (error) {
          if (error instanceof Exit) throw error
          await term.page('Could not inspect package', String((error as Error).message))
        }
        continue
      }
      if (name === 'o' && canSwitch) {
        const folder = await chooseFolder(term, root)
        if (folder) {
          root = folder
          cursor = 0
        }
        continue
      }
      if (name === 'up' || name === 'k') cursor = (cursor + actions.length - 1) % actions.length
      else if (name === 'down' || name === 'j' || name === 'tab') cursor = (cursor + 1) % actions.length
      else if (/^[1-4]$/.test(str)) cursor = Number(str) - 1
      else if (str === '?') cursor = 3
      else if (name !== 'return') continue
      if (name !== 'return' && !/^[1-4?]$/.test(str)) continue
      try {
        if (cursor === 0) {
          do {
            const settings = full ? { ...options, full: true } : standard
            const analysis = await explore(term, root, settings, full ? 'Full scan' : 'Explore project')
            if (!(await browser(term, analysis, settings))) break
          } while (true)
        } else if (cursor === 1) await restore(term, root)
        else if (cursor === 2) {
          const result = await term.progress('Try the demo', (_, notify) => demo(notify))
          await term.page(
            'Orchard  /  demo',
            result.tests +
              ' tests passed before and after.\n' +
              result.accepted +
              ' changes verified. ' +
              size(result.before) +
              ' → ' +
              size(result.after) +
              '\n\n' +
              result.findings.map((f) => f.title).join('\n') +
              '\n\nThe temporary files were restored byte for byte.\nYour project was untouched.',
          )
        } else await term.page('Guide', guide)
      } catch (error) {
        if (error instanceof Exit) throw error
        await term.page('Could not complete', String((error as Error).message))
      }
    }
  } catch (error) {
    if (!(error instanceof Exit)) throw error
  } finally {
    term.close()
  }
}
