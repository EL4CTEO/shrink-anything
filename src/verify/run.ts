import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { statSync } from 'node:fs'
import { delimiter, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { CheckResult, VerifyOptions } from '../model.js'
import { CheckOutput } from './output.js'

const windows = process.platform === 'win32'
const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')

function command(cwd: string, original: string, argv: string[], inputRoot?: string) {
  // Absolute arguments can use either the original spelling (e.g. RUNNER~1)
  // or its native real path. Remap both, including paths not yet created.
  const roots = inputRoot ? [original, inputRoot] : [original]
  const relocate = (value: string) => {
    if (!isAbsolute(value)) return value
    for (const root of roots) {
      const path = relative(root, value)
      if (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)) return join(cwd, path)
    }
    return value
  }
  // npm sets INIT_CWD and adds the original project's toolchain to PATH.
  // Avoid running that copy, or leaving a Git hook pointed at its original index.
  const env: NodeJS.ProcessEnv = { ...process.env, PWD: cwd, INIT_CWD: cwd }
  for (const [key, value] of Object.entries(env)) {
    if (/^GIT_|^NODE_TEST_CONTEXT$/i.test(key)) delete env[key]
    else if (value && /^(?:PATH|NODE_PATH|PYTHONPATH)$/i.test(key)) {
      env[key] = value.split(delimiter).map(relocate).join(delimiter)
    } else if (
      value &&
      /^(?:OLDPWD|VIRTUAL_ENV|npm_(?:package_json|config_local_prefix|execpath))$/i.test(key)
    ) {
      env[key] = relocate(value)
    }
  }
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
  const paths = [join(cwd, 'node_modules', '.bin'), ...(env[pathKey] ?? '').split(delimiter)]
  env[pathKey] = paths.join(delimiter)
  const [file, ...args] = argv.map((value) => {
    const option = /^(--?[\w.-]+=)(.*)$/.exec(value)
    return option ? option[1] + relocate(option[2]) : relocate(value)
  })
  if (!windows) return { file, args, env }

  // Resolve Windows shims ourselves. Only .cmd/.bat need a command processor.
  // Never feed user-supplied command strings to it, and reject embedded quotes,
  // expansion and newlines rather than interpreting them as shell syntax.
  const dirs = /[\\/:]/.test(file) ? [cwd] : paths
  for (const dir of dirs) {
    const base = resolve(cwd, dir.replace(/^"|"$/g, ''), file)
    for (const suffix of extname(file) ? [''] : ['.exe', '.com', '.cmd', '.bat']) {
      const path = base + suffix
      if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue
      if (!/\.(?:cmd|bat)$/i.test(path)) return { file: path, args, env }
      const words = [path, ...args].map((word) => {
        if (/["%\r\n]/.test(word))
          throw new Error('Unsupported character in batch argument. Invoke the executable directly.')
        return '"' + word.replace(/(\\+)$/, '$1$1') + '"'
      })
      return {
        file: join(system, 'cmd.exe'),
        args: ['/d', '/v:off', '/s', '/c', '"' + words.join(' ') + '"'],
        windowsVerbatimArguments: true,
        env,
      }
    }
  }
  throw new Error('Command not found: ' + file)
}

function killTree(child: ChildProcess) {
  if (!child.pid) return
  if (windows) {
    spawnSync(join(system, 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 3000,
    })
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      /* Already gone. */
    }
  }
  child.kill('SIGKILL')
  // A detached descendant may be holding inherited handles open.
  child.stdout?.destroy()
  child.stderr?.destroy()
}

export async function runCheck(
  cwd: string,
  original: string,
  options: VerifyOptions,
  inputRoot?: string,
): Promise<CheckResult> {
  const { signal, timeoutMs } = options
  signal?.throwIfAborted()
  const started = performance.now()
  const log = new CheckOutput()
  const elapsed = () => Math.round(performance.now() - started)
  let child
  try {
    const { file, args, ...settings } = command(cwd, original, options.argv, inputRoot)
    child = spawn(file, args, {
      ...settings,
      cwd,
      windowsHide: true,
      shell: false,
      detached: !windows,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    return { ok: false, code: null, durationMs: elapsed(), output: '', reason: String(error) }
  }
  child.stdout.setEncoding('utf8').on('data', (chunk) => log.write('stdout', chunk))
  child.stderr.setEncoding('utf8').on('data', (chunk) => log.write('stderr', chunk))
  let reason: string | undefined
  const cancel = () => killTree(child)
  const timer = setTimeout(() => {
    reason = 'Check timed out after ' + timeoutMs + ' ms'
    cancel()
  }, timeoutMs)
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const code = await new Promise<number | null>((done) => {
      child.once('error', (error) => {
        reason ??= error.message
      })
      child.once('close', (status, sig) => {
        if (sig) reason ??= 'Check terminated by ' + sig
        done(status)
      })
    })
    signal?.throwIfAborted()
    const details = log.finish()
    if (code !== 0) reason ??= 'Check exited with code ' + code
    if (log.failuresReported) reason ??= 'Check reported failing tests'
    if (details.tests === 0) reason ??= 'No passing tests reported'
    const result = { code, durationMs: elapsed(), ...details }
    return reason ? { ...result, ok: false, reason } : { ...result, ok: true }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}
