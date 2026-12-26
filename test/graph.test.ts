import { describe, expect, it } from 'vitest'
import { sourceFile } from '../src/discover.js'
import { changesFor, normalize, select } from '../src/edits.js'
import { analyzeGraph, explainGraph, inspectGraph, type GraphOptions } from '../src/graph/index.js'
import type { Project } from '../src/model.js'
import { checkSyntax } from '../src/semantic/compiler.js'

function project(sources: Record<string, string>, keep: string[] = []): Project {
  return {
    root: 'snapshot',
    warnings: [],
    files: Object.entries(sources).map(([path, text]) =>
      sourceFile({ path, protected: keep.includes(path) }, Buffer.from(text)),
    ),
  }
}

async function apply(input: Project, options: GraphOptions = {}) {
  const found = normalize(input, await analyzeGraph(input, options))
  const changes = changesFor(input, select(found))
  expect(input.warnings).toEqual([])
  expect(await checkSyntax(input, changes)).toEqual([])
  const files = Object.fromEntries(changes.map((change) => [change.path, change.after?.toString() ?? null]))
  return { found, files }
}

describe('project graph', { timeout: 60_000 }, () => {
  it('groups cycles and one-way dependencies, retaining shared files and protected consumers', async () => {
    const input = project(
      {
        'run.ts': 'import {run} from "./feature"; run()',
        'feature.ts': 'import {shared} from "./shared"; export function run(){return shared}',
        'shared.ts': 'export const shared=42',
        'cycle-a.ts': 'import {b} from "./cycle-b"; export function a(){return b()}',
        'cycle-b.ts':
          'import {a} from "./cycle-a"; import {shared} from "./shared"; export function b(){return a()+shared}',
        'retired.ts': 'import {a} from "./cycle-a"; export const retired=()=>a()',
        'standalone.ts': 'export const abandoned="🔥"',
        'test.ts': 'import {used} from "./tested"; used()',
        'tested.ts': 'export function used(){}',
        'keep.ts': 'import "./indirect"',
        'indirect.ts': 'export const needed=initialize()',
      },
      ['test.ts', 'keep.ts'],
    )
    const opts = { entries: ['.\\run.ts'] }
    const report = await inspectGraph(input, opts)
    expect(input.warnings).toEqual([])
    expect(report.warnings).toEqual([])
    expect(report.modules).toBe(11)
    expect(report.reachable).toBe(7)
    expect(report.groups.map((group) => group.paths)).toEqual([
      ['cycle-a.ts', 'cycle-b.ts', 'retired.ts'],
      ['standalone.ts'],
    ])
    const proof = explainGraph(report, 'shared.ts')
    expect(proof.root).toMatchObject({ path: 'run.ts', reasons: ['Explicit entry'] })
    expect(proof.chain.map((edge) => edge.from)).toEqual(['run.ts', 'feature.ts'])
    expect(proof.dependents).toEqual(['cycle-a.ts', 'cycle-b.ts', 'feature.ts', 'retired.ts', 'run.ts'])
    expect(explainGraph(report, './cycle-b.ts')).toMatchObject({
      reachable: false,
      chain: [],
      group: report.groups[0],
    })
    expect(explainGraph(report, 'tested.ts').root?.path).toBe('test.ts')
    expect(report.nodes.find((n) => n.path === 'test.ts')?.protected).toBe(true)
    const { found, files } = await apply(input, opts)
    expect(found).toHaveLength(2)
    expect(found[0].related).toHaveLength(2)
    expect(files).toEqual({
      'cycle-a.ts': null,
      'cycle-b.ts': null,
      'retired.ts': null,
      'standalone.ts': null,
    })
    expect(found.map((f) => f.bytes)).toEqual(report.groups.map((g) => g.bytes))
    expect(JSON.stringify(report)).not.toContain('initialize()')
    expect(() => explainGraph(report, 'unknown.ts')).toThrow('Unknown graph module')
  })

  it('makes local APIs private and removes unused declarations with their relays as one verified edit', async () => {
    const input = project({
      'main.ts': 'import {shown} from "./bridge"; console.log(shown())',
      'bridge.ts': 'export {live as shown, dead as stale} from "./data.js"\n',
      'data.ts': [
        '\uFEFF// 🔥',
        'export function local(){return 1}',
        'export function live(){return local()}',
        'export function dead(){return old()}',
        'export function old(){return dead()}',
        '',
      ].join('\r\n'),
    })
    const report = await inspectGraph(input)
    expect(report.exports.map((e) => [e.name, e.action]).sort()).toEqual([
      ['dead', 'remove'],
      ['local', 'unexport'],
      ['old', 'remove'],
      ['stale', 'remove'],
    ])
    const { found, files } = await apply(input)
    expect(found).toHaveLength(2)
    expect(found[0].related).toHaveLength(2)
    expect(found.every((f) => f.rule === 'graph.unused-export' && f.risk === 'safe')).toBe(true)
    expect(files['bridge.ts']).toBe('export {live as shown, } from "./data.js"\n')
    expect(files['data.ts']).toBe(
      '\uFEFF// 🔥\r\nfunction local(){return 1}\r\nexport function live(){return local()}\r\n',
    )
    expect(report.exports.reduce((s, e) => s + e.bytes, 0)).toBe(found.reduce((s, f) => s + f.bytes, 0))
    const after = project(
      Object.fromEntries(input.files.map((file) => [file.path, files[file.path] ?? file.text!])),
    )
    expect(await analyzeGraph(after)).toEqual([])
  })

  it('propagates stars through cycles and holds named, default, type, namespace and public aliases', async () => {
    const input = project({
      'main.ts': [
        'import {a, type Config} from "./a"',
        'import current from "./defs"',
        'import * as ns from "./namespace"',
        'export * from "./public"',
        'export {via as name} from "./via"',
        'export * as tools from "./tools"',
      ].join('\n'),
      'a.ts': 'export * from "./b"',
      'b.ts': 'export * from "./a"; export * from "./defs"',
      'defs.ts': 'export default 1; export const a=2; export type Config=string; export type Unread=number',
      'namespace.ts': 'export const run=1',
      'public.ts': 'export * from "./leaf"',
      'leaf.ts': 'export const external=1',
      'via.ts': 'export const via=123',
      'tools.ts': 'export function plugin(){}',
    })
    const { found } = await apply(input)
    expect(found.map((item) => item.name)).toEqual(['Unread'])
  })

  it('preserves local initialization, imports with possible elision, directives, BOM and module boundary', async () => {
    const input = project({
      'main.ts': 'import "./module"; import "./effects"; import "./factory"; import "./guarded"',
      'module.ts': '\uFEFFexport const abandoned=true;\r\nexport const unused=123;',
      'effects.ts':
        'register(); export const alive=run(); export class Active { static { run() } }; export const unused=2',
      'factory.ts': 'import {run} from "./r"; export function helper(){return run()}',
      'r.ts': 'export function run(){}',
      'guarded.ts': '/** @keep */ export const publicAPI=1',
      'init.ts': 'import "./plugin"; export const untouched=1',
      'plugin.ts': 'export const hook=run()',
      'static.ts': 'export class Once{static data=call()}',
      'server.ts': '"use server"; export function endpoint(){}',
      'global.ts': 'const installed=true',
    })
    const { files } = await apply(input)
    expect(Object.keys(files)).toEqual(['effects.ts', 'module.ts'])
    expect(files['module.ts']).toBe('\uFEFFexport {};\r\n')
    expect(files['effects.ts']).toContain('export const alive=run()')
    expect(files['effects.ts']).toContain('static { run() }')
  })

  it('resolves JSONC aliases, package imports, JS-TS remaps, directory indices and workspace subpaths', async () => {
    const input = project({
      'package.json': '{"private":true,"imports":{"#core/*":{"default":"./src/*-ops.js"}}}',
      'tsconfig.json':
        '{// paths\n"compilerOptions":{"baseUrl":"src","paths":{"@store/*":["data/*-store.ts"]},},}',
      'src/main.ts':
        'import {read} from "@store/user"; import {put} from "#core/log"; import {x} from "@local/tools/math"; import "./nested"; import "adapter"',
      'src/data/user-store.ts': 'export const read=1; export const unused=2',
      'src/log-ops.ts': 'export const put=3',
      'src/nested/index.ts': 'export const live=init()',
      'src/adapter.js': 'export const live=init()',
      'packages/tools/package.json': '{"name":"@local/tools","private":true,"main":"./src/index.js"}',
      'packages/tools/src/index.ts': 'export const api=0',
      'packages/tools/src/math.ts': 'export const x=5',
      'packages/tools/src/retired.ts': 'export const y=6',
    })
    const report = await inspectGraph(input)
    expect(report.warnings).toEqual([])
    expect(report.groups.map((g) => g.paths)).toEqual([['packages/tools/src/retired.ts']])
    expect(report.exports.map((e) => e.name)).toEqual(['unused'])
    expect(explainGraph(report, 'packages/tools/src/math.ts').root?.path).toBe('src/main.ts')
    expect((await inspectGraph(input, { only: ['code'] })).groups).toEqual([])
    expect((await inspectGraph(input, { only: ['file'] })).exports).toEqual([])
  })

  it('protects explicit entries, manifests and public stars in mixed workspaces', async () => {
    const input = project({
      'package.json': '{"private":true}',
      'main.ts': 'import "./selected"; import "./modules/open"; import "./modules/closed"',
      'selected.ts': 'export const extra=123',
      'secondary.ts': 'export const engine=1',
      'modules/open/package.json': '{"name":"@app/open","main":"src/index.js"}',
      'modules/open/src/index.ts': 'export function api(){}',
      'modules/open/src/not-traced.ts': 'export const deepImport=42',
      'modules/closed/package.json':
        '{"name":"@app/closed","exports":{".":{"import":"./dist/index.js","types":"./dist/index.d.ts"},"./button":"./dist/widget.js"}}',
      'modules/closed/src/index.ts': 'export * from "./public"; export {method as api} from "./provider"',
      'modules/closed/src/public.ts': 'export const reachable=1',
      'modules/closed/src/provider.ts': 'export function method(){}; export function obsolete(){}',
      'modules/closed/src/widget.ts': 'export const widget=1',
      'modules/closed/src/retired.ts': 'export function old(){}',
      'modules/another/package.json': '{"name":"@app/another","exports":{"./*":"./dist/*.js"}}',
      'modules/another/src/events.ts': 'export const external=1',
      'modules/hidden/.gitignore': '**/package.json',
      'modules/hidden/src/open.ts': 'export const outside=1',
    })
    const { files } = await apply(input, { entries: ['selected.ts', 'secondary.ts'] })
    expect(files).toEqual({
      'modules/closed/src/retired.ts': null,
      'modules/closed/src/provider.ts': 'export function method(){}; ',
    })
  })

  it('retains declarative loaders, platform alternatives and embedded script consumers', async () => {
    const input = project({
      'package.json':
        '{"private":true,"dependencies":{"nuxt":"*"},"scripts":{"release":"node build-task.mjs"}}',
      'src/main.ts': [
        'const app = await import("./lazy.ts")',
        'const tool = require("./required.cjs")',
        'const worker = new Worker(new URL("./thread.ts",import.meta.url))',
        'const path = require.resolve("./found")',
        'const templates = import.meta.glob(["./views/**/*.tsx","!./views/skip.tsx"])',
        'const context = require.context("./data")',
        'import "./native"; import "./source?raw"',
        'const dynamic = await import(`./pages2/${slug}.ts`)',
        'type Config = import("./specs").Config',
        '/** @type {import("./doc").Shape} */ let x',
      ].join('\n'),
      'app.vue':
        '<script>import {foo} from "./src/embedded"; const proxy = `${location.origin}/src/proxy-host`</script>',
      'index.html': '<script src="/src/launch.ts"></script>',
      'src/lazy.ts': 'export const lazy=1',
      'src/required.cts': 'export const required=1',
      'src/thread.ts': 'export const thread=1',
      'src/found.ts': 'export const found=1',
      'src/views/nested/home.tsx': 'export const Home=1',
      'src/data/options.ts': 'export const data=1',
      'src/native.android.ts': 'export const android=1',
      'src/native.ios.ts': 'export const ios=1',
      'src/source.ts': 'export const text=1',
      'src/pages2/topic.ts': 'export const page=1',
      'src/doc.ts': 'export type Shape=number',
      'src/specs.ts': 'export type Config=number',
      'src/embedded.ts': 'export const foo=1',
      'src/proxy-host.ts': 'export const proxy=1',
      'src/launch.ts': 'export const launch=1',
      'build-task.mjs': 'export const task=1',
      'app/composables/fetch.ts': 'export const useFetch=1',
      'app/product/route.ts': 'export const GET=1',
      'server/utils/time.ts': 'export const now=1',
      'pages/legacy.ts': 'export const SSR=1',
      'src/retired.ts': 'export const old=1',
    })
    expect((await apply(input)).files).toEqual({ 'src/retired.ts': null })
  })

  it('retains ambient declarations, overloads, custom JSX factories and implicit runtime imports', async () => {
    const input = project(
      {
        'tsconfig.json': '{"compilerOptions":{"jsxFactory":"paint"}}',
        'main.ts': 'import "./ui"; import "./merged"; import "./mix"; import "./init"',
        'ui.tsx': 'export function paint(){}; export function View(){return <div/>}; export const obsolete=1',
        'merged.ts':
          'export function read(s:string):string; export function read(s:any){return s}; export const live=init()',
        'mix.js': 'export const hidden=1; export const live=Object.keys(exports)',
        'init.ts': 'export {hook} from "./effects"',
        'effects.ts': 'register(); export const hook=1',
        'ambient.d.ts': 'declare module "ambient" { export { external } from "./public" }',
        'public.ts': 'export type external=number',
        'commented.ts': '// Do not remove\nexport const hook=1',
      },
      ['ambient.d.ts'],
    )
    expect((await apply(input)).found.map((f) => f.name)).toEqual(['obsolete'])
  })

  it.each([
    ['computed module loader', 'import(name)'],
    ['computed module loader', 'require(path)'],
    ['computed module loader', 'require.context(name)'],
    ['computed module loader', 'import.meta.glob(pattern)'],
    ['computed module loader', 'const get=import.meta.glob; get(pattern)'],
    ['computed module loader', 'module["require"](name)'],
    ['indirect require', 'const load=require; load(path)'],
    ['indirect require', 'require["resolve"](path)'],
    ['virtual module loader', 'import "virtual:generated"'],
    ['dynamic evaluation', 'eval(name)'],
    ['dynamic evaluation', 'new Function(source)'],
    ['syntax or binding errors', 'const = ;'],
    ['unresolved local import', 'import "./missing"'],
  ])('withholds a package for %s in %s', async (reason, source) => {
    const input = project(
      {
        'main.ts': 'import "./api"',
        'api.ts': 'export const hidden=1',
        'consumer.ts': source,
        'unseen.ts': 'export const old=1',
      },
      ['consumer.ts'],
    )
    const report = await inspectGraph(input)
    expect(report.warnings.join(' ')).toContain(reason)
    expect(report.warnings.join(' ')).toContain('consumer.ts')
    expect(report.groups).toEqual([])
    expect(report.exports).toEqual([])
    expect(input.warnings).toEqual([])
  })

  it('rejects invalid entries and cancelled work, and withholds on incomplete discovery', async () => {
    const input = project(
      {
        'start.ts': 'import "./api"',
        'api.ts': 'export const used=1',
        'orphan.ts': 'export const hidden=1',
        'vite.config.ts': 'export const config=true',
        'src/component.test.ts': 'import "../api"',
      },
      ['src/component.test.ts'],
    )
    const result = await inspectGraph(input)
    expect(result.groups).toEqual([])
    expect(result.warnings.join(' ')).toContain('no application entry in the project root. Add --entry')
    for (const name of ['../run.ts', '/root.ts', 'C:\\path.ts', 'missing.ts', '*.ts'])
      await expect(inspectGraph(input, { entries: [name] })).rejects.toThrow(/project-relative|discovered/)
    await expect(inspectGraph(input, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: 'AbortError',
    })
    input.warnings.push('Skipped 1 symbolic link(s).')
    expect(await analyzeGraph(input, { entries: ['start.ts'] })).toEqual([])
    expect(input.warnings.join(' ')).toContain('incomplete')
  })

  it('requires an application root even when every module escapes as a namespace', async () => {
    const report = await inspectGraph(
      project({
        'a.js': 'import * as other from "./b"; export function test(){ return other }',
        'b.js': 'import * as other from "./a"; export function test(){ return other }',
      }),
    )
    expect(report.groups).toEqual([])
    expect(report.warnings.join(' ')).toContain('no application entry')
  })

  it('keeps names used by inferred public declarations when a workspace emits .d.ts files', async () => {
    const sources = {
      'main.ts': 'import {initial} from "./impl"; export const hidden = initial',
      'impl.ts':
        'export interface Item {id:number}; export const initial:Item = {id:42}; export const unused=42',
    }
    const typeProject = project({
      ...sources,
      'config/base.json': '{"compilerOptions":{"declaration":true}}',
      'tsconfig.json': '{"extends":"./config/base.json"}',
    })
    expect((await inspectGraph(typeProject)).exports.map((e) => e.name)).toEqual(['unused'])
    const published = project({ ...sources, 'package.json': '{"name":"demo","exports":"./main.ts"}' })
    expect((await inspectGraph(published)).exports.map((e) => e.name)).toEqual(['unused'])
  })

  it('includes newly orphaned type-only imports without touching common consumers', async () => {
    const input = project({
      'main.ts': 'import type {Live} from "./schema"',
      'schema.ts': [
        'import type {Action, Thunk} from "redux"',
        'import type {Id} from "shared"',
        'export type Live = Id',
        'export type Legacy = Thunk<Action, Id>',
        'export type Older = Action',
        '',
      ].join('\n'),
    })
    const { files, found } = await apply(input)
    expect(files['schema.ts']).toBe('import type {Id} from "shared"\nexport type Live = Id\n')
    expect(found).toHaveLength(1)
    expect(found[0].edits).toHaveLength(3)
    const report = await inspectGraph(input)
    expect(report.exports.reduce((s, e) => s + e.bytes, 0)).toBe(found[0].bytes)
  })

  it('supports independent, multiline relay edits without leaving a leading comma', async () => {
    const input = project({
      'main.ts': 'import {live} from "./bridge"',
      'bridge.ts': 'export {old\n, older,\n live} from "./values"',
      'values.ts': 'export const live=1; export const old=2; export const older=3',
    })
    const { found } = await apply(input)
    expect(found).toHaveLength(2)
    for (const item of found) expect(await checkSyntax(input, changesFor(input, [item]))).toEqual([])
  })

  it('finds package launch scripts and named workspace config inheritance', async () => {
    const input = project({
      'package.json': '{"private":true,"scripts":{"start":"node --watch dist/startup-task.js"}}',
      'tsconfig.json': '{"extends":"@org/typescript/shared.json"}',
      'config/package.json': '{"name":"@org/typescript","private":true}',
      'config/shared.json': '{"compilerOptions":{"paths":{"@client":["../src/query-api"]}}}',
      'src/startup-task.ts': 'import {run} from "@client"; run()',
      'src/query-api.ts': 'export function run(){}; export const expired=42',
      'src/unrelated.ts': 'export const old=1',
    })
    const report = await inspectGraph(input)
    expect(report.warnings).toEqual([])
    expect(report.exports.map((e) => e.name)).toEqual(['expired'])
    expect(report.groups.map((g) => g.paths)).toEqual([['src/unrelated.ts']])
    expect(explainGraph(report, 'src/query-api.ts').root?.reasons).toContain('Package startup script')
  })

  it('contains incomplete coverage to the importing package and preserves literal outgoing edges', async () => {
    const input = project({
      'web/package.json': '{"private":true}',
      'web/main.ts': 'import(name); import {keep} from "../shared/linked"',
      'web/unknown.ts': 'export const hook=true',
      'shared/package.json': '{"private":true}',
      'shared/index.ts': 'export const entry=true',
      'shared/linked.ts': 'export function keep(){}',
      'shared/obsolete.ts': 'export const hidden=true',
    })
    const report = await inspectGraph(input)
    expect(report.groups.map((group) => group.paths)).toEqual([['shared/obsolete.ts']])
    expect(report.exports).toEqual([])
    expect(report.warnings).toHaveLength(1)
    expect(report.warnings[0]).toContain('web/main.ts')
  })

  it('follows inherited config and actual conditional subpaths across workspace boundaries', async () => {
    const input = project({
      'tsconfig.json': '{"extends":"./config/base"}',
      'config/base.json': '{"compilerOptions":{"baseUrl":"../src","paths":{"@data/*":["*-impl.ts"]}}}',
      'src/main.ts': 'import {run} from "@data/run"; import {use} from "client/request"',
      'src/run-impl.ts': 'export const run=1',
      'client/package.json':
        '{"name":"client","exports":{"./request":{"import":"./src/fetch.ts","require":"./src/native.js"}}}',
      'client/src/fetch.ts': 'export function use(){}',
      'client/src/native.js': 'exports.use=run',
      'src/unused.ts': 'export const old=0',
    })
    const report = await inspectGraph(input)
    expect(report.warnings).toEqual([])
    expect(report.edges.map((edge) => edge.to)).toEqual([
      'client/src/fetch.ts',
      'client/src/native.js',
      'src/run-impl.ts',
    ])
    expect(report.groups.map((group) => group.paths)).toEqual([['src/unused.ts']])
  })

  it('never disconnects an importer when groups are applied independently', async () => {
    const sources: Record<string, string> = {}
    // Include a retained chain, independent cycles and shared leaves.
    for (let i = 0; i < 300; i++) {
      const next = i % 50 === 49 ? i - 49 : i + 1
      sources['m' + i + '.ts'] =
        'import {m as next} from "./m' +
        next +
        '"; import {root} from "./shared"; export function m(){ return root() + next() }'
    }
    sources['shared.ts'] = 'export function root(){return 1}'
    const report = await inspectGraph(project(sources), { entries: ['m0.ts', 'm100.ts'] })
    expect(report.warnings).toEqual([])
    expect(report.reachable).toBe(101)
    expect(report.groups.map((g) => g.paths.length)).toEqual([50, 50, 50, 50])
    for (const group of report.groups) {
      const cut = new Set(group.paths)
      expect(report.edges.some((edge) => cut.has(edge.to) && !cut.has(edge.from))).toBe(false)
    }
  })
})
