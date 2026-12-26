import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import stringWidth from 'string-width'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { check, deliver, scan, summarize, type Analysis, type ScanOptions } from '../src/engine.js'
import type { Finding } from '../src/model.js'
import { history, undo } from '../src/transaction/index.js'
import { interactive } from '../src/ui/index.js'
import { argumentsOf } from '../src/ui/keys.js'

// Exercise readline, rendering, selection, diffs and confirmations as a unit.
// No keystroke in these tests can execute a check or change project files.
vi.mock(import('../src/engine.js'), async (original) => ({
  ...(await original()),
  scan: vi.fn(),
  check: vi.fn(),
  deliver: vi.fn(),
}))
vi.mock('../src/transaction/index.js', () => ({ history: vi.fn(), undo: vi.fn(), commit: vi.fn() }))
vi.mock('../src/demo.js', () => ({ demo: vi.fn() }))

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  try {
    await close?.()
  } finally {
    close = undefined
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  }
})

const path = 'src/cost.js'
const session = { id: 'undo1', createdAt: '2026-01-01', paths: [path], summary: 'Removed oldCost' }
const source = 'const oldCost = 1\n'
const main: Finding = {
  path,
  line: 1,
  id: '000000000001',
  kind: 'code',
  name: 'oldCost',
  rule: 'js.local',
  title: 'Unused variable',
  evidence: ['No references found.'],
  risk: 'safe',
  bytes: source.length,
  edits: [{ path, start: 0, end: source.length, replacement: '' }],
}
function fixture(): Analysis {
  const project = {
    root: 'orchard',
    warnings: ['Check \x1b[2Jexternal use'],
    files: [
      {
        path,
        text: source,
        bytes: source.length,
        hash: '',
        ext: '.js',
        protected: false,
      },
    ],
  }
  const findings: Finding[] = [
    main,
    { ...main, name: 'overlap', id: '000000000002', edits: [{ path, delete: true }] },
    { ...main, name: 'possibleCopy', id: '000000000003', risk: 'review', edits: undefined },
  ]
  return {
    project,
    findings,
    summary: summarize(project, findings),
    elapsedMs: 0,
    options: {},
    fingerprint: '',
    cached: false,
  }
}

function addIndependent(a: Analysis) {
  const path = 'src/apple.js'
  const text = 'const appleCost = 101\n'
  const extra: Finding = {
    ...main,
    path,
    id: '000000000004',
    rule: 'another.rule',
    name: 'appleCost',
    bytes: text.length,
    edits: [{ path, start: 0, end: text.length, replacement: '' }],
  }
  a.project.files.push({ ...a.project.files[0], path, text, bytes: text.length })
  a.findings.push(extra)
  a.summary = summarize(a.project, a.findings)
  return extra
}

function launch(argv = ['node', '--test'], options: ScanOptions = {}) {
  const input = Object.assign(new PassThrough(), { setRawMode: vi.fn() })
  const frames: string[] = []
  const output = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 110,
    rows: 30,
    write: (value: string) => {
      frames.push(value)
      return true
    },
  })
  vi.stubGlobal('process', Object.create(process, { stdin: { value: input }, stdout: { value: output } }))
  const a = fixture()
  vi.mocked(scan).mockResolvedValue(a)
  vi.mocked(deliver).mockResolvedValue(session)
  vi.mocked(history).mockResolvedValue([session])
  vi.mocked(undo).mockResolvedValue(session)
  const done = interactive(a.project.root, { ...options, timeoutMs: 1000, maxRuns: 2, argv })
  close = async () => {
    if (input.listenerCount('keypress')) input.write('\x03')
    await done
  }
  return {
    analysis: a,
    input,
    output,
    frames,
    done,
    screen: () => stripVTControlCharacters(frames.at(-1) ?? ''),
    async send(...chunks: string[]) {
      for (const chunk of chunks) {
        if (chunk === 'Esc') input.emit('keypress', undefined, { name: 'escape' })
        else input.write(chunk)
        // Let the promise-based key reader install its next listener.
        await tick()
      }
    },
  }
}

function verified(finding: Finding) {
  vi.mocked(check).mockResolvedValue({
    accepted: [finding],
    bytes: finding.bytes,
    receipt: 'verified',
    verification: {
      baseline: { ok: true, code: 0, durationMs: 3, output: '' },
      trials: [],
      accepted: [finding.id],
      rejected: [],
      skipped: [],
    },
  })
}

