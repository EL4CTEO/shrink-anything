import { expect, it } from 'vitest'
import type { Kind, Project } from '../src/model.js'
import { analyzeSemantic } from '../src/semantic/index.js'

it(
  'matches full semantic findings and warnings when scoped to code or files',
  { timeout: 120_000 },
  async () => {
    const sources = {
      'index.ts': 'export class Api { private ping(){} private forgotten(){} } const dead = 1',
      'checks.ts': 'import { Api } from "./index.js"; spyOn(new Api(), "ping")',
      'orphan.ts': 'export const other = 1',
    }
    async function run(kinds?: readonly Kind[]) {
      const project: Project = {
        root: process.cwd(),
        warnings: [],
        files: Object.entries(sources).map(([path, text]) => ({
          path,
          text,
          bytes: Buffer.byteLength(text),
          hash: '',
          ext: '.ts',
          protected: path === 'checks.ts',
        })),
      }
      const findings = await analyzeSemantic(project, kinds)
      return { findings, warnings: project.warnings }
    }
    async function compareScopes() {
      const full = await run()
      for (const kind of ['code', 'file'] as const) {
        expect(await run([kind])).toEqual({
          findings: full.findings.filter((finding) => finding.kind === kind),
          warnings: full.warnings,
        })
      }
      return full
    }

    const clean = await compareScopes()
    expect(clean.warnings).toEqual([])
    expect(clean.findings.map((item) => item.name ?? item.path)).toEqual([
      'dead',
      'Api.forgotten',
      'orphan.ts',
    ])

    sources['orphan.ts'] = 'export const other = ;'
    const incomplete = await compareScopes()
    expect(incomplete.warnings).toHaveLength(1)
    expect(incomplete.warnings[0]).toContain('orphan.ts')
    expect(incomplete.findings.map((item) => item.name)).toEqual(['dead'])
  },
)
