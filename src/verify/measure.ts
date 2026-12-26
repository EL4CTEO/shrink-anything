import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { secret } from '../discover.js'
import type { BuildMeasurement, BuildSample, Project, VerifyOptions } from '../model.js'
import { validatePaths } from '../transaction/files.js'
import { measureArtifacts } from '../weight.js'
import { checkArtifacts } from './artifacts.js'

/** Refuse links anywhere in an output path, including a parent created by a build. */
async function target(root: string, path: string) {
  let directory = root
  for (const part of path.split('/')) {
    directory = join(directory, part)
    const stat = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!stat) return
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
      throw new Error('Links and special files cannot be measured: ' + path)
  }
  return directory
}

export async function buildGate(project: Project, options: VerifyOptions) {
  const { measure, minSaved = 0, minGzipSaved, signal } = options
  if (measure === undefined) {
    if (options.minSaved !== undefined || minGzipSaved !== undefined)
      throw new Error('Savings thresholds require --measure <path>.')
    return
  }
  for (const n of [minSaved, minGzipSaved ?? 0]) {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('Expected a nonnegative byte threshold.')
  }
  const path = measure.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '')
  validatePaths([{ path }])
  if (
    path
      .split('/')
      .some((name) => secret.test(name) || /^(?:\.fast|\.fast-anything|\.shrink-baseline\.json)$/i.test(name))
  )
    throw new Error('Choose a build output path.')
  const lower = path.toLowerCase()
  if (
    project.files.some((f) => {
      const file = f.path.toLowerCase()
      return file === lower || file.startsWith(lower + '/') || lower.startsWith(file + '/')
    })
  )
    throw new Error('Build output overlaps scanned project inputs. Choose an ignored output such as dist/.')
  await target(project.root, path)

  let measurement: BuildMeasurement | undefined
  let original: Map<string, number> | undefined
  return {
    path,
    get measurement() {
      return measurement
    },
    async ensureClean(cwd: string) {
      if (await target(cwd, path)) throw new Error('Expected a clean output before the build: ' + path)
    },
    async read(cwd: string): Promise<BuildSample> {
      const file = await target(cwd, path)
      if (!file) throw new Error('The check did not produce ' + path)
      const kind = (await lstat(file)).isDirectory() ? 'directory' : 'file'
      const inventory = new Map<string, number>()
      const { files, bytes, gzipBytes, fingerprint } = await measureArtifacts(
        file,
        { gzip: true, attest: true, signal },
        (path, bytes) => inventory.set(path, bytes),
      )
      if (!files || !bytes || gzipBytes === undefined || !fingerprint)
        throw new Error('Empty build output: ' + path)
      if (original && measurement?.before.kind === 'directory' && kind === 'directory') {
        await checkArtifacts(file, original, inventory, signal)
      }
      original ??= inventory
      return { kind, files, bytes, gzipBytes, fingerprint }
    },
    evaluate(sample: BuildSample): string | undefined {
      if (!measurement) {
        measurement = { path, before: sample, minSaved, ...(minGzipSaved !== undefined && { minGzipSaved }) }
        return
      }
      const { before } = measurement
      if (before.kind !== sample.kind) return 'Build output changed between a file and a directory.'
      const saved = {
        files: before.files - sample.files,
        bytes: before.bytes - sample.bytes,
        gzipBytes: before.gzipBytes - sample.gzipBytes,
      }
      if (saved.bytes < minSaved)
        return `Build saved ${saved.bytes} raw bytes. Required at least ${minSaved}.`
      if (minGzipSaved !== undefined && saved.gzipBytes < minGzipSaved)
        return `Build saved ${saved.gzipBytes} gzip bytes. Required at least ${minGzipSaved}.`
      measurement.after = sample
      measurement.saved = saved
    },
  }
}
