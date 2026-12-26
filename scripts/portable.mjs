#!/usr/bin/env node
// Stage a trusted, built checkout. Never install packages, update a previous
// distribution, or follow links from the checkout into another project.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, hash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { basename, dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  root,
  directory,
  invalidWindowsName,
  newDestination,
  rewriteLinks,
  validateImports,
} from './npm-pack.mjs'
export { newDestination }

const legal = /(?:^|\/)(?:licen[cs]e|copying|notice|copyright|credits|third[-_]?party|attribution)/i
const component = (name) => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(name) && !invalidWindowsName.test(name)
const native = 'node_modules/@typescript/typescript-win32-x64'
const appFiles = [
  'LICENSE',
  'README.md',
  'CHANGELOG.md',
  'package.json',
  'package-lock.json',
  'Open Shrink Anything.cmd',
  'shrink-anything.cmd',
  '.mcp.json',
  'mcp.json',
  'plugin.json',
  'docs/examples/budget.json',
  // Keep the README and CLI guide usable offline, including the demo.
  'docs/assets/wordmark-light.svg',
  'docs/assets/wordmark.svg',
  'docs/assets/demo.gif',
  'docs/assets/review.png',
  'docs/assets/console.png',
  'docs/assets/overview.png',
]
const appDirectories = ['skills', '.agents', '.claude-plugin', '.codex-plugin', 'commands']

function json(path) {
  const file = join(root, path)
  if (!lstatSync(file).isFile()) throw new Error('Expected a regular file: ' + path)
  return JSON.parse(readFileSync(file, 'utf8'))
}

function walk(folder, visit, skipModules = false) {
  directory(join(root, folder))
  const queue = [folder]
  while (queue.length) {
    const dir = queue.pop()
    for (const name of readdirSync(join(root, dir)).sort()) {
      const path = dir + '/' + name
      const info = lstatSync(join(root, path))
      if (!info.isFile() && !info.isDirectory()) throw new Error('Link or special file: ' + path)
      if (skipModules && path === folder + '/node_modules') continue
      if (/^(?:\.git|\.shrink|\.env(?:\..*)?|\.npmrc|\.netrc|.*\.(?:pem|key|pfx))$/i.test(name))
        throw new Error('Unexpected private file or directory: ' + path)
      if (info.isDirectory()) queue.push(path)
      else visit(path)
    }
  }
}

function matches(list, target) {
  if (list === undefined) return true
  assert.ok(Array.isArray(list) && list.every((item) => typeof item === 'string'))
  return (
    !list.includes('!' + target) && (!list.some((item) => !item.startsWith('!')) || list.includes(target))
  )
}

export function production(packages) {
  const result = []
  for (const [path, metadata] of Object.entries(packages)) {
    if (!path || metadata.dev) continue
    const parts = path.split('/')
    let name
    while (parts.length) {
      assert.equal(parts.shift(), 'node_modules', 'Invalid package location')
      const scope = parts[0]?.startsWith('@') ? parts.shift().slice(1) : undefined
      const id = parts.shift()
      assert.ok(
        id && id !== 'node_modules' && component(id) && (scope === undefined || component(scope)),
        'Invalid package name',
      )
      name = scope ? '@' + scope + '/' + id : id
    }
    if (metadata.link || typeof metadata.version !== 'string' || !metadata.version)
      throw new Error('Expected a pinned npm package: ' + path)
    if (!matches(metadata.os, 'win32') || !matches(metadata.cpu, 'x64')) {
      if (!metadata.optional) throw new Error('Incompatible production package: ' + path)
      continue
    }
    result.push({ path, name, version: metadata.version })
  }
  // npm may hoist a dependency or install a private copy under its parent.
  // Refuse to rely on an ancestor node_modules outside the portable tree.
  const locations = new Set(result.map(({ path }) => path))
  for (const path of ['', ...locations]) {
    const meta = packages[path]
    for (const name of Object.keys(meta?.dependencies ?? {})) {
      if (Object.hasOwn(meta.optionalDependencies ?? {}, name)) continue
      let base = path
      while (!locations.has((base ? base + '/' : '') + 'node_modules/' + name)) {
        if (!base) throw new Error('Missing production dependency: ' + name)
        base = base.slice(0, Math.max(0, base.lastIndexOf('/node_modules/')))
      }
    }
  }
  return result
}

