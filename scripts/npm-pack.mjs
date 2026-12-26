#!/usr/bin/env node
// Build a local release archive from a trusted checkout. All transformations
// happen on the staged copies. Never read project or user npm configuration.
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

// Both stage builders share the same destination guard and Markdown resolver.
export const invalidWindowsName =
  /[<>:"/\\|?*\x00-\x1f]|[ .]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export function directory(path) {
  const { root } = parse(path)
  let current = root
  for (const part of relative(root, path).split(sep)) {
    current = join(current, part)
    if (!lstatSync(current).isDirectory()) throw new Error('Expected a directory without links: ' + current)
  }
}

export function newDestination(path) {
  const out = resolve(path)
  if (!basename(out) || invalidWindowsName.test(basename(out)))
    throw new Error('Invalid Windows destination name.')
  directory(dirname(out))
  const target = join(realpathSync(dirname(out)), basename(out))
  const diff = relative(realpathSync(root), target)
  if (!isAbsolute(diff) && diff !== '..' && !diff.startsWith('..' + sep))
    throw new Error('Choose a new directory outside the source checkout.')
  if (lstatSync(target, { throwIfNoEntry: false }))
    throw new Error('Destination exists. Select a new directory.')
  return target
}

export const root = fileURLToPath(new URL('../', import.meta.url))
const repository = 'EL4CTEO/shrink-anything'
const ignored =
  /^(?:node_modules|\.(?!github$|agents$|claude-plugin$|codex-plugin$|mcp\.json$).*|.*\.(?:pem|key|pfx))$/i
const images = /\.(?:gif|png|jpe?g|svg|webp|avif|ico)$/i

// Exact casing matters for links to a Linux-hosted file, even on Windows.
function source(path) {
  let local = root
  let entry
  for (const part of path.split('/')) {
    if (ignored.test(part) || !readdirSync(local).includes(part))
      throw new Error('Missing or private target: ' + path)
    local = join(local, part)
    entry = lstatSync(local)
    if (!entry.isFile() && !entry.isDirectory()) throw new Error('Link or special file: ' + path)
  }
  return entry.isDirectory() ? 'tree' : 'blob'
}

