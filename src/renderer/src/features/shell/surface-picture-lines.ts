// What the Files and Git cards of the empty side panel list, in the few lines their pictures have.

import type { ChangeStatus } from '@shared/git'

const LINES = 4
const SQUARES = 5

export interface FileLine {
  path: string
  name: string
  folder: boolean
  /** A folder with the files under it listed. */
  open?: boolean
  /** Listed under the folder above it. */
  inside?: boolean
  status?: ChangeStatus
}

/** The changed files, each under its folder, as many as fit. */
export function changedLines(changes: ReadonlyMap<string, ChangeStatus>): FileLine[] {
  const folders = new Map<string, FileLine[]>()
  for (const [path, status] of changes) {
    const cut = path.lastIndexOf('/')
    const folder = path.slice(0, Math.max(cut, 0))
    const file = { path, name: path.slice(cut + 1), folder: false, inside: cut > 0, status }
    const files = folders.get(folder)
    if (files) files.push(file)
    else folders.set(folder, [file])
  }
  const lines: FileLine[] = []
  for (const [path, files] of folders) {
    // A folder's own line is worth it only with a file under it.
    if (lines.length + (path ? 2 : 1) > LINES) break
    if (path) {
      lines.push({ path, name: path.split('/').slice(-2).join('/'), folder: true, open: true })
    }
    lines.push(...files.slice(0, LINES - lines.length))
  }
  return lines
}

/** The project's first folders and files at its top, folders first. */
export function topLines(paths: readonly string[]): FileLine[] {
  const folders = new Set<string>()
  const files: string[] = []
  for (const path of paths) {
    const cut = path.indexOf('/')
    if (cut > 0) folders.add(path.slice(0, cut))
    else files.push(path)
  }
  // Names that start with a dot say the least about a project.
  const byName = (a: string, b: string) =>
    Number(a.startsWith('.')) - Number(b.startsWith('.')) || a.localeCompare(b)
  return [
    ...[...folders].sort(byName).map((path) => ({ path, name: path, folder: true })),
    ...files.sort(byName).map((path) => ({ path, name: path, folder: false })),
  ].slice(0, LINES)
}

/** How many of a file's five squares are added and removed lines; a side with any gets one. */
export function changeSquares(
  insertions: number | null,
  deletions: number | null,
): { added: number; removed: number } {
  const plus = insertions ?? 0
  const minus = deletions ?? 0
  const total = plus + minus
  if (total === 0) return { added: 0, removed: 0 }
  const filled = Math.min(total, SQUARES)
  let added = Math.round((plus / total) * filled)
  if (plus > 0) added = Math.max(added, 1)
  if (minus > 0) added = Math.min(added, filled - 1)
  return { added, removed: filled - added }
}
