import { createHash, hash } from 'node:crypto'
import { constants, createReadStream, type Dirent } from 'node:fs'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { secret } from '../discover.js'
import type { Change, Project } from '../model.js'

const omit =
  /^(?:\.git|\.svn|\.hg|\.shrink|\.fast|\.fast-anything|\.pytest_cache|__pycache__|\.cache|\.turbo|\.nyc_output|\.parcel-cache|\.mypy_cache|\.ruff_cache|\.pnpm-store)$/i
const generated = /^(?:dist|build|out|target|coverage|\.cache|\.next|\.nuxt)$/i
const source =
  /(?:^|\/)(?:src|tests?|specs?|__tests__|fixtures?)\/|\.(?:[cm]?[jt]sx?|pyi?|go|rs|rb|java|swift|cpp|[ch]|cs|kt|php|vue|svelte|lua|sh|bash|ps1|dart|snap|json|ya?ml|toml)$/i

function inside(root: string, file: string) {
  const path = relative(root, file)
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

// Bound outstanding IO, and drain the whole batch before a failure can trigger
// removal of the temporary directory.
async function batch<T>(items: T[], work: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += 32) {
    const results = await Promise.allSettled(items.slice(i, i + 32).map(work))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }
}

// Directory reads add new work to the same stack. Refill each slot as soon
// as it finishes, even when sibling directories contain very few files.
function drain<T>(pending: T[], work: (item: T) => Promise<void>) {
  return new Promise<void>((resolve, reject) => {
    let active = 0
    let failure: { reason: unknown } | undefined
    function schedule() {
      while (!failure && active < 32 && pending.length) {
        active++
        void run(pending.pop()!)
      }
      // Do not race cleanup against writes already in flight.
      if (!active) {
        if (failure) reject(failure.reason)
        else resolve()
      }
    }
    async function run(item: T) {
      try {
        await work(item)
      } catch (reason) {
        failure ??= { reason }
      }
      active--
      schedule()
    }
    schedule()
  })
}

