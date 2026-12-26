import { parseTree, type Node, type ParseError } from 'jsonc-parser'
import type { Edit, SourceFile } from '../model.js'
import { isRecord } from '../inventory/literals.js'

export type Row = Record<string, unknown>
export interface Document {
  file: SourceFile
  root: Node
  data: Row
}

export class Review extends Error {}
export function ensure(value: unknown, reason: string): asserts value {
  if (!value) throw new Review(reason)
}

export function key(property: Node): string {
  return property.children![0].value
}

export function field(table: Node, name: string): Node {
  const match = table.children?.find((property) => key(property) === name)?.children?.[1]
  ensure(match?.type === 'object', 'A required object is missing from the npm metadata.')
  return match
}

/** Use the original text for every offset. Refuse even a nested duplicate key. */
export function read(file: SourceFile): Document {
  const invalid = 'Incomplete or invalid JSON in ' + file.path + '.'
  ensure(file.text, invalid)
  const text = file.text.replace(/^\uFEFF/, ' ')
  const errors: ParseError[] = []
  try {
    const data: unknown = JSON.parse(text)
    const root = parseTree(text, errors, { disallowComments: true })
    ensure(isRecord(data) && root?.type === 'object' && !errors.length, invalid)
    const stack = [root]
    while (stack.length) {
      const node = stack.pop()!
      const entries = node.children ?? []
      if (node.type === 'object') ensure(new Set(entries.map(key)).size === entries.length, invalid)
      for (const child of entries) if (child.children) stack.push(child)
    }
    return { file, root, data }
  } catch {
    throw new Review(invalid)
  }
}

/** A group is atomic when two declarations share a removable subtree or
 * when JSON punctuation would otherwise depend on which subset is selected. */
export class Group {
  private parent?: Group

  root(): Group {
    let group: Group = this
    while (group.parent) group = group.parent
    if (group !== this) this.parent = group
    return group
  }

  join(other: Group) {
    const a = this.root(),
      b = other.root()
    if (a !== b) b.parent = a
  }
}

interface Table {
  file: SourceFile
  remove: Map<string, Group>
}

export class Changes {
  private tables = new Map<Node, Table>()

  drop(doc: Document, table: Node, name: string, group: Group) {
    const plan = this.tables.get(table) ?? { file: doc.file, remove: new Map<string, Group>() }
    plan.remove.set(name, group)
    this.tables.set(table, plan)
  }

  edits() {
    const edits: [Group, Edit][] = []
    for (const [table, { file, remove }] of this.tables) {
      const path = file.path
      const children = table.children!
      const anchor = children.findIndex((prop) => !remove.has(key(prop)))
      const erase = (group: Group, start: number, end: number) => {
        edits.push([group, { path, start, end, replacement: '' }])
      }
      // A retained key separates edits that own their following comma from
      // edits that own their preceding comma. This makes every subset valid.
      if (anchor < 0) {
        const first = remove.values().next().value!
        for (const group of remove.values()) first.join(group)
        erase(first, table.offset + 1, table.offset + table.length - 1)
      } else {
        for (const [i, prop] of children.entries()) {
          const group = remove.get(key(prop))
          if (!group) continue
          const prev = children[i - 1]
          if (i < anchor) erase(group, prop.offset, children[i + 1].offset)
          else erase(group, prev.offset + prev.length, prop.offset + prop.length)
        }
      }
    }
    const result = new Map<Group, Edit[]>()
    for (const [group, edit] of edits) {
      const root = group.root()
      const list = result.get(root) ?? []
      list.push(edit)
      result.set(root, list)
    }
    return result
  }
}
