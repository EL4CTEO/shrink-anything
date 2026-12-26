import type { Command } from 'commander'
import { kinds } from './engine.js'

const shells = ['powershell', 'bash', 'zsh', 'fish']
const defaults = new Map<string, readonly string[]>([
  ['--only', kinds],
  ['--format', ['html', 'svg', 'markdown', 'sarif', 'json', 'agent']],
  ['--fail-on', ['safe', 'any']],
  ['--review', ['tests', 'benchmarks', 'examples', 'docs']],
])

// Embed only literal shell words. Descriptions, defaults and project values are
// never part of a script, even if a future command obtains them dynamically.
function words(input: readonly (string | undefined)[]) {
  return [...new Set(input.filter((v): v is string => !!v && /^-{0,2}[\w][\w.-]*$/.test(v)))]
}

function flags(command: Command) {
  return command
    .createHelp()
    .visibleOptions(command)
    .map((option) => ({
      names: words([option.short, option.long]),
      takesValue: option.required || option.optional,
      values: words(option.argChoices ?? defaults.get(option.long ?? '') ?? []),
    }))
    .filter((f) => f.names.length)
}

function inventory(cli: Command) {
  const root = flags(cli)
  const globals = root.flatMap((f) => f.names)
  const commands = cli.createHelp().visibleCommands(cli)
  const names = words(commands.flatMap((c) => [c.name(), ...c.aliases()]))
  const actions = commands
    .map((command) => {
      const args =
        command.registeredArguments[0]?.argChoices ??
        (command.name() === 'completion' ? shells : command.name() === 'help' ? names : [])
      const local = flags(command).filter((f) => !f.names.every((name) => globals.includes(name)))
      return { names: words([command.name(), ...command.aliases()]), local, args: words(args) }
    })
    .filter((c) => c.names.length)
  const values = new Map<string, string[]>()
  for (const flag of [...root, ...actions.flatMap((a) => a.local)]) {
    if (flag.takesValue) for (const name of flag.names) values.set(name, flag.values)
  }
  return { root, globals, names, actions, values }
}
type Inventory = ReturnType<typeof inventory>
const quote = (items: string[], separator = ' ') => items.map((s) => "'" + s + "'").join(separator)
const candidates = (action: Inventory['actions'][number]) => [
  ...action.args,
  ...action.local.flatMap((f) => f.names),
]

function powershell({ globals, names, actions, values }: Inventory) {
  const table = (entries: [string, string[]][]) =>
    entries.map(([key, list]) => `        '${key}' = @(${quote(list, ', ')})`).join('\n')
  const local: [string, string[]][] = []
  for (const action of actions) for (const name of action.names) local.push([name, candidates(action)])
  return `Register-ArgumentCompleter -Native -CommandName 'shrink-anything','shrink-anything.cmd','shrink-anything.ps1' -ScriptBlock {
    param([string]$wordToComplete, $commandAst, $cursorPosition)
    $globalFlags = @(${quote(globals, ', ')})
    $commands = @(${quote(names, ', ')})
    $actions = @{
${table(local)}
    }
    $values = @{
${table([...values])}
    }
    $action = $pending = $prefix = ''
    for ($i = 1; $i -lt $commandAst.CommandElements.Count; $i++) {
        $element = $commandAst.CommandElements[$i]
        $token = $element.Extent.Text
        # A comma may put the cursor in just the last part of an array AST.
        if ($element.Extent.EndOffset -ge $cursorPosition) {
            $equals = $token.IndexOf('=')
            if (!$pending -and $equals -gt 0) { $pending = $token.Substring(0, $equals) }
            break
        }
        if ($token -eq '--') { return }
        if ($pending) { $pending = ''; continue }
        if ($values.ContainsKey($token)) { $pending = $token; continue }
        if (!$action -and $actions.ContainsKey($token)) { $action = $token }
    }
    if ($pending) {
        $items = $values[$pending]
        if ($wordToComplete.StartsWith($pending + '=')) { $prefix = $pending + '=' }
        if ($pending -eq '--only' -and $wordToComplete.Contains(',')) {
            $prefix = $wordToComplete.Substring(0, $wordToComplete.LastIndexOf(',') + 1)
        }
    } elseif ($action) {
        $items = $actions[$action] + $globalFlags
    } else {
        $items = $commands + $globalFlags
    }
    foreach ($item in $items) {
        $candidate = $prefix + $item
        if ($candidate.StartsWith($wordToComplete, [StringComparison]::OrdinalIgnoreCase)) { $candidate }
    }
}
`
}

