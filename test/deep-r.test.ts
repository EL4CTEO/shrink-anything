import { extname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { changesFor, digest, normalize, select } from '../src/edits.js'
import { analyzeLanguages, visitSyntax } from '../src/languages/index.js'
import type { Project } from '../src/model.js'

async function analyze(files: Record<string, string>, deep = true) {
  const project: Project = {
    root: '.',
    warnings: [],
    files: Object.entries(files).map(([path, text]) => ({
      path,
      text,
      bytes: Buffer.byteLength(text),
      hash: digest(text),
      ext: extname(path).toLowerCase(),
      protected: path.startsWith('tests/'),
    })),
  }
  const findings = normalize(project, await analyzeLanguages(project, deep))
  expect(project.warnings).toEqual([])
  return { project, findings, safe: select(findings) }
}

describe('R file-scope helpers', () => {
  const path = 'R/logic.R'
  const hidden = '.spare.value <- function(x, scale = 2L) {\r\n  x * scale\r\n}\r\n'
  it('removes just the unused private assignment, preserving Unicode and CRLF', async () => {
    const before = 'title <- "🍎"\r\n'
    const after = 'public <- function(x) x + 1\r\n'
    const { project, findings, safe } = await analyze({ [path]: before + hidden + after })
    expect(safe).toHaveLength(1)
    expect(safe[0]).toMatchObject({
      name: '.spare.value',
      rule: 'r.unreferenced-function',
      line: 2,
      bytes: Buffer.byteLength(hidden),
    })
    expect(findings.find((f) => f.name === 'public')?.risk).toBe('review')
    const output = changesFor(project, safe)[0].after!.toString()
    expect(output).toBe(before + after)
    expect(await visitSyntax(path, output, () => {})).toBe(true)
    expect((await analyze({ [path]: hidden }, false)).safe).toEqual([])
  })

  it('tracks dotted names across R helpers, strings, exports and protected consumers', async () => {
    for (const [file, text] of [
      ['R/client.r', 'run <- function(n) .spare.value(n)'],
      ['tests/client.R', 'answer <- .spare.value(3L)'],
      ['R/registry.rscript', 'key <- ".spare.value"'],
      ['NAMESPACE', 'export(.spare.value)'],
      ['README.md', 'Use .spare.value for this calculation'],
    ])
      expect((await analyze({ [path]: hidden, [file]: text })).safe).toEqual([])
  })

  it('keeps namespace patterns, generated lookup and method registration under review', async () => {
    for (const [file, text] of [
      ['NAMESPACE', 'exportPattern("^.*$")'],
      ['NAMESPACE', 'S3method(print, widget)'],
      ['tests/client.R', 'lookup <- get\nlookup(paste0(".", helper))'],
      ['R/client.r', 'call <- function(n) do.call(n, list())'],
      ['R/client.r', 'call <- function(n) match.fun(n)'],
      ['R/client.r', 'dispatch <- function(x, n) lapply(x, paste0(".", n))'],
      ['R/client.r', 'call <- function(n) eval(parse(text = n))'],
      ['R/client.r', 'dispatch <- function(x) UseMethod("dispatch")'],
    ])
      expect((await analyze({ [path]: hidden, [file]: text })).safe).toEqual([])
  })

  it('excludes hooks, closures, nested or conditional assignments and non-local targets', async () => {
    const text = [
      '.onLoad <- function(libname, pkgname) NULL',
      '.Last.lib <- function(libpath) NULL',
      '.First <- function() NULL',
      '.factory <- function(x) { function(y) y + x }',
      'outer <- function(x) { .inner <- function(y) y + x }',
      'if (TRUE) .conditional <- function() NULL',
      'env$.member <- function() NULL',
      '.shortcut <- \\(x) x',
      '.equals = function(x) x',
    ].join('\n')
    const { safe, findings } = await analyze({ [path]: text })
    expect(safe).toEqual([])
    expect(findings.map((f) => f.name).sort()).toEqual(['.equals', '.factory', '.shortcut', 'outer'])
    expect((await analyze({ [path]: '.external <<- function() NULL' })).findings).toEqual([])
  })

  it('protects R package entry points, roxygen metadata and attached comments', async () => {
    expect((await analyze({ 'R/zzz.R': hidden })).safe).toEqual([])
    for (const prefix of ["#' @export\n", '# retained\n', '#!/usr/bin/env Rscript\n']) {
      expect((await analyze({ [path]: prefix + hidden })).safe).toEqual([])
    }
  })
})
