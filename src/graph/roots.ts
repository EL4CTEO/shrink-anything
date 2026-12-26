import path from 'node:path/posix'
import type { Project } from '../model.js'
import { isCode } from '../semantic/compiler.js'
import { retention } from '../semantic/edits.js'
import { entryPath } from './explain.js'
import type { Module } from './model.js'
import type { Resolver } from './resolve.js'

const startup =
  /^(?:src\/)?(?:index|main|entry|bootstrap|server|client|app|cli|mod|init|startup)\.|(?:^|\/)(?:entry|main|worker|service-worker|sw|setup|register|polyfills?|middleware|instrumentation(?:-client)?|proxy|hooks?|\+\w+)\.|[.](?:entry|worker|setup|stories|config|test|spec)\./i
const application =
  /^(?:src\/)?(?:index|main|entry|bootstrap|server|client|app|cli|mod|init|startup)\.|(?:^|\/)(?:pages|routes|bin|functions)\/|(?:^|\/)(?:page|route|layout|\+\w+)\./i
const conventions =
  /(?:^|\/)(?:pages|routes|api|bin|scripts?|tools?|examples?|examples?[-_]apps?|migrations|workers?|plugins?|public|static|fixtures?|stories|e2e|\.storybook|functions|lambdas?|locales|i18n|__[^/]+__)\/|(?:^|\/)(?:next-env|global|environment|setupTests|tailwind|vite-env)\./i
// Frameworks discover these files without source imports. Protect the entire
// API even in snapshots without a dependency manifest or generated stubs.
const nextRoute =
  /(?:^|\/)app\/(?:.*\/)?(?:page|route|layout|loading|template|error|default|not-found|global-error|global-not-found|forbidden|unauthorized|robots|sitemap|manifest|(?:icon|opengraph-image|twitter-image|apple-icon)\d*)\./i
const implicit =
  /(?:^|\/)(?:app\/(?:root|routes)|mdx-components)\.|(?:^|\/)src\/(?:params[./]|(?:actions\/index|content\/config|service-worker\/index)\.)|(?:^|\/)netlify\/edge-functions\//i
const nuxt =
  /^(?:src\/)?(?:(?:app|server|shared)\/)?(?:components|composables|utils|middleware|stores|layouts|plugins|routes|api|modules|pages)\//i
