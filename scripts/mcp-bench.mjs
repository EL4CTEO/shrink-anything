// Four real in-memory SDK requests against one read-only server.
// The target must have at least one independent candidate, e.g. pinned Redux Toolkit.
import { createHash } from 'node:crypto'
import { strict as assert } from 'node:assert'
import { realpath } from 'node:fs/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createServer } from '../dist/mcp.js'

if (!process.argv[2]) throw Error('Pass the path to the checkout to inspect.')
const root = await realpath(process.argv[2])
const server = createServer({ root, argv: [], allowWrite: false, timeoutMs: 120_000, maxRuns: 8 })
const client = new Client({ name: 'shrink-bench', version: '1' })
const [left, right] = InMemoryTransport.createLinkedPair()
const digest = createHash('sha256')
try {
  await Promise.all([client.connect(left), server.connect(right)])
  async function inspect(input) {
    const response = await client.callTool({ name: 'shrink_inspect', arguments: input }, undefined, {
      timeout: 240000,
    })
    assert(!response.isError, response.content[0].text)
    const { elapsedMs: _, cached: __, ...result } = JSON.parse(response.content[0].text)
    digest.update(JSON.stringify(result))
    return result
  }
  const eligible = await inspect({ action: 'scan', filter: 'safe' })
  assert(eligible.findings.length)
  const ids = eligible.findings.map((f) => f.id)
  const explained = await inspect({ action: 'explain', ids: ids.slice(0, 1) })
  const plan = await inspect({ action: 'plan', ids })
  const review = await inspect({ action: 'scan', filter: 'review', limit: 12 })
  assert.equal(eligible.fingerprint, explained.fingerprint)
  assert.equal(eligible.fingerprint, plan.fingerprint)
  assert.equal(eligible.fingerprint, review.fingerprint)
  assert.deepEqual(plan.ids, ids)
  assert(explained.diff)
  console.log(
    JSON.stringify({
      files: eligible.summary.files,
      planned: ids.length,
      review: review.total,
      bytes: plan.bytes,
      digest: digest.digest('hex'),
    }),
  )
} finally {
  await client.close()
  await server.close()
}