function pinned(from, destination, image, files, tag, rewrites) {
  if (!destination || /^[?#]|^\/\/|^(?:https?:|mailto:)/i.test(destination)) return destination
  const [, encoded, suffix] = /^([^?#]*)(.*)$/.exec(destination)
  const decoded = decodeURIComponent(encoded)
  const path = posix.join(posix.dirname(from), decoded).replace(/\/$/, '')
  if (
    /^(?:\/|[a-z]+:)|[\\:\x00-\x1f\x7f]/i.test(decoded) ||
    path === '..' ||
    path.startsWith('../') ||
    path === '.'
  )
    throw new Error('Invalid local link in ' + from)
  if (files.has(path)) return destination
  const type = source(path)
  if (type === 'tree' && [...files].some((file) => file.startsWith(path + '/'))) return destination
  const raw = image || images.test(path)
  if (raw && type === 'tree') throw new Error('Expected an image file in ' + from)
  const url = raw
    ? 'https://raw.githubusercontent.com/' + repository
    : 'https://github.com/' + repository + '/' + type
  const safe = path
    .split('/')
    .map((part) => encodeURIComponent(part).replaceAll('(', '%28').replaceAll(')', '%29'))
    .join('/')
  rewrites.push({ from, path })
  return url + '/' + tag + '/' + safe + suffix
}

// Handle the inline links, reference definitions and HTML picture elements
// used in the release guides. Code examples must remain byte-for-byte intact.
export function rewriteLinks(text, from, files, tag, rewrites = []) {
  const link = (url, image = false) => pinned(from, url, image, files, tag, rewrites)
  const html = (tag) =>
    tag.replace(/(\s(?:href|src|srcset)\s*=\s*)(["'])(.*?)\2/gi, (_, attr, quote, url) => {
      const target = /srcset/i.test(attr)
        ? url.replace(/(^\s*|,\s+)(\S+?)(?=,?\s|$)/g, (_, space, src) => space + link(src, true))
        : link(url, /src/i.test(attr))
      return attr + quote + target + quote
    })
  const prose = (part) =>
    part.replace(
      /(`+).*?\1|<!--[\s\S]*?-->|<(?:a|img|source)\b[^>]*>|(!?\[[^\]\r\n]*\]\([ \t]*|^ {0,3}\[[^\]\r\n]+\]:[ \t]*)(?:<([^>\r\n]+)>|((?:[^\s()<>]|\([^\r\n()]*\))+))/gim,
      (match, code, prefix, angle, plain) => {
        if (code || match.startsWith('<!--')) return match
        if (!prefix) return html(match)
        const out = link(angle ?? plain, prefix.startsWith('!'))
        return prefix + (angle ? '<' + out + '>' : out)
      },
    )
  let fence
  let result = ''
  let part = ''
  for (const line of text.split(/(?<=\n)/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line)
    if (fence) {
      result += line
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = undefined
    } else if (mark) {
      result += prose(part) + line
      part = ''
      fence = mark[1]
    } else part += line
  }
  return result + prose(part)
}

function descendants(dir) {
  source(dir)
  const found = []
  for (const name of readdirSync(join(root, dir)).sort()) {
    const path = dir + '/' + name
    if (!/^[\w.-]+$/.test(name) || ignored.test(name)) throw new Error('Unexpected release path: ' + path)
    const item = lstatSync(join(root, path))
    if (item.isDirectory()) found.push(...descendants(path))
    else if (item.isFile()) found.push(path)
    else throw new Error('Link or special file: ' + path)
  }
  return found
}

// tsc may emit a JS file despite an unresolved import. Check the forms it
// emits here, including lazy command modules that doctor never imports.
export function validateImports(files) {
  const imports =
    /^(?:import|export)\s+(?:[^'"\n]+?\s+from\s+)?["'](\.{1,2}\/[^'"\r\n]+\.js)["']|\bimport\(\s*["'](\.{1,2}\/[^'"\r\n]+\.js)["']\s*\)/gm
  for (const path of files) {
    if (!path.startsWith('dist/') || !path.endsWith('.js')) continue
    const text = readFileSync(join(root, path), 'utf8')
    for (const match of text.matchAll(imports)) {
      const target = posix.join(posix.dirname(path), match[1] ?? match[2])
      if (!files.has(target)) throw new Error('Missing build dependency: ' + target + ' from ' + path)
    }
  }
}

function inventory() {
  const dist = descendants('dist')
  const expected = descendants('src')
    .filter((file) => file.endsWith('.ts'))
    .flatMap((file) => ['.js', '.d.ts'].map((ext) => 'dist/' + file.slice(4, -3) + ext))
  assert.deepEqual(dist.sort(), expected.sort(), 'Review dist and rebuild the package.')
  const skills = descendants('skills')
  assert.deepEqual(
    skills.sort(),
    [
      'skills/shrink-anything/SKILL.md',
      'skills/shrink-anything/agents/openai.yaml',
      'skills/shrink-anything/assets/logo.png',
      'skills/shrink-anything/assets/logo.svg',
    ],
    'Review the skill inventory before packing.',
  )
  source('docs')
  const guides = readdirSync(join(root, 'docs')).filter((name) => name.endsWith('.md'))
  for (const name of guides)
    if (!/^[\w-]+(?:\.[\w-]+)*\.md$/.test(name)) throw new Error('Unexpected guide name: ' + name)
  const paths = [
    'package.json',
    'LICENSE',
    'README.md',
    'docs/examples/budget.json',
    ...guides.map((name) => 'docs/' + name),
    ...skills,
    ...dist,
  ]
  const files = new Set(paths.sort())
  for (const path of ['dist/cli.js', 'dist/index.js', 'dist/pack/archive.js', 'docs/cli.md'])
    if (!files.has(path)) throw new Error('Missing release file: ' + path)
  return files
}

export async function buildNpmArchive(output) {
  const temp = newDestination(output)
  const files = inventory()
  validateImports(files)
  const read = (file) => {
    assert.equal(source(file), 'blob')
    return readFileSync(join(root, file))
  }
  const pkg = JSON.parse(read('package.json').toString('utf8'))
  assert.equal(pkg.name, '@el4cteo/shrink-anything')
  assert.equal(pkg.repository, 'github:' + repository)
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.deepEqual(pkg.bin, { 'shrink-anything': 'dist/cli.js' })
  assert.deepEqual(pkg.exports, { '.': './dist/index.js' })
  assert.deepEqual(
    [...pkg.files].sort(),
    ['dist', 'README.md', 'LICENSE', 'docs/*.md', 'docs/examples/budget.json', 'skills'].sort(),
  )
  const tag = 'v' + pkg.version
  const rewrites = []
  const entries = new Map()
  for (const file of files) {
    let data = read(file)
    if (file.endsWith('.md'))
      data = Buffer.from(rewriteLinks(data.toString('utf8'), file, files, tag, rewrites))
    if (
      /\b(?:npm_|gh[pousr]_|github_pat_)[a-z0-9_]{36,}\b|-----BEGIN [\w ]*PRIVATE KEY-----|https?:\/\/[^/\s:]+:[^/\s@]+@/i.test(
        data.toString('utf8'),
      )
    )
      throw new Error('Potential credential in ' + file)
    entries.set(file, data)
  }
  const { nodeNpm, packArchive } = await import('../dist/pack/archive.js')
  const { VERSION } = await import('../dist/engine.js')
  assert.equal(VERSION, pkg.version, 'Rebuild dist for the current package version.')
  const npm = await nodeNpm()
  mkdirSync(temp)
  const cwd = join(temp, 'package')
  mkdirSync(cwd)
  for (const [file, data] of entries) {
    const target = join(cwd, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, data, { flag: 'wx', mode: file === 'dist/cli.js' ? 0o755 : 0o644 })
  }
  const snapshot = { temp, cwd, files, redacted: new Set() }
  const packed = await packArchive(snapshot, npm, pkg, 'archive', {})
  // npm may create caches under its private home. Remove only direct children
  // of the new destination after checking the exact canonical paths.
  for (const name of ['cache', 'node-compile-cache']) {
    const cache = join(temp, name)
    const info = lstatSync(cache, { throwIfNoEntry: false })
    if (!info) continue
    assert.ok(info.isDirectory() && realpathSync(cache) === join(realpathSync(temp), name))
    rmSync(cache, { recursive: true, maxRetries: 3 })
  }
  assert.equal(packed.files.length, files.size, 'Incomplete npm package.')
  for (const item of packed.files)
    assert.equal(item.bytes, entries.get(item.path).length, 'npm changed the size of ' + item.path)
  const archive = 'archive/el4cteo-shrink-anything-' + pkg.version + '.tgz'
  return {
    name: pkg.name,
    tag,
    npm: npm.version,
    archive,
    size: packed.size,
    integrity: packed.integrity,
    sha256: hash('sha256', readFileSync(join(temp, archive))),
    rewritten: rewrites.length,
    targets: [...new Set(rewrites.map(({ path }) => path))].sort(),
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: { out: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    })
    const usage = 'Usage: node scripts/npm-pack.mjs --out <new-directory-outside-checkout>'
    if (values.help) console.log(usage)
    else if (!values.out) throw new Error(usage)
    else console.log(JSON.stringify(await buildNpmArchive(values.out), null, 2))
  } catch (error) {
    console.error('npm-pack:', error.message)
    process.exitCode = 1
  }
}
