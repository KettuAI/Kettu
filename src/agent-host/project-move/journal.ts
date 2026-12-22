// Replaces a set of files as one change that a crash or a power cut cannot leave half done.
//
// Every new file is written beside its target and every old one copied first; `plan.json` then
// makes the change count. From there it is only renames, which the next start repeats. When one
// cannot be done, `undo.json` takes the plan's place and the copies go back over their files.

import { constants } from 'node:fs'
import { copyFile, mkdir, open, readFile, rename, rm, rmdir, stat, utimes } from 'node:fs/promises'
import path from 'node:path'
import { renameWithRetry } from '../storage'

export type JournalOp =
  | {
      kind: 'write'
      file: string
      /** Writes the new contents to `staged`, which does not exist yet. */
      stage(staged: string): Promise<void>
    }
  | { kind: 'remove'; file: string }

export interface JournalHooks {
  /** Called before each step that touches the disk; the tests fail there. */
  step?(name: string): void
}

/** Stands in for the process dying: nothing is put back, as nothing could be. */
export class Interrupted extends Error {}

/** A file that could not be written, replaced or removed. */
export class FileError extends Error {
  constructor(
    readonly file: string,
    cause: unknown,
  ) {
    super(`${file}: ${(cause as Error).message}`, { cause })
  }
}

/** Neither the new files nor the old ones could be put in place; the next start tries again. */
export class StuckError extends FileError {}

export interface JournalRecovery {
  /** `none`: there was nothing to recover, or it had not begun to count. */
  outcome: 'none' | 'finished' | 'reverted'
  /** Whose change it was; null when nothing says so. */
  id: string | null
}

interface PlannedOp {
  kind: 'write' | 'remove'
  file: string
  staged: string | null
  /** The copy of the old file; null when there was none. */
  backup: string | null
}

interface Plan {
  version: 1
  /** The request the change is made for, so what one leaves behind never answers for the next. */
  id: string
  ops: PlannedOp[]
}

