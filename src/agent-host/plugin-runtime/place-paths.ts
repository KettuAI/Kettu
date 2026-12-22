// From a path a plugin named to the real one on disk: walked one name at a time, so that a link
// that leaves the place is stopped where it leaves, and checked again on the open file, so that a
// link put there in between is not followed either.

import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readlink, realpath, rmdir, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { canonicalizePath, isInside, pathKey, samePath } from '../paths'
import { grantIn } from './agent-texts'
import { insideGitFolder, isGitName, isHeadName } from './git-folder'
import { within, type Spot } from './places'
import {
  DECIDES_MESSAGE,
  PROTECTED_MESSAGE,
  STARTS_MESSAGE,
  type Look,
  type ProtectedPaths,
  type Reach,
} from './protected-paths'

/** An error the plugin's author reads: it names the path as they gave it, never where it is. */
export class FileError extends Error {}

const SHOWN_CHARS = 300

export function shownPath(shown: string): string {
  return shown.length > SHOWN_CHARS ? `${shown.slice(0, SHOWN_CHARS)}…` : shown
}

/** What the system said, without the absolute path its own message holds. */
export function fileError(error: unknown, shown: string): Error {
  if (error instanceof FileError) return error
  const at = shownPath(shown)
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  switch (code) {
    case 'ENOENT':
      return new FileError(`There is nothing at ${at}`)
    case 'ENOTDIR':
      return new FileError(`${at} goes through something that is not a folder`)
    case 'EISDIR':
      return new FileError(`${at} is a folder`)
    case 'EEXIST':
    case 'ENOTEMPTY':
      return new FileError(`There is already something at ${at}`)
    case 'EACCES':
    case 'EPERM':
      return new FileError(`The system does not let Kettu use ${at}`)
    case 'ELOOP':
      return new FileError(`${at} is a link that leads nowhere`)
    case 'EROFS':
      return new FileError(`${at} is on a disk that cannot be written to`)
    case 'ENOSPC':
    case 'EDQUOT':
      return new FileError('The disk is full')
    case 'ENAMETOOLONG':
      return new FileError(`${at} is too long a name`)
    case 'EBUSY':
    case 'ETXTBSY':
      return new FileError(`${at} is in use by another program`)
    default:
      return new FileError(`Could not use ${at} (${code ?? 'unknown error'})`)
  }
}

export interface PlacePathsOptions {
  /** Runs between a path's check and its use, for the tests that put a link there. */
  between?(real: string): Promise<void>
}

/** What a path leads to: the real path of as much of it as exists, and the names that do not. */
export interface Walked {
  real: string
  missing: string[]
}

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'

export class PlacePaths {
  readonly p: path.PlatformPath

  constructor(
    readonly platform: Platform,
    readonly closed: ProtectedPaths,
    private readonly options: PlacePathsOptions = {},
  ) {
    this.p = platform === 'win32' ? path.win32 : path.posix
  }

  between(real: string): Promise<void> {
    return this.options.between?.(real) ?? Promise.resolve()
  }

  /** Throws unless a plugin may reach the real path `real` through `spot`. */
  async allow(spot: Spot, real: string): Promise<void> {
    const at = shownPath(spot.shown)
    if (!within(real, spot.folders, this.platform)) {
      throw new FileError(`${at} leads out of the ${placeWord(spot)} through a link`)
    }
    if (this.inGit(spot, real)) {
      throw new FileError(`${at} is in a .git folder, which only the git calls reach`)
    }
    if (await (await this.closed.look()).closes(real, ownRoot(spot))) {
      throw new FileError(`${at} ${PROTECTED_MESSAGE}`)
    }
  }

  /**
   * Throws unless a plugin may make, change or remove the entry at the real path `real` too, which
   * is a file unless `folder` says otherwise.
   */
  async allowChange(spot: Spot, real: string, { folder = false } = {}): Promise<void> {
    await this.allow(spot, real)
    const at = shownPath(spot.shown)
    if (!folder && isHeadName(this.p.basename(real))) {
      throw new FileError(
        `${at} cannot be written: Git takes a folder with a HEAD for a repository`,
      )
    }
    if (await insideGitFolder(this.p.dirname(real), this.platform)) {
      throw new FileError(`${at} is in a repository's own folder, which only the git calls change`)
    }
    const look = await this.closed.look()
    if (await look.starts(real, reachOf(spot))) throw new FileError(`${at} ${STARTS_MESSAGE}`)
    if (await look.decides(real, reachOf(spot))) throw new FileError(`${at} ${DECIDES_MESSAGE}`)
  }