const embedded = /\.(?:astro|svelte|vue|mdx?|html?|pug|twig|ejs|hbs|liquid|php|erb)$/i
const deployment = /(?:^|\/)(?:serverless|template|sam|cloudformation)(?:[._-][^/]*)?\.(?:json|ya?ml)$/i
const handler =
  /(?:^|[{,])[ \t-]*["']?handler["']?[ \t]*:[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,}\]]+))?/gim

/** AWS and Serverless handlers use module.export syntax. Keep the entire
 * module API. Unknown expressions are a reason to withhold package edits. */
export function protectHandler(graph: Resolver, from: string, value?: string) {
  const request = value?.match(/^([\p{L}\p{N}_@./-]+)\.[$_\p{ID_Start}][$\p{ID_Continue}]*$/u)?.[1]
  if (request) {
    const matches = graph.handlerTargets(from, request)
    for (const file of matches) file.keep('Deployment handler in ' + from)
    if (matches.size) return
  }
  graph.scopeOf(from).block('unresolved deployment handler', from)
}

function conventionsFor(file: Module) {
  const relative = path.relative(file.scope.base, file.path)
  if (file.file.protected || /\.d\.[cm]?ts$/i.test(file.path)) file.keep('Protected file')
  const entry = !file.file.protected && application.test(relative)
  if (startup.test(relative)) file.keep('Conventional entry', entry)
  else if (
    conventions.test(relative) ||
    nextRoute.test(relative) ||
    implicit.test(relative) ||
    (file.scope.nuxt && nuxt.test(relative)) ||
    (file.scope.appRoutes && /^(?:src\/)?app\//i.test(relative)) ||
    /^gatsby-(?:browser|config|node|ssr)\./.test(relative)
  )
    file.keep('Framework or tooling entry', entry)
  if (/^(?:\.|.*\/\.)/.test(relative)) file.keep('Tooling directory')
  const text = file.file.text ?? ''
  if (/^\uFEFF?#!/.test(text)) file.keep('Executable', true)
  if (
    retention.test(text) ||
    /@(?:preserve|public|api\s+public|license)\b|SPDX-License-Identifier:|\/\*!/i.test(text)
  )
    file.keep('Retention annotation')
}

/** Keep all possible matches. Negative glob patterns can only make this
 * overestimate. For unsupported aliases or unbounded patterns close the
 * calling package instead of pretending there are no matches. */
export function protectPattern(graph: Resolver, from: string, prefix: string, globBase = '') {
  const dir = prefix.slice(0, prefix.lastIndexOf('/') + 1)
  if (!dir || !/^(?:\.\.?\/|\/)/.test(dir)) {
    graph.scopeOf(from).block('computed module loader', from)
    return
  }
  // Vite rebases only relative patterns. An absolute pattern always starts
  // at the project root, even in a mixed array with an explicit base.
  const absolute = dir.startsWith('/')
  const base = absolute || globBase.startsWith('/') ? graph.scopeOf(from).base : path.dirname(from)
  const folder = path.join(base, absolute ? '' : globBase, dir).replace(/\/$/, '')
  if (folder.startsWith('..')) {
    graph.scopeOf(from).block('computed module loader', from)
    return
  }
  for (const file of graph.files.values()) {
    if (folder === '.' || file.path.toLowerCase().startsWith(folder.toLowerCase() + '/'))
      file.keep('Dynamic import pattern')
  }
}

export function discoverRoots(graph: Resolver, project: Project, entries: readonly string[]) {
  for (const raw of entries) {
    const name = entryPath(raw)
    const file = graph.files.get(name)
    if (!file) throw new Error('Entry must name a discovered JavaScript or TypeScript file: ' + name)
    file.keep('Explicit entry', true)
  }
  for (const file of graph.files.values()) conventionsFor(file)

  // A non-code consumer is an external root, never a removable graph node.
  for (const { path: name, text } of project.files) {
    if (!text || isCode(name) || /(?:\.lock|lock\.(?:json|yaml))$/i.test(name)) continue
    if (
      deployment.test(name) ||
      (/\.(?:json|ya?ml)$/i.test(name) && /AWS::(?:Serverless|Lambda)::Function/.test(text))
    )
      for (const match of text.matchAll(handler))
        protectHandler(graph, name, match[1] ?? match[2] ?? match[3])
    // Some packages ignore their *own* manifest along with generated stubs.
    // Do not infer a private API from a parent workspace in that case.
    if (path.basename(name) === '.gitignore' && /^(?:\*\*\/|\/)?package\.json\s*$/m.test(text)) {
      const base = path.dirname(name)
      if (!graph.scopes.has(base) || !project.files.some((f) => f.path === path.join(base, 'package.json'))) {
        for (const module of graph.files.values())
          if (base === '.' || module.path.startsWith(base + '/')) module.keep('Ignored package manifest')
      }
    }
    const keep = (request: string) => {
      if (/^(?:https?:|data:|\/\/)/i.test(request)) return
      const { targets } = graph.resolve(name, request)
      for (const file of targets) file.keep('Referenced by ' + name, /\.html?$/i.test(name))
    }
    if (embedded.test(name)) {
      for (const match of text.matchAll(
        /(?:\b(?:from|import)|\b(?:import|require)\s*\(|\bsrc\s*=)\s*['"]([^'"\r\n]+)['"]/g,
      ))
        keep(match[1])
      for (const match of text.matchAll(/\bsrc\s*=\s*([^\s"'<>]+)/gi)) keep(match[1])
      // Import maps often contain URLs assembled from a runtime origin.
      for (const match of text.matchAll(/\}(\/[\p{L}\p{N}_@./#-]+)/gu)) keep(match[1])
      const active = /\.mdx?$/i.test(name) ? text.replace(/(?:~~~[\s\S]*?~~~|```[\s\S]*?```)/g, '') : text
      if (
        !/\.md$/i.test(name) &&
        /\b(?:import|require)\s*\(\s*(?![\s'"])|\b(?:import\.meta\.glob|require\.context)\s*\(/.test(active)
      )
        graph.scopeOf(name).block('computed embedded loader', name)
    }
    // Deployment descriptors, CI, startup commands and other config files.
    for (const match of text.matchAll(
      /(?:^|[\s"'=(])([\p{L}\p{N}_@./#\\-]+\.(?:[cm]?[jt]s|[jt]sx))(?=$|[\s"'?&),;])/giu,
    ))
      keep(match[1])
    if (/(?:^|\/)package\.json$/i.test(name)) {
      for (const match of text.matchAll(/\b(?:node|bun|deno|tsx|ts-node|babel-node)\s+([\w@./#-]+)/g))
        if (!match[1].startsWith('-')) keep(match[1])
    }
  }
}
