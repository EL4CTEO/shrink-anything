import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { planImports } from '../src/bundle/imports.js'
import { optimizeBundle } from '../src/bundle/index.js'
import { InstalledProof } from '../src/bundle/packages.js'
import { discover } from '../src/discover.js'

const zod = 'node_modules/zod/'
const lucide = 'node_modules/lucide-react/'
const barrel = (from: string) =>
  'import * as z from "' + from + '"; export * from "' + from + '"; export { z };'
const app = 'import { z } from "zod"; export const schema = z.string()'

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shrink-provenance-')))
  onTestFinished(() => rmSync(root, { force: true, recursive: true, maxRetries: 4 }))
  const put = (path: string, text: string) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const proof = async (module = 'zod', members = ['string']) => {
    const installed = new InstalledProof(root)
    const provider = await installed.get('app.ts', module)
    return provider && (await installed.bind(provider, members))?.hash
  }
  put(zod + 'package.json', JSON.stringify({ name: 'zod', version: '4.6.7' }))
  put(zod + 'index.js', barrel('./external.js'))
  return { root, put, proof }
}

test('a different legacy main wins over the canonical Zod barrel when exports is absent', async () => {
  const { root, put, proof } = fixture()
  const metadata = { name: 'zod', version: '4.6.7', type: 'module', main: './shim.js' }
  put(zod + 'package.json', JSON.stringify(metadata))
  put(zod + 'external.js', 'export const string = () => "same"')
  put(zod + 'shim.js', 'export const string = () => "named"; export const z = { string: () => "aggregate" }')
  put('src/app.js', app)
  // Exercise the synthetic consumer independently of the static planner.
  const values = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', "import {z,string} from 'zod'; console.log(z.string(),string())"],
    { cwd: root, encoding: 'utf8', windowsHide: true },
  )
  expect(values.trim()).toBe('aggregate named')
  expect((await planImports(await discover(root))).candidates).toEqual([])
  put(zod + 'package.json', JSON.stringify({ ...metadata, main: './index.js' }))
  expect(await proof()).toBeDefined()
  put(zod + 'package.json', JSON.stringify({ ...metadata, exports: { '.': { import: './index.js' } } }))
  expect(await proof()).toBeDefined()
})

test('legacy Zod subpath manifests must also select the inspected entry', async () => {
  const { put, proof } = fixture()
  put(zod + 'mini/index.js', barrel('../v4/mini/external.js'))
  const original = await proof('zod/mini')
  expect(original).toBeDefined()
  for (const metadata of [
    { main: './shim.js' },
    { module: 'other.js' },
    { browser: './other.js' },
    { type: 'commonjs' },
    { exports: './other.js' },
    [],
  ]) {
    put(zod + 'mini/package.json', JSON.stringify(metadata))
    expect(await proof('zod/mini')).toBeUndefined()
  }
  put(zod + 'mini/package.json', '{"type":"module","main":"./index.js"}')
  const canonical = await proof('zod/mini')
  expect(canonical).toBeDefined()
  expect(canonical).not.toBe(original)
})

test('a nearer byte-identical installation changes candidate identity independently of checkout location', async () => {
  async function identities() {
    const { root, put } = fixture()
    put('src/index.js', app)
    put(zod + 'external.js', 'export const string = () => "same"')
    const id = async () => (await planImports(await discover(root))).details[0]?.id
    const first = await id()
    for (const path of ['package.json', 'index.js', 'external.js'])
      put('src/' + zod + path, readFileSync(join(root, zod, path), 'utf8'))
    const second = await id()
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    expect(second).not.toBe(first)
    return [first, second]
  }
  expect(await identities()).toEqual(await identities())
}, 30_000)

test('Zod namespace proof distinguishes missing, empty and same-length implementations without executing them', async () => {
  const { put, proof } = fixture()
  const absent = await proof()
  expect(absent).toBeDefined()
  put(zod + 'external.js', '')
  const empty = await proof()
  put(zod + 'external.js', 'throw Error("a")')
  const first = await proof()
  put(zod + 'external.js', 'throw Error("b")')
  const second = await proof()
  expect([empty, first, second].every(Boolean)).toBe(true)
  expect(new Set([absent, empty, first, second]).size).toBe(4)
  expect(await proof()).toBe(second)
})