// Bash indexes its command at 0, zsh at 1. Both walk completed tokens only,
// skipping option arguments (which can themselves look like subcommands).
function unix({ globals, names, actions, values }: Inventory, zsh: boolean) {
  const list = zsh ? 'words' : 'COMP_WORDS'
  const index = zsh ? 'CURRENT' : 'COMP_CWORD'
  const cases = actions
    .map((a) => `        ${quote(a.names, '|')}) choices+=(${quote(candidates(a))}) ;;`)
    .join('\n')
  const options = [...values]
    .filter(([, v]) => v.length)
    .map(([key, v]) => `    '${key}') choices=(${quote(v)}) ;;`)
    .join('\n')
  return `_shrink_anything() {
  ${zsh ? 'emulate -L zsh' : 'COMPREPLY=()'}
  local i token item action='' pending='' prefix='' cur="\${${list}[${index}]}"
  local -a choices
  for ((i=${zsh ? 2 : 1}; i<${index}; i++)); do
    token="\${${list}[i]}"
    if [[ "$token" == -- ]]; then return 0; fi
    if [[ -n "$pending" ]]; then
      if [[ "$token" != '=' ]]; then pending=''; fi
      continue
    fi
    case "$token" in
${values.size ? `      ${quote([...values.keys()], '|')}) pending="$token" ;;` : ''}
${names.length ? `      ${quote(names, '|')}) if [[ -z "$action" ]]; then action="$token"; fi ;;` : ''}
    esac
  done
  if [[ -z "$pending" && "$cur" == --*=* ]]; then
    pending="\${cur%%=*}"
    prefix="$pending="
  fi
  case "$pending" in
${options}
    '') choices=(${quote(globals)})
      case "$action" in
        '') choices+=(${quote(names)}) ;;
${cases}
      esac ;;
    *) return 0 ;;
  esac
  if [[ "$pending" == --only && "$cur" == *,* ]]; then prefix="\${cur%,*},"; fi
  for item in "\${choices[@]}"; do
    item="$prefix$item"
    if [[ "$item" == "$cur"* ]]; then ${zsh ? 'compadd -- "$item"' : 'COMPREPLY+=("$item")'}; fi
  done
}
${zsh ? 'compdef _shrink_anything shrink-anything' : 'complete -F _shrink_anything shrink-anything'}
`
}

function fish({ root, names, actions }: Inventory) {
  const lines: string[] = []
  const add = (condition: string, args: string) => {
    const test = 'not contains -- -- (commandline -opc)' + (condition ? '; and ' + condition : '')
    lines.push(`complete -c shrink-anything -f -n '${test}' ${args}`)
  }
  const addFlags = (flags: Inventory['root'], condition: string) => {
    for (const f of flags) {
      const ids = f.names.map((name) =>
        name.startsWith('--') ? '-l ' + name.slice(2) : '-s ' + name.slice(1),
      )
      if (f.takesValue) ids.push('-r')
      if (f.values.length) ids.push("-a '" + f.values.join(' ') + "'")
      add(condition, ids.join(' '))
    }
  }
  if (names.length) add('not __fish_seen_subcommand_from ' + names.join(' '), "-a '" + names.join(' ') + "'")
  addFlags(root, '')
  for (const action of actions) {
    const condition = '__fish_seen_subcommand_from ' + action.names.join(' ')
    addFlags(action.local, condition)
    if (action.args.length) add(condition, "-a '" + action.args.join(' ') + "'")
  }
  return lines.join('\n') + '\n'
}

/** Emit a static registration script. Sourcing it never invokes Shrink Anything. */
export function completion(cli: Command, shell: string): string {
  const model = inventory(cli)
  switch (shell.toLowerCase()) {
    case 'powershell':
      return powershell(model)
    case 'bash':
      return unix(model, false)
    case 'zsh':
      return unix(model, true)
    case 'fish':
      return fish(model)
    default:
      throw new Error('Unsupported shell. Choose ' + shells.join(', ') + '.')
  }
}
