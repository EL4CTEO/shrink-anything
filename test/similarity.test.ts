import { expect, test } from 'vitest'
import * as fc from 'fast-check'
import { distanceWithin, SimilarityIndex } from '../src/reduce/similar.js'
import { analyzeReductions } from '../src/reduce/index.js'
import { digest } from '../src/edits.js'

function matrix(a: number[], b: number[]) {
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => i + j),
  )
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + Number(a[i - 1] !== b[j - 1]))
  return d[a.length][b.length]
}

test('bounded distance matches an independent full matrix including empty inputs and narrow bands', () => {
  const sequence = fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 45 })
  fc.assert(
    fc.property(
      sequence,
      sequence,
      fc.integer({ min: 0, max: 20 }),
      (a, b, k) => distanceWithin(a, b, k) === Math.min(matrix(a, b), k + 1),
    ),
    { numRuns: 3000, seed: 754121 },
  )
})

test('insertion, deletion and replacement in long function bodies are found without quadratic pair enumeration', () => {
  const words = Array.from({ length: 220 }, (_, i) => i + 1)
  const warnings: string[] = []
  const index = new SimilarityIndex(warnings)
  index.add('ecma', { path: 'a.js', line: 1 }, words, 2)
  index.add('python', { path: 'b.py', line: 1 }, words.slice(1), 2)
  index.add(
    'ecma',
    { path: 'b.js', line: 1 },
    words.toSpliced(1, 2).toSpliced(52, 1, 7).toSpliced(208, 0, 9),
    2,
  )
  expect(warnings).toEqual([])
  expect(index.pairs).toHaveLength(1)
  expect(index.pairs[0]).toMatchObject({
    risk: 'review',
    rule: 'duplicate.near',
    similarity: { distance: 4, percent: 98 },
  })
  expect(index.pairs[0]).not.toHaveProperty('edits')
  expect(index.pairs[0]).not.toHaveProperty('bytes')
})

test('normalized near clones preserve literals, operators and free names, ignoring tests and exact pairs', async () => {
  const source = (name: string, threshold: number, arg: string) => `export function ${name}(${arg}) {
    const values = ${arg}.slice().sort()
    let total = 0
    for (const sample of values) {
      if (sample >= ${threshold}) total = total + Math.floor(sample * 1.1)
    }
    return { total, count: values.length, average: total / Math.max(1, values.length) }
  }`
  const files = [
    source('first', 50, 'raw'),
    source('second', 51, 'data'),
    source('third', 50, 'raw'),
    source('hidden', 52, 'arr'),
  ].map((text, i) => ({
    path: i + '.ts',
    ext: '.ts',
    text,
    protected: i === 3,
    bytes: Buffer.byteLength(text),
    hash: digest(text),
  }))
  const project = { root: '.', files, warnings: [] }
  const base = await analyzeReductions(project)
  expect(base.some((f) => f.rule === 'duplicate.near')).toBe(false)
  const all = await analyzeReductions(project, { similar: true })
  const pairs = all.filter((f) => f.rule === 'duplicate.near')
  expect(pairs).toHaveLength(1)
  expect(pairs[0]).toMatchObject({
    path: '1.ts',
    risk: 'review',
    similarity: { distance: 1 },
    related: [{ path: '0.ts' }],
  })
  expect(all.some((f) => f.rule === 'duplicate.body')).toBe(true)
})