// Trace the actual require.resolve calls so aliases, fallback languages and
// standalone parsers are decided by the same code used by the installed CLI.
let tracedGrammars
async function grammarPaths() {
  const used = new Set()
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context)
      if (specifier.endsWith('.wasm'))
        used.add(relative(root, fileURLToPath(result.url)).split(sep).join('/'))
      return result
    },
  })
  try {
    const { visitSyntax } = await import('../dist/languages/parser.js')
    const { languages } = await import('../dist/languages/registry.js')
    const extensions = Object.values(languages).map((lang) => lang.extensions[0])
    for (const ext of ['js', 'ts', 'tsx', ...extensions]) {
      const sample = ext === 'ps1' ? 'Write-Output 1\n' : ''
      assert.ok(await visitSyntax('sample.' + ext, sample, () => {}), 'Missing parser for .' + ext)
    }
    // TSX is separate and Luau uses Lua. Refuse an incomplete trace instead
    // of creating a distribution missing one of its language resources.
    assert.equal(used.size, extensions.length + 2, 'Unexpected number of resolved grammars')
    return used
  } finally {
    hooks.deregister()
  }
}

// These optional reductions are pinned. A new dependency version defaults
// to an intact copy until its published contents have been reviewed.
function candidate(id, file) {
  if (legal.test(file) || /(?:^|\/)(?:package\.json|readme(?:\..*)?)$/i.test(file)) return
  if (id === 'tree-sitter-wasms@0.1.13' && /^out\/tree-sitter-[\w-]+\.wasm$/.test(file))
    return 'unusedGrammars'
  if (
    id === 'web-tree-sitter@0.25.10' &&
    /^(?:(?:debug|lib)\/tree-sitter\.(?:c?js|wasm)(?:\.map)?|lib\/[\w-]+\.[ch]|src\/\w+\.ts)$/.test(file)
  )
    return 'parserDevelopment'
  // Subsets of the independently repacked and installed fixtures measured
  // in scripts/pack-bench.mjs. No generic "test" path filter across packages.
  if (
    id === 'zod@4.6.7' &&
    /^src\/v(?:3\/benchmarks\/[\w-]+|(?:3|4\/(?:classic|core|mini))\/tests\/(?:locales\/)?[^/]+\.test)\.ts$/.test(
      file,
    )
  )
    return 'testSources'
  if (id === 'qs@6.17.2' && /^test\/(?:empty-keys-cases|parse|stringify|utils)\.js$/.test(file))
    return 'testSources'
  if (
    id === 'fast-uri@3.1.9' &&
    /^(?:benchmark\/[^/]+\.mjs|test\/[^/]+\.test\.js|types\/index\.test-d\.ts)$/.test(file)
  )
    return 'testSources'
}

export function omission(id, path, used, data) {
  const prefix = 'node_modules/' + id.slice(0, id.lastIndexOf('@')) + '/'
  if (!path.startsWith(prefix) || used.has(path)) return
  const reason = candidate(id, path.slice(prefix.length))
  if (!reason) return
  if (
    !path.endsWith('.wasm') &&
    /copyright|SPDX-License-Identifier|all rights reserved|licensed under/i.test(data.toString('utf8'))
  )
    return
  return reason
}

function inventory(packages, lock) {
  const files = new Map()
  function add(path, id) {
    if (files.has(path)) throw new Error('Duplicate portable path: ' + path)
    const stats = lstatSync(join(root, path))
    if (!stats.isFile()) throw new Error('Expected a regular file: ' + path)
    files.set(path, { bytes: stats.size, id })
  }
  directory(root)
  directory(join(root, 'docs/examples'))
  directory(join(root, 'docs/assets'))
  for (const path of appFiles) add(path)
  for (const file of readdirSync(join(root, 'docs'))) if (file.endsWith('.md')) add('docs/' + file)
  for (const folder of appDirectories) walk(folder, add)
  const expected = new Set()
  walk('src', (path) => {
    if (path.endsWith('.ts'))
      for (const ext of ['.js', '.d.ts']) expected.add('dist/' + path.slice(4, -3) + ext)
  })
  walk('dist', (path) => {
    if (!expected.delete(path)) throw new Error('Unexpected build output: ' + path)
    add(path)
  })
  if (expected.size)
    throw new Error('Missing ' + expected.values().next().value + '. Run npm run build first.')
  for (const { path, name, version } of packages) {
    directory(join(root, path))
    const pkg = json(path + '/package.json')
    if (pkg.name !== name || pkg.version !== version)
      throw new Error('Installation differs from lock: ' + path)
    assert.deepEqual(pkg.dependencies ?? {}, lock[path].dependencies ?? {}, 'Dependency mismatch: ' + path)
    const id = name + '@' + version
    let notices = 0
    walk(
      path,
      (entry) => {
        const file = entry.slice(path.length + 1)
        if (legal.test(file)) notices++
        add(entry, id)
      },
      true,
    )
    if (!notices) throw new Error('Check the license for ' + id)
    if (pkg.bin) {
      const bin = path.slice(0, -name.length) + '.bin'
      directory(join(root, bin))
      for (const key of typeof pkg.bin === 'string' ? [basename(name)] : Object.keys(pkg.bin)) {
        assert.ok(component(key), 'Invalid npm shim')
        for (const ext of ['', '.cmd', '.ps1']) add(bin + '/' + key + ext, id)
      }
    }
  }
  for (const path of [
    native + '/lib/tsc.exe',
    'node_modules/web-tree-sitter/tree-sitter.wasm',
    'dist/cli.js',
    'dist/launch.js',
  ])
    if (!files.has(path)) throw new Error('Missing runtime file: ' + path)
  return files
}

