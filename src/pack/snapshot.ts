import { constants } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { MAX_TEXT, secret } from '../discover.js'

export interface Snapshot {
  temp: string
  cwd: string
  files: Set<string>
  redacted: Set<string>
}

function inside(parent: string, child: string) {
  const path = relative(parent, child)
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

const privateName =
  /^(?:\.shrink|\.fast|\.fast-anything|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.yarnrc\.yml|id_dsa|id_ecdsa|.*\.p12)$/i

// Use a fresh directory, independent inodes and one stable tree for both npm
// runs. Regular discovery skips build output, the main input to this command.
async function copyPackage(root: string, snapshot: Snapshot, signal?: AbortSignal) {
  const { cwd, files, redacted } = snapshot
  const pending = [{ dir: '', sensitive: false }]
  const linked = new Set<string>()
  let bytes = 0
  let count = 0
  while (pending.length) {
    signal?.throwIfAborted()
    const { dir, sensitive } = pending.pop()!
    const names = (await readdir(join(root, dir))).sort()
    for (let i = 0; i < names.length; i += 16) {
      signal?.throwIfAborted()
      // Drain in-flight IO even on errors before removing the temporary tree.
      const batch = await Promise.allSettled(
        names.slice(i, i + 16).map(async (name) => {
          if (name === '.git' || (!dir && (name === 'node_modules' || name === '.npmrc'))) return
          if (/[\\:\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufffd]/.test(name))
            throw new Error('Non-portable filename in package. Rename it before measuring.')
          const path = dir ? dir + '/' + name : name
          const source = join(root, path)
          const dest = join(cwd, path)
          const st = await lstat(source)
          const mask = sensitive || secret.test(name) || privateName.test(name)
          if (++count > 100_000)
            throw new Error('Pack a single package with at most 100,000 files and directories.')
          if (/^(?:\.npmignore|\.gitignore|package\.json)$/i.test(name) && !mask) {
            if (name !== name.toLowerCase() || !st.isFile() || st.size > MAX_TEXT)
              throw new Error('Expected regular, lowercase packaging metadata up to 2 MiB: ' + path)
          }
          if (st.isDirectory()) {
            await mkdir(dest)
            pending.push({ dir: path, sensitive: mask })
            return
          }
          if (!st.isFile()) throw new Error('Links and special files are unsupported in a pack copy: ' + path)
          if (st.nlink > 1) {
            // Copies break hard links. Two entries for the same inode could
            // otherwise turn a tar link into a second copy of the full file.
            const key = st.dev + ':' + st.ino
            if (linked.has(key)) throw new Error('Repeated hard-linked package input: ' + path)
            linked.add(key)
          }
          files.add(path)
          bytes += mask ? 0 : st.size
          if (bytes > 512 * 1024 * 1024)
            throw new Error('Pack a single package with at most 512 MiB of inputs.')
          if (mask) {
            // Ask npm if the path ships without ever opening the original.
            redacted.add(path)
            await writeFile(dest, '', { flag: 'wx' })
          } else {
            await copyFile(source, dest, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
          }
        }),
      )
      for (const result of batch) if (result.status === 'rejected') throw result.reason
    }
  }
}

export async function inPackageCopy<T>(
  directory: string,
  signal: AbortSignal | undefined,
  fn: (copy: Snapshot) => Promise<T>,
) {
  signal?.throwIfAborted()
  if (!(await lstat(resolve(directory))).isDirectory())
    throw new Error('Choose a package directory without symlinks.')
  const root = await realpath(directory)
  const base = await realpath(tmpdir())
  if (root === parse(root).root || inside(root, base))
    throw new Error('Choose a package folder and a temporary directory outside it.')
  if (!(await lstat(join(root, 'package.json'), { throwIfNoEntry: false }))?.isFile())
    throw new Error('Expected a regular package.json in the selected directory.')
  const temp = await mkdtemp(join(base, 'shrink-pack-'))
  const copy: Snapshot = { temp, cwd: join(temp, 'project'), files: new Set(), redacted: new Set() }
  try {
    await mkdir(copy.cwd)
    await copyPackage(root, copy, signal)
    signal?.throwIfAborted()
    return await fn(copy)
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 4 })
  }
}

export async function writeTrial(
  copy: Snapshot,
  path: '.npmignore' | 'package.json',
  text: string,
  signal?: AbortSignal,
) {
  const file = join(copy.cwd, path)
  const mode = copy.files.has(path) ? (await lstat(file)).mode & 0o777 : undefined
  const readonly = mode !== undefined && !(mode & 0o200)
  if (readonly) await chmod(file, mode | 0o200)
  await writeFile(file, text, { signal, flag: mode === undefined ? 'wx' : 'w' })
  if (readonly) await chmod(file, mode)
}

export async function readText(cwd: string, path: string, max = MAX_TEXT) {
  const file = join(cwd, path)
  const st = await lstat(file)
  if (!st.isFile() || st.size > max) throw new Error('Cannot safely read package input: ' + path)
  const data = await readFile(file)
  if (data.includes(0)) throw new Error('Expected UTF-8 text: ' + path)
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
}
