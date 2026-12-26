import { extname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { digest } from '../src/edits.js'
import { analyzeLanguages } from '../src/languages/index.js'
import type { Project } from '../src/model.js'

async function review(path: string, text: string, deep = true, protectedFile = false) {
  const project: Project = {
    root: '.',
    warnings: [],
    files: [
      {
        path,
        text,
        bytes: Buffer.byteLength(text),
        hash: digest(text),
        ext: extname(path),
        protected: protectedFile,
      },
    ],
  }
  const findings = (await analyzeLanguages(project, deep)).filter((f) => f.rule.endsWith('.unused-import'))
  expect(project.warnings).toEqual([])
  for (const f of findings) {
    expect(f).toMatchObject({ kind: 'code', risk: 'review', path, bytes: 0 })
    expect(f.edits).toBeUndefined()
    expect(f.evidence.length).toBeGreaterThanOrEqual(2)
  }
  return findings.map(({ name, line, rule }) => [name, line, rule])
}

describe('deep import review', () => {
  it('resolves Python aliases, dotted names, multiline bindings and forward references', async () => {
    const text = [
      'from __future__ import annotations',
      'import os.path, json as codec, sys',
      'from .types import (',
      '    Ready as Public,',
      '    Missing as Spare,',
      '    Model,',
      ')',
      '__all__ = ["Public"]',
      'def render(value: "Model"): return codec.dumps(os.path.exists(value))',
      '# sys and Spare are mentioned only in a comment',
    ].join('\r\n')
    expect(await review('logic.py', text)).toEqual([
      ['sys', 2, 'python.unused-import'],
      ['Spare', 5, 'python.unused-import'],
    ])
    expect(await review('logic.py', text, false)).toEqual([])
    expect(await review('logic.py', text, true, true)).toEqual([])
    expect(await review('pkg/__init__.py', text)).toEqual([])
  })

  it('respects exported, intentional, conditional, duplicate and shadowed Python bindings', async () => {
    const text = [
      'from pkg import *',
      'from pkg import Keep as Keep',
      'import plugin  # noqa: F401',
      'import another  # side effects',
      'import first as a, second as a',
      'import elsewhere as handler',
      'if debug: import debug_tools',
      'def f(handler): return 1',
    ].join('\n')
    expect(await review('logic.py', text)).toEqual([])
    for (const dynamic of [
      '__all__ = build_names()',
      '__all__ = ["visible"]\n__all__.append(name)',
      'g = globals()',
    ]) {
      expect(await review('logic.py', 'import spare\n' + dynamic)).toEqual([])
    }
  })

  it('tracks Go aliases, selectors and qualified types across grouped and raw paths', async () => {
    const text =
      [
        'package sample',
        'import "net/http"',
        'import (',
        '  "fmt"',
        '  spare "example.org/missing"',
        '  f "os"',
        '  `bytes`',
        '  _ "embed"',
        '  . "math"',
        ')',
        'type Handler struct { Client http.Client }',
        'func Show() { fmt.Println(f.Args) }',
      ].join('\n') + '\n'
    expect(await review('logic.go', text)).toEqual([
      ['spare', 5, 'go.unused-import'],
      ['bytes', 7, 'go.unused-import'],
    ])
  })

  it('avoids cgo, nontrivial Go package names, duplicate and shadowed aliases', async () => {
    const text =
      'package app\nimport "C"\nimport ("example.org/sdk/v2"; "internal/v3"; a "foo"; a "bar"; log "log")\nfunc Print(log string) {}\n'
    expect(await review('logic.go', text)).toEqual([])
  })

  it('tracks nested Rust paths, aliases, self, glob imports and chained use declarations', async () => {
    const text = [
      'use std::{',
      '    collections::{HashMap, HashSet as Spare},',
      '    path::{self, PathBuf},',
      '};',
      'use path::Path;',
      'use crate::tools::*;',
      'use foo::bar as task;',
      'fn run(_: HashMap<u8,u8>, _: &Path) { task(); }',
    ].join('\n')
    expect(await review('logic.rs', text)).toEqual([
      ['Spare', 2, 'rust.unused-import'],
      ['PathBuf', 3, 'rust.unused-import'],
    ])
  })

  it('keeps Rust exports, gated imports, anonymous traits, method dispatch and macro captures', async () => {
    const text = [
      'pub(crate) use parent::Outer;',
      '#[cfg(test)]',
      'use crate::test::Tool;',
      '#[allow(unused_imports)] use std::fs::File;',
      'use std::io::{Read, Write as _};',
      'use crate::data::limit;',
      'use crate::data::shadow;',
      'fn run(shadow: u32) { use foo::Inner; stream.read_to_string(&mut buf); println!("{limit}"); }',
    ].join('\n')
    expect(await review('logic.rs', text)).toEqual([])
  })

  it('distinguishes concrete Rust collections from traits used through associated functions', async () => {
    const text = [
      'use std::{str::FromStr, collections::{HashMap, HashSet}};',
      'use crate::convert::ParseExt as Extension;',
      'fn run() { let n = usize::from_str("5"); Thing::parse(); let _ = HashMap::new(); }',
    ].join('\n')
    expect(await review('logic.rs', text)).toEqual([['HashSet', 1, 'rust.unused-import']])
  })
})
