import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('starts the compiled server on stdio and completes an authorized receipt round trip', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shrink stdio '))
  const cli = join(import.meta.dirname, '..', 'dist', 'cli.js')
  const client = new Client({ name: 'shrink-e2e', version: '1' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp', '-C', root, '--only', 'asset', '--allow-write', '--', process.execPath, '--test'],
    stderr: 'pipe',
  })
  const errors: Error[] = []
  client.onerror = (e) => errors.push(e)
  const asset = join(root, 'extra.svg')
  const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><title>old</title></svg>\n')
  try {
    await writeFile(asset, bytes)
    await writeFile(join(root, 'home.html'), '<main>Hi</main>')
    await writeFile(
      join(root, 'home.test.mjs'),
      "import {test} from 'node:test';import {readFileSync} from 'node:fs';test('home',()=>{if(!readFileSync('home.html','utf8').includes('Hi')) throw Error()})",
    )
    await client.connect(transport)
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['shrink_inspect', 'shrink_change'])
    async function call(name: string, params: Record<string, unknown>) {
      const response = await client.callTool({ name, arguments: params }, undefined, { timeout: 120_000 })
      const content = response.content as { text: string }[]
      expect(response.isError, content[0]?.text).toBeFalsy()
      return JSON.parse(content[0].text)
    }
    const plan = await call('shrink_inspect', { action: 'plan' })
    expect(plan.ids).toHaveLength(1)
    expect(plan.diff).toContain('extra.svg')
    const result = await call('shrink_change', {
      action: 'verify',
      ids: plan.ids,
      fingerprint: plan.fingerprint,
    })
    expect(result.accepted).toEqual(plan.ids)
    expect(result.baseline.tests).toBe(1)
    expect(result.trials).toHaveLength(1)
    expect(typeof result.receipt).toBe('string')
    expect(await readdir(root)).not.toContain('.shrink')
    const applied = await call('shrink_change', { action: 'apply', receipt: result.receipt })
    expect(applied.session.paths).toEqual(['extra.svg'])
    expect(await readdir(root)).not.toContain('extra.svg')
    await call('shrink_change', { action: 'undo', session: applied.session.id })
    expect(await readFile(asset)).toEqual(bytes)
    expect(errors).toEqual([])
  } finally {
    await client.close()
    await rm(root, { force: true, recursive: true, maxRetries: 4 })
  }
}, 180_000)
