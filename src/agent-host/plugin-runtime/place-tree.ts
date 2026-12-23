// The folders of a plugin's calls: what is in them, found by name or by content, and entries made,
// moved, copied and deleted. A link is moved, copied and deleted as the link it is.

import { constants, type BigIntStats } from 'node:fs'
import {
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  rename as renameEntry,
  rm,
  stat,
  symlink,
  unlink,
} from 'node:fs/promises'
import { atomicWriteTempPathFor, writeAll, type FilesService } from '../files'
import { textBytes } from './agent-texts'
import { isGitFolder, isGitName } from './git-folder'
import { CONTENT_JSON_CHARS } from './place-files'
import {
  FileError,
  fileError,
  grants,
  placeWord,
  reachOf,
  shownPath,
  type PlacePaths,
} from './place-paths'
import type { Spot } from './places'
import type { Held, Look } from './protected-paths'

/** `outside` is a link that leads out of the project or session, which no call follows. */
export type EntryKind = 'file' | 'folder' | 'other' | 'outside'

export interface EntryInfo {
  /** To pass on as `path`. */
  path: string
  kind: EntryKind
  /** In bytes; null for anything but a file. */
  size: number | null
  /** When it was last changed, in milliseconds since 1970. */
  modifiedAt: number
  /** Whether the entry is a link. */
  link: boolean
}

export interface ListedEntry extends Partial<Omit<EntryInfo, 'path' | 'kind'>> {
  path: string
  kind: EntryKind
}

export interface Page<T> {
  items: T[]
  nextCursor: string | null
}

export interface FileMatch {
  path: string
  /** For a search of contents: the line, counted from 1, and its text around the match. */
  line?: number
  text?: string
}

interface OpenBelow {
  /** Whether a list may name it. */
  open(relative: string): Promise<boolean>
  /** Whether what is in it may be given out, which asks which file it really is. */
  readable(relative: string): Promise<boolean>
}

type Lists = Pick<FilesService, 'exclusive' | 'list' | 'search'>

const STAT_BATCH = 64
const COPY_CHUNK_BYTES = 1024 * 1024
/** The most lines one search of contents goes through, all its pages together. */
export const SEARCH_MATCHES_MAX = 10_000

export class PlaceTree {
  constructor(
    private readonly paths: PlacePaths,
    private readonly files: () => Lists,
    private readonly trash: (paths: string[]) => Promise<void>,
    private readonly rename: (from: string, to: string) => Promise<void> = renameEntry,
  ) {}

  /** What is at `spot`; null when nothing is. */
  async stat(spot: Spot): Promise<EntryInfo | null> {
    if (spot.path === '') {
      const real = await this.paths.existing(spot)
      return this.describe(spot, real, spot.shown)
    }
    const cut = spot.path.lastIndexOf('/')
    const folder = { ...spot, path: cut < 0 ? '' : spot.path.slice(0, cut) }
    const above = await this.paths.walk(folder)
    const real = this.paths.p.join(above.real, ...above.missing, spot.path.slice(cut + 1))
    await this.paths.allow(spot, real)
    return above.missing.length > 0 ? null : this.describe(spot, real, spot.shown)
  }

