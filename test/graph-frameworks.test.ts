import { describe, expect, it } from 'vitest'
import { sourceFile } from '../src/discover.js'
import { explainGraph, inspectGraph } from '../src/graph/index.js'
import type { Project } from '../src/model.js'

const helper = 'export const legacy = 1'
const page = 'export default function Page(){return null}'

function project(apps: Record<string, Record<string, string>>): Project {
  const files = []
  for (const [app, sources] of Object.entries(apps)) {
    for (const [name, text] of Object.entries({ 'package.json': '{"private":true}', ...sources })) {
      files.push(sourceFile({ path: app + '/' + name, protected: false }, Buffer.from(text)))
    }
  }
  return { root: 'snapshot', warnings: [], files }
}

describe('framework-discovered graph roots', () => {
  it('resolves Vite glob bases relative to the importer or package, preserving absolute patterns', async () => {
    const report = await inspectGraph(
      project({
        site: {
          'src/main.ts': [
            'import "./shell/nav/office-nav"',
            'export const icons = import.meta.glob("./icons/*.ts", {base: "../content", eager: true})',
            'export const cards = import.meta.glob(["./views/*.ts", "!./views/skip.ts", "/shared/*.ts"], {"base": "/content"})',
            'export const root = import.meta.glob(["./features/*"], {base: `/`})',
          ].join('\n'),
          'src/shell/nav/office-nav.ts':
            'export const menu = import.meta.glob("./*/nav.ts", {base: "../../areas", import: "officeArea"})',
          'src/areas/sales/nav.ts': 'export const officeArea = 1',
          'content/icons/sun.ts': helper,
          'content/views/card.ts': 'export { card } from "../../support"',
          'content/views/skip.ts': helper,
          'support.ts': 'export const card = 1',
          'shared/public.ts': helper,
          'features/search.ts': helper,
          'src/legacy.ts': helper,
        },
        peer: {
          'src/index.ts': helper,
          'content/views/unrelated.ts': helper,
        },
      }),
    )
    expect(report.warnings).toEqual([])
    expect(report.groups.map((g) => g.paths)).toEqual([
      ['peer/content/views/unrelated.ts'],
      ['site/src/legacy.ts'],
    ])
    expect(report.exports).toEqual([])
    expect(explainGraph(report, 'site/support.ts').root?.path).toBe('site/content/views/card.ts')
  })

  it('withholds package edits when glob options can redirect the search dynamically', async () => {
    const options = [
      'settings',
      '{base: folder}',
      '{base}',
      '{...settings}',
      '{[key]: "../other"}',
      '{base: "$lib"}',
      '{base: "../*"}',
      '{base: `../${dir}`}',
    ]
    const apps = Object.fromEntries(
      options.map((value, i) => [
        'site' + i,
        {
          'src/main.ts': 'export const views = import.meta.glob(["./views/*.ts"], ' + value + ')',
          'content/views/card.ts': helper,
        },
      ]),
    )
    const report = await inspectGraph(
      project({ ...apps, other: { 'src/main.ts': helper, 'src/old.ts': helper } }),
    )
    expect(report.warnings).toHaveLength(options.length)
    expect(report.warnings.every((w) => w.includes('unresolved glob base'))).toBe(true)
    expect(report.groups.map((g) => g.paths)).toEqual([['other/src/old.ts']])
  })

  it('traces unimported entry points and their dependencies in independent workspaces', async () => {
    const report = await inspectGraph(
      project({
        remix: {
          'app/routes/_index.tsx': page,
          'app/root.tsx':
            'import { shell } from "./shell"; export const Layout = () => shell; export default function App(){return null}',
          'app/shell.ts': 'export const shell = 1',
          'app/legacy.ts': helper,
        },
        router: {
          'src/app/routes/home.tsx': page,
          'src/app/routes.ts': 'export default [{file:"routes/home.tsx"}]',
          'src/app/root.tsx': page,
          'src/app/legacy.ts': helper,
        },
        kit: {
          'src/routes/(auth)/[type=integer]/+page.server.ts': 'export const load = () => ({})',
          'src/params/integer.ts': 'export const match = (n:string) => !!n',
          'src/params.ts': 'export const integer = (n:string) => !!n',
          'src/service-worker/index.ts': 'export const activate = () => true',
          'src/legacy.ts': helper,
        },
        gatsby: {
          'gatsby-config.mjs': 'export default {siteMetadata:{title:"Home"}}',
          'src/pages/index.tsx': page,
          'src/legacy.ts': helper,
        },
        next: {
          'src/app/page.tsx': page,
          'src/app/forbidden.tsx': page,
          'src/app/(auth)/unauthorized.tsx': page,
          'src/app/icon1.tsx': page,
          'src/app/team/apple-icon2.tsx': page,
          'src/app/[id]/opengraph-image3.tsx': page,
          'src/app/twitter-image2.tsx': page,
          'src/mdx-components.tsx': 'export function useMDXComponents(){return {}}',
          'src/app/icon-preview.tsx': helper,
        },
        astro: {
          'src/pages/feed.ts': 'export function GET(){return null}',
          'src/actions/index.ts': 'export {server} from "./actions.js"',
          'src/actions/actions.ts': 'export const server={}',
          'src/content/config.ts': 'export const collections={}',
          'src/legacy.ts': helper,
        },
      }),
    )
    expect(report.warnings).toEqual([])
    expect(report.groups.map((g) => g.paths)).toEqual([
      ['astro/src/legacy.ts'],
      ['gatsby/src/legacy.ts'],
      ['kit/src/legacy.ts'],
      ['next/src/app/icon-preview.tsx'],
      ['remix/app/legacy.ts'],
      ['router/src/app/legacy.ts'],
    ])
    expect(report.exports).toEqual([])
    expect(explainGraph(report, 'astro/src/actions/actions.ts').root?.path).toBe('astro/src/actions/index.ts')
    expect(explainGraph(report, 'remix/app/shell.ts').root?.path).toBe('remix/app/root.tsx')
  })

  it('keeps bare framework alias indexes and competing targets in the importing package', async () => {
    const report = await inspectGraph(
      project({
        web: {
          'src/main.ts':
            'import { route } from "~"; import { service } from "#shared"; import { logo } from "@/brand"; console.log(route, service, logo)',
          'app/index.ts': 'export const route = true; export const fromPlugin = true',
          'shared/index.ts': 'export const service = true',
          'src/brand.ts': 'export const logo = "x"',
          'app/brand.ts': 'export const logo = "y"',
          'src/legacy.ts': helper,
        },
        kit: {
          'src/routes/+page.ts': 'export const load = () => ({})',
          'src/routes/+page.svelte': '<script>import { format } from "$lib";</script>',
          'src/lib/index.ts': 'export {format} from "./format"',
          'src/lib/format.ts': 'export const format = (n:number) => String(n)',
          'src/lib/legacy.ts': helper,
        },
        other: {
          'src/main.ts': 'export const main = true',
          'app/index.ts': helper,
          'src/lib/index.ts': helper,
        },
      }),
    )
    expect(report.warnings).toEqual([])
    expect(report.groups.map((g) => g.paths)).toEqual([
      ['kit/src/lib/legacy.ts'],
      ['other/app/index.ts'],
      ['other/src/lib/index.ts'],
      ['web/src/legacy.ts'],
    ])
    expect(report.exports).toEqual([])
  })

  it('recognizes Serverless and SAM file.export handlers, including rebased output names', async () => {
    const report = await inspectGraph(
      project({
        reports: {
          'src/main.ts': helper,
          'netlify/edge-functions/ping.ts': 'export default async function ping(){return new Response("ok")}',
          'serverless.yml': 'functions:\n  schedule:\n    handler: src/reports.weekly\n',
          'template.yaml':
            "Resources:\n  Daily:\n    Type: AWS::Serverless::Function\n    Properties:\n      Handler: 'dist/daily.generate'\n",
          'template.prod.json': '{"Resources":{"Lambda":{"Properties":{"Handler":"src/account.reset"}}}}',
          'serverless.ts': 'export default {functions:{audit:{handler:"src/audit.check"}}}',
          'src/reports.ts': 'export const weekly = async () => ({ok:true})',
          'src/daily.ts': 'export function generate(){return 7}',
          'src/account.ts': 'export const reset = () => 1',
          'src/audit.ts': 'export const check = () => true',
          'src/legacy.ts': helper,
        },
      }),
    )
    expect(report.warnings).toEqual([])
    expect(report.groups.map((g) => g.paths)).toEqual([['reports/src/legacy.ts']])
    expect(report.exports).toEqual([])
    expect(explainGraph(report, 'reports/src/daily.ts').root?.reasons).toContain(
      'Deployment handler in reports/template.yaml',
    )
  })

  it('blocks unresolved handlers only in affected packages', async () => {
    const report = await inspectGraph(
      project({
        uncertain: {
          'src/main.ts': helper,
          'serverless.yaml': 'handler: ${self:custom.task}.run',
          'src/possible.ts': helper,
        },
        dynamic: {
          'src/main.ts': helper,
          'serverless.ts': 'export default { handler: process.env.HANDLER }',
          'src/possible.ts': helper,
        },
        other: { 'src/main.ts': helper, 'src/legacy.ts': helper },
      }),
    )
    expect(report.warnings).toHaveLength(2)
    expect(report.warnings.every((w) => w.includes('unresolved deployment handler'))).toBe(true)
    expect(report.groups.map((g) => g.paths)).toEqual([['other/src/legacy.ts']])
  })
})
