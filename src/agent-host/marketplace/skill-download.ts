// The files of the skills read from GitHub by folder, on the disk from the first byte on: a skill
// may be far larger than what the host should hold in memory. A download writes what a folder still
// lacks, takes from a copy already there what did not change, and is copied to where the skill is
// kept only once every file has the content GitHub's tree names.

import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  constants,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  statfs,
} from 'node:fs/promises'
import path from 'node:path'
import { HostError } from '../errors'
import { t, translate } from '../i18n'
import { logText } from '../localized-error'
import { renameWithRetry, writeFileAtomic, type LogFn } from '../storage'
import { isIgnoredSkillEntry } from './ignored-entries'
import { each, saveFilesAt, type GithubRepository, type TreeFile } from './github-tree'
import { isShownFile } from './skill-catalog'
import { isRecord } from './skill-catalog-file'
import { limitMessage, overLimit, type FolderLimits } from './tarball'

/** How often a download says how far it is. */
const PROGRESS_MS = 250
/** Files compared or copied at once, on the disk alone. */
const COPIES_AT_ONCE = 8
/**
 * Ends the name of the list a skill read by folder has beside it in the catalog until all its files
 * are there, and that of the folder its downloads are written to. No skill's name holds a dot.
 */
const PENDING = '.files.json'
const ARRIVING = '.arriving'
const RM_DIR = { recursive: true, force: true, maxRetries: 4, retryDelay: 50 } as const
const BYTES_PER_MB = 1024 * 1024

/** The free bytes of the disk a folder is on, and the size of the blocks files take there. */
export type DiskSpace = (folder: string) => Promise<{ free: number; block: number }>

const diskSpace: DiskSpace = async (folder) => {
  const { bavail, bsize } = await statfs(folder)
  return { free: bavail * bsize, block: bsize }
}

/** A file of a folder on the disk. */
export interface FolderFile {
  path: string
  size: number
  mode: number
}

/** Writes a skill's files as the new folder `dir`. */
export type WriteSkill = (dir: string) => Promise<void>

const runs = (mode: number): number => (mode & 0o111 ? 0o755 : 0o644)

/** Where a file of the folder is; throws for one outside it. */
function inside(dir: string, file: string): string {
  const root = path.resolve(dir)
  const target = path.resolve(root, ...file.split('/'))
  if (!target.startsWith(root + path.sep)) {
    throw new HostError('invalid_params', t('marketSkills.outside', { path: file }))
  }
  return target
}

const isTreeFile = (value: unknown): value is TreeFile =>
  isRecord(value) &&
  typeof value.path === 'string' &&
  typeof value.sha === 'string' &&
  Number.isSafeInteger(value.size) &&
  Number.isSafeInteger(value.mode)

/**
 * The files of a catalog skill's folder that is not all there yet; null when it is, and `damaged`
 * when the list is there but does not say, so the folder must not be taken for a whole one.
 */
export async function readPending(dir: string): Promise<TreeFile[] | 'damaged' | null> {
  try {
    const files: unknown = JSON.parse(await readFile(`${dir}${PENDING}`, 'utf8'))
    return Array.isArray(files) && files.length > 0 && files.every(isTreeFile) ? files : 'damaged'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'damaged'
  }
}

export const writePending = (dir: string, files: readonly TreeFile[]): Promise<void> =>
  writeFileAtomic(`${dir}${PENDING}`, JSON.stringify(files))

/** Whether the file has the content the tree names, read in pieces. */
async function holds(file: string, { sha, size }: TreeFile): Promise<boolean> {
  let handle
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.size !== size) return false
    handle = await open(file, 'r')
    const hash = createHash('sha1').update(`blob ${size}\0`)
    const buffer = Buffer.allocUnsafe(Math.min(Math.max(size, 1), 256 * 1024))
    for (;;) {
      const { bytesRead } = await handle.read(buffer)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
    return hash.digest('hex') === sha
  } catch {
    return false
  } finally {
    await handle?.close()
  }
}

/** Copies a file, sharing its blocks where the disk can. */
async function copyOne(from: string, to: string, mode: number): Promise<void> {
  await mkdir(path.dirname(to), { recursive: true })
  await copyFile(from, to, constants.COPYFILE_FICLONE)
  await chmod(to, runs(mode))
}