function count(group, bytes) {
  group.files++
  group.bytes += bytes
}

export async function buildPortable(output) {
  const dest = newDestination(output)
  if (
    process.platform !== 'win32' ||
    process.arch !== 'x64' ||
    Number(process.versions.node.split('.')[0]) < 26
  )
    throw new Error('Build on Windows with Node.js 26+ x64 and a regular npm ci installation.')
  const lock = json('package-lock.json')
  const pkg = json('package.json')
  assert.equal(lock.lockfileVersion, 3)
  for (const key of ['name', 'version', 'dependencies', 'devDependencies'])
    assert.deepEqual(lock.packages[''][key], pkg[key], 'Outdated package-lock.json')
  const packages = production(lock.packages)
  const files = inventory(packages, lock.packages)
  const markdown = new Map()
  const rewrites = []
  const paths = new Set(files.keys())
  validateImports(paths)
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  for (const [path, entry] of files) {
    if (entry.id || !path.endsWith('.md')) continue
    const text = readFileSync(join(root, path), 'utf8')
    markdown.set(path, Buffer.from(rewriteLinks(text, path, paths, 'v' + pkg.version, rewrites)))
  }
  // The parser caches its loaded grammars for the lifetime of the process.
  const used = await (tracedGrammars ??= grammarPaths())
  for (const path of used) assert.ok(files.has(path), 'Grammar outside production inventory: ' + path)
  const empty = () => ({ files: 0, bytes: 0 })
  const included = empty()
  const before = empty()
  const omitted = {}
  let notices = 0
  const digest = createHash('sha256')
  // Claim the destination only after validating the inputs. A failure from
  // here on leaves a partial directory and never overwrites existing files.
  mkdirSync(dest)
  const created = new Set([dest])
  function createFolder(folder) {
    if (created.has(folder)) return
    createFolder(dirname(folder))
    mkdirSync(folder)
    created.add(folder)
  }
  for (const path of [...files.keys()].sort()) {
    const { bytes, id } = files.get(path)
    const data = markdown.get(path) ?? readFileSync(join(root, path))
    if (!markdown.has(path)) assert.equal(data.length, bytes, 'Input changed during staging: ' + path)
    count(before, data.length)
    const reason = id && omission(id, path, used, data)
    if (reason) {
      count((omitted[reason] ??= empty()), bytes)
      continue
    }
    const target = join(dest, path)
    createFolder(dirname(target))
    writeFileSync(target, data, { flag: 'wx' })
    if (legal.test(path)) notices++
    count(included, data.length)
    digest.update(JSON.stringify([path, hash('sha256', data)]))
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^NODE_(?:OPTIONS|PATH|COMPILE_CACHE)$/i.test(key)),
  )
  const health = JSON.parse(
    execFileSync(process.execPath, ['dist/cli.js', 'doctor', '--json'], {
      cwd: dest,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
    }),
  )
  assert.deepEqual(health.unavailable, [])
  assert.equal(health.version, pkg.version)
  assert.equal(health.languages.length, used.size)
  return {
    version: pkg.version,
    platform: 'win32-x64',
    packages: packages.length,
    notices,
    grammars: used.size,
    rewritten: rewrites.length,
    before,
    included,
    omitted,
    fingerprint: digest.digest('hex'),
    health,
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: { out: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    })
    const usage = 'Usage: node scripts/portable.mjs --out <new-directory-outside-checkout>'
    if (values.help) console.log(usage)
    else if (!values.out) throw new Error(usage)
    else console.log(JSON.stringify(await buildPortable(values.out), null, 2))
  } catch (error) {
    console.error('portable:', error.message)
    process.exitCode = 1
  }
}
