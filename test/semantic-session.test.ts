import { API } from 'typescript/async'
import { expect, it, vi } from 'vitest'
import { sourceFile } from '../src/discover.js'
import { changesFor, normalize, select } from '../src/edits.js'
import { analyzeGraph } from '../src/graph/index.js'
import type { Project } from '../src/model.js'
import { analyzeSemantic, checkSyntax, withCompiler } from '../src/semantic/index.js'

function snapshot(): Project {
  const files = {
    'main.ts': 'import "./component.js"',
    'component.ts': '\uFEFFimport type { Unused } from "./types.js"\r\nexport const spare = 3;\r\n',
    'types.ts': 'export type Unused = string',
    'test.ts': 'import { run } from "./util.js"; run()',
    'util.ts': 'export function run() { return 1 }',
  }
  return {
    root: 'snapshot',
    warnings: [],
    files: Object.entries(files).map(([path, text]) =>
      sourceFile({ path, protected: path === 'test.ts' }, Buffer.from(text)),
    ),
  }
}

it(
  'shares a single snapshot, preserving the module boundary across separate rule edits',
  { timeout: 60_000 },
  async () => {
    const p = snapshot()
    const snapshots = vi.spyOn(API.prototype, 'createSnapshot')
    const closes = vi.spyOn(API.prototype, 'close')
    try {
      const proposals = await withCompiler(p, async (session) => [
        ...(await analyzeSemantic(p, ['code'], session)),
        ...(await analyzeGraph(p, {}, session)),
      ])
      expect(snapshots).toHaveBeenCalledTimes(1)
      expect(closes).toHaveBeenCalledTimes(1)
      expect(p.warnings).toEqual([])
      expect(proposals.map((f) => f.rule)).toEqual(['ts.unused-import', 'graph.unused-export'])
      const changes = changesFor(p, select(normalize(p, proposals)))
      expect(changes.map((c) => [c.path, c.after?.toString()])).toEqual([
        ['component.ts', '\uFEFFexport {};\r\n'],
      ])
      expect(await checkSyntax(p, changes)).toEqual([])
      expect(snapshots).toHaveBeenCalledTimes(2)
      expect(closes).toHaveBeenCalledTimes(2)
    } finally {
      snapshots.mockRestore()
      closes.mockRestore()
    }
  },
)

it(
  'rejects source changes including protected consumers and closes the compiler on failure',
  { timeout: 60_000 },
  async () => {
    const p = snapshot()
    const closes = vi.spyOn(API.prototype, 'close')
    try {
      await expect(
        withCompiler(p, async (session) => {
          await analyzeSemantic(p, ['code'], session)
          p.files.find((f) => f.protected)!.text = 'export {}'
          return analyzeGraph(p, {}, session)
        }),
      ).rejects.toThrow('TypeScript source changed during scan: test.ts')
      expect(closes).toHaveBeenCalledTimes(1)
    } finally {
      closes.mockRestore()
    }
  },
)
