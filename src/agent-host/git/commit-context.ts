// What a model is shown to write a commit message: the diffs of the files about to be committed,
// bounded, and the subjects of the commits whose style it should match.

import type { PartialFileCommit } from '@shared/diff-change'
import type { ChangedFile } from '@shared/git'
import type { EncodingChoice } from '../text-encoding/decode'
import { GIT_TIMEOUT_MS, type Exec } from './exec'
import { buildPartialUnifiedDiff, prepareAllPartialFiles } from './partial-commit'

/** The diffs show this many characters at most, over all files... */
export const DIFF_CHARS = 24_000
/** ...and one file's, this many. */
const FILE_DIFF_CHARS = 6_000
const SUBJECTS = 10
// Files whose diffs are read at once.
const BATCH = 8

export interface CommitContext {
  files: ChangedFile[]
  /** The diffs of the files that fit, one after another. */
  diff: string
  /** How many files have no diff in `diff`. */
  omitted: number
  /** The subjects of the repository's latest commits, newest first. */
  recent: string[]
  /** The subjects of the user's own latest commits that `recent` lacks. */
  own: string[]
}

export interface ReadCommitContextOptions {
  partialFiles?: readonly PartialFileCommit[]
  choiceOf?: (relPath: string) => Promise<EncodingChoice>
}

/** A diff cut at a line before `limit` characters, marked as cut. */
function clip(diff: string, limit: number): string {
  if (diff.length <= limit) return diff
  const end = diff.lastIndexOf('\n', limit)
  // Never end on half of a surrogate pair.
  const kept = end > 0 ? diff.slice(0, end) : diff.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
  return `${kept}\n[diff cut]\n`
}

/**
 * Reads what the files' changes and the repository's latest commits say, for the files `files`
 * names, which the service already checked; paths are relative to `root`. When `options.partialFiles`
 * specifies a subset of changes for a file, its diff and line counts reflect only those changes.
 */
export async function readCommitContext(
  exec: Exec,
  root: string,
  files: ChangedFile[],
  unborn: boolean,
  options?: ReadCommitContextOptions,
): Promise<CommitContext> {
  const run = (args: string[]) => exec('git', args, { cwd: root, timeoutMs: GIT_TIMEOUT_MS })
  const preparedPartial =
    options?.partialFiles && options.partialFiles.length > 0
      ? await prepareAllPartialFiles(
          exec,
          root,
          unborn,
          files,
          options.partialFiles,
          options.choiceOf,
        )
      : null

  const contextFiles = preparedPartial
    ? files.map((file) => {
        const prepared = preparedPartial.get(file.path)
        if (!prepared) return file
        let insertions = 0
        let deletions = 0
        for (const ch of prepared.changes) {
          insertions += ch.newCount
          deletions += ch.oldCount
        }
        return { ...file, insertions, deletions }
      })
    : files

  const diffOf = async (file: ChangedFile): Promise<string> => {
    const prepared = preparedPartial?.get(file.path)
    if (prepared) return buildPartialUnifiedDiff(prepared)
    // A new file has nothing in HEAD to compare with; `--no-index` exits 1 when files differ.
    const fresh = unborn || file.status === 'untracked'
    const result = await run(
      fresh
        ? ['diff', '--no-index', '--no-ext-diff', '--no-color', '--', '/dev/null', file.path]
        : [
            // Paths come from git status and must be matched literally, never as pathspec globs
            // or magic (e.g. `[id].ts`, `a*b.ts`, `:foo.ts`).
            '--literal-pathspecs',
            'diff',
            '--no-ext-diff',
            '--no-color',
            '-M',
            'HEAD',
            '--',
            ...(file.status === 'renamed' && file.oldPath !== null ? [file.oldPath] : []),
            file.path,
          ],
    )
    if (result.failure !== null || result.code === null || result.code > (fresh ? 1 : 0)) return ''
    return result.stdout
  }

  const subjects = async (args: string[]): Promise<string[]> => {
    const result = await run([
      'log',
      '-n',
      String(SUBJECTS),
      '--no-show-signature',
      '--encoding=UTF-8',
      '--format=%s',
      ...args,
      '--',
    ])
    // A branch with no commit has no log.
    if (result.failure !== null || result.code !== 0) return []
    return result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
  }

  const [recent, email] = await Promise.all([
    subjects([]),
    run(['config', 'user.email']).then((result) => result.stdout.trim()),
  ])
  const own = email === '' ? [] : await subjects(['--fixed-strings', `--author=${email}`])

  const parts: string[] = []
  let used = 0
  let shown = 0
  for (let i = 0; i < contextFiles.length && used < DIFF_CHARS; i += BATCH) {
    const diffs = await Promise.all(contextFiles.slice(i, i + BATCH).map(diffOf))
    for (const diff of diffs) {
      if (diff === '' || used >= DIFF_CHARS) continue
      const piece = clip(diff, Math.min(FILE_DIFF_CHARS, DIFF_CHARS - used))
      parts.push(piece)
      used += piece.length
      shown += 1
    }
  }

  const listed = new Set(recent)
  return {
    files: contextFiles,
    diff: parts.join('\n'),
    omitted: contextFiles.length - shown,
    recent,
    own: own.filter((subject) => !listed.has(subject)),
  }
}
