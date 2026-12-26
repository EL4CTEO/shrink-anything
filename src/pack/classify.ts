import { posix } from 'node:path'
import type { Archive, PackFile, PackReviewKind } from './model.js'

const notices =
  /licen[cs]e|notice|copyright|copyleft|copying|credits|attribution|third[-_]?party|acknowledg(?:e)?ment|(?:^|[\/._-])(?:patents?|authors?|contributors?|spdx|legal|unlicen[cs]e)(?:[\/._-]|$)/i
const metadata =
  /^(?:package\.json|npm-shrinkwrap\.json|readme(?:[.-].*)?|changelog(?:[.-].*)?|history(?:[.-].*)?|security(?:\.md)?|code_of_conduct(?:\.md)?)$/i
const fixture =
  /(?:^|[\/._-])(?:fixtures?|mocks?|__fixtures__|__mocks__|__snapshots__|snapshots?|test[-_]?data|goldens?|test[-_]?fixtures?)(?:[\/._-]|$)|\.snap$/i
const ci =
  /^(?:\.github\/(?:workflows\/[^/]+|dependabot)|\.circleci\/config|\.travis|\.gitlab-ci|azure-pipelines|appveyor|codecov)\.ya?ml$/i
const tooling =
  /^(?:\.editorconfig|\.gitattributes|\.eslintignore|\.prettierignore|\.(?:eslint|prettier|stylelint|nyc)rc(?:\.(?:json|ya?ml|[cm]?js))?|(?:eslint|prettier|stylelint|jest|vitest)\.config\.[cm]?[jt]s)$/i
const reports =
  /^(?:coverage\/(?:lcov\.info|coverage-(?:final|summary)\.json|cobertura-coverage\.xml|clover\.xml)|\.nyc_output\/[\w.-]+\.json|\.eslintcache|\.stylelintcache)$|\.tsbuildinfo$/i
const code = /\.[cm]?[jt]sx?$/i

export function reviewKind(path: string): PackReviewKind | undefined {
  if (/(?:^|\/)(?:docs?|guides?)\//i.test(path) && /\.(?:md|mdx|markdown|rst|adoc)$/i.test(path))
    return 'docs'
  if (!code.test(path)) return
  if (
    /(?:^|\/)(?:tests?|specs?|__tests__|e2e)\//i.test(path) ||
    /\.(?:test|spec|test-d|e2e)\.[cm]?[jt]sx?$/i.test(path)
  )
    return 'tests'
  if (
    /(?:^|\/)(?:bench(?:marks?|es)?|__benchmarks__)\//i.test(path) ||
    /\.bench(?:mark)?\.[cm]?[jt]sx?$/i.test(path)
  )
    return 'benchmarks'
  if (/(?:^|\/)(?:examples?|samples?|demos?)\//i.test(path)) return 'examples'
}

export function classify(entry: Archive['files'][number], review: Set<PackReviewKind>): PackFile {
  const { path } = entry
  const name = posix.basename(path)
  const keep = (category: string, reason: string): PackFile => ({
    ...entry,
    category,
    action: 'keep',
    reason,
  })
  if (metadata.test(name) || notices.test(path))
    return keep('metadata', 'Package metadata, documentation or legal notice.')
  if (fixture.test(path)) return keep('fixtures', 'Fixture, mock, test data or snapshot.')
  if (/\.d\.[cm]?ts$|\.map$/i.test(name)) return keep('types and maps', 'Declaration or source map.')
  if (!/^[\w.@-]+(?:\/[\w.@-]+)*$/.test(path))
    return keep('other', 'Path cannot be represented as a simple literal exclusion.')
  const exclude = (category: string, reason: string): PackFile => ({
    ...entry,
    action: 'exclude',
    category,
    reason,
  })
  if (ci.test(path)) return exclude('CI', 'Repository automation configuration.')
  if (tooling.test(path)) return exclude('tooling', 'Root editor, lint or test configuration.')
  if (reports.test(path)) return exclude('reports', 'Generated coverage report or development cache.')
  const kind = reviewKind(path)
  if (kind) {
    const reason = {
      tests: 'Test source or test helper.',
      benchmarks: 'Benchmark source.',
      examples: 'Example or demo source.',
      docs: 'Guide or documentation page.',
    }[kind]
    return review.has(kind) ? exclude(kind, reason) : { ...entry, category: kind, action: 'review', reason }
  }
  return code.test(path)
    ? keep('code', 'Possible runtime or public source.')
    : keep('assets and other', 'Potential runtime asset, configuration or data.')
}
