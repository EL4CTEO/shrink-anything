import path from 'node:path'
import { Checker, Program } from 'typescript/async'
import { describe, expect, it, vi } from 'vitest'
import type { Project, Proposal } from '../src/model.js'
import { analyzeSemantic, checkSyntax } from '../src/semantic/index.js'

function project(files: Record<string, string>, protectedPaths: string[] = []): Project {
  return {
    root: process.cwd(),
    warnings: [],
    files: Object.entries(files).map(([name, text]) => ({
      path: name,
      text,
      bytes: Buffer.byteLength(text),
      hash: '',
      ext: path.extname(name),
      protected: protectedPaths.includes(name),
    })),
  }
}

function apply(text: string, proposals: Proposal[]): string {
  const ranges = proposals.flatMap((item) => item.edits ?? []).filter((edit) => 'start' in edit)
  for (const edit of ranges.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, edit.start) + edit.replacement + text.slice(edit.end)
  }
  return text
}

// A cold Windows compiler launch can exceed Vitest's default five seconds
// when integration suites are spawning their own child processes.
describe('TypeScript symbol reachability', { timeout: 60_000 }, () => {
  it('resolves named workspace configs without reading node_modules or running config code', async () => {
    const p = project({
      'tsconfig.json': '{"extends":["@team/config/base.json","team-jsx","@external/missing"]}',
      'configs/paths/package.json': '{"name":"@team/config"}',
      'configs/paths/base.json':
        '{"compilerOptions":{"baseUrl":"../../src","paths":{"@data":["actual.ts"]}}}',
      'configs/jsx/package.json': '{"name":"team-jsx","tsconfig":"./custom.json"}',
      'configs/jsx/custom.json': '{"compilerOptions":{"jsxFactory":"makeElement"}}',
      'src/index.tsx': 'import "@data"; import { makeElement } from "jsx-tools"; export const app=<main/>',
      'src/actual.ts': 'export const value = true',
      'src/unused.ts': 'export const hidden = true',
    })
    expect((await analyzeSemantic(p)).map((item) => item.path)).toEqual(['src/unused.ts'])
    expect(p.warnings).toEqual([])
  })

  it('keeps JSX aliases, implicit factory receivers and custom pragma names', async () => {
    const p = project({
      'tsconfig.json': '{"extends":["./config/jsx","./config/extra.json"]}',
      'config/jsx.json':
        '{"compilerOptions":{"jsxFactory":"\\u5de5\\u5177.h", "jsxFragmentFactory":"Fragments.create",},}',
      'config/extra.json': '{"extends":"../tsconfig.json"}',
      'src/view.tsx': [
        'import { Factory as 工具, Fragments } from "./runtime"',
        'import * as UI from "./ui"',
        'import { Button as Action } from "./controls"',
        'import type { Props as Options } from "./types"',
        'export const render = (options: Options) => <><Action {...options}/><UI.Card/></>',
      ].join('\n'),
      'src/custom.jsx': [
        '// @jsx custom.h',
        '// @jsxFrag section',
        'import { h as custom, Fragment as section } from "./custom-runtime"',
        'export const render = () => <><span /></>',
      ].join('\n'),
    })
    expect(await analyzeSemantic(p, ['code'])).toEqual([])
    expect(p.warnings).toEqual([])
  })

  it('leaves JSX-producing private groups for review because of emitted runtime imports', async () => {
    const p = project({
      'src/view.tsx': 'export {}; function dead(){return <span/>}; function plain(){return 1}',
      'src/custom.jsx': 'import React from "react"; const hidden = () => <></>',
    })
    const findings = await analyzeSemantic(p, ['code'])
    expect(findings.map(({ name, risk }) => [name, risk])).toEqual([
      ['dead', 'review'],
      ['plain', 'safe'],
      ['hidden', 'review'],
    ])
    for (const item of findings.filter((f) => f.risk === 'review')) {
      expect(item.edits).toBeUndefined()
      expect(item.evidence.join(' ')).toContain('JSX')
    }
  })

  it('follows project references, relative config chains and inherited base URLs without recursion', async () => {
    const p = project({
      'tsconfig.json': '{"references":[{"path":"./config/web.json"}]}',
      'config/web.json':
        '{"extends":"./base","compilerOptions":{"paths":{"@views/*":["components/*-view.ts"]}}}',
      'config/base.json':
        '{"extends":"./web.json","compilerOptions":{"baseUrl":"../src","paths":{"@startup":["init/bootstrap-ui.ts"]}}}',
      'src/index.ts': 'import "@startup"; export {view} from "@views/admin?browser"',
      'src/init/bootstrap-ui.ts': 'export const online=true',
      'src/components/admin-view.ts': 'export const view=true',
      'src/components/stale-view.ts': 'export const unused=true',
    })
    expect((await analyzeSemantic(p, ['file'])).map((item) => item.path)).toEqual([
      'src/components/stale-view.ts',
    ])
    expect(p.warnings).toEqual([])
  })

  it('distinguishes property names, remote exports and local aliases from local reads', async () => {
    const source = [
      'import { join, dirname } from "node:path"',
      'import type { Remote as Active } from "./api"',
      'type Remote = number',
      'type Old = boolean',
      'type Public = string',
      'type Device = unknown',
      'const count = 0',
      'const fallback = 3',
      'const key = "name"',
      'const receiver = { read: 1 }',
      'export type { Active as Public }',
      'export type { Old } from "./other"',
      'export type External = import("./other").Device',
      'export function show(fields: any, input: any) {',
      '  const { count: total } = input',
      '  return [fields.join(","), dirname("a"), input[key], receiver.read, total, {fallback}]',
      '}',
    ].join('\n')
    const findings = await analyzeSemantic(project({ 'src/consumer.ts': source }))
    expect(findings.map((item) => item.name)).toEqual(['join', 'Remote', 'Old', 'Public', 'Device', 'count'])
    expect(findings[0]).toMatchObject({ risk: 'review', rule: 'ts.unused-import' })
    expect(findings[0].edits).toBeUndefined()
    const result = apply(source, findings)
    expect(result).toContain('export type { Active as Public }')
    expect(result).toContain('import { join, dirname }')
    expect(result).not.toContain('type Device = unknown')
  })

  it('distinguishes a namespace receiver from an import type qualifier with the same spelling', async () => {
    const source = [
      'import type * as Models from "./models"',
      'import type * as Other from "./unused"',
      'type User = unknown',
      'export type RecordView = Models.User | import("./types").Other.User',
    ].join('\n')
    const findings = await analyzeSemantic(project({ 'src/types.ts': source }), ['code'])
    expect(findings.map((item) => item.name)).toEqual(['Other', 'User'])
    expect(apply(source, findings)).toBe(
      'import type * as Models from "./models"\nexport type RecordView = Models.User | import("./types").Other.User',
    )
  })

  it('uses the assignment target symbol only for the shorthand name, never its default', async () => {
    const source = [
      'import { imported } from "./lib"',
      'const fallback = 1',
      'const unused = 2',
      'function read(input: any) {',
      '  let x = 0, y = 0',
      '  ;({ x = fallback, y = imported } = input)',
      '  return x + y',
      '}',
      'export { read }',
    ].join('\n')
    const findings = await analyzeSemantic(project({ 'src/read.ts': source }))
    expect(findings.map((item) => item.name)).toEqual(['unused'])
    expect(apply(source, findings)).toBe(source.replace('const unused = 2\n', ''))
  })

  it('honors explicit retention comments even for uses injected by build tools', async () => {
    const source = [
      '// This must remain here for the build transform.',
      'import { injected } from "./injected"',
      'export { injected } from "./injected"',
      '// Do not remove this type.',
      'type Generated = number',
      'const required = 1; // keep this declaration',
      'const unused = 2;',
      'export class Live {',
      '  // Must stay for the runtime wrapper.',
      '  private install() {}',
      '}',
    ].join('\n')
    const findings = await analyzeSemantic(project({ 'src/build.ts': source }))
    expect(findings.map((item) => item.name)).toEqual(['unused'])
  })

  it('traces unshadowed reads without querying every use or fetching irrelevant test trees', async () => {
    const p = project(
      {
        'src/index.ts': [
          'import { run } from "./api"',
          'type Payload = string',
          'function invoke(value: Payload) { return run(value) }',
          'export function execute() { return invoke("x") }',
          'export function load(name: string) { return import(name) }',
        ].join('\n'),
        'src/index.test.ts': 'import { execute } from "./index"; execute()',
      },
      ['src/index.test.ts'],
    )
    const trees = vi.spyOn(Program.prototype, 'getSourceFile')
    const requests = vi.spyOn(Checker.prototype, 'getSymbolAtLocation')
    try {
      expect(await analyzeSemantic(p)).toEqual([])
      expect(p.warnings).toEqual([])
      expect(trees.mock.calls.map(([path]) => path)).toEqual(['src/index.ts'])
      expect(requests).not.toHaveBeenCalled()
    } finally {
      trees.mockRestore()
      requests.mockRestore()
    }
  })

  it('still checks protected consumers for unresolved private methods after a computed load', async () => {
    const p = project(
      {
        'src/index.ts': 'export class Service { private pending(){} private stale(){} }; import(dynamic)',
        'src/unused.ts': 'export const value = 2',
        'tests/spec.ts': 'import { Service } from "../src/index"; spyOn(new Service(), "pending")',
      },
      ['tests/spec.ts'],
    )
    const findings = await analyzeSemantic(p)
    expect(findings.map((item) => item.name)).toEqual(['Service.stale'])
    expect(p.warnings).toEqual([])
    p.files[2].text = 'export const broken = ;'
    expect(await analyzeSemantic(p)).toEqual([])
    expect(p.warnings[0]).toContain('tests/spec.ts')
  })

  it('keeps checker resolution for generic and parameter shadowing and import elision', async () => {
    const source = [
      'import { plugin } from "./plugin"',
      'type Param = number',
      'const field = 1',
      'export function live<Param>(field: Param) { return {field, plugin} }',
      'function privateUser(){return plugin()}',
    ].join('\n')
    const findings = await analyzeSemantic(project({ 'src/shadowed.ts': source }))
    expect(findings.map((item) => [item.name, item.risk])).toEqual([
      ['Param', 'safe'],
      ['field', 'safe'],
      ['privateUser', 'review'],
    ])
  })

  it('resolves private method groups and keeps live constructor, field and brand references', async () => {
    const p = project(
      {
        'index.ts': [
          'export class Box {',
          '  #orphan(){ return this.#partner() }',
          '  #partner(){ return this.#orphan() }',
          '  private dormant(){ return 2 }',
          '  #brand(){}',
          '  #handler(){}',
          '  #boot(){}',
          '  #called(){}',
          '  private checked(){}',
          '  private secondary(){return this.checked()}',
          '  private value = 2',
          '  data(options:{metadata:string}){ return options.metadata }',
          '  init = this.#handler.bind(this)',
          '  constructor(){this.#boot()}',
          '  get active(){return this.secondary()}',
          '  check(o:object){return #brand in o}',
          '  start(){ const dormant=1; this.#called(); return dormant }',
          '}',
        ].join('\n'),
        'other.mjs': 'export const Service = class { #forgotten(){} #active(){} start(){this.#active()} }',
        'dead.ts': 'export {}; class Dead { #hidden(){} }',
        'protected.ts': 'export class Internal { #privateMethod(){} }',
      },
      ['protected.ts'],
    )
    const methods = (await analyzeSemantic(p)).filter((f) => f.rule === 'ts.unused-private-method')
    expect(p.warnings).toEqual([])
    expect(methods.map((f) => f.name)).toEqual(['Box.#orphan', 'Box.dormant', 'Service.#forgotten'])
    expect(methods[0].line).toBe(2)
    expect(methods[0].related).toEqual([{ path: 'index.ts', line: 3, name: 'Box.#partner' }])
    expect(methods.every((f) => f.risk === 'review' && !f.edits && f.bytes! > 0)).toBe(true)
  })

  it('does not report methods on decorated, reflective, dynamically accessed or initialized classes', async () => {
    const p = project({
      'decorated.ts': '@register export class Decorated { #decorated(){} }',
      'metadata.ts': 'export class Service { @bind() main(){} private hook(){} }',
      'params.ts': 'export class Controller { constructor(@inject service: unknown){} #ignored(){} }',
      'effect.ts': 'export class Effect { static { register(this) } private init(){} }',
      'static-field.ts': 'export class Boot { static registered = register(this); private handler(){} }',
      'computed.ts': 'export class Generated { [key()](){} #computed(){} }',
      'inherit.ts': 'export class Child extends Base { private old(){} }',
      'reflect.ts':
        'export class Visitor { private visit(){} }; Object.getOwnPropertyNames(Visitor.prototype)',
      'symbol.ts': 'export class Metadata { private setup(){} get value(){ return Symbol.metadata } }',
      'eval.ts': 'export class Dynamic { #dynamicallyUsed(){} call(){eval("this.#dynamicallyUsed()")} }',
      'dispatch.ts':
        'export class Dispatcher { private fallback(){} call(key:string){return (this as any)[key]()} }',
      'overload.ts':
        'export class Overload { private run(a:string):number; private run(a:string){return 1} }',
      'fields.ts':
        'export class Fields { private field=init(); private get getter(){return 1}; static #factory(){} }',
      'string.ts': 'export class Strings { private viaString(){} run(){this["viaString"]()} }',
      'types.ts': 'export class Types { private byType(){} }; export type Callback = Types["byType"]',
      'protocols.ts': [
        'export class Encoded {',
        '  private toJSON(){return this.#encode()}',
        '  #encode(){return "encoded"}',
        '  private valueOf(){return 1}',
        '  private then(resolve:Function){resolve(1)}',
        '}',
        'JSON.stringify(new Encoded()); Number(new Encoded()); Promise.resolve(new Encoded())',
      ].join('\n'),
      'scoped.ts':
        'export class Brand { #lexical(){} fn(){return class { read(b:Brand){return b.#lexical} }} }',
    })
    const findings = await analyzeSemantic(p)
    expect(p.warnings).toEqual([])
    expect(findings.filter((f) => f.rule === 'ts.unused-private-method')).toEqual([])
  })

  it('accounts for aliases, test spies, indirect access and protected source outside the class', async () => {
    const p = project(
      {
        'src/server.ts':
          'export class Server { private ping(){} private reset(){} private query(){} private unused(){} }',
        'src/worker.ts': 'export class Worker {private dispatch(){}}',
        'test/server.ts':
          'import {Server} from "../src/server.js"; const s=new Server(); spyOn(s,"ping"); (s as any).reset(); const {query:q}=s',
        'test/worker.ts': 'import {Worker as Target} from "../src/worker.js"; const w=new Target(); w[key]()',
      },
      ['test/server.ts', 'test/worker.ts'],
    )
    const methods = (await analyzeSemantic(p)).filter((f) => f.rule === 'ts.unused-private-method')
    expect(p.warnings).toEqual([])
    expect(methods.map((f) => f.name)).toEqual(['Server.unused'])
  })

  it('groups cycles and their dependencies but preserves shared live helpers', async () => {
    const source = [
      'const publicHelper = () => 1',
      'function privateHelper(){return publicHelper()}',
      'function a(){return b() + privateHelper()}',
      'function b(){return a()}',
      'export const live = publicHelper()',
      '',
    ].join('\n')
    const findings = await analyzeSemantic(project({ 'index.ts': source }))
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({
      name: 'privateHelper',
      line: 2,
      risk: 'safe',
      rule: 'ts.unreachable-group',
    })
    expect(findings[0].related?.map((item) => item.name)).toEqual(['a', 'b'])
    expect(apply(source, findings)).toBe('const publicHelper = () => 1\nexport const live = publicHelper()\n')
  })

  it('uses symbol identity across local shadowing, shorthand, type references and exports', async () => {
    const source = [
      'const shadowed = 42',
      'const name = "red"',
      'function pick(shadowed:number){ return {name, shadowed} }',
      'type Result = ReturnType<typeof pick>',
      'export function read():Result {return pick(3)}',
      'const x = 1',
      'export { x as publicX }',
      'interface A {next:B}',
      'interface B {next:A}',
    ].join('\n')
    const findings = await analyzeSemantic(project({ 'src/file.ts': source }))
    expect(findings.map((item) => item.name)).toEqual(['shadowed', 'A'])
    expect(findings[1].related?.[0].name).toBe('B')
  })

  it('protects initialization effects and their dependencies', async () => {
    const source = [
      'export {}',
      'function run(){return 1}',
      'const x = run()',
      'const read = other.property',
      'const spread = {...other}',
      'const obj = {[run()]:true}',
      'class Effect {static {run()}}',
      'class Computed {[run()](){}}',
      'class Extended extends other {}',
      '@decorator class Registered {}',
      'class Example { @decorator method(){} }',
      'class Ctor { constructor(@decorator value:string){} }',
      'using resource = make()',
      'const pure = {ok:[1,true,null], fn:()=>run()} as const',
      'class Empty { method(){return run()} }',
    ].join('\n')
    const findings = await analyzeSemantic(project({ 'index.ts': source }))
    expect(findings.map((item) => item.name)).toEqual(['pure', 'Empty'])
  })

  it('retains JSX, JSDoc, globals, eval, declarations and protected source', async () => {
    const p = project(
      {
        'index.tsx': 'const React=()=>{};function View(){return <i/>} export const v=<View />;',
        'src/util.js': 'class Value {}\n/** @type {Value} */\nexport const v = other',
        'script.ts': 'const secret = 1',
        'other.ts': 'const privateKey=1; export function run(input:string){return eval(input)}',
        'types.d.ts': 'type A=string; export type B=number',
        'keep.ts': 'export {}; const skip = 1',
      },
      ['keep.ts'],
    )
    expect((await analyzeSemantic(p)).filter((f) => f.kind === 'code')).toEqual([])
    expect(p.warnings).toEqual([])
  })

  it('keeps UTF-16 offsets, CRLF, BOM, comments and ASI boundaries intact', async () => {
    const source =
      '\uFEFF// 🔥\r\nexport const live = "😀"\r\n  const dead = "😀"\r\nfunction unused(){}\r\n[1].forEach(log)\r\n'
    const findings = await analyzeSemantic(project({ 'src/über name.ts': source }))
    expect(findings.map((f) => f.line)).toEqual([3, 4])
    expect(apply(source, findings)).toBe(
      '\uFEFF// 🔥\r\nexport const live = "😀"\r\n;\r\n[1].forEach(log)\r\n',
    )
  })

  it('reports value imports for review and deletes only erased imports', async () => {
    const source = [
      'import type {Dead} from "./dead.js"',
      'import {run} from "./run.js"',
      'import "./init.js"',
      'import type {Used} from "./used.js"',
      'export type Live = Used',
    ].join('\n')
    const findings = await analyzeSemantic(project({ 'index.ts': source }))
    expect(findings.map((f) => [f.name, f.risk])).toEqual([
      ['Dead', 'safe'],
      ['run', 'review'],
    ])
    expect(findings[1].edits).toBeUndefined()
    expect(apply(source, findings)).toBe(source.split('\n').slice(1).join('\n'))
    const boundary = 'import type {Dead} from "./dead"\nconsole.log(1)'
    expect(apply(boundary, await analyzeSemantic(project({ 'index.ts': boundary })))).toBe(
      'export {};\nconsole.log(1)',
    )
  })

  it('excludes malformed files and keeps edits in valid neighbors', async () => {
    const p = project({ 'bad.ts': 'export {}; const broken = ;', 'good.js': 'export {}; const unused = 1' })
    const findings = await analyzeSemantic(p)
    expect(findings.map((item) => item.path)).toEqual(['good.js'])
    expect(p.warnings[0]).toContain('bad.ts')
  })

  it('keeps license comments, JSDoc directives, overloads and protected declarations in place', async () => {
    const source = [
      'export {}',
      'function licensed(){ /*! copyright */ return 1 }',
      '/** @type {number} */',
      'const documented = 1',
      '// @ts-ignore',
      'const ignored = 1',
      'function overloaded(arg:string):void',
      'function overloaded(arg:string){}',
      'const live = 1, pair = 2',
      'export const use = live',
      'const removable = 1',
    ].join('\n')
    const findings = await analyzeSemantic(project({ 'index.ts': source }))
    expect(findings.map((item) => item.name)).toEqual(['removable'])
  })

  it('retains the last use of a value import when TypeScript might elide it', async () => {
    const code = 'import { run } from "./plugin"; function abandoned(){run()}'
    const findings = await analyzeSemantic(project({ 'index.ts': code }))
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ name: 'abandoned', risk: 'review' })
    expect(findings[0].edits).toBeUndefined()
    expect(findings[0].bytes).toBeGreaterThan(0)
  })

  it('handles explicitly marked module extensions and preserves global scripts', async () => {
    const p = project({
      'index.mjs': 'const deadESM = 42',
      'main.cjs': 'const unusedCJS = 1; const value=3; module.exports={value}',
      'globals.js': 'const fromHTML = 1',
    })
    const findings = await analyzeSemantic(p)
    expect(findings.map((f) => f.name)).toEqual(['deadESM', 'unusedCJS'])
  })

  it('trims disjoint unused import types and leaves runtime bindings and embedded comments alone', async () => {
    const source = [
      '\uFEFFimport type {',
      '  First,',
      '  Used,',
      '  Old,',
      '  Keep as Kept,',
      '  Tail,',
      '} from "./types"',
      'import { run, type Never } from "./run"',
      'import type { /** keep */ Documented } from "./comments"',
      'import { current, old } from "./extra"',
      'export const result: Used | Kept = run(current)',
    ].join('\r\n')
    const p = project({ 'index.ts': source })
    const findings = await analyzeSemantic(p)
    expect(findings.map((f) => [f.name, f.risk])).toEqual([
      ['First, Old, Tail', 'safe'],
      ['Never', 'safe'],
      ['Documented', 'review'],
      ['old', 'review'],
    ])
    const result = apply(source, findings)
    expect(result).toContain('{\r\n  Used,\r\n  Keep as Kept,\r\n}')
    expect(result).toContain('import { run } from')
    expect(result).toContain('/** keep */ Documented')
    expect(await checkSyntax(p, [{ path: 'index.ts', hash: '', after: Buffer.from(result) }])).toEqual([])
  })

  it('finds unreachable files while honoring protected roots, aliases and lazy links', async () => {
    const p = project(
      {
        'src/index.ts':
          'export * from "./lib.js"; import("./lazy"); require("./required"); import x from "@/alias"',
        'src/lib.ts': 'export const used=42',
        'src/lazy.ts': 'export default 1',
        'src/required.js': 'export default 1',
        'src/alias.ts': 'export default 1',
        'src/protected.ts': 'import "./other.js"',
        'src/other.ts': 'export const id=1',
        'src/pkg.ts': 'export const value=1',
        'package.json': '{"exports":{"./sub":"./dist/pkg.js"}}',
        'src/a.ts': 'export * from "./b"',
        'src/b.ts': 'export * from "./a"',
      },
      ['src/protected.ts'],
    )
    const findings = (await analyzeSemantic(p)).filter((f) => f.kind === 'file')
    expect(findings.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(findings.every((f) => f.risk === 'review' && !f.edits)).toBe(true)
    p.files[0].text += '; import(userInput)'
    expect((await analyzeSemantic(p)).filter((f) => f.kind === 'file')).toEqual([])
  })

  it('preflights staged syntax without failing existing diagnostics', async () => {
    const p = project({ 'entry.ts': 'export const x = ;', 'folder/é.ts': 'export const value = 2' })
    const issues = await checkSyntax(p, [
      { path: 'entry.ts', hash: '', after: Buffer.from('\nexport const x = ;') },
      { path: 'folder/é.ts', hash: '', after: Buffer.from('export const value = ;') },
    ])
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain('folder/é.ts:1 TS')
  })

  it('resolves renamed paths, declaration entrypoints and package-scoped wildcard exports', async () => {
    const p = project({
      'src/index.ts': 'export * from "@models/user"; import "#db";',
      'tsconfig.base.json': `{
        // the target's basename is different from the importing specifier
        "compilerOptions": {
          "baseUrl": "./src",
          "paths":{"@models/*":["models/*-model.ts"],"#db":["db/driver.ts"]},
        },
      }`,
      'package.json':
        '{"exports":{".":"./dist/index.js"},"scripts":{"test":"vitest test/*.ts"},"types":"dist/schema.d.ts"}',
      'src/models/user-model.ts': 'export const user = 1',
      'src/db/driver.ts': 'export const database = 2',
      'src/schema.ts': 'export type Schema = number',
      'plugins/events/package.json': '{"exports":{"./*":"./dist/*.js"}}',
      'plugins/events/src/handler.ts': 'export const onEvent = 3',
      'src/unused.ts': 'export const forgotten = 4',
    })
    const files = (await analyzeSemantic(p)).filter((f) => f.rule === 'ts.unreferenced-module')
    expect(p.warnings).toEqual([])
    expect(files.map((f) => f.path)).toEqual(['src/unused.ts'])
  })
})
