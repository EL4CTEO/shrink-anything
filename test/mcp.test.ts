import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { mkdtemp, writeFile, rm, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { createServer } from '../src/mcp.js'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})
async function setup(
  writes: boolean,
  argv: string[] = [],
  extra: Partial<Parameters<typeof createServer>[0]> = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'shrink-mcp-'))
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const before = 'export const alive=3\nfunction unused(){return 42}\n'
  const source = join(root, 'math.js')
  await writeFile(source, before)
  await writeFile(
    join(root, 'math.test.js'),
    "import {test} from 'node:test';import {alive} from './math.js';test('alive',()=>{if(alive!==3)throw Error()})",
  )
  const server = createServer({ ...extra, root, allowWrite: writes, argv, maxRuns: 3, timeoutMs: 30000 })
  const client = new Client({ name: 'test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([client.connect(a), server.connect(b)])
  cleanups.push(async () => {
    await client.close()
    await server.close()
  })
  async function call(name: string, params: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: params })
    const first = (result.content as { text: string }[])[0].text
    if (result.isError) throw new Error(first)
    return JSON.parse(first)
  }
  const inspect = (params: Record<string, unknown>) => call('shrink_inspect', params)
  const change = (params: Record<string, unknown>) => call('shrink_change', params)
  return { root, source, before, client, inspect, change }
}

it('explains a route and exposes only the configured capabilities to the client', async () => {
  const { root, inspect } = await setup(false, [], { full: true, entries: ['entry.js'] })
  await writeFile(join(root, 'entry.js'), 'import "./middle.js"')
  await writeFile(join(root, 'middle.js'), 'import "./util.js"')
  await writeFile(join(root, 'util.js'), 'export const flag=3')
  expect(await inspect({ action: 'status' })).toMatchObject({
    canWrite: false,
    canPack: false,
    canVerify: false,
    profile: { deep: true, graph: true, assets: true, deps: true, entries: ['entry.js'] },
  })
  await expect(inspect({ action: 'pack', allowPack: true })).rejects.toThrow(/--allow-pack/)
  await expect(inspect({ action: 'graph', path: '../private.ts' })).rejects.toThrow(/project-relative/i)
  expect(await inspect({ action: 'graph', path: 'util.js', limit: 1 })).toMatchObject({
    path: 'util.js',
    isReachable: true,
    entry: { path: 'entry.js' },
    chainLength: 2,
    chain: [{ from: 'entry.js', to: 'middle.js' }],
  })
  expect(await inspect({ action: 'graph', path: 'util.js', offset: 1, limit: 1 })).toMatchObject({
    chain: [{ from: 'middle.js', to: 'util.js' }],
  })
  expect(await inspect({ action: 'deps' })).toMatchObject({ enabled: true, total: 0 })
})

it('enforces the fixed analysis scope for graph and dependencies', async () => {
  const { inspect } = await setup(false, [], { only: ['asset'] })
  await expect(inspect({ action: 'graph' })).rejects.toThrow(/file or code/)
  await expect(inspect({ action: 'deps' })).rejects.toThrow(/disabled/)
})

it('binds build savings thresholds to the server command and never writes in read-only mode', async () => {
  const command =
    "const fs = require('node:fs'); fs.mkdirSync('dist'); fs.copyFileSync('math.js','dist/out.js');console.log('Tests: 1 passed')"
  const { inspect, change, source, before } = await setup(false, [process.execPath, '-e', command], {
    measure: 'dist',
    minSaved: 1,
    only: ['code'],
  })
  const { ids, fingerprint } = await inspect({ action: 'plan' })
  const response = await change({ action: 'verify', ids, fingerprint, measure: 'elsewhere' })
  expect(response.measurement.path).toBe('dist')
  expect(response.measurement.saved.bytes).toBeGreaterThan(0)
  expect(response.baseline.tests).toBe(1)
  expect(response).not.toHaveProperty('receipt')
  expect(await readFile(source, 'utf8')).toBe(before)
})

