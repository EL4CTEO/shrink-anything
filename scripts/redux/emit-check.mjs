// This independent oracle receives TypeScript source as data. It never imports
// target files, loads their tsconfig, resolves dependencies or runs a test suite.
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { API, ModuleKind, ScriptTarget } from 'typescript/async'

export const sha = (bytes) => hash('sha256', bytes, 'hex')
export const compiler = createRequire(import.meta.url)('typescript/package.json').version
assert.equal(compiler, '7.1.2')
export const compilerOptions = {
  target: ScriptTarget.ES2024,
  module: ModuleKind.ESNext,
  isolatedModules: true,
  noCheck: true,
  verbatimModuleSyntax: true,
  sourceMap: false,
  inlineSourceMap: false,
  inlineSources: false,
  removeComments: false,
}

export async function emit(root, files) {
  assert.equal(new Set(files).size, 7)
  const api = new API({ runExternalCode: false, useCaseSensitiveFileNames: true })
  const outputs = []
  try {
    for (const file of files) {
      assert.match(file, /^packages\/toolkit\/src\/query\/core\/(?:buildMiddleware\/)?\w+\.ts$/)
      const input = await readFile(join(root, file))
      const source = input.toString('utf8')
      assert(input.equals(Buffer.from(source)), 'Invalid UTF-8 input: ' + file)
      const result = await api.transpileModule(source, {
        fileName: file,
        compilerOptions,
        reportDiagnostics: true,
      })
      assert.deepEqual(result.diagnostics ?? [], [], file + ': TypeScript diagnostics')
      assert(!result.sourceMapText && !result.outputText.includes('//# sourceMappingURL='))
      const bytes = Buffer.from(result.outputText, 'utf8')
      assert(bytes.length > 0, file + ': empty JS')
      outputs.push({
        file,
        inputBytes: input.length,
        inputSha256: sha(input),
        jsBytes: bytes.length,
        jsSha256: sha(bytes),
        base64: bytes.toString('base64'),
      })
    }
    return outputs
  } finally {
    await api.close()
  }
}

export async function verifyEmission(root, reference) {
  const expected = JSON.parse(await readFile(reference, 'utf8'))
  assert.equal(expected.compiler, compiler)
  assert.deepEqual(expected.compilerOptions, compilerOptions)
  const outputs = await emit(
    root,
    expected.entries.map((row) => row.file),
  )
  const entries = outputs.map(({ base64, ...row }, index) => {
    const oracle = expected.entries[index]
    assert.equal(oracle.file, row.file)
    const same = Buffer.from(base64, 'base64').equals(Buffer.from(oracle.base64, 'base64'))
    assert(
      same && row.jsSha256 === oracle.jsSha256 && row.jsBytes === oracle.jsBytes,
      'JavaScript differs in ' + row.file,
    )
    return row
  })
  return { compiler, filesCompared: entries.length, byteIdentical: true, entries }
}

if (import.meta.main) {
  const result = await verifyEmission(process.cwd(), process.argv[2])
  console.log(JSON.stringify(result))
}
