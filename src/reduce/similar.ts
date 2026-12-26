import type { Location, Proposal } from '../model.js'

/**
 * Return the exact unit edit distance if it fits the band, limit + 1 otherwise.
 * Equal ends are free. Every path with cost <= k stays within k of the diagonal.
 * Only two rows are live, even when both bodies span thousands of tokens.
 */
export function distanceWithin(a: readonly number[], b: readonly number[], limit: number): number {
  const miss = limit + 1
  if (Math.abs(a.length - b.length) > limit) return miss
  let first = 0,
    m = a.length,
    n = b.length
  while (first < m && first < n && a[first] === b[first]) first++
  while (m > first && n > first && a[m - 1] === b[n - 1]) {
    m--
    n--
  }
  m -= first
  n -= first
  if (!m || !n) return Math.min(miss, m + n)
  let prev = new Uint32Array(n + 1),
    row = new Uint32Array(n + 1)
  for (let j = 0; j <= Math.min(limit, n); j++) prev[j] = j
  for (let i = 1; i <= m; i++) {
    const low = Math.max(1, i - limit),
      high = Math.min(n, i + limit)
    row[low - 1] = low === 1 ? i : miss
    if (high === i + limit) prev[high] = miss
    let best = miss
    for (let j = low; j <= high; j++) {
      const substitution = a[first + i - 1] === b[first + j - 1] ? 0 : 1
      const value = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + substitution)
      row[j] = value
      best = Math.min(value, best)
    }
    if (best > limit) return miss
    const old = prev
    prev = row
    row = old
  }
  return Math.min(prev[n], miss)
}

type Body = { language: string; location: Location; words: number[]; end: number }
const base = 131072 // three 17-bit symbols fit without rounding in a JS number
const width = 2048
const minimum = 32
const maxTokens = 800_000
const maxPostings = 192
const maxVisits = 8_000_000
const maxCells = 80_000_000
const threshold = 86
const tolerance = (n: number) => Math.floor((n * (100 - threshold)) / 100)

/**
 * An edit can invalidate at most three consecutive trigrams. Search the
 * multiset intersection first, then verify every surviving match exactly.
 * Frequent buckets retire at a fixed size. Their positions do not count as
 * mismatches. If no informative seed remains, skip rather than guess.
 */
export class SimilarityIndex {
  readonly pairs: Proposal[] = []
  private readonly symbols = new Map<string, number>()
  private readonly postings = new Map<number, number[] | null>()
  private readonly bodies: Body[] = []
  private tokens = 0
  private visits = 0
  private cells = 0
  private limited = false
  private common = 0
  constructor(private readonly warnings: string[]) {}

  private limit() {
    if (!this.limited)
      this.warnings.push(
        'Near-duplicate search reached its work limit. Results are partial. Exact clone checks continued.',
      )
    this.limited = true
  }

  readonly intern = (type: string, value: string | number) => {
    if (this.limited) return 0
    // Do not retain large embedded datasets in the search index.
    if (typeof value === 'string' && value.length > 1024) return 0
    const key = type + '\0' + (typeof value === 'number' ? 'L' : 'S') + value
    const known = this.symbols.get(key)
    if (known !== undefined) return known
    const id = this.symbols.size + 1
    if (id >= base) {
      this.limit()
      return 0
    }
    this.symbols.set(key, id)
    return id
  }

  add(language: string, location: Location, words: number[], end: number) {
    if (this.limited || words.length < minimum || words.length > width || words.includes(0)) return
    this.tokens += words.length
    if (this.tokens > maxTokens) {
      this.limit()
      return
    }
    const grams = new Map<number, number>()
    for (let i = 2; i < words.length; i++) {
      const key = (words[i - 2] * base + words[i - 1]) * base + words[i]
      grams.set(key, (grams.get(key) ?? 0) + 1)
    }
    if (grams.size < 8) return
    const matching = new Map<number, number>()
    const index = this.bodies.length
    let skipped = 0
    for (const [gram, count] of grams) {
      const bucket = this.postings.get(gram)
      if (bucket === null || (bucket && bucket.length >= maxPostings)) {
        skipped += count
        if (bucket) this.postings.set(gram, null)
        continue
      }
      if (bucket) {
        this.visits += bucket.length
        if (this.visits > maxVisits) {
          this.limit()
          return
        }
        for (const record of bucket) {
          const id = Math.floor(record / width)
          const b = this.bodies[id]
          if (b.language !== language || (location.path === b.location.path && location.line <= b.end))
            continue
          const length = Math.max(words.length, b.words.length)
          if (Math.abs(words.length - b.words.length) > tolerance(length)) continue
          matching.set(id, (matching.get(id) ?? 0) + Math.min(record % width, count))
        }
        bucket.push(index * width + count)
      } else this.postings.set(gram, [index * width + count])
    }
    // At the next distance threshold a one-token longer candidate can
    // require two fewer shared trigrams. Include that rounding boundary.
    if (skipped && words.length - 4 - 3 * tolerance(words.length) <= skipped && !this.common++)
      this.warnings.push(
        'Near-duplicate search skipped very common token sequences. Some pairs may be missing.',
      )
    this.bodies.push({ language, location, words, end })
    let best: { b: Body; distance: number; length: number } | undefined
    for (const [id, count] of matching) {
      const b = this.bodies[id]
      const length = Math.max(words.length, b.words.length)
      const k = tolerance(length)
      if (count + skipped < length - 2 - 3 * k) continue
      this.cells += Math.min(words.length, b.words.length) * (2 * k + 1)
      if (this.cells > maxCells) {
        this.limit()
        break
      }
      const distance = distanceWithin(words, b.words, k)
      if (distance === 0 || distance > k) continue
      if (!best || distance * best.length < best.distance * length) best = { b, distance, length }
    }
    if (!best) return
    const { b, distance, length } = best
    const percent = Math.floor(((length - distance) * 100) / length)
    this.pairs.push({
      ...location,
      related: [b.location],
      rule: 'duplicate.near',
      kind: 'duplicate',
      risk: 'review',
      similarity: { distance, leftTokens: words.length, rightTokens: b.words.length, percent },
      title: `Review ${percent}% similar function bodies`,
      evidence: [
        `${distance} token edits between normalized bodies of ${words.length} and ${b.words.length} substantive tokens.`,
        'Names of recognized local bindings are normalized. Operators, literal values and unresolved names count as differences.',
        'Review both implementations for intentional differences. Similarity does not establish equivalence or removable bytes.',
      ],
    })
  }
}
