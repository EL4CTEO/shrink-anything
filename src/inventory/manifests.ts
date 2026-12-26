import { posix } from 'node:path'
import { parse } from 'smol-toml'
import type { Project, Proposal, SourceFile } from '../model.js'
import { isRecord as isTable } from './literals.js'

type Family = 'python' | 'cargo' | 'go'
interface Declaration {
  family: Family
  name: string
  line: number
  path: string
  bytes: number
}

// Only direct, ordinary requirements. Do not treat includes, constraints, URLs,
// VCS installs, markers or option lines as standalone removable dependencies.
function requirement(text: string) {
  const match = /^([a-z0-9][a-z0-9._-]*)(?:\[[\w., -]+\])?\s*(?:[<>=!~][\w.*+!,~=<> -]+)?$/i.exec(
    text.split('#', 1)[0].trim(),
  )
  return match?.[1]
}

function declarations(file: SourceFile, pythonMetadata: string[]): Declaration[] {
  const path = file.path
  const base = posix.basename(path)
  const toml = base === 'pyproject.toml' || base === 'Cargo.toml'
  const requirements = /(?:^|\/)(?:requirements(?:[-_.][\w.-]+)?|requirements\/[\w.-]+)\.(?:txt|in)$/i.test(
    path,
  )
  if ((!toml && !requirements && base !== 'go.mod') || !file.text) return []
  const text = file.text.replace(/^\uFEFF/, '')
  // pip-compile and uv exports contain transitive pins, often annotated with
  // "# via ...". Those are solver output, even when named requirements.txt.
  if (
    requirements &&
    /^[ \t]*#[ \t]*(?:via\b|.*\b(?:auto[- ]?generated|pip-compile|uv (?:pip compile|export)|poetry export)\b)/im.test(
      text.slice(0, 4096),
    )
  )
    return []
  const result: Declaration[] = []
  let manifest: Record<string, unknown> = {}
  if (toml) {
    try {
      manifest = parse(text)
    } catch {
      return []
    }
  }
  const project = manifest.project
  const requirementsList = new Set(
    isTable(project) && Array.isArray(project.dependencies) ? project.dependencies : [],
  )
  const poetry = isTable(manifest.tool) && manifest.tool.poetry
  if (base === 'pyproject.toml') {
    // Build requirements and entry points are consumers, even when the file
    // itself is protected. Avoid counting the dependency list as usage.
    const metadata: unknown[] = [manifest['build-system']]
    if (isTable(project)) metadata.push(project.scripts, project['gui-scripts'], project['entry-points'])
    if (isTable(poetry)) metadata.push(poetry.scripts, poetry.plugins)
    pythonMetadata.push(JSON.stringify(metadata))
  }
  if (file.protected) return []
  const direct = base === 'Cargo.toml' ? manifest.dependencies : isTable(poetry) && poetry.dependencies
  let section = ''
  let inList = false
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const line = raw.trim()
    const add = (family: Family, name: string, entry = line) => {
      result.push({ family, name, line: i + 1, path, bytes: Buffer.byteLength(entry) })
    }
    if (!line || line.startsWith('#')) continue
    if (requirements) {
      const name = requirement(line)
      if (name) add('python', name)
    } else if (base === 'go.mod') {
      if (/^require\s*\(/.test(line)) {
        inList = true
        continue
      }
      if (line.startsWith(')')) {
        inList = false
        continue
      }
      if (!inList && !/^require\s+/.test(line)) continue
      const spec = inList ? line : line.replace(/^require\s+/, '')
      const match = /^([\w.+~/-]+)\s+v\d+\.\d+\.\d+[\w.+~-]*(?:\s+\/\/.*)?$/.exec(spec)
      if (match && !/\/\/\s*indirect\b/.test(line)) add('go', match[1])
    } else {
      // The TOML parser verifies names and values. The line pass only attaches
      // locations for direct, unambiguous forms, never nested target/dev tables.
      if (line.startsWith('[')) {
        section = /^\[\s*([\w.-]+)\s*\]/.exec(line)?.[1] ?? ''
        inList = false
        continue
      }
      if (section === 'project' && base === 'pyproject.toml') {
        if (/^dependencies\s*=\s*\[/.test(line)) inList = true
        if (!inList) continue
        for (const token of line.matchAll(/"([^"\\]*)"|'([^']*)'|#|\]/g)) {
          if (token[0] === '#') break
          if (token[0] === ']') {
            inList = false
            break
          }
          const value = token[1] ?? token[2]
          const name = requirement(value)
          if (name && requirementsList.has(value)) add('python', name, token[0])
        }
      } else if (
        section === (base === 'Cargo.toml' ? 'dependencies' : 'tool.poetry.dependencies') &&
        isTable(direct)
      ) {
        const name = /^["']?([\w.-]+)["']?\s*=/.exec(line)?.[1]
        if (!name || !Object.hasOwn(direct, name)) continue
        const spec = direct[name]
        if (
          typeof spec !== 'string' &&
          !(
            isTable(spec) &&
            typeof spec.version === 'string' &&
            !spec.optional &&
            !spec.path &&
            !spec.git &&
            !spec.workspace &&
            !spec.markers
          )
        )
          continue
        if (base === 'Cargo.toml') add('cargo', name)
        else if (name !== 'python') add('python', name)
      }
    }
  }
  return result
}