it('exposes only two tools, reads without writes and refuses a supplied command', async () => {
  const { client, root, inspect, change } = await setup(false)
  const tools = await client.listTools()
  expect(tools.tools.map((t) => t.name)).toEqual(['shrink_inspect', 'shrink_change'])
  for (const tool of tools.tools) {
    expect(tool.inputSchema.properties).not.toHaveProperty('argv')
    expect(tool.inputSchema.properties).not.toHaveProperty('root')
  }
  const listing = await inspect({ action: 'scan', filter: 'safe' })
  expect(listing.cached).toBe(false)
  expect(listing.findings).toHaveLength(1)
  expect(listing.findings[0]).not.toHaveProperty('edits')
  const ids = [listing.findings[0].id]
  const explanation = await inspect({ action: 'explain', ids })
  expect(explanation.diff).toContain('-function unused')
  expect(explanation.cached).toBe(true)
  expect(await inspect({ action: 'plan', ids })).toMatchObject({ cached: true, remaining: 0, ids })
  await expect(change({ action: 'verify', ids, argv: ['unexpected'] })).rejects.toThrow(
    /check configured|invalid/i,
  )
  await expect(change({ action: 'apply' })).rejects.toThrow(/disabled/)
  await expect(change({ action: 'undo' })).rejects.toThrow(/disabled/)
  expect((await readdir(root)).sort()).toEqual(['math.js', 'math.test.js'])
}, 60000)

it('keeps surface export reviews in the read tool and out of the verified selection', async () => {
  const { root, inspect } = await setup(false)
  await writeFile(join(root, 'values.ts'), 'export const seen = 1, hidden = 2')
  await writeFile(join(root, 'main.ts'), 'import {seen} from "./values.js"; console.log(seen)')
  const page = await inspect({ action: 'surface', filter: 'review', limit: 1 })
  expect(page.summary.eligible).toBe(0)
  expect(page.findings).toMatchObject([{ rule: 'ts.unused-export', name: 'hidden', risk: 'review' }])
  const ids = [page.findings[0].id]
  const details = await inspect({ action: 'surface', ids })
  expect(details).toMatchObject({ fingerprint: page.fingerprint, diff: null, finding: { name: 'hidden' } })
  expect(details.finding).not.toHaveProperty('edits')
  await expect(inspect({ action: 'plan', ids })).rejects.toThrow(/unknown|stale|missing/i)
  expect((await inspect({ action: 'surface', filter: 'safe' })).total).toBe(0)
}, 120000)

it('binds verification to the reviewed inputs and consumes a receipt once', async () => {
  const { root, source, before, inspect, change } = await setup(true, [process.execPath, '--test'])
  const { ids, fingerprint } = await inspect({ action: 'plan' })
  await expect(change({ action: 'verify', ids, fingerprint: '0'.repeat(64) })).rejects.toThrow(/changed/i)
  const first = await change({ action: 'verify', ids, fingerprint })
  expect(first.baseline.tests).toBe(1)
  expect(first.accepted).toEqual(ids)
  expect(await readFile(source, 'utf8')).toBe(before)
  await expect(change({ action: 'apply', receipt: 'wrong' })).rejects.toThrow(/receipt/)
  const consumer = join(root, 'consumer.js')
  await writeFile(consumer, "import './math.js'")
  await expect(change({ action: 'apply', receipt: first.receipt })).rejects.toThrow(/changed/i)
  expect(await readFile(source, 'utf8')).toBe(before)
  await rm(consumer)
  const { receipt } = await change({ action: 'verify', ids, fingerprint })
  await expect(change({ action: 'apply', receipt, ids: ['0'.repeat(12)] })).rejects.toThrow(
    /selection|receipt/i,
  )
  await expect(change({ action: 'apply', receipt, fingerprint: '0'.repeat(64) })).rejects.toThrow(
    /selection|receipt/i,
  )
  const { session } = await change({ action: 'apply', receipt })
  expect(await readFile(source, 'utf8')).not.toContain('unused')
  await expect(change({ action: 'apply', receipt })).rejects.toThrow(/receipt/)
  expect((await inspect({ action: 'status' })).sessions[0].id).toBe(session.id)
  await expect(change({ action: 'undo', session: 'wrong' })).rejects.toThrow(/latest/)
  await change({ action: 'undo', session: session.id })
  expect(await readFile(source, 'utf8')).toBe(before)
}, 120000)