  /**
   * Throws when an agent finds a skill, a command or a role at the real path `real` and would act
   * without asking on the `bytes` that are to be there.
   */
  async allowText(
    spot: Spot,
    real: string,
    bytes: () => Buffer | Promise<Buffer>,
    look?: Look,
  ): Promise<void> {
    const texts = await (look ?? (await this.closed.look())).texts(real, reachOf(spot))
    const grant = texts.length > 0 ? grantIn(texts, await bytes()) : null
    if (grant !== null) throw grants(spot.shown, grant)
  }

  /** Follows the path of `spot`, whose last names may be missing. */
  async walk(spot: Spot): Promise<Walked> {
    const names = spot.path === '' ? [] : spot.path.split('/')
    let real = spot.root
    for (const [index, name] of names.entries()) {
      const next = this.p.join(real, name)
      try {
        real = await this.real(next)
      } catch (error) {
        // Asked first, so that no error tells what a closed folder holds.
        await this.allow(spot, this.p.join(real, ...names.slice(index)))
        if (!isMissing(error)) throw fileError(error, spot.shown)
        // A link to nothing is there, and what is written at its name would land where it leads.
        if (await lstat(next).catch(() => null)) {
          throw new FileError(`${shownPath(spot.shown)} is a link that leads nowhere`)
        }
        return { real, missing: names.slice(index) }
      }
      if (!within(real, spot.folders, this.platform)) await this.allow(spot, real)
    }
    return { real, missing: [] }
  }

  /** The real path of what is at `spot`, which must be there. */
  async existing(spot: Spot): Promise<string> {
    const { real, missing } = await this.walk(spot)
    if (missing.length > 0) throw new FileError(`There is nothing at ${shownPath(spot.shown)}`)
    await this.allow(spot, real)
    return real
  }

  /** The entry at `spot` itself, a link not followed, by the real path of the folder it is in. */
  async entry(spot: Spot): Promise<{ real: string; info: BigIntStats }> {
    const cut = spot.path.lastIndexOf('/')
    const name = spot.path.slice(cut + 1)
    if (name === '') {
      throw new FileError(`This cannot be done to the ${placeFolder(spot)} itself`)
    }
    const above = await this.walk({ ...spot, path: cut < 0 ? '' : spot.path.slice(0, cut) })
    const real = this.p.join(above.real, ...above.missing, name)
    await this.allow(spot, real)
    if (above.missing.length > 0)
      throw new FileError(`There is nothing at ${shownPath(spot.shown)}`)
    try {
      const info = await lstat(real, { bigint: true })
      // The name as the disk has it, for a file system that takes it in any case.
      if (info.isSymbolicLink()) return { real, info }
      const named = await this.real(real)
      await this.allow(spot, named)
      return { real: named, info }
    } catch (error) {
      throw fileError(error, spot.shown)
    }
  }

