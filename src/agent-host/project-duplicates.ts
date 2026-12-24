// One project for one folder: what adds the same folder at once waits its turn, and the copies an
// earlier version stored become one.

import type { ProjectRecord } from './storage'

/** Runs what has the same key one after another; what fails does not hold up the next. */
export class KeyedTurns {
  private readonly last = new Map<string, Promise<void>>()

  async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const current = (this.last.get(key) ?? Promise.resolve()).then(work)
    const settled = current.then(
      () => undefined,
      () => undefined,
    )
    this.last.set(key, settled)
    try {
      return await current
    } finally {
      if (this.last.get(key) === settled) this.last.delete(key)
    }
  }
}

/**
 * The projects with those of one folder made one, at the place of the first. A folder's settings
 * were always changed on its first record, so what that one has wins, and the rest fill its gaps.
 */
export function mergeDuplicateProjects(
  records: readonly ProjectRecord[],
  key: (path: string) => string,
): ProjectRecord[] {
  const byKey = new Map<string, ProjectRecord[]>()
  for (const record of records) {
    const same = byKey.get(key(record.path))
    if (same) same.push(record)
    else byKey.set(key(record.path), [record])
  }
  return [...byKey.values()].map((same) => (same.length === 1 ? same[0]! : merged(same)))
}

function merged(same: readonly ProjectRecord[]): ProjectRecord {
  const first = same[0]!
  const all: ProjectRecord = Object.assign({}, ...[...same].reverse())
  const named = same.find((record) => record.customName) ?? first
  all.name = named.name
  if (named.customName) all.customName = true
  all.addedAt = Math.min(...same.map((record) => record.addedAt))
  all.lastOpenedAt = Math.max(...same.map((record) => record.lastOpenedAt))
  // Archiving one left the others listed.
  if (same.some((record) => record.archivedAt === undefined)) delete all.archivedAt
  const worktree = Object.assign({}, ...[...same].reverse().map((record) => record.worktree))
  if (Object.keys(worktree).length > 0) all.worktree = worktree
  // `load` leaves out what these name twice.
  for (const list of ['folders', 'ignoreRepositories', 'rememberedRepositories'] as const) {
    const items = same.flatMap((record) => record[list] ?? [])
    if (items.length > 0) all[list] = items
  }
  return all
}
