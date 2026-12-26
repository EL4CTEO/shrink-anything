import { fstatSync, lstatSync, watch as observe } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join, parse } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { tokens } from './baseline.js'
import { profile } from './scope.js'
import { ignoredDirectory, secret } from './discover.js'
import { scan, type Analysis, type ScanOptions } from './engine.js'

export interface WatchEvent {
  analysis: Analysis
  initial: boolean
  added: number
  resolved: number
  unchanged: number
}

// Only discard definite noise. A missing filename must trigger discovery.
// Both ignore files remain interesting, including changes in subdirectories.
function skip(path: string | null) {
  if (!path) return false
  if (path === '.git') return true
  const parts = path.split(/[\\/]/)
  return parts.some(
    (name, i) =>
      secret.test(name) ||
      name === '.shrink-baseline.json' ||
      (i < parts.length - 1 && ignoredDirectory(name)),
  )
}

// Avoid feedback when a shell redirects stdout to a file inside the project.
// Terminals and pipes pay no per-event filesystem cost.
function outputFile(root: string) {
  try {
    const output = fstatSync(1, { bigint: true })
    if (!output.isFile() || !output.ino) return
    return (path: string | null) => {
      if (!path || isAbsolute(path) || path.split(/[\\/]/).includes('..')) return false
      try {
        const file = lstatSync(join(root, path), { bigint: true })
        return file.ino === output.ino && file.dev === output.dev
      } catch {
        return false // Includes deletions and atomic saves.
      }
    }
  } catch {
    return undefined
  }
}

function changes() {
  let signature: string | undefined
  let previous = new Map<string, number>()
  let count = 0
  return (analysis: Analysis): WatchEvent | undefined => {
    const key = JSON.stringify([analysis.fingerprint, analysis.project.warnings])
    if (signature === key) return
    const initial = signature === undefined
    const current = new Map<string, number>()
    let unchanged = 0
    for (const token of tokens(analysis)) {
      const occurrence = (current.get(token) ?? 0) + 1
      if (occurrence <= (previous.get(token) ?? 0)) unchanged++
      current.set(token, occurrence)
    }
    const resolved = count - unchanged
    count = analysis.findings.length
    signature = key
    previous = current
    return { analysis, initial, added: count - unchanged, resolved, unchanged }
  }
}

/** Subscribe before the first scan. Keep one wake-up and a sliding deadline,
 * including during a slow scan, so rescans cannot race or overlap. */
export async function watch(
  directory: string,
  options: ScanOptions & { debounceMs: number },
  emit: (event: WatchEvent) => void,
): Promise<void> {
  const { debounceMs } = options
  if (!Number.isSafeInteger(debounceMs) || debounceMs < 50 || debounceMs > 60_000)
    throw new Error('Choose a debounce interval between 50 and 60000 ms.')
  if (options.cache) throw new Error('Watch requires fresh scans. Omit --cache.')
  if (options.signal?.aborted) return
  const root = await realpath(directory)
  if (parse(root).root === root) throw new Error('Choose a project folder instead of the filesystem root.')
  const failure = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, failure.signal]) : failure.signal
  if (signal.aborted) return
  const inspect = changes()
  const config: ScanOptions = {
    only: options.only?.slice(),
    ...profile(options),
    exclude: options.exclude?.slice(),
    progress: options.progress,
    signal,
  }
  let pending = Promise.withResolvers<void>()
  let deadline = 0
  const isOutput = outputFile(root)
  const watcher = observe(root, { recursive: true }, (_, path) => {
    if (skip(path) || isOutput?.(path)) return
    deadline = performance.now() + debounceMs
    pending.resolve()
  })
  const onError = (error: Error) => failure.abort(error)
  const onClose = () =>
    failure.abort(new Error('File watcher stopped. Check the directory and restart watch.'))
  const wake = () => pending.resolve()
  async function publish() {
    const analysis = await scan(root, config)
    if (signal.aborted) return
    const event = inspect(analysis)
    if (event) emit(event)
  }
  watcher.on('error', onError)
  watcher.on('close', onClose)
  signal.addEventListener('abort', wake, { once: true })
  try {
    while (!signal.aborted) {
      await publish()
      await pending.promise
      while (!signal.aborted) {
        const remaining = deadline - performance.now()
        if (remaining <= 0) break
        await sleep(Math.ceil(remaining), undefined, { signal })
      }
      pending = Promise.withResolvers<void>()
    }
  } catch (error) {
    if (
      !signal.aborted ||
      (error !== signal.reason && !(error instanceof Error && error.name === 'AbortError'))
    )
      throw error
  } finally {
    signal.removeEventListener('abort', wake)
    watcher.off('close', onClose)
    watcher.off('error', onError)
    watcher.close()
  }
  if (failure.signal.aborted) throw failure.signal.reason
}
