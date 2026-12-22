// The user's own version of a workflow, kept when approving a waiting version replaces it. The
// copies live outside the library's files, so none is ever read as a workflow, and each carries
// what an Undo needs to put the approval back as it was.

import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, open, readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { MAX_CONFIG_BACKUPS } from '../config-backup'
import { renameWithRetry, writeFileAtomic } from '../storage'

/** Sorts by time: the newest copies are kept. */
const COPY_ID = /^\d{15}-[0-9a-f]{8}$/

/** The library's state as it was before the approval, as JSON. */
export interface ReplacedState {
  /** The hash of the version that took the file's place. */
  by: string
  record: unknown
  pins: unknown
  /** The version approved before, which the replaced file may differ from. */
  approvedText: string | null
}

export class ReplacedCopies {
  constructor(
    private readonly dir: string,
    private readonly now: () => number,
  ) {}

  /** Copies `file` byte for byte and resolves to the copy's id; nothing is left when it fails. */
  async keep(workflowId: string, file: string, state: ReplacedState): Promise<string> {
    const at = String(Math.trunc(this.now())).padStart(15, '0')
    const copyId = `${at}-${randomBytes(4).toString('hex')}`
    try {
      await mkdir(path.join(this.dir, workflowId), { recursive: true })
      const bytes = await readFile(file)
      const handle = await open(this.fileOf(workflowId, copyId), 'wx')
      try {
        await handle.writeFile(bytes)
        await handle.sync()
      } finally {
        await handle.close()
      }
      await writeFileAtomic(this.stateOf(workflowId, copyId), JSON.stringify(state))
    } catch (error) {
      await this.drop(workflowId, copyId).catch(() => {})
      throw error
    }
    return copyId
  }

  /** Whether `file` still holds what the copy does. */
  async matches(workflowId: string, copyId: string, file: string): Promise<boolean> {
    const [copy, current] = await Promise.all([
      readFile(this.fileOf(workflowId, copyId)),
      readFile(file).catch(() => null),
    ])
    return current !== null && copy.equals(current)
  }

  /** What the copy was kept with; null once it is gone or does not read. */
  async state(workflowId: string, copyId: string): Promise<ReplacedState | null> {
    if (!COPY_ID.test(copyId)) return null
    try {
      const raw = JSON.parse(
        await readFile(this.stateOf(workflowId, copyId), 'utf8'),
      ) as Partial<ReplacedState> | null
      if (typeof raw?.by !== 'string') return null
      return {
        by: raw.by,
        record: raw.record,
        pins: raw.pins,
        approvedText: typeof raw.approvedText === 'string' ? raw.approvedText : null,
      }
    } catch {
      return null
    }
  }

  /** Puts the copy in place of `target`, whole or not at all. */
  async putBack(workflowId: string, copyId: string, target: string): Promise<void> {
    const temp = `${target}.tmp`
    try {
      await copyFile(this.fileOf(workflowId, copyId), temp)
      await renameWithRetry(temp, target)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }

  /** Keeps the newest copies of a workflow, as many as Kettu keeps of an agent's config. */
  async prune(workflowId: string): Promise<void> {
    const names = await readdir(path.join(this.dir, workflowId)).catch((): string[] => [])
    const ids = [...new Set(names.map((name) => name.split('.')[0]!))]
      .filter((id) => COPY_ID.test(id))
      .sort()
    for (const id of ids.slice(0, -MAX_CONFIG_BACKUPS)) await this.drop(workflowId, id)
  }

  async drop(workflowId: string, copyId: string): Promise<void> {
    await rm(this.fileOf(workflowId, copyId), { force: true })
    await rm(this.stateOf(workflowId, copyId), { force: true })
  }

  /** Drops every copy of a workflow that left the library. */
  async dropAll(workflowId: string): Promise<void> {
    await rm(path.join(this.dir, workflowId), { recursive: true, force: true })
  }

  private fileOf(workflowId: string, copyId: string): string {
    return path.join(this.dir, workflowId, `${copyId}.yaml`)
  }

  private stateOf(workflowId: string, copyId: string): string {
    return path.join(this.dir, workflowId, `${copyId}.json`)
  }
}
