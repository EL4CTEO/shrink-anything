import { mkdir, mkdtempDisposable, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { select } from '../src/edits.js'
import { report, type Analysis } from '../src/engine.js'
import { surface } from '../src/surface/index.js'

async function fixture(sources: Record<string, string | Buffer>) {
  const dir = await mkdtempDisposable(join(tmpdir(), 'shrink-surface-'))
  onTestFinished(() => dir.remove())
  for (const [name, text] of Object.entries(sources)) {
    const file = join(dir.path, name)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, text)
  }
  return dir.path
}

function names(result: Analysis) {
  expect(result.project.warnings).toEqual([])
  return result.findings.map((item) => item.path + '#' + item.name).sort()
}

describe('surface', { timeout: 60_000 }, () => {
  it('reviews individual exports in referenced modules and keeps every protected consumer', async () => {
    const source = [
      '\uFEFF// 🔥',
      'export const seen = 1, hidden = 2',
      'export default function internal() { return hidden }',
      'export type Options = number',
      'export interface Legacy { value: string }',
      'export class Protected {}',
      'export const excluded = 3, fromTest = 4',
      'const local = 5',
      'export {local as alias}',
      '/** @public */ export function hook() {}',
      'export const { first: kept, other: loose } = pair',
      'internal()',
    ].join('\r\n')
    const root = await fixture({
      'values.ts': source,
      'main.ts': 'import { seen as selected, type Options, kept } from "./values.js"; import "./effects.js"',
      'effects.js': 'register(); export const hook = 1',
      'orphan.ts': 'export const entirelyUnreferenced = 1',
      'kept.ts': 'import {Protected} from "./values"; export const invisible = 1',
      'test/demo.ts': 'import {fromTest} from "../values"; import "./helper"',
      'test/helper.ts': 'export const testOnly = true',
      'custom.ts': 'import {excluded} from "./values"',
      '.shrinkignore': 'kept.ts',
    })
    const before = await readdir(root)
    const result = await surface(root, { cache: true, exclude: ['custom.ts'] })
    expect(names(result)).toEqual([
      'effects.js#hook',
      'values.ts#Legacy',
      'values.ts#alias',
      'values.ts#default',
      'values.ts#hidden',
      'values.ts#loose',
    ])
    expect(result.summary).toMatchObject({ review: 6, eligible: 0, estimatedBytes: 0 })
    expect(result.cached).toBe(false)
    expect(result.mode).toBe('surface')
    expect(result.findings.find((f) => f.name === 'default')?.line).toBe(3)
    expect(result.findings.find((f) => f.name === 'hidden')?.evidence.join(' ')).toContain('appears 2 times')
    expect(result.findings[0].evidence.join(' ')).toContain('side-effect-only')
    expect(
      result.findings.every(
        (item) =>
          item.kind === 'code' && item.rule === 'ts.unused-export' && item.risk === 'review' && !item.edits,
      ),
    ).toBe(true)
    expect(select(result.findings)).toEqual([])
    expect(() => select(result.findings, [result.findings[0].id])).toThrow('Review only')
    expect(JSON.stringify(report(result))).not.toContain('return hidden')
    expect(await readdir(root)).toEqual(before)
    expect(await readFile(join(root, 'values.ts'), 'utf8')).toBe(source)
  })

  it('traces named, local, default and star relays, cycles and independent aliases', async () => {
    const root = await fixture({
      'value.ts': 'export const live = 1, independent = 2; export type Old = string; export default 1',
      'bridge.ts':
        'export {live as selected, independent as staleAlias, type Old as Antique, default as extra} from "./value.js"',
      'relay.ts':
        'export {picked as fresh, old as Forgotten}; import {selected as picked, Antique as old} from "./bridge"',
      'main.ts':
        'import {fresh} from "./relay"; import {independent} from "./value"; import {current} from "./a"',
      'a.ts': 'export * from "./b"',
      'b.ts': 'export * from "./a"; export * from "./leaf"',
      'leaf.ts': 'export const current = 1, expired = 2',
      'index.ts': 'export * from "./public"; export {default as welcome} from "./welcome"',
      'public.ts': 'export const external = 1; export default 2',
      'welcome.ts': 'export default class Entry {}',
    })
    const result = await surface(root)
    expect(names(result)).toEqual([
      'bridge.ts#staleAlias',
      'leaf.ts#expired',
      'public.ts#default',
      'value.ts#Old',
      'value.ts#default',
    ])
    expect(result.findings.find((item) => item.name === 'Old')?.related).toEqual([
      { path: 'bridge.ts', line: 1, name: 'Antique' },
      { path: 'relay.ts', line: 1, name: 'Forgotten' },
    ])
    expect(
      result.findings.find((item) => item.path === 'value.ts' && item.name === 'default')?.related,
    ).toEqual([{ path: 'bridge.ts', line: 1, name: 'extra' }])
  })

  it('tracks static property reads and protects escaped namespaces and literal lazy loads', async () => {
    const root = await fixture({
      'main.ts': [
        'import * as ns from "./data"; ns.read(); ns["literal"](); type T = ns.A',
        'import * as escaped from "./escaped"; register(escaped)',
        'import * as unknown from "./unknown"; unknown[key]()',
        'const { good: alias } = await import("./lazy.mjs")',
        'const { extra, ...rest } = await import("./rest")',
        'const fn = require("./required.cjs").load',
        'const dynamic = import("./promise").then(result => result.start())',
        'type Used = import("./types").Config',
        'export * as tools from "./tools"',
      ].join('\n'),
      'data.ts':
        'export function read(){}; export function literal(){}; export type A = number; export const old = 1',
      'escaped.ts': 'export const covered = 1',
      'unknown.ts': 'export default 1',
      'lazy.mts': 'export const good = 1, old = 2; export function then(){}',
      'rest.ts': 'export const extra = 1, more = 2',
      'required.cts': 'export const load = 1, old = 2',
      'promise.js': 'export const start = () => 1, more = 2',
      'types.ts': 'export type Config = string; export type Old = number',
      'tools.ts': 'export default 1; export const hidden = 2',
    })
    expect(names(await surface(root))).toEqual([
      'data.ts#old',
      'lazy.mts#old',
      'required.cts#old',
      'types.ts#Old',
    ])
  })

  it('resolves JSONC aliases, package imports, workspace subpaths and emitted entrypoints', async () => {
    const root = await fixture({
      'tsconfig.base.json':
        '{\n// alias\n"compilerOptions":{"baseUrl":"src","paths":{"@models/*":["data/*-store.ts"]},},}',
      'package.json': JSON.stringify({
        workspaces: ['packages/*'],
        imports: { '#ops/*': { default: './src/*-ops.js' } },
        exports: { '.': { types: './dist/schema.d.ts', import: './dist/http.mjs' } },
        scripts: { test: 'test specs/*.ts' },
      }),
      'src/main.ts': [
        'import {user} from "@models/user"; import {log} from "#ops/log"',
        'import {live} from "@local/tools/math"; import {run} from "adapter"',
        'import "./schema"; import "./http"; import "../packages/more/src/events"',
      ].join('\n'),
      'src/schema.ts': 'export type Schema = number',
      'src/http.ts': 'export const outside = 1',
      'src/adapter.js': 'export const run = 1, old = 2',
      'src/data/user-store.ts': 'export const user = 1, old = 2',
      'src/log-ops.ts': 'export const log = 1, old = 2',
      'packages/tools/package.json': '{"name":"@local/tools","main":"dist/index.js"}',
      'packages/tools/src/math.ts': 'export const live = 1, old = 2',
      'packages/more/package.json': '{"name":"more","exports":{"./*":"./dist/*.js"}}',
      'packages/more/src/events.ts': 'export const outside = 1',
      'packages/alias/package.json': '{"main":"../tools/src/shared.ts"}',
      'packages/tools/src/shared.ts': 'export const publicLink = 2',
      'packages/tools/src/loader.ts': 'import "./shared"',
    })
    expect(names(await surface(root))).toEqual([
      'packages/tools/src/math.ts#old',
      'src/adapter.js#old',
      'src/data/user-store.ts#old',
      'src/log-ops.ts#old',
    ])
  })

  it('uses embedded references as positive evidence and preserves ambiguous targets', async () => {
    const root = await fixture({
      'package.json': '{"exports":{".":"./dist/generated.cjs"}}',
      'test/project.ts': 'import ".."; require("../dist/generated.cjs"); import.meta.resolve(path)',
      'docs/example.mdx': '~~~ts\nimport { sample } from "./docs-only"\n~~~',
      'pages/component.vue': '<script>import {render} from "../render"</script>',
      'apps/web/index.html': '<script type="module" src="/src/launch.ts"></script>',
      'apps/web/src/launch.ts': 'export const start = 1',
      'render.ts': 'export function render(){}',
      'same.js': 'export const value = 2',
      'same.ts': 'export const value = 1',
      'main.ts': [
        'import "./render"; import "./apps/web/src/launch"; import "./same"; import "./raw?raw"',
        'import "./doc"; import "./declarations"; import "./left"; import "./right"',
        'import type { Used } from "./schema"',
      ].join('\n'),
      'raw.ts': 'export const raw = 1',
      'schema.ts': 'export type Used = number; export type Hidden = string',
      'declarations.ts': 'export interface Public { id: string }; export interface Public { data: unknown }',
      'doc.ts': 'export interface ViaComment { key: string }',
      'client.js': '/** @type {import("./doc").ViaComment} */ let x',
      'ambient.d.ts': 'declare module "shim" { export { inside } from "./nested" }',
      'nested.ts': 'export const inside = 1',
      'loader.ts': 'import "./nested"; import "./example"; import "./collision"',
      'example.ts': '// server entry\n"use server"; export function endpoint(){}',
      'collision.ts': 'export { sameName } from "./fanout"',
      'fanout.ts': 'export * from "./source-a"; export * from "./source-b"',
      'source-a.ts': 'export const sameName = 1',
      'source-b.ts': 'export const sameName = 2',
      'left.ts': 'export const covered = 1',
      'right.ts': 'export const covered = 1',
      'protected.d.ts': 'export { covered } from "./left"; export * from "./right"',
    })
    expect(names(await surface(root))).toEqual(['schema.ts#Hidden'])
  })

  it('scopes an opaque loader to its package and protects fixed keys across packages', async () => {
    const root = await fixture({
      'packages/tool/package.json': '{"name":"@local/tool"}',
      'packages/tool/bin.ts': 'require(configPath); import "./internal"; import {kept} from "../shared"',
      'packages/tool/internal.ts': 'export const plugin = 0',
      'packages/shared.ts': 'export const kept = 1, absent = 2',
      'main.ts': 'import "./api"; (await import(path)).changes; const { run } = require(config)',
      'api.ts': 'export { hook as changes } from "./plugin"; export const hidden = 1, run = 2',
      'plugin.ts': 'export const hook = 1',
    })
    const result = await surface(root)
    expect(result.findings.map((item) => item.name)).toEqual(['hidden', 'absent'])
    expect(result.project.warnings).toHaveLength(2)
    expect(result.project.warnings[0]).toContain('withheld findings under packages/tool/')
    expect(result.project.warnings[1]).toContain('computed module paths')
  })

  it.each([
    ['computed module load', 'import(path)'],
    ['syntax or binding errors', 'const broken = ;'],
    ['could not resolve', 'import "./missing"'],
  ])('withholds findings for a %s', async (reason, source) => {
    const root = await fixture({
      'main.ts': 'import "./values"',
      'values.ts': 'export const hidden = 1',
      'test/consumer.ts': source,
    })
    const result = await surface(root)
    expect(result.findings).toEqual([])
    expect(result.project.warnings.join(' ')).toContain(reason)
    expect(result.project.warnings.join(' ')).toContain('test/consumer.ts')
  })

  it('handles incomplete discovery, unsupported scope and cancellation without cache writes', async () => {
    const root = await fixture({
      'main.ts': 'import "./values"',
      'values.ts': 'export const hidden = 1',
      'test/binary.js': Buffer.from([0, 1, 2]),
    })
    const result = await surface(root)
    expect(result.project.warnings.join(' ')).toContain('withheld')
    expect(result.findings).toEqual([])
    expect((await surface(root, { only: ['asset'] })).findings).toEqual([])
    await expect(surface(root, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
  })
})
