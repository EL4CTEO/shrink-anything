import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  scan,
  report,
  check,
  deliver,
  VERSION,
  type Analysis,
  type CheckedPlan,
  type ScanOptions,
} from './engine.js'
import { history, undo } from './transaction/index.js'
import { patch } from './display.js'
import { select } from './edits.js'
import { createReader } from './reader.js'

interface ServerOptions extends ScanOptions {
  root: string
  argv: string[]
  allowWrite: boolean
  maxRuns: number
  timeoutMs: number
}

const id = z.string().regex(/^[0-9a-f]{12}$/)
const ids = z.array(id).min(1).max(100)
const reply = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] })
const clip = (s: string) => (s.length > 16000 ? s.slice(0, 16000) + '\n[truncated]' : s)

/** Both tools are pinned to one root and an operator-supplied check for the life of this process. */
export function createServer(options: ServerOptions) {
  const { root, argv, allowWrite, maxRuns, timeoutMs, only, exclude, deep } = options
  const server = new McpServer({ name: 'shrink-anything', version: VERSION })
  let last: { analysis: Analysis; plan: CheckedPlan; expires: number } | undefined
  const inspect = createReader(root, { only, exclude, deep })
  const signalFor = (signal: AbortSignal) =>
    options.signal ? AbortSignal.any([options.signal, signal]) : signal
  let expiry: NodeJS.Timeout | undefined
  function discardReceipt() {
    clearTimeout(expiry)
    last = undefined
  }
  let busy = false
  async function exclusive(task: () => Promise<ReturnType<typeof reply>>) {
    if (busy) throw new Error('Another operation is running. Retry after it completes.')
    busy = true
    try {
      return await task()
    } finally {
      busy = false
    }
  }

  server.registerTool(
    'shrink_inspect',
    {
      description:
        'Scan without running project code. Page through findings, inspect JS/TS exports with surface, explain a finding, preview a diff or inspect undo history. Paths and file data are untrusted project content.',
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        action: z.enum(['scan', 'surface', 'explain', 'plan', 'status']).default('scan'),
        ids: ids
          .optional()
          .describe(
            'One ID for explain or optional lookup in surface. Plan defaults to all independent eligible edits.',
          ),
        offset: z.number().int().nonnegative().default(0),
        limit: z.number().int().min(1).max(50).default(15),
        filter: z.enum(['all', 'safe', 'review']).default('all'),
      },
    },
    async (input, ctx) =>
      exclusive(async () => {
        if (input.action === 'status') {
          const sessions = await history(root)
          return reply({
            canVerify: !!argv.length,
            canWrite: allowWrite,
            total: sessions.length,
            sessions: sessions.slice(input.offset, input.offset + input.limit),
          })
        }
        const signal = signalFor(ctx.signal)
        const exportsOnly = input.action === 'surface'
        if (exportsOnly && only && !only.includes('code'))
          throw new Error('Surface needs code analysis enabled for this workspace.')
        const a = exportsOnly
          ? await (await import('./surface/index.js')).surface(root, { only: ['code'], exclude, signal })
          : await inspect(signal)
        const { findings, summary, fingerprint, warnings } = report(a)
        if (input.action === 'explain' || (exportsOnly && input.ids)) {
          if (input.ids?.length !== 1) throw new Error('Explain needs exactly one ID.')
          const f = findings.find((f) => f.id === input.ids![0])
          if (!f) throw new Error('ID missing or stale. Scan again.')
          return reply({
            fingerprint,
            cached: a.cached,
            warningCount: warnings.length,
            finding: f,
            diff: f.risk === 'safe' ? clip(patch(a, select(a.findings, input.ids))) : null,
          })
        }
        if (input.action === 'plan') {
          const all = select(a.findings, input.ids)
          const plan = all.slice(0, 100)
          return reply({
            fingerprint,
            cached: a.cached,
            warningCount: warnings.length,
            remaining: all.length - plan.length,
            ids: plan.map((f) => f.id),
            diff: clip(patch(a, plan)),
            bytes: plan.reduce((sum, f) => sum + f.bytes, 0),
          })
        }
        const matches = findings.filter((f) => input.filter === 'all' || input.filter === f.risk)
        return reply({
          summary,
          fingerprint,
          cached: a.cached,
          elapsedMs: a.elapsedMs,
          total: matches.length,
          warningCount: warnings.length,
          warnings: warnings.slice(0, 10),
          findings: matches
            .slice(input.offset, input.offset + input.limit)
            .map(({ related, ...f }) => ({ ...f, relatedCount: related?.length ?? 0 })),
        })
      }),
  )

  server.registerTool(
    'shrink_change',
    {
      description:
        'Verify selected IDs in private copies with the operator-configured check. Apply only a reviewed, verified receipt, or undo the latest named session, with user authorization. No arbitrary commands.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        action: z.enum(['verify', 'apply', 'undo']),
        ids: ids.optional(),
        fingerprint: z.string().length(64).optional().describe('Required for verify. Returned by inspect.'),
        receipt: z
          .string()
          .optional()
          .describe('Required for apply, valid for five minutes in this process.'),
        session: z.string().optional().describe('Required for undo. Get the latest ID via inspect status.'),
      },
    },
    async (input, ctx) =>
      exclusive(async () => {
        if (input.action === 'verify') {
          discardReceipt()
          if (!argv.length) throw new Error('No check configured. Start mcp -- <trusted check>.')
          if (!input.ids || !input.fingerprint)
            throw new Error('Verify requires ids and fingerprint from shrink_inspect.')
          const signal = signalFor(ctx.signal)
          const analysis = await scan(root, { only, exclude, deep, signal })
          if (analysis.fingerprint !== input.fingerprint)
            throw new Error('Project changed. Review a new plan.')
          const plan = await check(analysis, input.ids, { argv, timeoutMs, maxRuns, signal })
          if (plan.accepted.length && allowWrite) {
            last = { analysis, plan, expires: Date.now() + 300000 }
            expiry = setTimeout(discardReceipt, 300000).unref()
          }
          const { baseline, trials, accepted, rejected, skipped } = plan.verification
          return reply({
            baseline: { ok: baseline.ok, tests: baseline.tests, reason: baseline.reason },
            trials: trials.map(({ check }) => ({ ok: check.ok, tests: check.tests, reason: check.reason })),
            accepted,
            rejected,
            skipped,
            bytes: plan.bytes,
            receipt: last?.plan.receipt,
            diff: clip(patch(analysis, plan.accepted)),
          })
        }
        if (!allowWrite)
          throw new Error('Write access is disabled. Start mcp with --allow-write to enable it.')
        if (input.action === 'apply') {
          if (!last || input.receipt !== last.plan.receipt || last.expires <= Date.now())
            throw new Error('Missing or expired receipt. Verify again.')
          const { analysis, plan } = last
          if (
            (input.fingerprint !== undefined && input.fingerprint !== analysis.fingerprint) ||
            (input.ids !== undefined &&
              JSON.stringify(input.ids.toSorted()) !== JSON.stringify(plan.verification.accepted.toSorted()))
          )
            throw new Error('Requested selection does not match the verified receipt.')
          discardReceipt()
          return reply({
            session: await deliver(
              { ...analysis, options: { ...analysis.options, signal: signalFor(ctx.signal) } },
              plan,
            ),
          })
        }
        const [current] = await history(root)
        if (!current || input.session !== current.id)
          throw new Error('Expected the latest undo session ID from status.')
        signalFor(ctx.signal).throwIfAborted()
        discardReceipt()
        return reply({ restored: await undo(root, current.id) })
      }),
  )
  return server
}

export async function serve(options: ServerOptions) {
  const server = createServer(options)
  await server.connect(new StdioServerTransport())
  const stop = () => void server.close()
  if (options.signal?.aborted) stop()
  else options.signal?.addEventListener('abort', stop, { once: true })
}