  private async describe(spot: Spot, real: string, shown: string): Promise<EntryInfo | null> {
    let info: BigIntStats
    try {
      info = await lstat(real, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw fileError(error, shown)
    }
    const link = info.isSymbolicLink()
    const about = (kind: EntryKind, of: BigIntStats): EntryInfo => ({
      path: shown,
      kind,
      size: kind === 'file' ? Number(of.size) : null,
      modifiedAt: Number(of.mtimeMs),
      link,
    })
    if (!link) return about(kindOf(info), info)
    const target = await this.paths.real(real).catch(() => null)
    if (target === null) return about('other', info)
    try {
      await this.paths.allow(spot, target)
      const led = await stat(target, { bigint: true })
      return about(kindOf(led), led)
    } catch {
      return about('outside', info)
    }
  }

  /** What is directly in the folder at `spot`, by name, after the name `cursor`. */
  async list(spot: Spot, limit: number, cursor: string | null): Promise<Page<ListedEntry>> {
    const real = await this.paths.existing(spot)
    let names: string[]
    try {
      names = await readdir(real)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') throw notFolder(spot)
      throw fileError(error, spot.shown)
    }
    const { open } = await this.openBelow(spot, real)
    const left = (await kept(names, (name) => open(name)))
      .sort(byCodeUnit)
      .filter((name) => cursor === null || name > cursor)
    const items: ListedEntry[] = []
    const page = new PageSize()
    let last: string | null = null
    for (let from = 0; from < left.length && items.length < limit; from += STAT_BATCH) {
      const batch = left.slice(from, from + Math.min(STAT_BATCH, limit - items.length))
      const infos = await Promise.all(
        batch.map((name) =>
          this.describe(spot, this.paths.p.join(real, name), this.paths.below(spot, name)).catch(
            () => null,
          ),
        ),
      )
      for (const [index, info] of infos.entries()) {
        if (info && !page.takes(info)) return { items, nextCursor: last }
        if (info) items.push(info)
        last = batch[index]!
      }
    }
    return { items, nextCursor: last !== null && left.at(-1) !== last ? last : null }
  }

  /**
   * Every file below the folder at `spot` as the Files pane lists them, without what Git ignores,
   * with the folders that are empty; `more` when there are more than the pane lists.
   */
  async listAll(
    spot: Spot,
    limit: number,
    cursor: string | null,
  ): Promise<Page<ListedEntry> & { more: boolean }> {
    const all = await this.everything(spot)
    const page = pageAfter(all.entries, limit, cursor, 6 * spot.shown.length)
    return {
      items: page.items.map(({ path, kind }) => ({ path: this.paths.below(spot, path), kind })),
      nextCursor: page.nextCursor,
      more: all.more,
    }
  }

  private async everything(
    spot: Spot,
  ): Promise<{ entries: { path: string; kind: 'file' | 'folder' }[]; more: boolean }> {
    const { real, open } = await this.folder(spot)
    let list
    try {
      list = await this.files().list(real)
    } catch (error) {
      throw fileError(error, spot.shown)
    }
    const all = [
      ...list.paths.map((path) => ({ path, kind: 'file' as const })),
      ...list.folders.map((path) => ({ path, kind: 'folder' as const })),
    ]
    const entries = await kept(all, ({ path }) => open(path))
    return { entries: entries.sort((a, b) => byCodeUnit(a.path, b.path)), more: list.truncated }
  }

  /** The files whose path below `spot` holds `query`, ignoring case. */
  async searchNames(
    spot: Spot,
    query: string,
    limit: number,
    cursor: string | null,
  ): Promise<Page<FileMatch> & { more: boolean }> {
    const needle = query.toLowerCase()
    const all = await this.everything(spot)
    const page = pageAfter(
      all.entries.filter(
        ({ path, kind }) => kind === 'file' && path.toLowerCase().includes(needle),
      ),
      limit,
      cursor,
      6 * spot.shown.length,
    )
    return {
      items: page.items.map(({ path }) => ({ path: this.paths.below(spot, path) })),
      nextCursor: page.nextCursor,
      more: all.more,
    }
  }

  /** The lines below `spot` that hold `query`, ignoring case, from the match numbered `from`. */
  async searchContent(
    spot: Spot,
    query: string,
    limit: number,
    from: number,
  ): Promise<Page<FileMatch> & { more: boolean }> {
    const { real, readable } = await this.folder(spot)
    const wanted = Math.min(from + limit, SEARCH_MATCHES_MAX)
    let found
    try {
      found = await this.files().search(real, query, wanted + 1)
    } catch (error) {
      throw fileError(error, spot.shown)
    }
    const items: FileMatch[] = []
    const size = new PageSize()
    let at = from
    for (; at < Math.min(found.matches.length, wanted); at++) {
      const match = found.matches[at]!
      if (!(await readable(match.path))) continue
      const item = { path: this.paths.below(spot, match.path), line: match.line, text: match.text }
      if (!size.takes(item)) break
      items.push(item)
    }
    const left = at < found.matches.length
    return {
      items,
      nextCursor: left && at < SEARCH_MATCHES_MAX ? String(at) : null,
      // Either past the last page, or files too large or too many to look into.
      more: found.truncated && (!left || at >= SEARCH_MATCHES_MAX),
    }
  }

  /** The folder at `spot`, and which paths below it may be named, and which read. */
  private async folder(spot: Spot): Promise<{ real: string } & OpenBelow> {
    const real = await this.paths.existing(spot)
    if (!(await stat(real).catch(() => null))?.isDirectory()) throw notFolder(spot)
    return { real, ...(await this.openBelow(spot, real)) }
  }

  private async openBelow(spot: Spot, real: string): Promise<OpenBelow> {
    const look = await this.paths.closed.look()
    const own = spot.place?.root ?? null
    const at = (relative: string): string => this.paths.p.join(real, ...relative.split('/'))
    const git = (relative: string): boolean => relative.split('/').some(isGitName)
    return {
      open: async (relative) => !git(relative) && !(await look.closesName(at(relative), own)),
      readable: async (relative) => !git(relative) && !(await look.closes(at(relative), own)),
    }
  }

  /** Makes the folder at `spot` and those above it; false when it was there. */
  async mkdir(spot: Spot): Promise<boolean> {
    const { real, missing } = await this.paths.walk(spot)
    await this.paths.allow(spot, this.paths.p.join(real, ...missing))
    if (missing.length === 0) {
      if ((await stat(real)).isDirectory()) return false
      throw new FileError(`There is already a file at ${shownPath(spot.shown)}`)
    }
    await this.paths.makeFolders(spot, real, missing)
    return true
  }

  /** Moves the entry at `from` to `to`, where nothing may be unless `replace` lets a file go. */
  async move(from: Spot, to: Spot, replace: boolean): Promise<void> {
    const source = await this.paths.entry(from)
    await this.paths.allowChange(from, source.real, { folder: source.info.isDirectory() })
    await this.whole(from, source, { change: true })
    await this.arrive(from, to, source, replace, async (target) => {
      await this.paths.between(source.real)
      if (!(await this.paths.stays(source.real, source.info))) throw this.paths.changed(from)
      try {
        await this.rename(source.real, target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        // Another disk: it is there in full before it goes here.
        await this.copyWhole(from, to, source, target, { replace, all: true })
        await rm(source.real, { recursive: true, force: true })
        return
      }
      const now = await lstat(target, { bigint: true })
      if (
        now.ino === source.info.ino &&
        (await this.paths.steady(target)) &&
        !(await this.refusal(from, to, { real: target, info: now }, target))
      ) {
        return
      }
      // A folder above one of the two became a link just then, or what must not be there was put
      // in the file or folder: what was moved goes back.
      await this.rename(target, source.real).catch(() => {})
      throw this.paths.changed(from)
    })
  }

  /** Copies the entry at `from` to `to`; the repositories' own folders in it stay behind. */
  async copy(from: Spot, to: Spot, replace: boolean): Promise<void> {
    const source = await this.paths.entry(from)
    if (source.info.isDirectory() && (await isGitFolder(source.real))) {
      throw new FileError(`${shownPath(from.shown)} is a repository's own folder, not one to copy`)
    }
    await this.whole(from, source, { change: false })
    await this.arrive(from, to, source, replace, (target) =>
      this.copyWhole(from, to, source, target, { replace, all: false }),
    )
  }

  /** Copies an entry, and takes back what it made of a folder it could not copy in full. */
  private async copyWhole(
    from: Spot,
    to: Spot,
    source: { real: string; info: BigIntStats },
    target: string,
    options: { replace: boolean; all: boolean },
  ): Promise<void> {
    try {
      const look = await this.paths.closed.look()
      await this.copyEntry(from, to, source.real, source.info, target, { ...options, look })
    } catch (error) {
      if (source.info.isDirectory() && (await this.paths.steady(target))) {
        await rm(target, { recursive: true, force: true }).catch(() => {})
      }
      throw error
    }
  }

  /** Moves the entry at `spot` to the system's trash; false when nothing is there. */
  async delete(spot: Spot): Promise<boolean> {
    if (spot.path !== '' && (await this.stat(spot)) === null) return false
    const source = await this.paths.entry(spot)
    await this.paths.allowChange(spot, source.real, { folder: source.info.isDirectory() })
    await this.whole(spot, source, { change: true })
    await this.files().exclusive(spot.root, [source.real], async () => {
      await this.paths.between(source.real)
      if (!(await this.paths.stays(source.real, source.info))) throw this.paths.changed(spot)
      try {
        await this.trash([source.real])
      } catch {
        throw new FileError(`The system could not move ${shownPath(spot.shown)} to the trash`)
      }
    })
    return true
  }

  /**
   * Refuses a folder that a closed one, or the place itself, is in, and for a `change` one that
   * holds what starts programs or an agent reads by itself, or a link that stands for one.
   */
  private async whole(
    spot: Spot,
    source: { real: string; info: BigIntStats },
    { change }: { change: boolean },
  ): Promise<void> {
    const look = await this.paths.closed.look()
    if (change && source.info.isSymbolicLink()) {
      if (await look.lands(source.real, reachOf(spot), 'goes')) {
        throw notWhole(spot, 'starts')
      }
    }
    if (!source.info.isDirectory()) return
    if (spot.folders.some((folder) => this.paths.contains(source.real, folder))) {
      throw new FileError(`This cannot be done to the ${placeWord(spot)} folder itself`)
    }
    let held: Held | null
    try {
      held = await look.holds(source.real, change ? reachOf(spot) : undefined)
    } catch (error) {
      throw fileError(error, spot.shown)
    }
    if (held) throw notWhole(spot, held)
  }

  /** Why a plugin may not put the entry `source` at `target`; null when it may. */
  private async refusal(
    from: Spot,
    to: Spot,
    source: { real: string; info: BigIntStats },
    target: string,
  ): Promise<FileError | null> {
    const look = await this.paths.closed.look()
    const { real, info } = source
    if (info.isSymbolicLink()) {
      return (await look.lands(target, reachOf(to), 'comes')) ? notThere(from, to) : null
    }
    const refused = await look.brings(real, target, reachOf(to), { folder: info.isDirectory() })
    if (refused === null || refused === 'closed') return refused && notThere(from, to)
    const below = this.paths.p.relative(real, refused.file).split(this.paths.p.sep).join('/')
    return grants(below === '' ? from.shown : this.paths.below(from, below), refused.grant)
  }

  private async arrive(
    from: Spot,
    to: Spot,
    source: { real: string; info: BigIntStats },
    replace: boolean,
    put: (target: string) => Promise<void>,
  ): Promise<void> {
    const cut = to.path.lastIndexOf('/')
    const name = to.path.slice(cut + 1)
    if (name === '') throw new FileError('to must name the new path, not a folder to put it in')
    const above = await this.paths.walk({ ...to, path: cut < 0 ? '' : to.path.slice(0, cut) })
    const wanted = this.paths.p.join(above.real, ...above.missing, name)
    await this.paths.allowChange(to, wanted, { folder: source.info.isDirectory() })
    if (source.info.isDirectory() && this.paths.contains(source.real, wanted)) {
      if (source.real !== wanted && !(await same(wanted, source.info))) {
        throw new FileError(`${shownPath(to.shown)} is inside the folder itself`)
      }
    }
    const refused = await this.refusal(from, to, source, wanted).catch((error: unknown) =>
      fileError(error, from.shown),
    )
    if (refused) throw refused
    const { real: folder, made } = await this.paths.makeFolders(to, above.real, above.missing)
    const target = this.paths.p.join(folder, name)
    try {
      await this.files().exclusive(to.root, [source.real, target], async () => {
        const there = await lstat(target, { bigint: true }).catch(() => null)
        // The same entry is there when only the case of its name changes.
        const itself = there?.ino === source.info.ino && there.dev === source.info.dev
        if (there && !itself && !(replace && there.isFile() && source.info.isFile())) {
          throw new FileError(`There is already something at ${shownPath(to.shown)}`)
        }
        if (itself && source.real === target) {
          throw new FileError(`${shownPath(to.shown)} is where it already is`)
        }
        if (!(await this.paths.steady(target))) throw this.paths.changed(to)
        await put(target)
      })
    } catch (error) {
      await this.paths.removeMade(made)
      throw fileError(error, from.shown)
    }
  }

  /** `all` is for what is removed afterwards: it leaves nothing behind without saying so. */
  private async copyEntry(
    from: Spot,
    to: Spot,
    real: string,
    info: BigIntStats,
    target: string,
    options: { replace: boolean; all: boolean; look: Look },
  ): Promise<void> {
    const { replace, all, look } = options
    if (!(await this.paths.steady(target))) throw this.paths.changed(to)
    if (info.isSymbolicLink()) {
      await symlink(await readlink(real), target)
      return
    }
    if (info.isFile()) return this.copyFile(from, to, real, target, { replace, look })
    const names = info.isDirectory() ? await readdir(real) : null
    // A pipe or a socket is nothing to copy, and Git's own folders are its business.
    if (names === null || names.some(isGitName) || (await isGitFolder(real))) {
      if (all) {
        throw new FileError(
          `${shownPath(from.shown)} cannot go to another disk: it holds a Git repository, or something that is neither a file nor a folder`,
        )
      }
      if (names === null || !names.some(isGitName)) return
    }
    await mkdir(target)
    for (const name of names) {
      if (isGitName(name)) continue
      const at = this.paths.p.join(real, name)
      const child = await lstat(at, { bigint: true })
      const next = this.paths.p.join(target, name)
      // Asked of each entry, since it may have come meanwhile, or be a closed folder mounted here.
      // A link is copied as one, and gives nothing of what it leads to.
      if (!child.isSymbolicLink() && (await look.closes(at, from.place?.root ?? null))) {
        throw notWhole(from, 'closed')
      }
      if (await look.lands(next, reachOf(to), child.isSymbolicLink() ? 'comes' : null)) {
        throw notThere(from, to)
      }
      await this.copyEntry(from, to, at, child, next, { ...options, replace: false })
    }
  }

  private async copyFile(
    from: Spot,
    to: Spot,
    real: string,
    target: string,
    { replace, look }: { replace: boolean; look: Look },
  ): Promise<void> {
    const { handle: source, info } = await this.paths.open(from, real, constants.O_RDONLY)
    // Beside its place until it is whole, so that nobody reads half a file.
    const temp = atomicWriteTempPathFor(target, this.paths.platform)
    try {
      const copy = await open(temp, 'wx+', Number(info.mode) & 0o777)
      try {
        await this.paths.verify(to, copy, temp)
        const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES)
        for (let at = 0; ;) {
          const { bytesRead } = await source.read(buffer, 0, buffer.length, at)
          if (bytesRead === 0) break
          await writeAll(copy, buffer.subarray(0, bytesRead), at)
          at += bytesRead
        }
        // Read from the copy, since the file may have changed since it was looked at.
        await this.paths.allowText(to, target, () => textBytes(copy), look)
      } finally {
        await copy.close()
      }
      if (!(await this.paths.steady(target))) throw this.paths.changed(to)
      if (!replace && (await lstat(target).catch(() => null))) {
        throw Object.assign(new Error('exists'), { code: 'EEXIST' })
      }
      await renameEntry(temp, target)
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    } finally {
      await source.close().catch(() => {})
    }
  }
}

function kindOf(info: BigIntStats): 'file' | 'folder' | 'other' {
  return info.isFile() ? 'file' : info.isDirectory() ? 'folder' : 'other'
}

async function same(target: string, info: BigIntStats): Promise<boolean> {
  const now = await lstat(target, { bigint: true }).catch(() => null)
  return now !== null && now.ino === info.ino && now.dev === info.dev
}

function notFolder(spot: Spot): FileError {
  return new FileError(`${shownPath(spot.shown)} is not a folder`)
}

function notWhole(spot: Spot, held: Held): FileError {
  const at = shownPath(spot.shown)
  return new FileError(
    held === 'closed'
      ? `${at} holds something that is not open to plugins, so it cannot be moved, copied or deleted as a whole`
      : `${at} holds something no file call may change, so it cannot be moved or deleted as a whole: the system, a shell, Git or an agent reads or runs it by itself. A plugin that needs to uses process.run`,
  )
}

function notThere(from: Spot, to: Spot): FileError {
  return new FileError(
    `${shownPath(from.shown)} has something that no file call may put where ${shownPath(to.shown)} is: it is closed to plugins there, the system, a shell, Git or an agent would read or run it by itself, or it is a link among the skills, commands or roles of an agent, where what it leads to can be copied instead. A plugin that needs to uses process.run`,
  )
}

/** The items for which `test` holds, asked of all at once. */
async function kept<T>(items: readonly T[], test: (item: T) => Promise<boolean>): Promise<T[]> {
  const keep = await Promise.all(items.map(test))
  return items.filter((_, index) => keep[index])
}

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Counts what a page's entries take, so that it crosses to the plugin whole. */
class PageSize {
  private used = 0

  /** `extra` is what each entry takes beyond itself, such as the folder its path starts with. */
  constructor(private readonly extra = 0) {}

  takes(item: unknown): boolean {
    this.used += JSON.stringify(item).length + this.extra + 1
    return this.used <= CONTENT_JSON_CHARS
  }
}

/** The entries whose path comes after `cursor`, up to `limit` and what one answer holds. */
function pageAfter<T extends { path: string }>(
  all: readonly T[],
  limit: number,
  cursor: string | null,
  extra: number,
): Page<T> {
  const start = cursor === null ? 0 : all.findIndex((item) => item.path > cursor)
  if (start < 0) return { items: [], nextCursor: null }
  const size = new PageSize(extra)
  const items: T[] = []
  for (const item of all.slice(start, start + limit)) {
    if (!size.takes(item)) break
    items.push(item)
  }
  const more = start + items.length < all.length
  return { items, nextCursor: more && items.length > 0 ? items.at(-1)!.path : null }
}
