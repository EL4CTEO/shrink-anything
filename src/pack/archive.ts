import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { compare } from '../edits.js'
import { isRecord } from '../inventory/literals.js'
import type { Archive, PackOptions } from './model.js'
import type { Snapshot } from './snapshot.js'

const run = promisify(execFile)

// Use npm from the Node installation. Never resolve a project-local npm,
// shell shim, npm_execpath, or any executable from the directory being packed.
export async function nodeNpm() {
  const bin = dirname(process.execPath)
  const roots = [join(bin, 'node_modules/npm'), resolve(bin, '../lib/node_modules/npm')]
  if (process.platform !== 'win32') {
    const linked = await realpath(join(bin, 'npm')).catch(() => '')
    if (basename(linked) === 'npm-cli.js') roots.push(dirname(dirname(linked)))
    roots.push('/usr/share/nodejs/npm')
  }
  for (const root of roots) {
    const cli = await realpath(join(root, 'bin/npm-cli.js')).catch(() => '')
    if (!cli) continue
    const base = dirname(dirname(cli))
    const { name, version } = JSON.parse(await readFile(join(base, 'package.json'), 'utf8'))
    if (name === 'npm' && typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version))
      return { cli, version, modules: base === '/usr/share/nodejs/npm' ? dirname(base) : base }
  }
  throw new Error('npm was not found beside Node. Use a Node installation that includes npm.')
}

function inventory(stdout: string, snapshot: Snapshot, name: string, version: string): Archive {
  const json: unknown = JSON.parse(stdout)
  // npm 11 returns an array. npm 12 keys the result by package name.
  const entries = Array.isArray(json) ? json : isRecord(json) ? Object.values(json) : []
  const info: unknown = entries[0]
  if (
    entries.length !== 1 ||
    !isRecord(info) ||
    info.name !== name ||
    info.version !== version ||
    typeof info.size !== 'number' ||
    !Number.isSafeInteger(info.size) ||
    info.size <= 0 ||
    typeof info.integrity !== 'string' ||
    !Array.isArray(info.files) ||
    info.entryCount !== info.files.length
  )
    throw new Error('Unexpected npm pack result.')
  const paths = new Set<string>()
  let bytes = 0
  const files = info.files
    .map((file: unknown) => {
      if (
        !isRecord(file) ||
        typeof file.path !== 'string' ||
        !snapshot.files.has(file.path) ||
        paths.has(file.path) ||
        typeof file.size !== 'number' ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        typeof file.mode !== 'number' ||
        !Number.isSafeInteger(file.mode)
      )
        throw new Error('Unexpected file in npm pack inventory.')
      if (snapshot.redacted.has(file.path))
        throw new Error('npm would include a sensitive filename. Exclude it before measuring: ' + file.path)
      paths.add(file.path)
      bytes += file.size
      return { path: file.path, bytes: file.size, mode: file.mode }
    })
    .sort((a, b) => compare(a.path, b.path))
  if (info.unpackedSize !== bytes || !paths.has('package.json'))
    throw new Error('Incomplete npm pack inventory.')
  return { size: { files: files.length, bytes, gzipBytes: info.size }, integrity: info.integrity, files }
}

export async function packArchive(
  snapshot: Snapshot,
  npm: Awaited<ReturnType<typeof nodeNpm>>,
  manifest: { name: string; version: string },
  stage: 'before' | 'after',
  options: PackOptions,
) {
  const { cwd, temp } = snapshot
  const { signal, timeoutMs = 120_000 } = options
  signal?.throwIfAborted()
  await mkdir(join(temp, stage))
  const args = [
    '--permission',
    '--allow-fs-read=' + npm.modules,
    '--allow-fs-read=' + temp,
    '--allow-fs-write=' + temp,
    npm.cli,
    'pack',
    '--json',
    '--ignore-scripts',
    '--offline',
    '--workspaces=false',
    '--no-update-notifier',
    '--no-audit',
    '--no-fund',
    '--logs-max=0',
    '--cache=../cache',
    '--userconfig=../user.npmrc',
    '--globalconfig=../global.npmrc',
    '--pack-destination=../' + stage,
  ]
  const env = {
    HOME: temp,
    USERPROFILE: temp,
    APPDATA: temp,
    LOCALAPPDATA: temp,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    PATH: dirname(process.execPath),
    SystemRoot: process.env.SystemRoot,
  }
  const { stdout } = await run(process.execPath, args, {
    cwd,
    env,
    signal,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  }).catch((error: NodeJS.ErrnoException & { killed?: boolean }) => {
    signal?.throwIfAborted()
    // stderr may contain untrusted paths or metadata. Do not copy it into reports.
    if (error.killed) throw new Error('npm pack timed out or exceeded the output limit.')
    throw new Error('npm pack failed with scripts disabled. Check the package with npm ' + npm.version + '.')
  })
  const result = inventory(stdout, snapshot, manifest.name, manifest.version)
  const filename = manifest.name.replace(/^@/, '').replace('/', '-') + '-' + manifest.version + '.tgz'
  const digest = createHash('sha512')
  let bytes = 0
  for await (const chunk of createReadStream(join(temp, stage, filename), { signal })) {
    bytes += chunk.length
    digest.update(chunk)
  }
  if (bytes !== result.size.gzipBytes || result.integrity !== 'sha512-' + digest.digest('base64'))
    throw new Error('Packed archive did not match npm’s reported size and integrity.')
  return result
}