// Until the change ended either way, a staged file that is there says that its target was not
// replaced, so nothing else has this name and none is removed before.
const STAGED = '.kettu-move'
/** What SQLite may leave beside a database that was staged. */
const SIDE_FILES = ['', '-wal', '-shm', '-journal']

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function syncFile(file: string): Promise<void> {
  // Windows flushes only a file opened for writing.
  const handle = await open(file, 'r+')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Makes renames in `folder` last; Windows cannot flush a folder and needs none. */
async function syncFolder(folder: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(folder, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Writes a journal file whole or not at all. */
async function writeWhole(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.tmp`
  const handle = await open(tmp, 'w')
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tmp, file)
  await syncFolder(path.dirname(file))
}

/** Names the file a step failed on. */
async function onFile<T>(file: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof Interrupted || error instanceof FileError) throw error
    throw new FileError(file, error)
  }
}

const readPlan = async (file: string): Promise<Plan> =>
  JSON.parse(await readFile(file, 'utf8')) as Plan

/**
 * How far the change got: `intent` before it counts, `plan` while it is made, `done` after it,
 * `undo` while it is put back and `undone` after that. After the two ends only the clean-up is left.
 */
type Marker = 'intent' | 'plan' | 'done' | 'undo' | 'undone'

const MARKERS: readonly Marker[] = ['done', 'undone', 'undo', 'plan', 'intent']

const at = (work: string, name: Marker): string => path.join(work, `${name}.json`)

async function removeStaged(ops: readonly PlannedOp[]): Promise<void> {
  for (const { staged } of ops) {
    if (!staged) continue
    for (const side of SIDE_FILES) await rm(`${staged}${side}`, { force: true })
  }
}

/** Removes the folders made for new files, which are empty once those are gone. */
async function removeEmptyFolders(ops: readonly PlannedOp[]): Promise<void> {
  for (const op of ops) {
    if (op.backup === null) await rmdir(path.dirname(op.file)).catch(() => {})
  }
}

/** Removes what the journal keeps, the marker last. A failure is left to the next start. */
async function clean(work: string, last: Marker, hooks: JournalHooks): Promise<void> {
  try {
    if (last === 'undone') {
      hooks.step?.('clean staged')
      const { ops } = await readPlan(at(work, 'undone'))
      await removeStaged(ops)
      await removeEmptyFolders(ops)
    }
    hooks.step?.('clean copies')
    await rm(path.join(work, 'old'), { recursive: true, force: true })
    if (last !== 'intent') await rm(at(work, 'intent'), { force: true })
    hooks.step?.('clean journal')
    await rm(at(work, last), { force: true })
    // Only when empty: its owner may keep a file of its own there.
    await rmdir(work)
  } catch (error) {
    if (error instanceof Interrupted) throw error
  }
}

async function apply(ops: readonly PlannedOp[], hooks: JournalHooks): Promise<void> {
  for (const op of ops) {
    await onFile(op.file, async () => {
      hooks.step?.(`apply ${op.kind} ${path.basename(op.file)}`)
      if (op.kind === 'remove') await rm(op.file, { force: true })
      // A staged file that is gone was put in place before the process ended.
      else if (op.staged && (await exists(op.staged))) await renameWithRetry(op.staged, op.file)
      else if (!(await exists(op.file))) throw new Error('it is missing')
    })
  }
  hooks.step?.('apply sync')
  for (const folder of new Set(ops.map((op) => path.dirname(op.file)))) await syncFolder(folder)
}

/**
 * Whether the old file is still in its place. It is left alone then: what kept it from being
 * replaced, such as a lock, would keep its copy from going back too.
 */
async function untouched(op: PlannedOp): Promise<boolean> {
  return op.staged === null ? exists(op.file) : exists(op.staged)
}

async function restore(
  work: string,
  ops: readonly PlannedOp[],
  hooks: JournalHooks,
): Promise<void> {
  for (const op of [...ops].reverse()) {
    if (await untouched(op)) continue
    await onFile(op.file, async () => {
      hooks.step?.(`restore ${path.basename(op.file)}`)
      if (op.backup === null) {
        await rm(op.file, { force: true })
        return
      }
      const copy = path.join(work, op.backup)
      // A copy that is gone went back before the process ended.
      if (!(await exists(copy))) return
      try {
        await renameWithRetry(copy, op.file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        const near = `${op.file}${STAGED}-back`
        await copyFile(copy, near)
        await syncFile(near)
        await renameWithRetry(near, op.file)
      }
    })
  }
}

/** Puts every old file back; `undo.json` holds until all of them are. */
async function revert(work: string, hooks: JournalHooks): Promise<void> {
  if (await exists(at(work, 'plan'))) {
    hooks.step?.('restore begin')
    await rename(at(work, 'plan'), at(work, 'undo'))
    await syncFolder(work)
  }
  const { ops } = await readPlan(at(work, 'undo'))
  await restore(work, ops, hooks)
  hooks.step?.('restore finish')
  await rename(at(work, 'undo'), at(work, 'undone'))
  await syncFolder(work)
  await clean(work, 'undone', hooks)
}

/** Drops what was written before the change counted. */
async function discard(work: string): Promise<void> {
  const intent = await readPlan(at(work, 'intent')).catch(() => null)
  if (intent) {
    await removeStaged(intent.ops)
    for (const folder of new Set(intent.ops.map((op) => path.dirname(op.file)))) {
      await rmdir(folder).catch(() => {}) // Only goes when it was made for a new file.
    }
  }
  await clean(work, 'intent', {})
}

async function forward(
  work: string,
  ops: readonly PlannedOp[],
  hooks: JournalHooks,
): Promise<void> {
  await apply(ops, hooks)
  hooks.step?.('finish')
  await rename(at(work, 'plan'), at(work, 'done'))
  await syncFolder(work)
  for (const op of ops) {
    if (op.kind === 'remove') await rmdir(path.dirname(op.file)).catch(() => {}) // Only an empty one.
  }
}

function stuck(error: unknown, work: string): StuckError {
  if (error instanceof FileError) return new StuckError(error.file, error.cause)
  return new StuckError(work, error)
}

async function finishOrRevert(
  work: string,
  ops: readonly PlannedOp[],
  hooks: JournalHooks,
): Promise<void> {
  try {
    await forward(work, ops, hooks)
  } catch (error) {
    if (error instanceof Interrupted) throw error
    // The rename to done.json landed and only its flush failed.
    if (await exists(at(work, 'done'))) return
    try {
      await revert(work, hooks)
    } catch (second) {
      if (second instanceof Interrupted) throw second
      throw stuck(second, work)
    }
    throw error
  }
}

/** Makes the change `id` asked for in `work`, a folder of its own. When it throws, every file is as it was. */
export async function runJournal(
  work: string,
  id: string,
  ops: readonly JournalOp[],
  hooks: JournalHooks = {},
): Promise<void> {
  const planned = ops.map((op, index): PlannedOp => ({
    kind: op.kind,
    file: op.file,
    staged: op.kind === 'write' ? `${op.file}${STAGED}` : null,
    backup: path.join('old', String(index)),
  }))
  try {
    hooks.step?.('prepare folder')
    // A marker the last change could not remove would end this one as if it were that.
    for (const marker of MARKERS) {
      const file = at(work, marker)
      await onFile(file, () => rm(file, { force: true }))
    }
    await rm(path.join(work, 'old'), { recursive: true, force: true })
    await mkdir(path.join(work, 'old'), { recursive: true })
    hooks.step?.('prepare intent')
    await writeWhole(at(work, 'intent'), { version: 1, id, ops: planned } satisfies Plan)
    for (const [index, op] of ops.entries()) {
      const plan = planned[index]!
      const name = path.basename(op.file)
      await onFile(op.file, async () => {
        hooks.step?.(`copy ${name}`)
        if (await exists(op.file)) {
          const copy = path.join(work, plan.backup!)
          await copyFile(op.file, copy, constants.COPYFILE_FICLONE)
          const { atime, mtime } = await stat(op.file)
          await syncFile(copy)
          await utimes(copy, atime, mtime)
        } else plan.backup = null
        if (op.kind !== 'write') return
        await mkdir(path.dirname(op.file), { recursive: true })
        await removeStaged([plan])
        hooks.step?.(`stage ${name}`)
        await op.stage(plan.staged!)
        hooks.step?.(`flush ${name}`)
        await syncFile(plan.staged!)
      })
    }
    for (const folder of new Set(planned.map((op) => path.dirname(op.file)))) {
      if (await exists(folder)) await syncFolder(folder)
    }
    await syncFolder(path.join(work, 'old'))
    hooks.step?.('commit')
    await writeWhole(at(work, 'plan'), { version: 1, id, ops: planned } satisfies Plan)
  } catch (error) {
    if (error instanceof Interrupted) throw error
    if (!(await exists(at(work, 'plan')))) {
      await discard(work)
      throw error
    }
    await revert(work, hooks).catch((second: unknown) => {
      throw second instanceof Interrupted ? second : stuck(second, work)
    })
    throw error
  }
  await finishOrRevert(work, planned, hooks)
  await clean(work, 'done', hooks)
}

/** Whose change the marker tells of; null for one that does not read. */
const idOf = (work: string, marker: Marker): Promise<string | null> =>
  readPlan(at(work, marker)).then(
    ({ id }) => (typeof id === 'string' ? id : null),
    () => null,
  )

/** Brings a change the process died in to an end, all of it or none. */
export async function recoverJournal(
  work: string,
  hooks: JournalHooks = {},
): Promise<JournalRecovery> {
  let found: Marker | null = null
  for (const marker of MARKERS) {
    if (found === null && (await exists(at(work, marker)))) found = marker
  }
  const id = found && (await idOf(work, found))
  switch (found) {
    case 'done':
    case 'undone':
      await clean(work, found, hooks)
      return { outcome: found === 'done' ? 'finished' : 'reverted', id }
    case 'undo':
      await revert(work, hooks).catch((error: unknown) => {
        throw error instanceof Interrupted ? error : stuck(error, work)
      })
      return { outcome: 'reverted', id }
    case 'plan':
      try {
        await finishOrRevert(work, (await readPlan(at(work, 'plan'))).ops, hooks)
      } catch (error) {
        if (error instanceof Interrupted || error instanceof StuckError) throw error
        return { outcome: 'reverted', id }
      }
      await clean(work, 'done', hooks)
      return { outcome: 'finished', id }
    default:
      if (await exists(work)) await discard(work)
      return { outcome: 'none', id }
  }
}