test('both Zod classic and mini entry points bind direct exports, helpers and shared core factory code', async () => {
  const { put, proof } = fixture()
  put(zod + 'index.js', barrel('./v4/classic/external.js'))
  put(
    zod + 'v4/index.js',
    'import * as z4 from "./classic/external.js"; export * from "./classic/index.js"; export { z4 as default };',
  )
  put(zod + 'mini/index.js', barrel('../v4/mini/external.js'))
  put(zod + 'v4/core/index.js', 'export * from "./api.js"')
  put(zod + 'v4/core/api.js', 'export const value = 0')
  for (const flavor of ['classic', 'mini']) {
    const base = zod + 'v4/' + flavor + '/'
    put(base + 'index.js', barrel('./external.js'))
    put(
      base + 'external.js',
      [
        'export * as core from "../core/index.js";',
        'export * from "./schemas.js";',
        'export * as coerce from "./coerce.js";',
        'export * as iso from "./iso.js";',
        'export { string } from /* factory */ "./factory.js";',
      ].join('\n'),
    )
    for (const target of ['schemas', 'coerce', 'iso', 'factory'])
      put(base + target + '.js', 'export const value = 0')
  }
  for (const module of ['zod', 'zod/v4', 'zod/mini', 'zod/v4/mini']) {
    const base = zod + 'v4/' + (module.includes('mini') ? 'mini/' : 'classic/')
    const original = await proof(module)
    expect(original, module).toBeDefined()
    for (const target of ['schemas', 'coerce', 'iso', 'factory', '../core/api']) {
      put(base + target + '.js', 'export const value = 1')
      const current = await proof(module)
      expect(current, module + ' ' + target).toBeDefined()
      expect(current).not.toBe(original)
      put(base + target + '.js', 'export const value = 0')
    }
    expect(await proof(module)).toBe(original)
  }
})

test('rejects escaping module targets, oversized inputs and excessive export fanout', async () => {
  const { put, proof } = fixture()
  for (const target of ['../outside.js', './dir/../../secret.js', 'file:///secret.js', './x.cjs']) {
    put(zod + 'external.js', 'export * from "' + target + '"')
    expect(await proof()).toBeUndefined()
  }
  put(zod + 'external.js', Array.from({ length: 33 }, (_, i) => 'export * from "./' + i + '.js";').join('\n'))
  expect(await proof()).toBeUndefined()
  put(zod + 'external.js', 'export * from "./schemas.js"')
  put(zod + 'schemas.js', 'x'.repeat(2 * 1024 * 1024 + 1))
  expect(await proof()).toBeUndefined()
})

test('candidate IDs bind selected Lucide files while leaving unrelated icon modules unread', async () => {
  const { root, put } = fixture()
  put('app.ts', "import {icons} from 'lucide-react'; export const icon = icons.Camera")
  const metadata = { name: 'lucide-react', version: '1.96.0', module: 'dist/esm/lucide-react.mjs' }
  put(lucide + 'package.json', JSON.stringify(metadata))
  const base = lucide + 'dist/esm/'
  const exports = (prefix: string) =>
    ['Camera', 'Other']
      .map((name) => 'export { default as ' + name + " } from './" + prefix + name.toLowerCase() + ".mjs';")
      .join('\n')
  put(
    base + 'lucide-react.mjs',
    "import * as index from './icons/index.mjs';\nexport { index as icons };\n" + exports('icons/'),
  )
  put(base + 'icons/index.mjs', exports(''))
  const project = await discover(root)
  const id = async () => (await planImports(project)).details[0]?.id
  const absent = await id()
  expect(absent).toBeDefined()
  put(base + 'icons/camera.mjs', 'export default 1')
  const first = await id()
  expect(first).toBeDefined()
  expect(first).not.toBe(absent)
  put(base + 'icons/other.mjs', 'x'.repeat(2 * 1024 * 1024 + 1))
  expect(await id()).toBe(first)
  put(base + 'icons/camera.mjs', 'export default 2')
  const second = await id()
  expect(second).toBeDefined()
  expect(second).not.toBe(first)
  put(lucide + 'package.json', JSON.stringify({ ...metadata, main: './shim.js' }))
  expect(await id()).toBeUndefined()
  put(lucide + 'package.json', JSON.stringify(metadata))
  put(base + 'icons/camera.mjs', 'x'.repeat(2 * 1024 * 1024 + 1))
  expect(await id()).toBeUndefined()
}, 30_000)

test('a same-size edit to external.js after the final trial blocks delivery of a reviewed build', async () => {
  const { root, put } = fixture()
  put('app.ts', app)
  put(zod + 'external.js', 'export const string = () => 1')
  put(
    'build.cjs',
    [
      "const fs = require('node:fs')",
      "const edited = fs.readFileSync('app.ts','utf8').includes('string as zString')",
      "fs.writeFileSync('bundle.bin', 'abc'.repeat(edited ? 100 : 1000))",
      "console.log('Tests: 2 passed')",
    ].join('\n'),
  )
  const options = {
    measure: 'bundle.bin',
    argv: [process.execPath, 'build.cjs'],
    maxRuns: 1,
    timeoutMs: 15_000,
  }
  const reviewed = await optimizeBundle(root, options)
  expect(reviewed.status).toBe('verified')
  let accepted = 0
  await expect(
    optimizeBundle(root, {
      ...options,
      write: true,
      expect: reviewed.fingerprint,
      onProgress(message) {
        if (message.startsWith('Accepted ') && ++accepted === 2)
          put(zod + 'external.js', 'export const string = () => 2')
      },
    }),
  ).rejects.toThrow(/inputs changed during verification/i)
  expect(accepted).toBe(2)
  expect(readFileSync(join(root, 'app.ts'), 'utf8')).toBe(app)
  expect(existsSync(join(root, '.shrink'))).toBe(false)
}, 60_000)
