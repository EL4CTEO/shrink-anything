import { clean, size } from './display.js'
import { VERSION, type Analysis } from './engine.js'
const escape = (s: string) => clean(s).replace(/[\\|\x60<>&*_~[\]()!#]/g, (c) => '&#' + c.charCodeAt(0) + ';')
export function markdown(a: Analysis) {
  const { summary: s, findings, project } = a
  return [
    '# Shrink Anything · ' + escape(s.name),
    '',
    s.files + ' files · ' + size(s.bytes) + ' indexed · ' + s.protected + ' protected',
    '',
    '**' +
      s.eligible +
      ' ready to test** · up to ' +
      size(s.estimatedBytes) +
      ' across independent edits · ' +
      s.review +
      ' for manual review',
    '',
    'These estimates are unverified. Run the project checks in a private copy before applying changes.',
    '',
    ...project.warnings.map((w) => '> ' + escape(w) + '\n'),
    '| ID | Disposition | Location | Reason | Size |',
    '| --- | --- | --- | --- | ---: |',
    ...findings.map(
      (f) =>
        '| ' +
        f.id +
        ' | ' +
        (f.risk === 'safe' ? 'Test' : 'Review') +
        ' | ' +
        escape(f.path) +
        ':' +
        f.line +
        ' | ' +
        escape(f.title) +
        ' | ' +
        size(f.bytes) +
        ' |',
    ),
    '',
    '## Evidence',
    '',
    ...findings.flatMap((f) => [
      '### ' + f.id + ' · ' + escape(f.rule),
      '',
      ...f.evidence.map((e) => '- ' + escape(e)),
      ...(f.related ?? []).map((r) => '- Related file · ' + escape(r.path) + ':' + r.line),
      '',
    ]),
  ].join('\n')
}
export function sarif(a: Analysis) {
  const rules = [...new Set(a.findings.map((f) => f.rule))].map((id) => ({ id }))
  const results = a.findings.map((f) => ({
    ruleId: f.rule,
    level: f.risk === 'safe' ? 'warning' : 'note',
    message: { text: f.title + '. ' + f.evidence.join(' ') },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: f.path.split('/').map(encodeURIComponent).join('/') },
          region: { startLine: f.line },
        },
      },
    ],
    partialFingerprints: { 'shrinkId/v1': f.id },
  }))
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{ tool: { driver: { name: 'Shrink Anything', version: VERSION, rules } }, results }],
  }
}

export { weigh, compareBuilds } from './weight.js'
