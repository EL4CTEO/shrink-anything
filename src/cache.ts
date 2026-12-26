import { DatabaseSync } from 'node:sqlite'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { store } from './transaction/lock.js'
import type { Finding } from './model.js'

interface RecordValue {
  findings: Finding[]
  warnings: string[]
}

/** A disposable last-report cache. Never used by a verification or edit operation. */
function open(root: string) {
  const dir = store(root, true)!
  const path = join(dir, 'report.sqlite')
  for (const suffix of ['', '-journal', '-shm', '-wal']) {
    const s = lstatSync(path + suffix, { throwIfNoEntry: false })
    if (s && (!s.isFile() || s.nlink !== 1)) throw new Error('Unsafe cache path in .shrink/v1')
  }
  const db = new DatabaseSync(path, { timeout: 1000 })
  try {
    db.exec(
      'PRAGMA trusted_schema = OFF; CREATE TABLE IF NOT EXISTS reports (slot INTEGER PRIMARY KEY, digest TEXT, data TEXT)',
    )
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
export function readCache(root: string, key: string): RecordValue | undefined {
  const db = open(root)
  try {
    const row = db.prepare('SELECT data FROM reports WHERE slot=1 AND digest=?').get(key)
    if (typeof row?.data !== 'string') return
    const value = JSON.parse(row.data)
    if (Array.isArray(value?.findings) && Array.isArray(value?.warnings)) return value
  } finally {
    db.close()
  }
}
export function writeCache(root: string, key: string, value: RecordValue) {
  const db = open(root)
  try {
    db.prepare('INSERT OR REPLACE INTO reports VALUES (1, ?, ?)').run(key, JSON.stringify(value))
  } finally {
    db.close()
  }
}
