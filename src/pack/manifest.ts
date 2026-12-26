import { findNodeAtLocation, parseTree, type Node } from 'jsonc-parser'
import { isRecord } from '../inventory/literals.js'

interface Manifest extends Record<string, unknown> {
  name: string
  version: string
  files?: string[]
}

function uniqueKeys(node: Node, depth = 0): boolean {
  if (depth > 64) return false
  const children = node.children ?? []
  if (
    node.type === 'object' &&
    new Set(children.map((child) => child.children![0].value)).size !== children.length
  )
    return false
  return children.every((child) => uniqueKeys(child, depth + 1))
}

function localPattern(pattern: unknown) {
  return (
    typeof pattern === 'string' &&
    pattern.trim().length > 0 &&
    !/[\\:\u0000-\u001f]|^!+$/u.test(pattern) &&
    !pattern.replace(/^!+/, '').startsWith('//') &&
    !pattern.replace(/^!+/, '').split('/').includes('..')
  )
}

function validVersion(value: unknown) {
  if (typeof value !== 'string' || value.length > 256) return false
  const parsed = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w.-]+))?(?:\+([\w.-]+))?$/.exec(value)
  if (!parsed || !parsed.slice(1, 4).every((part) => Number.isSafeInteger(Number(part)))) return false
  const identifiers = (part: string | undefined) => part?.split('.') ?? []
  return (
    [parsed[4], parsed[5]].every((part) => identifiers(part).every((id) => /^[\da-z-]+$/i.test(id))) &&
    !identifiers(parsed[4]).some((id) => /^0\d+$/.test(id))
  )
}

function exportTarget(value: unknown): boolean {
  if (value === null) return true
  if (Array.isArray(value)) return value.every(exportTarget)
  if (isRecord(value)) return Object.values(value).every(exportTarget)
  return typeof value === 'string' && value.startsWith('./') && localPattern(value)
}

export function parseManifest(text: string) {
  // Leave all offsets aligned with the raw text, including a possible BOM.
  const json = text.replace(/^\uFEFF/, ' ')
  let data: unknown
  let tree: Node | undefined
  try {
    data = JSON.parse(json)
    tree = parseTree(json)
  } catch {
    throw new Error('Invalid package.json. Use strict JSON with unique keys.')
  }
  if (!isRecord(data) || !tree || !uniqueKeys(tree))
    throw new Error('Expected a package.json object with unique keys.')
  if (
    typeof data.name !== 'string' ||
    data.name.length > 214 ||
    !/^(?:@[A-Za-z0-9][\w.-]*\/)?[A-Za-z0-9][\w.-]*$/.test(data.name) ||
    !validVersion(data.version)
  )
    throw new Error('Select one npm package with a name and a valid version.')
  if (data.workspaces) throw new Error('Select a single package directory instead of a workspace root.')
  for (const bundled of [data.bundleDependencies, data.bundledDependencies])
    if (bundled !== undefined && bundled !== false && (!Array.isArray(bundled) || bundled.length))
      throw new Error('Bundled dependencies require node_modules and cannot be measured in isolation.')
  if (data.files !== undefined && (!Array.isArray(data.files) || !data.files.every(localPattern)))
    throw new Error('Expected local patterns in package.json files.')
  if (
    data.directories !== undefined &&
    (!isRecord(data.directories) || !Object.values(data.directories).every(localPattern))
  )
    throw new Error('Expected local paths in package.json directories.')
  for (const field of ['main', 'module', 'types', 'typings']) {
    if (data[field] !== undefined && !localPattern(data[field]))
      throw new Error('Expected a local package.json ' + field + ' entry point.')
  }
  if (
    data.bin !== undefined &&
    !localPattern(data.bin) &&
    (!isRecord(data.bin) || !Object.values(data.bin).every(localPattern))
  )
    throw new Error('Expected local package.json bin targets.')
  if (data.exports !== undefined && !exportTarget(data.exports))
    throw new Error('Expected local package.json exports targets.')
  if (
    data.scripts !== undefined &&
    (!isRecord(data.scripts) || !Object.values(data.scripts).every((value) => typeof value === 'string'))
  )
    throw new Error('Expected package.json scripts to contain strings.')
  return { manifest: data as Manifest, filesNode: findNodeAtLocation(tree, ['files']) }
}

export function appendRules(text: string, array: Node, rules: string[]) {
  const last = array.children?.at(-1)
  if (!last) throw new Error('Cannot add exclusions to an empty files list.')
  const offset = last.offset + last.length
  const multiline = text.slice(array.offset, offset).includes('\n')
  const line = text.slice(text.lastIndexOf('\n', last.offset) + 1, last.offset)
  const indent = /^\s*$/.test(line) ? line : '    '
  const separator = multiline ? (text.includes('\r\n') ? '\r\n' : '\n') + indent : ' '
  return (
    text.slice(0, offset) +
    rules.map((rule) => ',' + separator + JSON.stringify('!' + rule)).join('') +
    text.slice(offset)
  )
}