/**
 * Every file of a folder; throws when it holds a link or is over the limits. `own` leaves out what
 * is not the skill's but its programs' or the system's, such as `node_modules`.
 */
export async function folderList(
  root: string,
  limits: FolderLimits,
  { own = false } = {},
): Promise<FolderFile[]> {
  const files: FolderFile[] = []
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (own && isIgnoredSkillEntry(entry)) continue
      const relative = `${prefix}${entry.name}`
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), `${relative}/`)
        continue
      }
      if (entry.isSymbolicLink()) {
        throw new HostError('invalid_params', t('marketSkills.link', { path: relative }))
      }
      if (!entry.isFile()) continue
      const { size, mode } = await lstat(path.join(dir, entry.name))
      files.push({ path: relative, size, mode })
      if (files.length > limits.files) break
    }
  }
  await walk(root, '')
  const over = overLimit(files, limits, (file) => file.size)
  if (over) throw new HostError('invalid_params', translate(limitMessage(over, limits)))
  return files
}

/** Copies a folder's files to the new folder `to`. */
export function copyFolder(
  from: string,
  to: string,
  files: readonly FolderFile[],
  stop?: AbortSignal,
): Promise<void> {
  return saying(() =>
    each(
      files,
      COPIES_AT_ONCE,
      (file) => copyOne(inside(from, file.path), inside(to, file.path), file.mode),
      stop,
    ),
  )
}

const noSpace = (params: { needed: string; free: string }): HostError =>
  new HostError('unavailable', t('marketSkills.noSpace', params))

/** Runs what writes to the disk; one that fills up meanwhile is said in the user's language. */
async function saying<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const { code } = ((error as Error).cause ?? error) as NodeJS.ErrnoException
    if (code === 'ENOSPC') throw new HostError('unavailable', t('marketSkills.diskFull'))
    throw error
  }
}

export interface Download {
  repository: GithubRepository
  commit: string
  /** The skill's folder in the repository. */
  folder: string
  /** All the files of that folder, by their paths in it. */
  files: readonly TreeFile[]
  /** Where they are written. */
  dir: string
  /** Files of the version before, which those that did not change are taken from. */
  before?: string
  /** Whether what is written is then copied, for which there must be room too. */
  copied?: boolean
  stop?: AbortSignal
  progress?: (done: number, total: number) => void
}

export interface SkillDownloadsDeps {
  /** Where the folders of skills no catalog lists are written until they are kept. */
  root: string
  log: LogFn
  fetch?: typeof fetch
  space?: DiskSpace
}

export class SkillDownloads {
  /** How many read each of the catalog's folders, and those to remove once nobody does. */
  private readonly users = new Map<string, number>()
  private readonly dropped = new Set<string>()
  /** The removal of what a host that crashed left behind, which the first download waits for. */
  private readonly swept: Promise<void>

  constructor(private readonly deps: SkillDownloadsDeps) {
    this.swept = this.remove(deps.root)
  }

  /** Runs what reads or completes a folder of the catalog, which stays until it is done. */
  async using<T>(root: string, run: () => Promise<T>): Promise<T> {
    this.users.set(root, (this.users.get(root) ?? 0) + 1)
    try {
      return await run()
    } finally {
      const left = this.users.get(root)! - 1
      if (left > 0) this.users.set(root, left)
      else {
        this.users.delete(root)
        if (this.dropped.delete(root)) await this.remove(root)
      }
    }
  }

  inUse(root: string): boolean {
    return this.users.has(root)
  }

  /** Removes a folder of the catalog a newer one replaced, when the last that uses it is done. */
  async drop(root: string): Promise<void> {
    if (this.users.has(root)) this.dropped.add(root)
    else await this.remove(root)
  }

  /** Refuses to write files the disk has no room for, `copies` of each. */
  async checkRoom(folder: string, sizes: readonly number[]): Promise<void> {
    // A disk that does not say how full it is stops nothing.
    const space = await (this.deps.space ?? diskSpace)(folder).catch(() => null)
    if (!space) return
    const block = Math.max(1, space.block)
    const needed = sizes.reduce((sum, size) => sum + Math.ceil(size / block) * block, 0)
    if (needed <= space.free) return
    const mb = (bytes: number, round: (value: number) => number) =>
      `${round(bytes / BYTES_PER_MB)} MB`
    throw noSpace({ needed: mb(needed, Math.ceil), free: mb(space.free, Math.floor) })
  }

