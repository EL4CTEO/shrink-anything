import { constants } from 'node:fs'
import { lstat, open, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { visit } from 'jsonc-parser'
import { clean, size } from './display.js'
import { buildKinds, type BuildWeight } from './weight.js'

const maxBytes = 64 * 1024
const groupMetrics = ['bytes', 'gzipBytes', 'files'] as const
const metrics = [...groupMetrics, 'duplicateBytes', 'largestFileBytes'] as const
type Metric = (typeof metrics)[number]
type Kind = (typeof buildKinds)[number]
type GroupLimits = Partial<Record<(typeof groupMetrics)[number], number>>

/** Normalized ceilings, always in whole bytes or file counts. */
export interface BuildBudget extends GroupLimits {
  version: 1
  duplicateBytes?: number
  largestFileBytes?: number
  groups?: Partial<Record<Kind, GroupLimits>>
}
export interface BudgetViolation {
  metric: Metric
  kind?: Kind
  actual: number
  limit: number
  over: number
  path?: string
}
export interface BudgetResult {
  ok: boolean
  checks: number
  violations: BudgetViolation[]
}

function limitsObject(value: unknown, field: string, allowed: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length)
    throw new Error('Expected a nonempty object for ' + field + '.')
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      throw new Error(
        'Unknown ' + field + ' key ' + JSON.stringify(key) + '. Choose from ' + allowed.join(', ') + '.',
      )
  }
  return value as Record<string, unknown>
}

function limit(value: unknown, key: Metric, field: string) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (key === 'files') throw new Error(field + ' must be a nonnegative safe integer.')
  if (typeof value === 'string') {
    const match = /^(\d{1,16})(?:\.(\d{1,20}))? *(B|KiB|MiB|GiB)?$/i.exec(value.trim())
    if (match) {
      const [, whole, fraction = '', unit = 'B'] = match
      const exponent = ['b', 'kib', 'mib', 'gib'].indexOf(unit.toLowerCase())
      if (!fraction || exponent > 0) {
        // Floor fractional ceilings exactly, even just below a whole-byte boundary.
        const bytes = (BigInt(whole + fraction) * 1024n ** BigInt(exponent)) / 10n ** BigInt(fraction.length)
        if (bytes <= Number.MAX_SAFE_INTEGER) return Number(bytes)
      }
    }
  }
  throw new Error(field + ' must be a nonnegative safe byte count or a size such as "1.5 MiB".')
}

/** Parse a CLI byte limit with the same units as budget files. */
export function byteLimit(value: string, field: string, minimum = false) {
  const bytes = limit(value, 'bytes', field)
  if (!minimum || !value.includes('.')) return bytes
  const [, whole, fraction, unit] = /^(\d+)\.(\d+) *(KiB|MiB|GiB)$/i.exec(value.trim())!
  const exponent = ['b', 'kib', 'mib', 'gib'].indexOf(unit.toLowerCase())
  const roundedUp =
    bytes +
    Number((BigInt(whole + fraction) * 1024n ** BigInt(exponent)) % 10n ** BigInt(fraction.length) !== 0n)
  if (!Number.isSafeInteger(roundedUp)) throw new Error(field + ' exceeds the byte limit.')
  return roundedUp
}

function normalize(value: unknown): BuildBudget {
  const raw = limitsObject(value, 'budget', ['version', ...metrics, 'groups'])
  if (raw.version !== 1) throw new Error('Expected budget version 1.')
  if (Object.keys(raw).length === 1) throw new Error('The budget needs at least one limit.')
  const result: BuildBudget = { version: 1 }
  for (const key of metrics) {
    if (Object.hasOwn(raw, key)) result[key] = limit(raw[key], key, 'budget.' + key)
  }
  if (Object.hasOwn(raw, 'groups')) {
    const groups = limitsObject(raw.groups, 'budget.groups', buildKinds)
    result.groups = {}
    for (const kind of buildKinds) {
      if (!Object.hasOwn(groups, kind)) continue
      const field = 'budget.groups.' + kind
      const group = limitsObject(groups[kind], field, groupMetrics)
      const limits: GroupLimits = {}
      for (const key of groupMetrics) {
        if (Object.hasOwn(group, key)) limits[key] = limit(group[key], key, field + '.' + key)
      }
      result.groups[kind] = limits
    }
  }
  return result
}

export function parseBudget(text: string): BuildBudget {
  if (Buffer.byteLength(text) > maxBytes) throw new Error('Budget files must be at most 64 KiB.')
  const raw = text.replace(/^\uFEFF/, '')
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    // Keep the location when available without echoing file contents from V8's diagnostic.
    const position = error instanceof SyntaxError && error.message.match(/\(line \d+ column \d+\)$/)
    const location = position ? ' ' + position[0] : ''
    throw new Error(
      'Invalid budget JSON' + location + '. Use double quotes and omit comments and trailing commas.',
    )
  }
  // JSON.parse loses repeated keys and can round a fractional literal to an integer.
  const keys: Set<string>[] = []
  visit(raw, {
    onArrayBegin() {
      throw new Error('Arrays are not valid in a budget.')
    },
    onObjectBegin() {
      if (keys.length >= 3) throw new Error('Budget objects may only nest under groups and a build kind.')
      keys.push(new Set())
    },
    onObjectEnd() {
      keys.pop()
    },
    onObjectProperty(key, _offset, _length, line) {
      const current = keys.at(-1)!
      if (current.has(key))
        throw new Error('Duplicate budget key ' + JSON.stringify(key) + ' on line ' + (line + 1) + '.')
      current.add(key)
    },
    onLiteralValue(value, offset, length, line) {
      if (typeof value === 'number' && !/^\d+$/.test(raw.slice(offset, offset + length)))
        throw new Error('Use unsigned whole numbers in the budget on line ' + (line + 1) + '.')
    },
  })
  return normalize(value)
}