const aliases = new Map(
  Object.entries({
    pillow: 'pil',
    pyyaml: 'yaml',
    beautifulsoup4: 'bs4',
    python_dotenv: 'dotenv',
    python_dateutil: 'dateutil',
    scikit_learn: 'sklearn',
    scikit_image: 'skimage',
    opencv_python: 'cv2',
    opencv_python_headless: 'cv2',
    mysqlclient: 'mysqldb',
    psycopg2_binary: 'psycopg2',
    pyjwt: 'jwt',
    attrs: 'attr',
    pycryptodome: 'crypto',
    setuptools: 'pkg_resources',
    protobuf: 'google',
    grpcio: 'grpc',
    pyopenssl: 'openssl',
    python_magic: 'magic',
  }),
)
const pyName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '_')
const pythonTool =
  /^(?:pytest(?:_|$)|types_|pip$|setuptools$|wheel$|poetry$|ruff$|mypy$|flake8|pre_commit$|isort$|black$|uvicorn$|gunicorn$|tox$|coverage$|sphinx$)/
const source: Record<Family, RegExp> = { python: /^\.(?:py[iw]?|ipynb)$/, cargo: /^\.rs$/, go: /^\.go$/ }
const context = /(?:^|\/)(?:Makefile|Dockerfile|.*\.(?:sh|ps1|bash|ya?ml|cfg|ini|mdx?|rst))$/i
const description = {
  python: 'Distribution and import names may differ, and tools or plugins may load indirectly.',
  cargo: 'Crates can supply macros, features or build behavior implicitly.',
  go: 'Module resolution or tooling may still require this version. Check with go mod tidy.',
}
const label = { python: 'Python', cargo: 'Cargo', go: 'Go' }

function aliasesFor({ family, name }: Declaration) {
  if (family === 'go') return [name]
  if (family === 'cargo') return [name.replaceAll('-', '_')]
  const normalized = pyName(name)
  const alias = aliases.get(normalized)
  return alias ? [normalized, alias] : [normalized]
}

export function analyzeManifests(project: Project): Proposal[] {
  const pythonMetadata: string[] = []
  const declared = project.files.flatMap((file) => declarations(file, pythonMetadata))
  const findings: Proposal[] = []
  for (const family of ['python', 'cargo', 'go'] as const) {
    const entries = declared.filter((item) => item.family === family)
    if (!entries.length) continue
    const missing = new Set(entries.flatMap(aliasesFor))
    if (family === 'python') {
      for (const metadata of pythonMetadata) {
        for (const token of metadata.matchAll(/[\w-]+/g)) missing.delete(pyName(token[0]))
      }
    }
    let sources = 0
    for (const file of project.files) {
      if (!file.text) continue
      if (source[family].test(file.ext)) sources++
      else if (!context.test(file.path)) continue
      if (family === 'go') {
        for (const token of file.text.matchAll(/["\x60]([\w.+~/-]{1,2048})["\x60]/g)) {
          // Imported subpackages imply use of each ancestor module path.
          const parts = token[1].split('/')
          let prefix = ''
          for (const part of parts) {
            prefix = prefix ? prefix + '/' + part : part
            missing.delete(prefix)
          }
        }
      } else {
        for (const token of file.text.matchAll(family === 'python' ? /[\w-]+/g : /\w+/g)) {
          missing.delete(family === 'python' ? pyName(token[0]) : token[0])
        }
      }
    }
    if (!sources) continue
    for (const item of entries) {
      if (family === 'python' && pythonTool.test(pyName(item.name))) continue
      if (!aliasesFor(item).every((name) => missing.has(name))) continue
      findings.push({
        path: item.path,
        line: item.line,
        name: item.name,
        bytes: item.bytes,
        kind: 'dep',
        rule: 'inventory.unused-' + family,
        risk: 'review',
        title: 'Possibly unused ' + label[family] + ' dependency ' + item.name,
        evidence: [
          'No matching module reference across ' + sources + ' source files or scanned build scripts.',
          description[family],
          'Size covers the declaration only.',
        ],
      })
    }
  }
  return findings
}
