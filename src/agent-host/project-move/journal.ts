// Replaces a set of files as one change that a crash or a power cut cannot leave half done.
//
// Every new file is written beside its target and every old one copied first; `plan.json` then
// makes the change count. From there it is only renames, which the next start repeats. When one
// cannot be done, `undo.json` takes the plan's place and the copies go back over their files.
// What cannot be staged, as it is too large to copy, is made last, once every file is in place. As
// soon as any of it is made, the change is only ever finished.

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

export interface JournalChange {
  /** The request the change is made for. */
  id: string
  ops: readonly JournalOp[]
  /** What the last step needs to know, kept with the plan. */
  data?: unknown
}

/** The part made in place after every file is. */
export interface LastStep {
  /**
   * Makes what is not made yet. When it throws, nothing of it is made, unless it is a `StuckError`:
   * then a part is, and the rest is left to the next start.
   */
  run(change: PlannedChange): Promise<void>
  /** Whether any of it is made. Throws when that cannot be told. */
  begun(change: PlannedChange): Promise<boolean>
}

export interface PlannedChange {
  id: string
  data: unknown
}

export interface JournalOptions {
  /** Called before each step that touches the disk; the tests fail there. */
  step?(name: string): void
  last?: LastStep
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

/**
 * Why a change could not end: a file cannot go `back`, or a part made in place has to go `forward`,
 * and the next start tries again; or the journal itself is `damaged`, and nothing says what to do.
 */
export type StuckState = 'back' | 'forward' | 'damaged'

/** The change has not ended either way, so nothing may be opened. */
export class StuckError extends FileError {
  constructor(
    file: string,
    cause: unknown,
    readonly state: StuckState = 'back',
  ) {
    super(file, cause)
  }
}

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
  data?: unknown
}

// Until the change ended either way, a staged file that is there says that its target was not
// replaced, so nothing else has this name and none is removed before.
const STAGED = '.kettu-move'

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

interface Written {
  /** The file it is made for, which an error names. */
  of: string
  file: string
}

/** As many as Node.js works on at once. */
const SYNCS = 4

/**
 * Flushes what was written, all of it before the plan counts. Doing so once everything is written
 * is many times faster than after each file, and the host is down meanwhile. Every flush has ended
 * when it throws, so nothing is open that is removed next.
 */
