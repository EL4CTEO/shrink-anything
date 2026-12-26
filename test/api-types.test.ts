import { expect, expectTypeOf, test } from 'vitest'
import {
  compareBuilds,
  createBudget,
  type BuildGroup,
  type BuildKind,
  type BuildWeight,
  type Location,
  type RevisionSnapshot,
  type report,
  type since,
  type weigh,
} from '../src/index.js'

test('measured and compared groups index the same budget limits', () => {
  const build: BuildWeight = {
    bytes: 42,
    files: 1,
    groups: [{ kind: 'CSS', bytes: 42, files: 1 }],
    largest: [{ path: 'a.css', bytes: 42 }],
    duplicateBytes: 0,
    duplicates: [],
  }
  const limits = createBudget(build)
  const delta = compareBuilds(build, build)
  for (const group of [...build.groups, ...delta.groups]) {
    expectTypeOf(group.kind).toEqualTypeOf<BuildKind>()
    expect(limits.groups?.[group.kind]?.bytes).toBe(42)
  }
  expectTypeOf<Awaited<ReturnType<typeof weigh>>['groups']>().toEqualTypeOf<BuildGroup[]>()
})

test('revision snapshots and related locations have public names', () => {
  type Revision = Awaited<ReturnType<typeof since>>
  type Finding = ReturnType<typeof report>['findings'][number]
  expectTypeOf<Revision['before']>().toEqualTypeOf<RevisionSnapshot>()
  expectTypeOf<Revision['after']>().toEqualTypeOf<RevisionSnapshot>()
  expectTypeOf<Finding['related']>().toEqualTypeOf<Location[] | undefined>()
})