export async function readBudget(file: string): Promise<BuildBudget> {
  const path = resolve(file)
  const invalid = new Error('Expected a regular UTF-8 budget file up to 64 KiB.')
  const info = await lstat(path)
  if (!info.isFile() || info.size > maxBytes) throw invalid
  const input = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const stat = await input.stat()
    if (!stat.isFile() || stat.size !== info.size) throw invalid
    // Read one byte past the declared size to catch growth without an unbounded allocation.
    const data = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < data.length) {
      const { bytesRead } = await input.read(data, length, data.length - length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length !== stat.size) throw new Error('The budget changed while reading it.')
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, length))
    } catch {
      throw invalid
    }
    return parseBudget(text)
  } finally {
    await input.close()
  }
}

function largestBytes(weight: BuildWeight) {
  return weight.files === 0 ? 0 : weight.largest[0]?.bytes
}

export function createBudget(weight: BuildWeight): BuildBudget {
  const totals = ({ bytes, gzipBytes, files }: Pick<BuildWeight, 'bytes' | 'gzipBytes' | 'files'>) => ({
    bytes,
    ...(weight.gzipBytes === undefined ? {} : { gzipBytes }),
    files,
  })
  return normalize({
    version: 1,
    ...totals(weight),
    duplicateBytes: weight.duplicateBytes,
    largestFileBytes: largestBytes(weight),
    ...(weight.groups.length
      ? { groups: Object.fromEntries(weight.groups.map((group) => [group.kind, totals(group)])) }
      : {}),
  })
}

/** Resolve the parent first so a directory alias cannot put a new report into the build. */
export async function outsideBuild(file: string, root: string): Promise<string> {
  const path = resolve(file)
  const target = join(await realpath(dirname(path)), basename(path))
  const delta = relative(await realpath(root), target)
  if (!isAbsolute(delta) && delta !== '..' && !delta.startsWith('..' + sep))
    throw new Error('Save the output outside the measured build so later runs do not count it.')
  return target
}

export async function saveBudget(file: string, weight: BuildWeight, root: string): Promise<BuildBudget> {
  const target = await outsideBuild(file, root)
  const limits = createBudget(weight)
  await writeFile(target, JSON.stringify(limits, null, 2) + '\n', { flag: 'wx' })
  return limits
}

export function requiresGzip(budget?: BuildBudget): boolean {
  return (
    budget?.gzipBytes !== undefined ||
    Object.values(budget?.groups ?? {}).some((g) => g.gzipBytes !== undefined)
  )
}

export function checkBudget(weight: BuildWeight, budget: BuildBudget): BudgetResult {
  const limits = normalize(budget)
  if (requiresGzip(limits) && weight.gzipBytes === undefined)
    throw new Error('This budget needs gzip measurements. Weigh the build with gzip enabled.')
  let checks = 0
  const violations: BudgetViolation[] = []
  function check(metric: Metric, actual: number | undefined, limit: number | undefined, kind?: Kind) {
    if (limit === undefined) return
    if (actual === undefined || !Number.isSafeInteger(actual) || actual < 0)
      throw new Error('Missing or invalid build measurement for ' + metric + '.')
    checks++
    if (actual > limit)
      violations.push({
        metric,
        ...(kind ? { kind } : {}),
        actual,
        limit,
        over: actual - limit,
        ...(metric === 'largestFileBytes' ? { path: weight.largest[0].path } : {}),
      })
  }
  for (const key of groupMetrics) check(key, weight[key], limits[key])
  check('duplicateBytes', weight.duplicateBytes, limits.duplicateBytes)
  check('largestFileBytes', largestBytes(weight), limits.largestFileBytes)
  for (const kind of buildKinds) {
    const group = limits.groups?.[kind]
    if (!group) continue
    const measured = weight.groups.find((g) => g.kind === kind)
    for (const key of groupMetrics) check(key, measured ? measured[key] : 0, group[key], kind)
  }
  return { ok: violations.length === 0, checks, violations }
}

export const budgetLabels: Record<Metric, string> = {
  bytes: 'Raw size',
  gzipBytes: 'Gzip size',
  files: 'File count',
  duplicateBytes: 'Duplicate bytes',
  largestFileBytes: 'Largest file',
}
export function formatBudget({ ok, checks, violations }: BudgetResult): string {
  const count = checks + (checks === 1 ? ' limit' : ' limits')
  if (ok) return '  Budget passed · ' + count + ' checked'
  return [
    '  Budget exceeded · ' + (checks === 1 ? count : violations.length + ' of ' + count),
    ...violations.map(({ metric, kind, actual, limit, over, path }) => {
      const label = (kind ? kind + ' · ' : '') + budgetLabels[metric] + (path ? ' ' + clean(path) : '')
      const show = metric === 'files' ? String : size
      const exact = show(actual) === show(limit) ? (n: number) => n + ' B' : show
      return '    ' + label + ' · ' + exact(actual) + ' > ' + exact(limit) + ' (+' + show(over) + ')'
    }),
  ].join('\n')
}