async function syncAll(written: readonly Written[], options: JournalOptions): Promise<void> {
  const rest = written.values()
  let failed: { error: unknown } | null = null
  const work = async (): Promise<void> => {
    for (const { of, file } of rest) {
      if (failed) return
      try {
        await onFile(of, async () => {
          options.step?.(`flush ${path.basename(of)}`)
          await syncFile(file)
        })
      } catch (error) {
        failed ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: SYNCS }, work))
  if (failed) throw (failed as { error: unknown }).error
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

async function readPlan(file: string): Promise<Plan> {
  const plan = JSON.parse(await readFile(file, 'utf8')) as Partial<Plan> | null
  if (typeof plan?.id !== 'string' || !Array.isArray(plan.ops)) throw new Error('it is damaged')
  return plan as Plan
}

/**
 * Reads what a change under way depends on. One that does not read never counts as no change: some
 * files may be the new ones already, and some the old.
 */
async function readCurrent(work: string, marker: 'plan' | 'undo'): Promise<Plan> {
  const file = at(work, marker)
  try {
    return await readPlan(file)
  } catch (error) {
    throw new StuckError(file, error, 'damaged')
  }
}

/**
 * How far the change got: `intent` before it counts, `plan` while it is made, `done` after it,
 * `undo` while it is put back and `undone` after that. After the two ends only the clean-up is left.
 */
type Marker = 'intent' | 'plan' | 'done' | 'undo' | 'undone'

const MARKERS: readonly Marker[] = ['done', 'undone', 'undo', 'plan', 'intent']

const at = (work: string, name: Marker): string => path.join(work, `${name}.json`)

async function removeStaged(ops: readonly PlannedOp[]): Promise<void> {
  for (const { staged } of ops) {
    if (staged) await rm(staged, { force: true })
  }
}

/** Removes the folders made for new files, which are empty once those are gone. */
async function removeEmptyFolders(ops: readonly PlannedOp[]): Promise<void> {
  for (const op of ops) {
    if (op.backup === null) await rmdir(path.dirname(op.file)).catch(() => {})
  }
}

/** Removes what the journal keeps, the marker last. A failure is left to the next start. */
async function clean(work: string, last: Marker, options: JournalOptions): Promise<void> {
  try {
    if (last === 'undone') {
      options.step?.('clean staged')
      const { ops } = await readPlan(at(work, 'undone'))
      await removeStaged(ops)
      await removeEmptyFolders(ops)
    }
    options.step?.('clean copies')
    await rm(path.join(work, 'old'), { recursive: true, force: true })
    if (last !== 'intent') await rm(at(work, 'intent'), { force: true })
    options.step?.('clean journal')
    await rm(at(work, last), { force: true })
    // Only when empty: its owner may keep a file of its own there.
    await rmdir(work)
  } catch (error) {
    if (error instanceof Interrupted) throw error
  }
}

async function apply(ops: readonly PlannedOp[], options: JournalOptions): Promise<void> {
  for (const op of ops) {
    await onFile(op.file, async () => {
      options.step?.(`apply ${op.kind} ${path.basename(op.file)}`)
      if (op.kind === 'remove') await rm(op.file, { force: true })
      // A staged file that is gone was put in place before the process ended.
      else if (op.staged && (await exists(op.staged))) await renameWithRetry(op.staged, op.file)
      else if (!(await exists(op.file))) throw new Error('it is missing')
    })
  }
  options.step?.('apply sync')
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
  options: JournalOptions,
): Promise<void> {
  for (const op of [...ops].reverse()) {
    if (await untouched(op)) continue
    await onFile(op.file, async () => {
      options.step?.(`restore ${path.basename(op.file)}`)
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
async function revert(work: string, options: JournalOptions): Promise<void> {
  if (await exists(at(work, 'plan'))) {
    options.step?.('restore begin')
    await rename(at(work, 'plan'), at(work, 'undo'))
    await syncFolder(work)
  }
  const { ops } = await readCurrent(work, 'undo')
  await restore(work, ops, options)
  options.step?.('restore finish')
  await rename(at(work, 'undo'), at(work, 'undone'))
  await syncFolder(work)
  await clean(work, 'undone', options)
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

async function finish(work: string, ops: readonly PlannedOp[]): Promise<void> {
  await rename(at(work, 'plan'), at(work, 'done'))
  await syncFolder(work)
  for (const op of ops) {
    if (op.kind === 'remove') await rmdir(path.dirname(op.file)).catch(() => {}) // Only an empty one.
  }
}

/** The first file that two of the steps name, as `keyOf` tells files apart; null when none is. */
function namedTwice(
  ops: readonly { file: string }[],
  keyOf: (file: string) => string,
): string | null {
  const seen = new Set<string>()
  for (const { file } of ops) {
    const key = keyOf(file)
    if (seen.has(key)) return file
    seen.add(key)
  }
  return null
}

/**
 * Whether an older version planned two new files for one place, of which only the last would be
 * left. Files that differ only in case count as one, as they are on most disks; where they are
 * two, going back loses nothing either.
 */
const losesFile = (ops: readonly PlannedOp[]): boolean =>
  namedTwice(
    ops.filter((op) => op.kind === 'write'),
    (file) => file.normalize('NFC').toLowerCase(),
  ) !== null

/** Whether the last step may have made something already, so the change can only go on. */
const lastBegun = async ({ id, data }: Plan, { last }: JournalOptions): Promise<boolean> =>
  last ? last.begun({ id, data }).catch(() => true) : false

const repeated = (file: string): FileError =>
  new FileError(file, new Error('it would be replaced twice'))

function stuck(error: unknown, work: string, state: StuckState = 'back'): StuckError {
  if (error instanceof StuckError) return error
  if (error instanceof FileError) return new StuckError(error.file, error.cause, state)
  return new StuckError(work, error, state)
}

/** `resumed`: an earlier process may have made a part of the last step already. */
async function finishOrRevert(
  work: string,
  { id, ops, data }: Plan,
  options: JournalOptions,
  resumed: boolean,
): Promise<void> {
  const change = { id, data }
  let begun = async (): Promise<boolean> => resumed && !!(await options.last?.begun(change))
  try {
    await apply(ops, options)
    if (options.last) {
      await options.last.run(change)
      begun = async () => true
    }
    options.step?.('finish')
    await finish(work, ops)
  } catch (error) {
    if (error instanceof Interrupted || error instanceof StuckError) throw error
    // The rename to done.json landed and only its flush failed.
    if (await exists(at(work, 'done'))) return
    // Where it cannot be told, going back could leave the files and the last step apart.
    if (await begun().catch(() => true)) throw stuck(error, work, 'forward')
    try {
      await revert(work, options)
    } catch (second) {
      if (second instanceof Interrupted) throw second
      throw stuck(second, work)
    }
    throw error
  }
}

/**
 * Makes the change in `work`, a folder of its own. When it throws anything but a `StuckError`,
 * everything is as it was. No two steps may name one file: only the last would count.
 */
export async function runJournal(
  work: string,
  { id, ops, data }: JournalChange,
  options: JournalOptions = {},
): Promise<void> {
  const twice = namedTwice(ops, (file) => file)
  if (twice !== null) throw repeated(twice)
  const planned = ops.map((op, index): PlannedOp => ({
    kind: op.kind,
    file: op.file,
    staged: op.kind === 'write' ? `${op.file}${STAGED}` : null,
    backup: path.join('old', String(index)),
  }))
  const plan: Plan = { version: 1, id, ops: planned, data }
  try {
    options.step?.('prepare folder')
    // A marker the last change could not remove would end this one as if it were that.
    for (const marker of MARKERS) {
      const file = at(work, marker)
      await onFile(file, () => rm(file, { force: true }))
    }
    await rm(path.join(work, 'old'), { recursive: true, force: true })
    await mkdir(path.join(work, 'old'), { recursive: true })
    options.step?.('prepare intent')
    await writeWhole(at(work, 'intent'), plan)
    await removeStaged(planned)
    const written: Written[] = []
    for (const [index, op] of ops.entries()) {
      const target = planned[index]!
      const name = path.basename(op.file)
      await onFile(op.file, async () => {
        options.step?.(`copy ${name}`)
        if (await exists(op.file)) {
          const copy = path.join(work, target.backup!)
          await copyFile(op.file, copy, constants.COPYFILE_FICLONE)
          const { atime, mtime } = await stat(op.file)
          await utimes(copy, atime, mtime)
          written.push({ of: op.file, file: copy })
        } else target.backup = null
        if (op.kind !== 'write') return
        await mkdir(path.dirname(op.file), { recursive: true })
        // Left by an earlier step: the disk takes both names for one file.
        if (await exists(target.staged!)) throw repeated(op.file)
        options.step?.(`stage ${name}`)
        await op.stage(target.staged!)
        written.push({ of: op.file, file: target.staged! })
      })
    }
    await syncAll(written, options)
    for (const folder of new Set(planned.map((op) => path.dirname(op.file)))) {
      if (await exists(folder)) await syncFolder(folder)
    }
    await syncFolder(path.join(work, 'old'))
    options.step?.('commit')
    await writeWhole(at(work, 'plan'), plan)
  } catch (error) {
    if (error instanceof Interrupted) throw error
    if (!(await exists(at(work, 'plan')))) {
      await discard(work)
      throw error
    }
    await revert(work, options).catch((second: unknown) => {
      throw second instanceof Interrupted ? second : stuck(second, work)
    })
    throw error
  }
  await finishOrRevert(work, plan, options, false)
  await clean(work, 'done', options)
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
  options: JournalOptions = {},
): Promise<JournalRecovery> {
  let found: Marker | null = null
  for (const marker of MARKERS) {
    if (found === null && (await exists(at(work, marker)))) found = marker
  }
  const id = found && (await idOf(work, found))
  switch (found) {
    case 'done':
    case 'undone':
      await clean(work, found, options)
      return { outcome: found === 'done' ? 'finished' : 'reverted', id }
    case 'undo':
      await revert(work, options).catch((error: unknown) => {
        throw error instanceof Interrupted ? error : stuck(error, work)
      })
      return { outcome: 'reverted', id }
    case 'plan':
      try {
        const plan = await readCurrent(work, 'plan')
        if (losesFile(plan.ops) && !(await lastBegun(plan, options))) {
          await revert(work, options).catch((error: unknown) => {
            throw error instanceof Interrupted ? error : stuck(error, work)
          })
          return { outcome: 'reverted', id }
        }
        await finishOrRevert(work, plan, options, true)
      } catch (error) {
        if (error instanceof Interrupted || error instanceof StuckError) throw error
        return { outcome: 'reverted', id }
      }
      await clean(work, 'done', options)
      return { outcome: 'finished', id }
    default:
      if (await exists(work)) await discard(work)
      return { outcome: 'none', id }
  }
}
