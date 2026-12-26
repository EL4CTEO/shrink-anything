import { hash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { reductionPercent } from '../bundle/display.js'
import type { BundleReport } from '../bundle/index.js'
import { clean, size } from '../display.js'
import { VERSION } from '../engine.js'
import { escape, wordmark } from '../html.js'
import type { BuildMeasurement, BuildSample, CheckResult, Verification } from '../model.js'
import { artwork, sheet, controls } from './bundle-design.js'

const number = (n: number) => (Number.isSafeInteger(n) ? n.toLocaleString('en-US') : '—')
const count = (n: number, noun: string) => number(n) + ' ' + noun + (n === 1 ? '' : 's')
const exact = (n: number) => number(n) + ' B'
const integrity = (text: string) => "'sha256-" + hash('sha256', text, 'base64') + "'"
const fingerprint = (id?: string) => (id && /^[a-f0-9]{64}$/.test(id) ? id : undefined)

// Project labels may be repository names such as org/repo. Keep those, but
// never publish host paths, command arguments, output logs or patch contents.
function display(text: string) {
  const value = clean(text).trim()
  if (/(?:[a-z]:[\\/]|file:|\\\\|(?:^|[\s("'=:\[{])(?:~|\.\.)?[\\/])/i.test(value))
    return 'Private path omitted'
  return escape(value)
}

function accepted(run?: Verification) {
  return run?.trials.find((t) => t.check.ok && same(t.ids, run.accepted))?.check
}

function passed(check: CheckResult, minimum?: number) {
  if (!check.ok || check.code !== 0) return false
  if (check.tests === undefined) return minimum === undefined
  return Number.isSafeInteger(check.tests) && check.tests >= (minimum ?? 1)
}

function validSample(sample: BuildSample) {
  return (
    !!fingerprint(sample.fingerprint) &&
    (sample.kind === 'directory' || (sample.kind === 'file' && sample.files === 1)) &&
    [sample.files, sample.bytes, sample.gzipBytes].every((n) => Number.isSafeInteger(n) && n > 0)
  )
}

// Only the final confirmed selection can earn credit. Other trials may have
// smaller output even when checks failed or the repeat produced different files.
function confirmed(result: BundleReport) {
  const { status, measurement: m, verification: a, confirmation: b } = result
  if (
    status !== 'verified' ||
    !m?.after ||
    !m.saved ||
    !b ||
    !a.accepted.length ||
    !a.accepted.every((id) => result.candidates.some((group) => group.id === id)) ||
    !same(a.accepted, b.accepted) ||
    !same(m, a.measurement) ||
    !same(m, b.measurement)
  )
    return false
  const first = accepted(a),
    second = accepted(b)
  if (
    !passed(a.baseline) ||
    !passed(b.baseline) ||
    !first ||
    !second ||
    !passed(first, a.baseline.tests) ||
    !passed(second, b.baseline.tests) ||
    a.baseline.tests !== b.baseline.tests ||
    first.tests !== second.tests
  )
    return false
  return (
    validSample(m.before) &&
    validSample(m.after) &&
    m.before.fingerprint !== m.after.fingerprint &&
    m.before.kind === m.after.kind &&
    m.before.files - m.after.files === m.saved.files &&
    same(m.before, a.baseline.build) &&
    same(m.before, b.baseline.build) &&
    same(m.after, first.build) &&
    same(m.after, second.build) &&
    m.before.bytes - m.after.bytes === m.saved.bytes &&
    m.before.gzipBytes - m.after.gzipBytes === m.saved.gzipBytes &&
    Number.isSafeInteger(m.minSaved) &&
    m.minSaved > 0 &&
    m.saved.bytes >= m.minSaved &&
    (m.minGzipSaved === undefined || (Number.isSafeInteger(m.minGzipSaved) && m.minGzipSaved >= 0)) &&
    m.saved.gzipBytes >= (m.minGzipSaved ?? 0)
  )
}

const states = {
  verified: ['Verified twice', 'Two independent runs reproduced the same builds.'],
  rejected: ['Selection rejected', 'No selection passed both the project checks and the size requirements.'],
  unstable: ['Results differ', 'The independent builds or checks disagree. Review the run details.'],
  unchanged: ['No change', 'No supported import rewrite was found in this project.'],
  failed: ['Baseline failed', 'Fix the baseline check or build output before comparing imports.'],
} as const

function mismatch(result: BundleReport) {
  const { verification: a, confirmation: b } = result
  if (b) {
    if (!b.baseline.ok) return 'The repeated baseline failed.'
    if (!same(a.accepted, b.accepted)) return 'The second run did not confirm the same selection.'
    const first = accepted(a),
      second = accepted(b)
    if (a.baseline.tests !== b.baseline.tests || first?.tests !== second?.tests)
      return 'The passing test counts changed between runs.'
    if (a.baseline.tests !== undefined && (first?.tests ?? 0) < a.baseline.tests)
      return 'The selection did not preserve the passing test count.'
    if (!same(a.baseline.build, b.baseline.build)) return 'The baseline output changed between builds.'
    if (!same(first?.build, second?.build))
      return 'The selected imports produced different output on the second build.'
  }
  return result.status === 'verified'
    ? 'The report contains incomplete or inconsistent evidence.'
    : states.unstable[1]
}

function metric(title: string, key: 'bytes' | 'gzipBytes', m: BuildMeasurement) {
  const before = m.before[key]
  const after = m.after![key]
  const saved = m.saved![key]
  const label = escape(reductionPercent(saved, before))
  const bar = (name: string, width: number, bytes: number) => `<div class="bar">
    <span>${name}</span>
    <svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
      <rect width="100" height="8" fill="var(--track)"/>
      <rect width="${width}" height="8" fill="currentColor"/>
    </svg>
    <b>${exact(bytes)}</b></div>`
  return `<article class="metric">
    <h2>${title}</h2>
    <div class="gain">${saved ? `<strong>↓ ${label}</strong><span>${size(saved)} saved</span>` : '<strong>Unchanged</strong>'}</div>
    ${bar('Before', 100, before)}${bar('After', (100 * after) / before, after)}
  </article>`
}

function overview(status: keyof typeof states, result: BundleReport) {
  const { verification, measurement, changedFiles, sourceDeltaBytes: delta } = result
  if (status === 'verified' && measurement) {
    const source =
      delta === undefined
        ? ''
        : `<span>Source size <b>${delta > 0 ? '+' : delta < 0 ? '−' : ''}${exact(Math.abs(delta))}</b></span>`
    return `<section class="frame comparison" aria-label="Verified savings">
      ${metric('Raw output', 'bytes', measurement)}
      ${metric('Gzip', 'gzipBytes', measurement)}
      <div class="summary">
        <span><b>${count(changedFiles ?? 0, 'source file')}</b> in selection</span>
        ${source}
        <span>Output files <b>${number(measurement.before.files)} → ${number(measurement.after!.files)}</b></span>
      </div>
    </section>`
  }
  const sample = verification.baseline.build
  return `<section class="frame notice">
    <h2>No confirmed savings</h2>
    <p>${status === 'unstable' ? mismatch(result) : states[status][1]}</p>
    ${sample && verification.baseline.ok ? `<p>Baseline · <b>${exact(sample.bytes)}</b> raw · <b>${exact(sample.gzipBytes)}</b> gzip</p>` : ''}
  </section>`
}

// Reasons can contain OS paths or a child process message. Translate only
// recognized categories. Leave the raw diagnostic in the local CLI result.
function problem(check: CheckResult) {
  const reason = check.reason ?? ''
  if (/^Build saved -?\d+ raw/.test(reason)) return 'Raw size requirement missed'
  if (/^Build saved -?\d+ gzip/.test(reason)) return 'Gzip requirement missed'
  if (/^Cannot measure build/.test(reason)) return 'Output could not be measured'
  if (/^Check timed out/.test(reason)) return 'Check timed out'
  if (/^Check changed project input/.test(reason)) return 'Project inputs changed'
  if (/^Passing test count fell/.test(reason)) return 'Fewer tests passed'
  if (/^Check stopped reporting/.test(reason)) return 'Test count missing'
  return check.code ? 'Check exited with code ' + number(check.code) : 'Check failed'
}

function checks(run: Verification, title: string, result: BundleReport) {
  const selected = accepted(run)
  const rows = [
    { check: run.baseline, name: 'Baseline', groups: [] },
    ...run.trials.map(({ check, ids }, i) => ({
      check,
      groups: result.candidates.filter((c) => ids.includes(c.id)).map((c) => display(c.name)),
      name: check === selected ? 'Selection' : 'Trial ' + (i + 1),
    })),
  ]
  return `<section class="run"><h3>${title}</h3>
    ${rows
      .map(({ name, check, groups }) => {
        const id = fingerprint(check.build?.fingerprint)
        const ok = passed(check, check === run.baseline ? undefined : run.baseline.tests)
        const tests =
          check.tests === undefined ? '<span aria-label="No test count">—</span>' : count(check.tests, 'test')
        const detail = check.build
          ? `<p>${exact(check.build.bytes)} raw · ${exact(check.build.gzipBytes)} gzip · ${count(check.build.files, 'file')}</p>`
          : ''
        return `<details class="check"${ok ? '' : ' open'}>
        <summary><span class="${ok ? 'passed' : 'failed'}"><b aria-label="${ok ? 'Passed' : 'Failed'}">${ok ? '✓' : '×'}</b> ${name}</span>
        <span>${tests}</span><code>${id?.slice(0, 9) ?? '—'}</code></summary>
        <div><p>${ok ? 'Passed' : problem(check)} · ${number(check.durationMs)} ms</p>
        ${groups.length ? '<p>Imports · ' + groups.join(', ') + '</p>' : ''}${detail}
        ${id ? `<p>Output SHA-256</p><code>${id}</code>` : ''}</div>
      </details>`
      })
      .join('')}
  </section>`
}

function audit(result: BundleReport, verified: boolean) {
  const { verification, confirmation } = result
  const m = verification.measurement
  const plan = fingerprint(result.fingerprint)
  return `<section class="frame audit" aria-label="Build checks">
    <h2>Build checks</h2>
    ${verified ? '<p class="match">✓ Output fingerprints match across runs</p>' : ''}
    <div class="legend"><span>Check</span><span>Tests</span><span>Fingerprint</span></div>
    ${checks(verification, 'First run', result)}
    ${confirmation ? checks(confirmation, 'Independent repeat', result) : ''}
    ${verification.baseline.ok && verification.baseline.tests === undefined ? '<p class="caution">No test count was recognized. Check runtime behavior separately.</p>' : ''}
    <details class="plan"><summary>Measurement details</summary>
      ${m ? `<p>Minimum reduction · ${exact(m.minSaved)} raw${m.minGzipSaved === undefined ? '' : ' · ' + exact(m.minGzipSaved) + ' gzip'}</p>` : ''}
      ${verified && m?.saved ? `<p>Verified reduction · ${exact(m.saved.bytes)} raw · ${exact(m.saved.gzipBytes)} gzip</p>` : ''}
      <p>Gzip totals compress each output file separately.</p>
      ${plan ? `<p>Plan fingerprint</p><code>${plan}</code>` : ''}
    </details>
  </section>`
}

function imports(result: BundleReport, verified: boolean) {
  const { verification, candidates, skipped } = result
  const groups = candidates.map(({ name, id, files }) => {
    const yes = verified && verification.accepted.includes(id)
    const state = yes
      ? 'Verified'
      : verification.rejected.includes(id)
        ? 'Rejected'
        : verification.skipped.includes(id)
          ? 'Skipped'
          : 'Unconfirmed'
    const list = files
      .map(
        (f) => `<li>
        <div class="location"><code>${display(f.path)}<span>:${number(f.line)}</span></code><small>${display(f.module)}@${display(f.version)}</small></div>
        <div class="tokens">${f.members.map((member) => '<code>' + display(member) + '</code>').join('')}</div>
      </li>`,
      )
      .join('')
    return `<section class="group"><div class="group-head"><h3>${display(name)}</h3><span>${count(files.length, 'file')}</span>
      <b class="${yes ? 'good' : ''}">${state}</b></div><ul>${list}</ul></section>`
  })
  if (skipped.length)
    groups.push(`<section class="group">
    <div class="group-head"><h3>Skipped imports</h3><span>${number(skipped.length)}</span></div>
    <ul>${skipped.map((item) => `<li><code>${display(item.path)}</code><p>${display(item.reason)}</p></li>`).join('')}</ul></section>`)
  return `<section class="frame changes" aria-label="Imports">
    <div class="group-tools"><h2>Import groups</h2>
      ${groups.length ? '<label hidden><input type="search" id="query" placeholder="Find a file or member" aria-label="Search imports" spellcheck="false" autocomplete="off"><kbd>/</kbd></label>' : ''}
    </div>
    ${groups.length ? groups.join('') : '<p class="empty">No import groups to inspect.</p>'}
    <p hidden id="empty" class="empty" role="status">No matching imports. <button type="button" id="clear">Clear search</button></p>
  </section>`
}

/** One self-contained, read-only snapshot. No raw report is serialized. */
export function bundlePage(project: string, result: BundleReport): string {
  const policy = `default-src 'none'; script-src ${integrity(controls)}; style-src ${integrity(sheet)}; base-uri 'none'; form-action 'none'; object-src 'none'`
  const verified = confirmed(result)
  const status = result.status === 'verified' && !verified ? 'unstable' : result.status
  const output = result.verification.measurement?.path
  const title = display(project)
  const source = verified && result.session ? 'Changes applied' : 'Original files unchanged'
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Bundle comparison · Shrink Anything</title>
<style>${sheet}</style>
</head><body><main>
<header><div class="brand">${wordmark}<span>v${VERSION}</span></div>
  <div class="utilities"><span>Offline report</span><button hidden id="theme" type="button" title="Toggle color theme" aria-label="Toggle color theme"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2" fill="none"/><path fill="currentColor" d="M12 3a9 9 0 0 0 0 18Z"/></svg></button></div>
</header>
<section class="hero"><div>
  <p class="kicker">Bundle comparison</p><h1>${title}</h1>
  <div class="meta"><b class="badge ${status}">${verified ? '✓ ' : ''}${states[status][0]}</b>
  ${output ? `<code>${display(output)}</code>` : ''}<span>${source}</span></div>
</div>${artwork}</section>
${overview(status, result)}
${result.warnings.length ? `<details class="warnings" open><summary>${count(result.warnings.length, 'warning')}</summary><ul>${result.warnings.map((w) => '<li>' + display(w) + '</li>').join('')}</ul></details>` : ''}
<div class="evidence">${imports(result, verified)}${audit(result, verified)}</div>
<footer><span>${verified ? 'Savings apply to the measured output only.' : 'Unconfirmed trials receive no savings credit.'}</span><span>Shrink Anything · v${VERSION}</span></footer>
</main><script>${controls}</script></body></html>\n`
}
