// The empty folders of a repository, which git does not name.

import { readdir } from 'node:fs/promises'
import path from 'node:path'
import type { ExecResult } from '../git/exec'
import { byCodeUnit, sortedUnique } from './order'

export const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(['.git', 'node_modules'])
// Folders one `git check-ignore` is asked about, short of any command line's limit.
const IGNORE_BATCH = 100

/**
 * The folders empty on disk under git's untracked `candidates`, leaving out what git ignores,
 * which it does not read where it is among the `ignored` folders, and nested repositories, whose
 * files the list leaves out too.
 */
export async function emptyFolders(
  root: string,
  candidates: string[],
  ignored: ReadonlySet<string>,
  limits: { depth: number; folders: number; folderScan: number },
  git: (args: string[]) => Promise<ExecResult>,
): Promise<string[]> {
  const found: string[] = []
  let budget = limits.folderScan
  const full = () => budget <= 0 || found.length >= limits.folders
  const scan = async (folder: string, depth: number): Promise<void> => {
    let entries
    try {
      entries = await readdir(path.join(root, folder), { withFileTypes: true })
    } catch {
      return
    }
    budget -= entries.length
    if (entries.length === 0) {
      if (folder !== '') found.push(folder)
      return
    }
    if (depth >= limits.depth || entries.some((entry) => entry.name === '.git')) return
    entries.sort((a, b) => byCodeUnit(a.name, b.name))
    for (const entry of entries) {
      if (full()) return
      const inside = folder === '' ? entry.name : `${folder}/${entry.name}`
      if (entry.isDirectory() && !SKIPPED_DIRECTORIES.has(entry.name) && !ignored.has(inside)) {
        await scan(inside, depth + 1)
      }
    }
  }
  const orderedCandidates = sortedUnique(
    candidates.flatMap((candidate) =>
      // Git names a project that is an untracked folder of a repository itself, as `./`.
      candidate === './'
        ? ['']
        : candidate.endsWith('/') && candidate.length > 1
          ? [candidate.slice(0, -1)]
          : [],
    ),
  )
  for (const folder of orderedCandidates) {
    if (full()) break
    await scan(folder, folder === '' ? 0 : folder.split('/').length)
  }
  const left = new Set<string>()
  const leaveOut = async (batch: string[]): Promise<void> => {
    // `-z` takes only `--stdin`, so paths come one a line. A colon in front would be a sign to git.
    const asked = batch.map((folder) => (folder.startsWith(':') ? `./${folder}` : folder))
    const result = await git(['check-ignore', '--', ...asked])
    if (result.failure === null && (result.code === 0 || result.code === 1)) {
      for (const line of result.stdout.split('\n')) {
        left.add(line.replace(/^\.\/(?=:)|\/$/g, ''))
      }
      return
    }
    // One path git cannot check, such as one in a submodule that is not there, fails them all.
    if (result.failure === null && batch.length > 1) {
      const middle = batch.length >>> 1
      await leaveOut(batch.slice(0, middle))
      await leaveOut(batch.slice(middle))
      return
    }
    for (const folder of batch) left.add(folder)
  }
  for (let from = 0; from < found.length; from += IGNORE_BATCH) {
    await leaveOut(found.slice(from, from + IGNORE_BATCH))
  }
  return sortedUnique(found.filter((folder) => !left.has(folder)))
}
