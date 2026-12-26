import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command, Option } from 'commander'
import { expect, test } from 'vitest'
import { completion } from '../src/completion.js'

function example() {
  const cli = new Command('shrink-anything')
    .version('1.0.0')
    .option('-C, --dir <path>')
    .option('--only <kinds>')
    .option('--json')
  cli.command('report').option('--format <kind>').option('--out <file>')
  cli.command('scan').option('--cache').option('--fail-on <risk>')
  cli.command('cut').alias('go').option('--expect <fingerprint>')
  cli.command('completion <shell>')
  cli.command('internal', { hidden: true })
  return cli
}

test.each(['powershell', 'bash', 'zsh', 'fish'])(
  '%s reflects visible commands, aliases and options without embedding unsafe metadata',
  (shell) => {
    const cli = example()
    const first = completion(cli, shell)
    cli
      .command('inspect')
      .alias('trace')
      .description('Do not embed this')
      .addOption(new Option('--strategy <mode>').choices(['precise', "x'; echo injected"]))
      .addOption(new Option('--private-flag').hideHelp())
    const script = completion(cli, shell)
    expect(script).toEqual(completion(cli, shell))
    expect(first).not.toContain('precise')
    for (const word of [
      'shrink-anything',
      'inspect',
      'trace',
      'strategy',
      'precise',
      'go',
      'expect',
      'json',
      'cache',
      'sarif',
      'svg',
      'asset',
      'duplicate',
      'powershell',
    ]) {
      expect(script).toContain(word)
    }
    expect(script).not.toMatch(
      /internal|private-flag|Do not embed|injected|Invoke-Expression|\beval\b|\bcurl\b/i,
    )
  },
)
test('rejects unsupported shells', () => {
  expect(() => completion(example(), 'unknown')).toThrow(/powershell.*bash.*zsh.*fish/)
})

// These shell sessions receive only the generated registration and fixed probes.
// Neither profiles nor a globally installed shrink-anything command are needed.
const probes = [
  ['re'],
  ['go', '--exp'],
  ['report', '--format', 'sv'],
  ['scan', '--only', 'code,du'],
  ['--dir', 'report', 'scan', '--ca'],
  ['completion', 'pow'],
  ['scan', '--fail-on', 'sa'],
  ['report', '--format=sv'],
  ['cut', '--', '--exp'],
]
function verify(output: string) {
  const lines = output.split(/\r?\n/)
  expect(lines[0]).toContain('report')
  expect(lines.slice(1, 8)).toEqual([
    '--expect',
    'svg',
    'code,duplicate',
    '--cache',
    'powershell',
    'safe',
    '--format=svg',
  ])
  expect(lines[8]).not.toContain('--expect')
}

test('PowerShell parses the script and offers native context-aware candidates', ({ skip }) => {
  const script = completion(example(), 'powershell')
  const source = `
$ErrorActionPreference = 'Stop'
$parseErrors = $null
[void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors -join ' ') }
${script}
foreach ($line in @(${probes.map((args) => "'shrink-anything " + args.join(' ') + "'").join(', ')})) {
  $result = TabExpansion2 $line $line.Length
  $start = $line.LastIndexOf(' ') + 1
  $matchesFound = foreach ($match in $result.CompletionMatches) {
    $line.Substring($start, $result.ReplacementIndex - $start) + $match.CompletionText
  }
  [Console]::WriteLine(($matchesFound -join ' '))
}
`
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', source], {
    cwd: tmpdir(),
    input: script,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  })
  if ((result.error as NodeJS.ErrnoException)?.code === 'ENOENT') return skip('PowerShell is unavailable')
  expect(result.error).toBeUndefined()
  expect(result.status, result.stderr).toBe(0)
  verify(result.stdout)
}, 35_000)

test('Bash offers matching candidates without profiles or command execution', ({ skip }) => {
  const bash =
    process.platform === 'win32'
      ? join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git', 'bin', 'bash.exe')
      : 'bash'
  if (process.platform === 'win32' && !existsSync(bash)) return skip('Git Bash is unavailable')
  const input = `${completion(example(), 'bash')}
probe() {
  COMP_WORDS=(shrink-anything "$@")
  COMP_CWORD=$((\${#COMP_WORDS[@]}-1))
  _shrink_anything
  printf '%s\\n' "\${COMPREPLY[*]}"
}
${probes.map((args) => 'probe ' + args.join(' ')).join('\n')}
`
  const result = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
    cwd: tmpdir(),
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    env: { ...process.env, BASH_ENV: '', ENV: '' },
  })
  if ((result.error as NodeJS.ErrnoException)?.code === 'ENOENT') return skip('Bash is unavailable')
  if (/fatal error - NtCreateDirectoryObject.*0xC0000022/i.test(result.stderr))
    return skip('MSYS startup blocked by the Windows sandbox')
  expect(result.error).toBeUndefined()
  expect(result.status, result.stderr).toBe(0)
  verify(result.stdout)
}, 35_000)
