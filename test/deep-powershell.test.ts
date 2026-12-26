import { extname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { changesFor, digest, normalize, select } from '../src/edits.js'
import { analyzeLanguages, visitSyntax } from '../src/languages/index.js'
import type { Project } from '../src/model.js'

function project(sources: Record<string, string>): Project {
  return {
    root: '.',
    warnings: [],
    files: Object.entries(sources).map(([path, text]) => ({
      path,
      text,
      ext: extname(path),
      hash: digest(text),
      bytes: Buffer.byteLength(text),
      protected: path.startsWith('tests/'),
    })),
  }
}

const privateFn = 'function private:Test-Old { param($value)\n return $value + 1 }\n'
const entry = 'Write-Output "ready"\n'
const chain = 'function _Last-Step { return 1 }\nfunction _First-Step { _LAST-step }\n'

async function scan(text: string, others: Record<string, string> = {}, path = 'tool.ps1') {
  const snapshot = project({ [path]: text, ...others })
  const findings = await analyzeLanguages(snapshot, true)
  expect(snapshot.warnings).toEqual([])
  const selected = select(normalize(snapshot, findings))
  const changes = changesFor(snapshot, selected)
  for (const change of changes)
    expect(await visitSyntax(change.path, change.after!.toString(), () => {})).toBe(true)
  return { findings, selected, after: changes[0]?.after?.toString() }
}

describe('PowerShell script helpers in deep mode', () => {
  it('requires opt-in and reparses edited scripts without executing PowerShell', async () => {
    const snapshot = project({ 'tool.ps1': privateFn + entry })
    expect(select(normalize(snapshot, await analyzeLanguages(snapshot)))).toEqual([])
    const result = await scan(privateFn + entry)
    expect(result.selected).toHaveLength(1)
    expect(result.selected[0]).toMatchObject({ name: 'Test-Old', rule: 'powershell.unreferenced-function' })
    expect(result.after).toBe(entry)
  })

  it('retains the rest of the script byte for byte around private helpers', async () => {
    const prefix = 'Write-Host "🍎"\r\n'
    const active = 'function Public-API { "live" }\r\nPublic-API\r\n'
    const result = await scan(prefix + 'Function _old($n) { return $n + 2 }\r\n' + active)
    expect(result.after).toBe(prefix + active)
  })

  it('groups differently cased and hyphenated calls and respects public and protected callers', async () => {
    const result = await scan(chain + entry)
    expect(result.selected).toHaveLength(1)
    expect(result.selected[0].rule).toBe('powershell.unreachable-group')
    expect(result.selected[0].edits).toHaveLength(2)
    expect(result.after).toBe(entry)
    expect((await scan(chain + '_FIRST-STEP\n')).selected).toEqual([])
    expect((await scan(chain + entry, { 'tests/client.ps1': '_FiRst-STEP' })).selected).toEqual([])
    expect((await scan(chain + entry, { 'notes.md': '_fIrst-sTEP' })).selected).toEqual([])
  })

  it.each([
    'function Public-Thing { 1 }\n',
    'function script:_old { 1 }\n',
    'function global:_old { 1 }\n',
    'filter _old { $_ }\n',
    'function prompt { "> " }\n',
    'function _old { [CmdletBinding()]\nparam($value)\n$value }\n',
    'function _old { param([Parameter()][string]$x)\n$x }\n',
    'function _old { begin { 1 } process { $_ } }\n',
    'function _old($x = 1) { $x }\n',
    'function _old { $hook = { 1 } }\n',
    'if ($true) {\nfunction _old { 1 }\n}\n',
    '# .SYNOPSIS attached\nfunction _old { 1 }\n',
    '<#\n.SYNOPSIS\nDocumented helper\n#>\n\nfunction _old { 1 }\n',
  ])('does not edit advanced, public, nested or hooked definitions %s', async (definition) => {
    expect((await scan(definition + entry)).selected).toEqual([])
  })

  it.each([
    '& $cmd',
    '. ./other.ps1',
    'Export-ModuleMember -Function *',
    'Set-Alias -Name x -Value y',
    'Get-Command *',
    'Get-ChildItem function:',
    '$cb = { 1 }',
    'Invoke-Expression $line',
    'echo "alias"',
    'Test-\x60Old',
    '$ExecutionContext.InvokeCommand.GetCommand($n,1)',
  ])('rejects lookup or indirect command syntax %s', async (call) => {
    expect((await scan(privateFn + call + '\n' + entry)).selected).toEqual([])
  })

  it('excludes module files, profiles, definition libraries and implicit Get- invocations', async () => {
    for (const path of ['lib.psm1', 'Microsoft.PowerShell_profile.ps1', 'modules/example.ps1'])
      expect((await scan(privateFn + entry, {}, path)).selected).toEqual([])
    expect((await scan(privateFn)).selected).toEqual([])
    expect((await scan('function private:Get-Thing-Name { 1 }\nThing-Name\n')).selected).toEqual([])
    expect((await scan(privateFn + entry, { 'tests/load.ps1': '& $fn\n' })).selected).toEqual([])
  })
})
