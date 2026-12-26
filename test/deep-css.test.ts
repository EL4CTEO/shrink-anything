import { extname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { changesFor, digest, normalize, select } from '../src/edits.js'
import { cssDynamic } from '../src/languages/deep/css.js'
import { analyzeLanguages, visitSyntax } from '../src/languages/index.js'
import type { Project } from '../src/model.js'

async function review(sources: Record<string, string>, deep = true) {
  const project: Project = {
    root: '.',
    warnings: [],
    files: Object.entries(sources).map(([path, text]) => ({
      path,
      text,
      bytes: Buffer.byteLength(text),
      hash: digest(text),
      ext: extname(path),
      protected: path.startsWith('tests/'),
    })),
  }
  const findings = normalize(project, await analyzeLanguages(project, deep))
  const edits = select(findings)
  const rewritten: Record<string, string> = {}
  for (const change of changesFor(project, edits)) {
    const text = change.after!.toString()
    expect(await visitSyntax(change.path, text, () => {})).toBe(true)
    rewritten[change.path] = text
  }
  return { findings, edits, rewritten, warnings: project.warnings }
}

const css = ':root {\n  --_old-token: #abcdef;\n}\n'

describe('opt-in CSS private custom properties', () => {
  it('reparses only complete private literal lines and preserves public tokens, consumers, comments and CRLF', async () => {
    const start = '/* 🪐 */\r\n:root {\r\n  --theme: #333;\r\n'
    const end = '  --_used: #777;\r\n}\r\n.card { color: var(--_used); }\r\n'
    const source = start + '  --_old-token: #af32;\r\n  --_scale_2: 1.25rem;\r\n  --_muted: grey;\r\n' + end
    const files = { 'theme.css': source }
    expect((await review(files, false)).findings).toEqual([])
    const { edits, warnings, rewritten } = await review(files)
    expect(warnings).toEqual([])
    expect(edits.map((f) => f.name).sort()).toEqual(['--_muted', '--_old-token', '--_scale_2'])
    expect(edits.every((f) => f.rule === 'css.unreferenced-constant')).toBe(true)
    expect(rewritten['theme.css']).toBe(start + end)
  })

  it('retains references in protected CSS, markup, scripts, documentation, templates and fallbacks', async () => {
    for (const [file, text] of [
      ['tests/theme.css', 'p { color: var(--new, var(--_old-token)); }'],
      ['page.html', '<p style="color: var(--_old-token)">ok</p>'],
      ['app.js', 'const token = "--_old-token"'],
      ['widget.svelte', '<style>p { color: var(--_old-token); }</style>'],
      ['README.md', 'Use --_old-token for custom colors.'],
      ['config.json', '{"name":"--_old-token"}'],
    ]) {
      const { warnings, edits } = await review({ 'theme.css': css, [file]: text })
      expect(warnings, file).toEqual([])
      expect(edits, file).toEqual([])
    }
    const similar = await review({ 'theme.css': css, 'app.js': 'const label = "--_old-token-long"' })
    expect(similar.rewritten['theme.css']).toBe(':root {\n}\n')
  })

  it('keeps duplicates, nested rules, ordinary tokens, computed values and directives for review', async () => {
    const keep = [
      css.replace(':root', ':host'),
      css.replace(':root', 'html'),
      css.replace(':root', ':root, .card'),
      css.replace(':root', ':root.dark'),
      '@media screen {\n' + css + '}\n',
      css + css,
      css.replace('--_old-token', '--public'),
      css.replace('  --_', '  /* keep */\n  --_'),
      css.replace(';', '; /* keep */'),
      css.replace(';', '; color: red;'),
      css.replace(';', ''),
      css.replace(': #', ':\n  #'),
      ...[
        'url(img.png)',
        'var(--other)',
        'rgb(20,30,40)',
        'calc(1px + 3px)',
        '10px 20px',
        '"text"',
        'inherit',
        'unset',
        'initial',
        'revert-layer',
        'red !important',
      ].map((value) => css.replace('#abcdef', value)),
    ]
    for (const text of keep) expect((await review({ 'theme.css': text })).edits, text).toEqual([])
    for (const path of ['public/theme.css', 'theme.module.css', 'bundle.min.css', 'tests/theme.css'])
      expect((await review({ [path]: css })).edits, path).toEqual([])
  })

  it('treats CSSOM, generated names and escaped spellings as project-wide blockers', async () => {
    for (const text of [
      'getComputedStyle(root)[key]',
      'document.styleSheets[0].cssRules',
      'element.style.getPropertyValue(name)',
      'document.body.style[name]',
      'style.setProperty(name, value)',
      'CSS.registerProperty(options)',
      'const token = "--_" + key',
      'var(--\\5f old-token)',
      'var(\\2d\\2d_old-token)',
      '@property --token {}',
    ]) {
      expect(cssDynamic('css', text), text).toBe(true)
      const result = await review({ 'theme.css': css, 'tests/widget.js': text })
      expect(result.edits, text).toEqual([])
    }
    const result = await review({ 'theme.css': css, 'base.css': '@import "other.css";' })
    expect(result.edits).toEqual([])
  })
})
