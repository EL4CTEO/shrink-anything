import { createHash, hash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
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
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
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

// Never share writable files with the checkout: even node_modules can contain
// caches and scripts that rewrite their own packages. Reflink where supported.
async function copyTree(root: string, dest: string, signal?: AbortSignal) {
  const pending = ['']
  while (pending.length) {
    signal?.throwIfAborted()
    const dir = pending.pop()!
    const entries = await readdir(join(root, dir), { withFileTypes: true })
    await batch(entries, async (entry) => {
      if (omit.test(entry.name) || secret.test(entry.name)) return
      if (entry.name === '.vite' && dir.endsWith('node_modules')) return
      const path = join(dir, entry.name)
      const from = join(root, path)
      const to = join(dest, path)
      if (entry.isDirectory()) {
        await mkdir(to)
        pending.push(path)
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
  }
}

export async function inCopy<T>(
  project: Project,
  signal: AbortSignal | undefined,
  fn: (cwd: string) => Promise<T>,
) {
  signal?.throwIfAborted()
  const root = await realpath(project.root)
  const temp = await realpath(tmpdir())
  if (inside(root, temp)) throw new Error('Choose a temporary directory outside the project')
  const cwd = await mkdtemp(join(temp, 'shrink-'))
  try {
    await copyTree(root, cwd, signal)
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
async function inputs(cwd: string, tracked: Set<string>, signal?: AbortSignal) {
  const files = new Map<string, Stamp>()
  const pending = [{ dir: '', output: false }]
  while (pending.length) {
    signal?.throwIfAborted()
    const { dir, output } = pending.pop()!
    const entries = await readdir(join(cwd, dir), { withFileTypes: true })
    await batch(entries, async (entry) => {
      const path = dir ? dir + '/' + entry.name : entry.name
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

export async function guardInputs(cwd: string, project: Project, changes: Change[], signal?: AbortSignal) {
  const tracked = new Set(project.files.map((file) => file.path))
  const expected = await inputs(cwd, tracked, signal)
  for (const file of project.files) {
    if (expected.get(file.path)?.hash !== file.hash) {
      throw new Error('File changed since scan: ' + file.path)
    }
  }
  for (const { path, after } of changes) {
    if (after === null) expected.delete(path)
    else expected.get(path)!.hash = hash('sha256', after)
  }
  return async () => {
    const actual = await inputs(cwd, tracked, signal)
    for (const [path, before] of expected) {
      const after = actual.get(path)
      if (after?.hash !== before.hash || after.mode !== before.mode) return path
    }
    for (const path of actual.keys()) if (!expected.has(path)) return path
  }
}