describe('keyboard-driven workflow', () => {
  it('cycles sort without moving focus and keeps hidden marks across category and search changes', async () => {
    const ui = launch()
    addIndependent(ui.analysis)
    await ui.send('1', ' ')
    for (const mode of ['Size', 'Path', 'Rule', 'Ranked']) {
      await ui.send('s')
      expect(ui.screen()).toContain('s ' + mode)
      expect(ui.screen()).toMatch(/›.*\[✓\].*oldCost/)
      if (mode !== 'Ranked')
        expect(ui.screen().indexOf('appleCost')).toBeLessThan(ui.screen().indexOf('oldCost'))
    }
    await ui.send('m')
    expect(ui.screen()).toContain('Marked only ✓')
    expect(ui.screen()).not.toContain('appleCost')
    await ui.send('/', 'apple', '\r')
    expect(ui.screen()).toContain('No marks')
    expect(ui.screen()).toContain('1 hidden')
    await ui.send('Esc', ' ')
    expect(ui.screen()).toContain('0 selected')
    expect(ui.screen()).toContain('No marks')
    await ui.send('Esc', 'a', '\x1b[C', '\x1b[C')
    expect(ui.screen()).toContain('2 hidden')
    await ui.send('v')
    expect(ui.screen()).toContain('2 selected across all filters')
    expect(ui.screen()).toContain('-const appleCost')
    expect(ui.screen()).toContain('-const oldCost')
    await ui.send('n')
    expect(check).not.toHaveBeenCalled()
    expect(deliver).not.toHaveBeenCalled()
  })

  it('rescans in place, keeping only current eligible IDs and requiring fresh confirmation', async () => {
    const scope = { only: ['code'], exclude: ['tests/**'], cache: true } satisfies ScanOptions
    const ui = launch(['node', '--test'], scope)
    const extra = addIndependent(ui.analysis)
    await ui.send('1', 'a', 's', '\x1b[C', '/', 'cost', '\r', 'm')
    expect(ui.screen()).toContain('2 selected')
    const next = structuredClone(ui.analysis)
    next.fingerprint = 'updated'
    next.findings[0] = { ...main, risk: 'review', edits: undefined }
    next.summary = summarize(next.project, next.findings)
    vi.mocked(scan).mockResolvedValueOnce(next)
    verified(extra)
    await ui.send('r')
    expect(scan).toHaveBeenLastCalledWith('orchard', expect.objectContaining({ ...scope, cache: false }))
    for (const text of ['‹ Ready ›', '/ cost', 's Size', 'Marked only ✓', '1 selected', '1 stale mark'])
      expect(ui.screen()).toContain(text)
    expect(ui.screen()).toMatch(/›.*\[✓\].*appleCost/)
    expect(ui.screen()).not.toContain('oldCost')
    await ui.send('v')
    expect(ui.screen()).toContain('Run checks')
    expect(check).not.toHaveBeenCalled()
    await ui.send('yy')
    expect(vi.mocked(check).mock.calls[0][0]).toBe(next)
    expect(vi.mocked(check).mock.calls[0][1]).toEqual([extra.id])
    expect(ui.screen()).toContain('Apply 1 verified')
    expect(deliver).not.toHaveBeenCalled()
    await ui.send('n', 'r')
    expect(ui.screen()).toContain('1 selected')
    expect(check).toHaveBeenCalledTimes(1)
  })

  it('retains the previous list after a failed rescan, blocks verification and recovers on retry', async () => {
    const ui = launch()
    await ui.send('1', ' ')
    vi.mocked(scan).mockRejectedValueOnce(new Error('Cannot read \x1b[2Jorchard'))
    await ui.send('r')
    expect(ui.screen()).toContain('Rescan failed')
    expect(ui.frames.at(-1)).not.toContain('\x1b[2J')
    await ui.send('Esc', 'v', 'y')
    expect(ui.screen()).toContain('Stale scan')
    expect(ui.screen()).toContain('1 selected')
    expect(check).not.toHaveBeenCalled()
    await ui.send('i')
    expect(ui.screen()).toContain('Stale scan')
    await ui.send('Esc', 'd')
    expect(ui.screen()).toContain('Stale scan / Diff')
    await ui.send('Esc')
    const fresh = fixture()
    fresh.findings = fresh.findings.slice(1)
    fresh.summary = summarize(fresh.project, fresh.findings)
    vi.mocked(scan).mockResolvedValueOnce(fresh)
    await ui.send('r')
    expect(ui.screen()).toContain('1 stale mark')
    expect(ui.screen()).toContain('0 selected')
    await ui.send(' ', 'v')
    expect(ui.screen()).toContain('Run checks')
    expect(deliver).not.toHaveBeenCalled()
  })

  it('opens the full overview in a filtered narrow view and returns to the same selection', async () => {
    const ui = launch()
    Object.assign(ui.output, { columns: 48, rows: 15 })
    await ui.send('1', ' ', 'm', 'i')
    for (const text of [
      'Project overview',
      'Top paths',
      'Top reasons',
      'src/cost.js',
      'js.local',
      '1 ready',
      '1 review',
      '1 overlapping alternative',
      'w Warnings',
    ])
      expect(ui.screen()).toContain(text)
    expect(
      ui
        .screen()
        .split('\r\n')
        .every((line) => stringWidth(line) <= 46),
    ).toBe(true)
    await ui.send('w')
    expect(ui.screen()).toContain('external use')
    await ui.send('Esc', 'i')
    expect(ui.screen()).toContain('Marked only ✓')
    expect(ui.screen()).toMatch(/›.*\[✓\].*oldCost/)
    await ui.send('?')
    for (const key of ['Overview', 'Rescan', 'Sort', 'Marked only']) expect(ui.screen()).toContain(key)
    expect(check).not.toHaveBeenCalled()
  })

  it('treats shortcut letters as text and edits a pasted query by grapheme', async () => {
    const ui = launch()
    await ui.send('1', '/', 'ismrv👩‍💻', '\x7f')
    expect(ui.screen()).toContain('/ ismrv▌')
    expect(scan).toHaveBeenCalledTimes(1)
    await ui.send('\x15', 'oldCost', '\r')
    expect(ui.screen()).toContain('/ oldCost')
    expect(ui.screen()).toMatch(/›.*oldCost/)
    expect(check).not.toHaveBeenCalled()
  })

  it('scrolls both overview tables without moving the findings cursor and clamps after resize', async () => {
    const ui = launch()
    Object.assign(ui.output, { columns: 48, rows: 15 })
    for (let n = 1; n <= 6; n++) {
      ui.analysis.findings.push({
        ...main,
        path: 'src/part' + n + '.js',
        id: 'item' + n,
        rule: 'rule.' + n,
        risk: 'review',
        edits: undefined,
      })
    }
    ui.analysis.summary = summarize(ui.analysis.project, ui.analysis.findings)
    await ui.send('1', 'j', 'i')
    expect(ui.screen()).toContain('1–2/7')
    expect(ui.screen()).toContain('↑↓ Scroll')
    expect(ui.screen()).toContain('Esc Back')
    await ui.send('j')
    expect(ui.screen()).toContain('2–3/7')
    await ui.send('\x1b[F')
    expect(ui.screen()).toContain('src/part6.js')
    expect(ui.screen()).toContain('rule.6')
    Object.assign(ui.output, { columns: 114, rows: 26 })
    ui.output.emit('resize')
    expect(ui.screen()).toContain('src/cost.js')
    expect(ui.screen()).toContain('src/part6.js')
    expect(ui.screen()).not.toContain('↑↓ Scroll')
    await ui.send('Esc')
    expect(ui.screen()).toMatch(/›.*overlap/)
  })

  it('navigates with arrows, handles overlapping edits, and retains selections across search and filters', async () => {
    const ui = launch()
    await ui.send('\r', 'a')
    expect(ui.screen()).toContain('1 selected')
    await ui.send('a')
    expect(ui.screen()).toContain('0 selected')
    await ui.send(' ', '\x1b[B', ' ')
    expect(ui.screen()).toContain('Already covered')
    await ui.send('\x1b[C', '\x1b[C', ' ')
    expect(ui.screen()).toContain('Review only')
    expect(ui.screen()).toContain('1 selected')
    await ui.send('/', 'POSSIBLECOPY', '\r')
    expect(ui.screen()).toContain('/ POSSIBLECOPY')
    expect(ui.screen()).toContain('possibleCopy')
    await ui.send('Esc', 'd')
    expect(ui.screen()).toContain('-const oldCost')
    await ui.send('Esc', 'w')
    expect(ui.screen()).toContain('external use')
    expect(ui.frames.at(-1)).not.toContain('\x1b[2J')
    await ui.send('Esc', 'q', 'q')
    await ui.done
    expect(check).not.toHaveBeenCalled()
  })

  it('requires separate confirmations for testing and application, even on a pasted double y', async () => {
    const ui = launch([])
    verified(main)
    await ui.send('1', ' ', '\x16')
    expect(ui.screen()).toContain('1 selected')
    await ui.send('v', 'node "check suite.js"', '\r')
    expect(ui.screen()).toContain('check suite.js')
    await ui.send('\r', '\x19')
    expect(check).not.toHaveBeenCalled()
    await ui.send('yy')
    expect(check).toHaveBeenCalledWith(
      expect.anything(),
      [main.id],
      expect.objectContaining({ argv: ['node', 'check suite.js'] }),
    )
    expect(ui.screen()).toContain('Apply 1 verified')
    await ui.send('\r', '\x19')
    expect(deliver).not.toHaveBeenCalled()
    await ui.send('y')
    expect(deliver).toHaveBeenCalledTimes(1)
    await ui.send('\x03')
    await ui.done
  })

  it('keeps confirmations and cancellation visible while scrolling a long Unicode diff at 48 × 15', async () => {
    const ui = launch(['node', '確認/équipe/👩‍💻.js'])
    Object.assign(ui.output, { columns: 48, rows: 15 })
    const text = '// ' + '⚠️'.repeat(260) + ' 終端\n'
    const bytes = Buffer.byteLength(text)
    const item = { ...main, bytes, edits: [{ path, start: 0, end: text.length, replacement: '' }] }
    Object.assign(ui.analysis.project.files[0], { text, bytes })
    ui.analysis.findings = [item]
    ui.analysis.summary = summarize(ui.analysis.project, [item])
    verified(item)
    const confirm = (action: string) => {
      const rows = ui.screen().split('\r\n')
      expect(rows).toHaveLength(14)
      expect(rows.filter((row) => stringWidth(row) > 46)).toEqual([])
      expect(rows.at(-1)).toContain(action)
      expect(rows.at(-1)).toContain('Esc  Cancel')
    }
    await ui.send('1', ' ', 'v')
    confirm('Run checks')
    await ui.send('y')
    confirm('Apply 1 verified')
    await ui.send('\x1b[F')
    confirm('Apply 1 verified')
    expect(ui.screen()).toContain('終端')
    await ui.send('n', 'q', 'q')
    await ui.done
    expect(deliver).not.toHaveBeenCalled()
  })

  it('cancels a running verification and restores terminal state on Ctrl+C', async () => {
    const ui = launch()
    let signal: AbortSignal | undefined
    vi.mocked(check).mockImplementation(
      (_a, _ids, options) =>
        new Promise((_, reject) => {
          signal = options.signal
          signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
        }),
    )
    await ui.send('1', ' ', 'v', 'y')
    expect(signal?.aborted).toBe(false)
    await ui.send('\x03')
    await ui.done
    expect(signal?.aborted).toBe(true)
    expect(deliver).not.toHaveBeenCalled()
    expect(ui.input.setRawMode.mock.calls).toEqual([[true], [false]])
    expect(ui.input.listenerCount('keypress')).toBe(0)
    expect(ui.output.listenerCount('resize')).toBe(0)
    expect(ui.frames.at(-1)).toContain('\x1b[?25h\x1b[?1049l')
  })

  it('blocks input below minimum dimensions, redraws on resize, and lets Esc cancel restoration', async () => {
    const ui = launch()
    ui.output.columns = 40
    ui.output.emit('resize')
    await ui.send('2')
    expect(ui.screen()).toContain('Enlarge')
    expect(history).not.toHaveBeenCalled()
    ui.output.columns = 48
    ui.output.rows = 15
    ui.output.emit('resize')
    await ui.send('2', 'y')
    expect(ui.screen()).toContain('Restore originals')
    await ui.send('Esc', 'q')
    await ui.done
    expect(undo).not.toHaveBeenCalled()
  })

  it('preserves Windows paths and quoted arguments, rejecting unsupported shell syntax', () => {
    expect(argumentsOf('"C:\\Program Files\\node.exe" test.js "a b" ""')).toEqual([
      'C:\\Program Files\\node.exe',
      'test.js',
      'a b',
      '',
    ])
    for (const input of ['', 'npm test | tee log', 'node && npm', 'test > out', 'node "unclosed']) {
      expect(() => argumentsOf(input)).toThrow()
    }
  })
})
