import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { scan } from '../src/engine.js'
import { watch, type WatchEvent } from '../src/watch.js'

// Keep real discovery and analysis. Inject notifications where OS timing
// would otherwise determine how many bursts arrive during a slow scan.
const controls = vi.hoisted(() => ({
  watcher: undefined as (EventEmitter & { close: () => void }) | undefined,
  output: undefined as string | undefined,
}))
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>()
  return {
    ...fs,
    watch(path: string, options: { recursive: true }, listener: (type: string, path: string | null) => void) {
      if (controls.watcher) return controls.watcher.on('change', listener)
      return fs.watch(path, options, listener)
    },
    fstatSync(fd: number, options: { bigint: true }) {
      if (fd === 1 && controls.output) return fs.lstatSync(controls.output, options)
      return fs.fstatSync(fd, options)
    },
  }
})
vi.mock('../src/engine.js', async (load) => {
  const engine = await load<typeof import('../src/engine.js')>()
  return { ...engine, scan: vi.fn(engine.scan) }
})
afterEach(() => {
  controls.watcher = undefined
  controls.output = undefined
  vi.mocked(scan).mockReset()
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'shrink-watch-'))
  const controller = new AbortController()
  onTestFinished(() => {
    controller.abort()
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  mkdirSync(join(root, 'assets'))
  const write = (path: string, data: string) => writeFileSync(join(root, path), data)
  write('assets/orchard.svg', '<svg/>')
  write('index.html', '<p>Fresh fruit</p>')
  const options = {
    only: ['asset'] as ['asset'],
    debounceMs: 50,
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
  }
  const events: WatchEvent[] = []
  const stop = () => controller.abort()
  return { root, options, events, write, stop }
}
function simulate() {
  const source = Object.assign(new EventEmitter(), { close: vi.fn() })
  controls.watcher = source
  const change = (name: string | null) => source.emit('change', 'rename', name)
  return { source, change }
}

test('observes a nested save on the native watcher and stops on cancellation without a cache', async () => {
  const { root, options, events, write, stop } = fixture()
  await watch(root, options, (event) => {
    events.push(event)
    if (event.initial) write('assets/pear.svg', '<svg>pear</svg>')
    else stop()
  })
  expect(events).toMatchObject([
    { initial: true, added: 1, resolved: 0, unchanged: 0, analysis: { cached: false } },
    { initial: false, added: 1, resolved: 0, unchanged: 1, analysis: { cached: false } },
  ])
  expect(events[1].analysis.findings.map((f) => f.path)).toContain('assets/pear.svg')
  expect(readdirSync(root).sort()).toEqual(['assets', 'index.html'])
})

test('coalesces a burst and preserves edits that arrive before a slow scan returns', async () => {
  const { root, options, events, write, stop } = fixture()
  const { source, change } = simulate()
  const original = await vi.importActual<typeof import('../src/engine.js')>('../src/engine.js')
  let whileBusy = 0
  await watch(root, options, (event) => {
    events.push(event)
    if (event.initial) {
      vi.mocked(scan).mockImplementationOnce(async (...args) => {
        const analysis = await original.scan(...args)
        write('index.html', '<p>Last edit</p>')
        change(null)
        await sleep(120)
        whileBusy = vi.mocked(scan).mock.calls.length
        return analysis
      })
      write('index.html', '<img src="orchard.svg">')
      for (let i = 0; i < 30; i++) change('index.html')
    } else if (events.length === 3) stop()
  })
  expect(events).toMatchObject([
    { initial: true, added: 1, resolved: 0, unchanged: 0 },
    { initial: false, added: 0, resolved: 1, unchanged: 0 },
    { initial: false, added: 1, resolved: 0, unchanged: 0 },
  ])
  expect(whileBusy).toBe(2)
  expect(scan).toHaveBeenCalledTimes(3)
  expect(source.close).toHaveBeenCalledOnce()
})

test('preserves initial-scan events and invalidates a fingerprint when discovery loses visibility', async () => {
  const { root, options, events, write, stop } = fixture()
  mkdirSync(join(root, 'nested'))
  const { change } = simulate()
  const original = await vi.importActual<typeof import('../src/engine.js')>('../src/engine.js')
  vi.mocked(scan).mockImplementationOnce(async (...args) => {
    const snapshot = await original.scan(...args)
    write('nested/.git', '')
    change('nested/.git')
    return snapshot
  })
  await watch(root, options, (event) => {
    events.push(event)
    if (!event.initial) stop()
  })
  expect(events).toHaveLength(2)
  expect(events[1].analysis.project.files).toEqual(events[0].analysis.project.files)
  expect(events[1].analysis.fingerprint).not.toBe(events[0].analysis.fingerprint)
  expect(events[1].analysis.project.warnings).toEqual([expect.stringMatching(/nested repository/)])
  expect(events[1]).toMatchObject({
    added: 1,
    resolved: 1,
    unchanged: 0,
    analysis: { findings: [{ risk: 'review' }] },
  })
})

test('matches moved dependency declarations even when scan IDs change', async () => {
  const { root, options, events, write, stop } = fixture()
  const { change } = simulate()
  const manifest = { dependencies: { orchard: '1' } }
  write('package.json', JSON.stringify(manifest))
  await watch(root, { ...options, only: ['dep'] }, (event) => {
    events.push(event)
    if (event.initial) {
      write('package.json', JSON.stringify(manifest, null, 2))
      change('package.json')
    } else stop()
  })
  expect(events[1]).toMatchObject({ added: 0, resolved: 0, unchanged: 1 })
  expect(events[1].analysis.findings[0].id).not.toBe(events[0].analysis.findings[0].id)
})

test('filters build, metadata and regular stdout noise and suppresses identical snapshots', async () => {
  const { root, options, events, write, stop } = fixture()
  const { source, change } = simulate()
  write('output.jsonl', '')
  controls.output = join(root, 'output.jsonl')
  const running = watch(root, options, (event) => {
    events.push(event)
  })
  try {
    await vi.waitFor(() => expect(events).toHaveLength(1))
    for (const path of [
      '.git',
      '.git/index',
      'src\\node_modules\\x.js',
      'dist/bundle.js',
      'cache/.env.local',
      '.shrink/v1/file',
      'output.jsonl',
    ])
      change(path)
    await sleep(120)
    expect(scan).toHaveBeenCalledTimes(1)
    change('index.html')
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(2))
    await sleep(80)
    expect(events).toHaveLength(1)
    write('.shrinkignore', 'assets/**\n')
    change('.shrinkignore')
    await vi.waitFor(() => expect(events).toHaveLength(2))
    expect(events[1]).toMatchObject({ initial: false, added: 0, resolved: 1 })
  } finally {
    stop()
    await running
  }
  expect(source.close).toHaveBeenCalledOnce()
})