  /** Makes the folders `names` below the real folder `real`, and gives the last with what was made. */
  async makeFolders(
    spot: Spot,
    real: string,
    names: readonly string[],
  ): Promise<{ real: string; made: string[] }> {
    const made: string[] = []
    let at = real
    try {
      for (const name of names) {
        const next = this.p.join(at, name)
        await this.allowChange(spot, next, { folder: true })
        await this.between(next)
        try {
          await mkdir(next)
          made.push(next)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        const there = await this.real(next)
        await this.allow(spot, there)
        // Just made, so it can only be elsewhere when the folder above became a link.
        if (made.includes(next) && !samePath(there, next, this.platform)) throw this.changed(spot)
        at = there
      }
    } catch (error) {
      await this.removeMade(made)
      throw fileError(error, spot.shown)
    }
    return { real: at, made }
  }

  /** Takes back the folders `makeFolders` made, unless something was put in them. */
  async removeMade(made: readonly string[]): Promise<void> {
    for (const folder of [...made].reverse()) await rmdir(folder).catch(() => {})
  }

  /**
   * Opens the regular file at the real path `real`, which was allowed, and makes sure that what was
   * opened is still that file and still there.
   */
  async open(
    spot: Spot,
    real: string,
    flags: number,
  ): Promise<{ handle: FileHandle; info: BigIntStats }> {
    await this.between(real)
    let handle: FileHandle
    try {
      // Neither follows a link put there meanwhile, nor waits for a pipe's other end.
      handle = await open(real, flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw this.changed(spot)
      throw fileError(error, spot.shown)
    }
    try {
      const info = await handle.stat({ bigint: true })
      await this.verify(spot, handle, real)
      if (!info.isFile()) {
        throw new FileError(
          `${shownPath(spot.shown)} is ${info.isDirectory() ? 'a folder' : 'not a file'}`,
        )
      }
      return { handle, info }
    } catch (error) {
      await handle.close().catch(() => {})
      throw fileError(error, spot.shown)
    }
  }

  /** Throws unless the open file is the one at `real`, reached through no link. */
  async verify(spot: Spot, handle: FileHandle, real: string): Promise<void> {
    const opened = await handle.stat({ bigint: true })
    if (this.platform === 'linux') {
      // The kernel says which file it is, whatever its folders became since.
      const at = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => null)
      if (at !== null && at !== real) throw this.changed(spot)
    }
    if (!(await this.stays(real, opened))) throw this.changed(spot)
  }

  /** Whether the real path `real` still leads, through no link, to the entry `info` describes. */
  async stays(real: string, info: BigIntStats): Promise<boolean> {
    if (!(await this.steady(real))) return false
    const now = await lstat(real, { bigint: true }).catch(() => null)
    return now !== null && now.dev === info.dev && now.ino === info.ino
  }

  /** Whether the folder of the real path `real` is still reached through no link. */
  async steady(real: string): Promise<boolean> {
    const folder = this.p.dirname(real)
    const now = await this.real(folder).catch(() => null)
    return now !== null && samePath(now, folder, this.platform)
  }

  changed(spot: Spot): FileError {
    return new FileError(`${shownPath(spot.shown)} changed while it was being used; try again`)
  }

  real(value: string): Promise<string> {
    return canonicalizePath(value, this.platform, (at) => realpath(at))
  }

  /**
   * Whether the real path is in a repository's own folder, below the place's folder it is in, or
   * anywhere for what the user chose.
   */
  private inGit(spot: Spot, real: string): boolean {
    if (isChosen(spot)) return real.split(this.p.sep).some(isGitName)
    const folder = spot.folders
      .filter((item) => within(real, [item], this.platform))
      .sort((a, b) => b.length - a.length)[0]
    if (folder === undefined || pathKey(folder, this.platform) === pathKey(real, this.platform)) {
      return false
    }
    const below = this.p.relative(folder, real)
    return below.split(this.p.sep).some(isGitName)
  }

  /** What to pass as `path` for the entry `relative` names below what `spot` names. */
  below(spot: Spot, relative: string): string {
    if (spot.place) return spot.path === '' ? relative : `${spot.path}/${relative}`
    const base = spot.shown.replace(/[\\/]+$/, '')
    return `${base}/${relative}`
  }

  /** Whether `inner` is `outer` or below it. */
  contains(outer: string, inner: string): boolean {
    return samePath(outer, inner, this.platform) || isInside(inner, outer, this.platform)
  }
}

/** The user is told what is in the text, so that they can decide on it. */
export function grants(shown: string, grant: string): FileError {
  return new FileError(
    `No file call may put ${shownPath(shown)} where an agent finds it: ${grant}. The user can add it themselves`,
  )
}

/**
 * Whether the user chose the place in a setting. What is closed anywhere is closed there too: a
 * project or a session may lie in Kettu's own data, a choice may not.
 */
const isChosen = (spot: Spot): boolean => spot.place !== null && 'setting' in spot.place.name

/** The folder of the project or session `spot` is in; null for any other path. */
export function ownRoot(spot: Spot): string | null {
  return spot.place && !isChosen(spot) ? spot.place.root : null
}

/** The folders the call that names `spot` works in. */
export function reachOf(spot: Spot): Reach {
  return spot.place && !isChosen(spot) ? spot.folders : null
}

export function placeWord(spot: Spot): string {
  if (!spot.place) return 'computer'
  if ('setting' in spot.place.name)
    return `chosen ${spot.place.only === undefined ? 'folder' : 'file'}`
  return 'project' in spot.place.name ? 'project' : 'session'
}

export function placeFolder(spot: Spot): string {
  return isChosen(spot) ? placeWord(spot) : `${placeWord(spot)} folder`
}