// Never share writable files with the checkout: even node_modules can contain
// caches and scripts that rewrite their own packages. Reflink where supported.
async function copyTree(root: string, dest: string, signal?: AbortSignal, output?: string) {
  const pending: { path: string; entry: Dirent }[] = []
  async function list(dir: string) {
    signal?.throwIfAborted()
    const entries = await readdir(join(root, dir), { withFileTypes: true })
    for (const entry of entries) {
      if (omit.test(entry.name) || secret.test(entry.name)) continue
      if (entry.name === '.vite' && dir.endsWith('node_modules')) continue
      const path = join(dir, entry.name)
      // Build gates must start clean, even when the checkout has a stale dist/.
      if (output && path.split(sep).join('/') === output) continue
      pending.push({ path, entry })
    }
  }
  await list('')
  await drain(pending, async ({ path, entry }) => {
    signal?.throwIfAborted()
    const from = join(root, path)
    const to = join(dest, path)
    if (entry.isDirectory()) {
      await mkdir(to)
      await list(path)
    } else if (entry.isFile()) {
      await copyFile(from, to, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
    } else if (entry.isSymbolicLink()) {
      const target = await realpath(from)
      if (!inside(root, target)) throw new Error('External link in verification copy: ' + path)
      const local = join(dest, relative(root, target))
      if (process.platform === 'win32' && (await stat(target)).isDirectory()) {
        await symlink(local, to, 'junction')
      } else {
        await symlink(relative(dirname(to), local) || '.', to, 'file')
      }
    } else {
      throw new Error('Unsupported special file in verification copy: ' + path)
    }
  })
  signal?.throwIfAborted()
}

export async function inCopy<T>(
  project: Project,
  signal: AbortSignal | undefined,
  fn: (cwd: string) => Promise<T>,
  output?: string,
) {
  signal?.throwIfAborted()
  const root = await realpath(project.root)
  const temp = await realpath(tmpdir())
  if (inside(root, temp)) throw new Error('Choose a temporary directory outside the project')
  const cwd = await mkdtemp(join(temp, 'shrink-'))
  try {
    await copyTree(root, cwd, signal, output)
    return await fn(cwd)
  } finally {
    await rm(cwd, { force: true, recursive: true, maxRetries: 4 })
  }
}

interface Stamp {
  hash: string
  mode?: number
}

async function stamp(file: string): Promise<Stamp> {
  const { mode, size } = await stat(file)
  if (size <= 1024 * 1024) return { mode, hash: hash('sha256', await readFile(file)) }
  const result = createHash('sha256')
  for await (const chunk of createReadStream(file)) result.update(chunk)
  return { mode, hash: result.digest('hex') }
}

// Guard the entire scanned project plus source and tests that the scanner may
// have ignored. Permit generated artifacts from compilers and coverage tools.
async function inputs(
  cwd: string,
  tracked: Set<string>,
  signal?: AbortSignal,
  measured?: string,
  supplementalOnly = false,
) {
  const files = new Map<string, Stamp>()
  const pending = [{ dir: '', output: false }]
  while (pending.length) {
    signal?.throwIfAborted()
    const { dir, output } = pending.pop()!
    const entries = await readdir(join(cwd, dir), { withFileTypes: true })
    await batch(entries, async (entry) => {
      const path = dir ? dir + '/' + entry.name : entry.name
      if (measured && path === measured) return
      if (supplementalOnly && (secret.test(entry.name) || omit.test(entry.name) || tracked.has(path))) return
      if (entry.isDirectory()) {
        if (!omit.test(entry.name) && entry.name !== 'node_modules') {
          pending.push({ dir: path, output: output || generated.test(entry.name) })
        }
      } else if (tracked.has(path) || (!output && (entry.isSymbolicLink() || source.test(path)))) {
        const file = join(cwd, path)
        if (entry.isSymbolicLink()) files.set(path, { hash: 'link:' + (await readlink(file)) })
        else if (entry.isFile()) files.set(path, await stamp(file))
        else throw new Error('Unexpected special file: ' + path)
      }
    })
  }
  return files
}

// Ignored sources and tests can be imported by a build even though they have no
// entry in a scan. Bind their pre-edit contents across *all* copies and again
// immediately before delivery. Do not retain source text or expose paths.
export function supplementalInputs(project: Project, signal?: AbortSignal) {
  const root = project.root
  const tracked = new Set(project.files.map((file) => file.path))
  let baseline: string | undefined
  let output: string | undefined
  async function bind(cwd: string, files: Map<string, Stamp>, measured?: string) {
    const digest = createHash('sha256')
    for (const path of Array.from(files.keys())
      .filter((path) => !tracked.has(path))
      .sort()) {
      signal?.throwIfAborted()
      const stamp = files.get(path)!
      let value = stamp.hash
      // copyTree relocates internal links and Windows junctions. Their raw
      // absolute targets would differ for every disposable copy.
      if (value.startsWith('link:')) {
        // The private copy has already resolved link chains. Its destination
        // might not exist yet when the link points at an omitted build/cache.
        const to =
          cwd === root
            ? await realpath(join(cwd, path))
            : resolve(dirname(join(cwd, path)), value.slice('link:'.length))
        if (!inside(cwd, to)) throw new Error('External link in verification inputs: ' + path)
        value = 'link:' + relative(cwd, to)
      }
      digest.update(JSON.stringify([path, value, stamp.mode]))
    }
    const next = digest.digest('hex')
    if (baseline !== undefined && (baseline !== next || measured !== output))
      throw new Error('Additional project inputs changed during verification. Verify again.')
    baseline = next
    output = measured
  }
  return {
    bind,
    async assertCurrent() {
      if (baseline === undefined) throw new Error('Missing verification inputs.')
      await bind(root, await inputs(root, tracked, signal, output, true), output)
    },
  }
}

export async function guardInputs(
  cwd: string,
  project: Project,
  changes: Change[],
  signal?: AbortSignal,
  measured?: string,
  supplement?: ReturnType<typeof supplementalInputs>,
) {
  const tracked = new Set(project.files.map((file) => file.path))
  const expected = await inputs(cwd, tracked, signal, measured)
  for (const file of project.files) {
    if (expected.get(file.path)?.hash !== file.hash) {
      throw new Error('File changed since scan: ' + file.path)
    }
  }
  await supplement?.bind(cwd, expected, measured)
  for (const { path, after } of changes) {
    if (after === null) expected.delete(path)
    else expected.get(path)!.hash = hash('sha256', after)
  }
  return async () => {
    const actual = await inputs(cwd, tracked, signal, measured)
    for (const [path, before] of expected) {
      const after = actual.get(path)
      if (after?.hash !== before.hash || after.mode !== before.mode) return path
    }
    for (const path of actual.keys()) if (!expected.has(path)) return path
  }
}