test('aborts during the quiet period without waiting for a long timer', async () => {
  const { root, options, stop } = fixture()
  const { source, change } = simulate()
  await watch(root, { ...options, debounceMs: 60_000 }, () => {
    change('index.html')
    setTimeout(stop, 30)
  })
  expect(scan).toHaveBeenCalledOnce()
  expect(source.close).toHaveBeenCalledOnce()
})

test('closes on cancellation during discovery without emitting a partial result', async () => {
  const { root, options, stop } = fixture()
  const { source } = simulate()
  const emit = vi.fn()
  await watch(root, { ...options, progress: stop }, emit)
  expect(emit).not.toHaveBeenCalled()
  expect(source.close).toHaveBeenCalledOnce()
})

test('propagates watcher, scanner and output errors and closes each subscription', async () => {
  const { root, options } = fixture()
  const first = simulate()
  await expect(
    watch(root, options, () => first.source.emit('error', new Error('watch limit'))),
  ).rejects.toThrow('watch limit')
  expect(first.source.close).toHaveBeenCalledOnce()
  const second = simulate()
  await expect(
    watch(root, options, () => {
      throw new Error('output failed')
    }),
  ).rejects.toThrow('output failed')
  expect(second.source.close).toHaveBeenCalledOnce()
  const third = simulate()
  vi.mocked(scan).mockRejectedValueOnce(new Error('scan failed'))
  await expect(watch(root, options, vi.fn())).rejects.toThrow('scan failed')
  expect(third.source.close).toHaveBeenCalledOnce()
  const fourth = simulate()
  await expect(watch(root, options, () => fourth.source.emit('close'))).rejects.toThrow(/watcher stopped/)
  expect(fourth.source.close).toHaveBeenCalledOnce()
})

test('rejects invalid options and skips pre-cancelled work', async () => {
  const { root, options, stop } = fixture()
  await expect(watch(root, { ...options, cache: true }, vi.fn())).rejects.toThrow(/fresh scans/)
  for (const debounceMs of [0, 49, 60_001, NaN, 50.5])
    await expect(watch(root, { ...options, debounceMs }, vi.fn())).rejects.toThrow(/debounce/)
  stop()
  await watch(root, options, vi.fn())
  expect(scan).not.toHaveBeenCalled()
})
