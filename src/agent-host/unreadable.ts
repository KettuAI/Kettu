// What did not read of one of the host's JSON files. The original is copied before anything is
// written over it, and the entries themselves are kept in a file beside it: each start tries them
// again, so those a newer version wrote come back with it, and until then nothing is cleaned up
// because what they stand for seems to be gone. Only a damaged file ever gets one of these.

import { append } from '@shared/append'
import { constants } from 'node:fs'
import { copyFile, link, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { UnreadableKind, UnreadableNotice } from '@shared/unreadable'
import { corruptName, writeFileAtomic, type LogFn } from './storage'

/** An entry of the file's list `list` as it was found. */
export interface UnreadableEntry {
  list: string
  value: unknown
}

interface Copy {
  /** Beside the original. */
  name: string
  kind: UnreadableKind
  /** Null when nothing of the original read. */
  entries: number | null
  told?: true
}

const VERSION = 1

const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isCopy = (value: unknown): value is Copy =>
  isRecord(value) &&
  typeof value.name === 'string' &&
  path.basename(value.name) === value.name &&
  typeof value.kind === 'string' &&
  (value.entries === null || typeof value.entries === 'number')

const isEntry = (value: unknown): value is UnreadableEntry =>
  isRecord(value) && typeof value.list === 'string' && 'value' in value

const idOf = (value: unknown): string | null =>
  isRecord(value) && typeof value.id === 'string' && value.id !== '' ? value.id : null

const keyOf = (entry: UnreadableEntry): string => `${entry.list}\n${JSON.stringify(entry.value)}`

export class UnreadableEntries {
  private copies: Copy[] = []
  private entries: UnreadableEntry[] = []
  /** Live notices for files that could not be read and were left untouched this run. */
  private untouched: UnreadableNotice[] = []
  private readonly untouchedSeen = new Set<string>()
  /** Written by a newer version, so this one leaves it alone. */
  private newer = false
  private readonly stateFile: string
  private readonly dir: string

  constructor(
    /** The file whose entries these are. */
    private readonly file: string,
    private readonly kind: UnreadableKind,
    private readonly log: LogFn,
    private readonly now: () => number = Date.now,
  ) {
    this.dir = path.dirname(file)
    this.stateFile = path.join(this.dir, `${path.basename(file, '.json')}-unreadable.json`)
  }

  async load(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.stateFile, 'utf8')
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return
      throw error
    }
    let state: unknown
    try {
      state = JSON.parse(text)
    } catch {
      state = null
    }
    if (isRecord(state) && typeof state.version === 'number' && state.version > VERSION) {
      this.newer = true
      return
    }
    if (!isRecord(state) || !Array.isArray(state.copies) || !Array.isArray(state.entries)) {
      const aside = await this.copyOf(this.stateFile)
      this.copies = [{ name: path.basename(aside), kind: this.kind, entries: null }]
      await this.write()
      return
    }
    this.entries = state.entries.filter(isEntry)
    // A copy the user removed is dealt with, and holds nothing back any more.
    const there = await Promise.all(
      state.copies.filter(isCopy).map(async (copy) => ((await this.exists(copy)) ? [copy] : [])),
    )
    this.copies = there.flat()
  }

  /** Whether something of the file is missing from what was read of it, now or in an earlier run. */
  get any(): boolean {
    return this.entries.length > 0 || this.lost
  }

  private get lost(): boolean {
    return (
      this.newer ||
      this.untouched.length > 0 ||
      this.copies.some((c) => c.kind === this.kind && c.entries === null)
    )
  }

  /** Records that the file itself could not be read and was left untouched this run. */
  noteUntouched(id = `${path.basename(this.file)}:unreadable`): void {
    if (this.untouched.some((item) => item.id === id)) return
    this.untouched.push({ id, kind: this.kind, entries: null, copy: this.file, untouched: true })
  }

  /** Clears transient untouched notices once a later load reads the file. */
  clearUntouched(): void {
    this.untouched = []
    this.untouchedSeen.clear()
  }

  /** Whether the entry with this id, which was not read, may be one of these. */
  mayHold(id: string): boolean {
    return this.lost || this.entries.some(({ value }) => (idOf(value) ?? id) === id)
  }

  /** `data` with the entries kept from earlier runs back in their lists, to be read again. */
  join(data: Record<string, unknown>): Record<string, unknown> {
    const joined = { ...data }
    for (const { list, value } of this.entries) {
      const items = joined[list]
      if (!Array.isArray(items)) continue
      const id = idOf(value)
      if (id !== null && items.some((item) => idOf(item) === id)) continue
      joined[list] = [...(items as unknown[]), value]
    }
    return joined
  }

  /**
   * Takes what did not read of the joined data, copying the file first when some of it is new.
   * `changed`: the file is to be written as it was read, and `finish` called once it is. Throws
   * when the file could not be kept, and then nothing may be written over it.
   */
  async settle(
    left: readonly UnreadableEntry[],
  ): Promise<{ changed: boolean; finish: () => Promise<void> }> {
    const known = new Set(this.entries.map(keyOf))
    const still = new Set(left.map(keyOf))
    const fresh = left.filter((entry) => !known.has(keyOf(entry)))
    const readNow = this.entries.some((entry) => !still.has(keyOf(entry)))
    if (fresh.length > 0) {
      const copy = await this.keep(fresh.length)
      append(this.entries, fresh)
      await this.write()
      this.log(
        'error',
        `${fresh.length} entries of ${path.basename(this.file)} could not be read and were left out; the original is kept as ${path.basename(copy)}`,
      )
    }
    return {
      changed: fresh.length > 0 || readNow,
      finish: async () => {
        if (!readNow) return
        this.entries = this.entries.filter((entry) => still.has(keyOf(entry)))
        await this.write()
      },
    }
  }

  /**
   * `settle` for a file whose store writes what read with `write`, which says whether it reached
   * the disk. False when the original could not be kept, so nothing may be written over it.
   */
  async settleWith(
    left: readonly UnreadableEntry[],
    write: () => Promise<boolean>,
  ): Promise<boolean> {
    try {
      const { changed, finish } = await this.settle(left)
      if (changed && (await write())) await finish()
      return true
    } catch (error) {
      this.log('error', `${this.file} could not be kept, so it is not written: ${String(error)}`)
      return false
    }
  }

  /** Nothing of the file read: copies it and returns the copy's path. */
  async lose(): Promise<string> {
    const copy = await this.keep(null)
    await this.write()
    return copy
  }

  /** Takes on the copies of a damaged database, which names them `<file>.corrupt-<time>`. */
  async noteDatabase(name: string, kind: UnreadableKind): Promise<void> {
    const found = (await readdir(this.dir).catch(() => [])).filter(
      (item) =>
        item.startsWith(`${name}.corrupt-`) &&
        !/-(?:wal|shm)$/.test(item) &&
        !this.copies.some((copy) => copy.name === item),
    )
    if (found.length === 0) return
    this.copies.push(...found.map((item) => ({ name: item, kind, entries: null })))
    await this.write()
  }

  /** What the user has not been told of yet. */
  notices(): UnreadableNotice[] {
    return [
      ...this.copies
        .filter((copy) => !copy.told)
        .map(({ name, kind, entries }) => ({
          id: name,
          kind,
          entries,
          copy: path.join(this.dir, name),
        })),
      ...this.untouched.filter((notice) => !this.untouchedSeen.has(notice.id)),
    ]
  }

  async seen(ids: ReadonlySet<string>): Promise<void> {
    for (const notice of this.untouched) {
      if (ids.has(notice.id)) this.untouchedSeen.add(notice.id)
    }
    const told = this.copies.filter((copy) => !copy.told && ids.has(copy.name))
    if (told.length === 0) return
    for (const copy of told) copy.told = true
    await this.write()
  }

  private async keep(entries: number | null): Promise<string> {
    const copy = await this.copyOf(this.file)
    const name = path.basename(copy)
    if (!this.copies.some((item) => item.name === name)) {
      this.copies.push({ name, kind: this.kind, entries })
    }
    return copy
  }

  private exists(copy: Copy): Promise<boolean> {
    return stat(path.join(this.dir, copy.name)).then(
      () => true,
      (error: unknown) => errorCode(error) !== 'ENOENT',
    )
  }

  /** A copy of `file` beside it: the one an earlier start made of the same bytes, or a new one. */
  private async copyOf(file: string): Promise<string> {
    const bytes = await readFile(file)
    for (const name of await readdir(this.dir)) {
      if (!name.startsWith(`${path.basename(file)}.corrupt-`)) continue
      const earlier = path.join(this.dir, name)
      const same = await stat(earlier)
        .then(async (info) => info.size === bytes.length && bytes.equals(await readFile(earlier)))
        .catch(() => false)
      if (same) return earlier
    }
    for (let at = this.now(); ; at++) {
      const target = corruptName(file, at)
      try {
        // The host replaces its files and never writes into them, so a link keeps these bytes,
        // also on a full disk.
        await link(file, target)
        return target
      } catch (error) {
        if (errorCode(error) === 'EEXIST') continue
      }
      try {
        await copyFile(file, target, constants.COPYFILE_EXCL)
        return target
      } catch (error) {
        if (errorCode(error) === 'EEXIST') continue
        await rm(target, { force: true }).catch(() => {})
      }
      await rename(file, target)
      return target
    }
  }

  private async write(): Promise<void> {
    if (this.newer) return
    const state = { version: VERSION, copies: this.copies, entries: this.entries }
    // The copy is there either way; a later write of this has it all again.
    await writeFileAtomic(this.stateFile, `${JSON.stringify(state)}\n`).catch((error: unknown) =>
      this.log('error', `Could not write ${this.stateFile}: ${(error as Error).message}`),
    )
  }
}

/** Marks the notices in `seen` as told, and returns those that are not. */
export async function unreadableNotices(
  sources: readonly (UnreadableEntries | undefined)[],
  seen: readonly string[] = [],
): Promise<UnreadableNotice[]> {
  const ids = new Set(seen)
  const known = sources.filter((source) => source !== undefined)
  for (const source of known) await source.seen(ids)
  return known.flatMap((source) => source.notices())
}
