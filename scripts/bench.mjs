// A stable result on stdout lets the profiler compare complete scans, including evidence.
import { createHash } from 'node:crypto'
import { scan, report } from '../dist/index.js'
const input = process.argv[2] ?? 'src'
const result = report(await scan(input))
const digest = createHash('sha256')
  .update(JSON.stringify([result.summary, result.findings, result.warnings]))
  .digest('hex')
console.log(JSON.stringify({ files: result.summary.files, findings: result.findings.length, digest }))