  /**
   * Writes the files `dir` lacks, each put in its place only with the content the tree names. What
   * came before a failure stays there, so another try reads the rest.
   */
  async fill(download: Download): Promise<void> {
    const { repository, commit, folder, files, dir, before, stop, progress } = download
    const arriving = `${dir}${ARRIVING}`
    const have = new Map<string, string>()
    const missing: TreeFile[] = []
    await each(
      files,
      COPIES_AT_ONCE,
      async (file) => {
        const target = inside(dir, file.path)
        if (await holds(target, file)) have.set(file.sha, target)
        else missing.push(file)
      },
      stop,
    )
    await mkdir(dir, { recursive: true })
    const written = [...missing, ...(download.copied ? files : [])].map((file) => file.size)
    await this.checkRoom(dir, written)
    if (missing.length === 0) return
    if (before !== undefined) {
      await each(
        missing,
        COPIES_AT_ONCE,
        async (file) => {
          const old = inside(before, file.path)
          if (!have.has(file.sha) && (await holds(old, file))) have.set(file.sha, old)
        },
        stop,
      )
    }
    const places = new Map<string, TreeFile[]>()
    for (const file of missing) places.set(file.sha, [...(places.get(file.sha) ?? []), file])
    const total = new Set(files.map((file) => file.sha)).size
    let done = have.size
    let said = Date.now()
    const put = async (sha: string, from: string): Promise<void> => {
      for (const file of places.get(sha)!) await copyOne(from, inside(dir, file.path), file.mode)
    }
    try {
      await saying(async () => {
        await rm(arriving, RM_DIR)
        await mkdir(arriving, { recursive: true })
        const near = [...have].filter(([sha]) => places.has(sha))
        await each(near, COPIES_AT_ONCE, ([sha, from]) => put(sha, from), stop)
        await saveFilesAt(
          repository,
          commit,
          missing
            .filter((file) => !have.has(file.sha))
            .map((file) => ({
              ...file,
              path: folder === '' ? file.path : `${folder}/${file.path}`,
            })),
          arriving,
          async (sha, saved) => {
            const [first, ...rest] = places.get(sha)!
            const target = inside(dir, first!.path)
            await mkdir(path.dirname(target), { recursive: true })
            await chmod(saved, runs(first!.mode))
            await renameWithRetry(saved, target)
            for (const file of rest) await copyOne(target, inside(dir, file.path), file.mode)
            done++
            if (Date.now() - said < PROGRESS_MS) return
            said = Date.now()
            progress?.(done, total)
          },
          this.deps.fetch,
          stop,
        )
      })
    } finally {
      await this.remove(arriving)
    }
  }

  /** Completes a catalog skill's folder, and then takes away the list of what it lacked. */
  async complete(download: Download): Promise<void> {
    await this.fill(download)
    await rm(`${download.dir}${PENDING}`, { force: true })
  }

  /** Leaves of a catalog skill's folder only the files it is shown by, as before any download. */
  async reset(dir: string, files: readonly TreeFile[]): Promise<void> {
    await writePending(dir, files)
    for (const name of await readdir(dir).catch(() => [])) {
      if (!isShownFile(name)) await this.remove(path.join(dir, name))
    }
  }

  /** Downloads a folder to a new place, for `run` to take it from; what is left there goes. */
  async staged<T>(download: Omit<Download, 'dir'>, run: (dir: string) => Promise<T>): Promise<T> {
    await this.swept
    const at = path.join(this.deps.root, randomUUID())
    const dir = path.join(at, 'skill')
    try {
      await this.fill({ ...download, dir })
      return await run(dir)
    } finally {
      await this.remove(at)
    }
  }

  private async remove(target: string): Promise<void> {
    try {
      await rm(target, RM_DIR)
    } catch (error) {
      this.deps.log('warn', `Could not remove ${target}: ${logText(error)}`)
    }
  }
}
