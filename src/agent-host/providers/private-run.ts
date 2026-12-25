// The files one provider session's process reads, such as a harness's own config file, which hold
// the endpoint and request headers the session was started with. Each run gets a folder of its own
// in Kettu's data that only the user can read, removed once the process ends; the host empties the
// parent folder as it starts, for the runs a crash left behind. A harness that reads its whole
// folder from one place also gets a mirror of the user's own in it (`mirrors`), so the folder it
// is pointed at still holds its sign-in, sessions and settings.

import { randomBytes } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import {
  errorCode,
  mirrorFolder,
  removeLinks,
  type MirrorOptions,
  type RemoveLinksOps,
  type SqliteMirrorEntry,
  type SymlinkFn,
} from './mirrored-home'
import { syncSqliteMirrorBack } from './sqlite-mirror'

/** Stands for the run's folder in a launch's environment and arguments, which are built before it. */
export const PRIVATE_DIR_TOKEN = '<kettu-private-dir>'

const SQLITE_MIRRORS_MANIFEST = '.sqlite-mirrors.json'
const SQLITE_BASELINES_DIR = '.sqlite-baselines'
const RETRYABLE_REMOVE_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'])

/** Backoff delays (ms) when removing a private run folder hits transient Windows handle locks. */
export const DEFAULT_REMOVE_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1_500] as const

export interface RemoveRunOptions {
  /** Backoff delays (ms) between retries on transient lock or permission errors. */
  retryDelaysMs?: readonly number[]
  /** Injectable recursive removal implementation, for deterministic retry tests. */
  removeDir?: (folder: string) => Promise<void>
  /** Injectable sleep implementation, for deterministic retry tests. */
  sleep?: (ms: number) => Promise<void>
  /** Injectable fs operations for `removeLinks`, for deterministic error-isolation tests. */
  removeLinksOps?: RemoveLinksOps
}

export interface SweepPrivateRunsOptions extends RemoveRunOptions {
  /** Restricts sweeping to run folder names snapshotted before host:ready so new runs stay intact. */
  onlyRuns?: readonly string[]
}

/** A folder of the run that mirrors one of the user's own. */
export interface PrivateRunMirror extends Pick<
  MirrorOptions,
  'overlay' | 'keepOut' | 'onlyIn' | 'ensureDirs' | 'sqliteFiles'
> {
  /** The user's folder it stands in for; it need not exist. */
  source: string
  /** Where the mirror goes, by path relative to the run's folder. */
  at: string
}

/**
 * A file of the user's that would send the session somewhere else than the provider chosen, such
 * as a sign-in that outranks the endpoint it is given. The start is refused over it.
 */
export interface PrivateRunCheck {
  file: string
  /** The reason to refuse, from the file's text, or null to go on; the text is null when the file is not there. */
  refuse(text: string | null): string | null
}

export interface PrivateRunInput {
  /** File contents by path relative to the run's folder. */
  files: Readonly<Record<string, string>>
  /** Looked at before anything is made. */
  checks?: readonly PrivateRunCheck[]
  /** Mirrors of the user's folders, made after the files. */
  mirrors?: readonly PrivateRunMirror[]
  env: Readonly<Record<string, string>>
  /** Arguments that go before the harness's own launch arguments, and those that go after them. */
  argsBefore?: readonly string[]
  args: readonly string[]
  platform?: NodeJS.Platform
  createSymlink?: SymlinkFn
  /** Optional overrides for cleanup retries and link removal (primarily for deterministic tests). */
  cleanup?: RemoveRunOptions
}

export interface PrivateRun {
  /** The run's folder. */
  dir: string
  /** The environment and arguments with the run's folder in place of the token. */
  env: Record<string, string>
  argsBefore: string[]
  args: string[]
  /** Replaces a file of the run, by path relative to its folder, as private as the first. */
  write(relative: string, content: string): Promise<void>
  /** Removes the folder and its files; a second call does nothing. */
  remove(): Promise<void>
}

/** The folder of all runs in Kettu's data, which the host empties as it starts. */
export function privateRunsFolder(userDataPath: string): string {
  return path.join(userDataPath, 'provider-runs')
}

function withinFolder(relative: string): boolean {
  if (relative === '' || path.isAbsolute(relative)) return false
  const normalized = path.normalize(relative)
  return normalized !== '.' && normalized !== '..' && !normalized.startsWith(`..${path.sep}`)
}

function substitute(value: string, dir: string): string {
  return value.split(PRIVATE_DIR_TOKEN).join(dir)
}

/**
 * Makes the folders and files a harness left read-only in a folder of the run removable. A link is
 * never followed, so nothing of the user's is changed.
 */
async function makeRemovable(folder: string): Promise<void> {
  const info = await lstat(folder).catch(() => null)
  if (!info || info.isSymbolicLink()) return
  if (!info.isDirectory()) {
    await chmod(folder, 0o600).catch(() => {})
    return
  }
  await chmod(folder, 0o700).catch(() => {})
  for (const name of await readdir(folder).catch(() => [])) {
    await makeRemovable(path.join(folder, name))
  }
}

function isRetryableRemoveError(error: unknown): boolean {
  const code = errorCode(error)
  return code !== undefined && RETRYABLE_REMOVE_CODES.has(code)
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Best-effort removal of individual private files (such as plaintext API-key configs and mirror
 * overlays) inside `dir` when recursive folder deletion fails on an unrelated locked entry.
 */
async function scrubPrivateFiles(dir: string, files: readonly string[]): Promise<void> {
  for (const file of files) {
    if (!isInsideDir(dir, file)) continue
    const info = await lstat(file).catch(() => null)
    if (!info) continue
    if (info.isSymbolicLink()) {
      await unlink(file).catch(() => {})
      continue
    }
    if (!info.isFile()) continue
    try {
      await unlink(file)
    } catch {
      await chmod(file, 0o600).catch(() => {})
      await unlink(file).catch(() => {})
    }
  }
}

interface RemoveRunFolderOptions extends RemoveRunOptions {
  beforeRemove?: () => Promise<void>
  privateFiles?: readonly string[]
}

/**
 * Removes a folder of a run, unlinking mirror links before each attempt and retrying with backoff
 * on transient Windows handle locks (`EBUSY`/`EPERM`/`ENOTEMPTY`/`EACCES`) or read-only files.
 */
async function removeRunFolder(
  folder: string,
  options: RemoveRunFolderOptions = {},
): Promise<void> {
  const retryDelays = options.retryDelaysMs ?? DEFAULT_REMOVE_RETRY_DELAYS_MS
  const removeDir =
    options.removeDir ?? ((target: string) => rm(target, { recursive: true, force: true }))
  const sleep = options.sleep ?? defaultSleep
  const privateFiles = options.privateFiles ?? []

  for (let attempt = 0; ; attempt++) {
    if (options.beforeRemove) await options.beforeRemove()
    try {
      await removeDir(folder)
      return
    } catch (error) {
      if (privateFiles.length > 0) {
        await scrubPrivateFiles(folder, privateFiles)
      }
      if (!isRetryableRemoveError(error) || attempt >= retryDelays.length) {
        throw error
      }
      await makeRemovable(folder)
      await sleep(retryDelays[attempt]!)
    }
  }
}

function isInsideDir(dir: string, candidate: string): boolean {
  const relation = path.relative(path.resolve(dir), path.resolve(candidate))
  return (
    relation !== '' &&
    relation !== '.' &&
    relation !== '..' &&
    !relation.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relation)
  )
}

function isValidRecoveredEntry(value: unknown, runDir: string): value is SqliteMirrorEntry {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  if (typeof entry.source !== 'string' || !path.isAbsolute(entry.source)) return false
  if (typeof entry.target !== 'string' || !isInsideDir(runDir, entry.target)) return false
  if (
    entry.baseline !== null &&
    (typeof entry.baseline !== 'string' || !isInsideDir(runDir, entry.baseline))
  ) {
    return false
  }
  return !isInsideDir(runDir, entry.source) && path.resolve(entry.source) !== path.resolve(runDir)
}

async function recoverRunSqliteMirrors(runDir: string): Promise<void> {
  const manifestPath = path.join(runDir, SQLITE_MIRRORS_MANIFEST)
  const info = await lstat(manifestPath).catch(() => null)
  if (!info || !info.isFile() || info.isSymbolicLink()) return
  const raw = await readFile(manifestPath, 'utf8').catch(() => null)
  if (!raw) return
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  if (!Array.isArray(parsed)) return
  for (const item of parsed) {
    if (!isValidRecoveredEntry(item, runDir)) continue
    await syncSqliteMirrorBack(item).catch(() => {})
  }
}

/** Writes `input.files` into a new folder under `root` and resolves the launch's paths to it. */
export async function createPrivateRun(root: string, input: PrivateRunInput): Promise<PrivateRun> {
  for (const check of input.checks ?? []) {
    const text = await readFile(check.file, 'utf8').catch(() => null)
    const reason = check.refuse(text)
    if (reason) throw new Error(reason)
  }
  for (const relative of [
    ...Object.keys(input.files),
    ...(input.mirrors ?? []).map((mirror) => mirror.at),
  ]) {
    if (!withinFolder(relative))
      throw new Error(`Provider run file path is not allowed: ${relative}`)
  }
  await mkdir(root, { recursive: true, mode: 0o700 })
  // A folder that was already there keeps its mode otherwise.
  await chmod(root, 0o700)
  const dir = await mkdtemp(path.join(root, 'run-'))
  const privateFiles = new Set<string>([
    ...Object.keys(input.files).map((relative) => path.join(dir, relative)),
    ...(input.mirrors ?? []).flatMap((mirror) =>
      Object.keys(mirror.overlay).map((relative) =>
        path.join(dir, mirror.at, ...relative.split('/')),
      ),
    ),
    path.join(dir, SQLITE_MIRRORS_MANIFEST),
  ])
  const sqliteMirrors: SqliteMirrorEntry[] = []
  let setupComplete = false
  let sqliteSynced = false
  let removed = false
  let removing: Promise<void> | null = null
  const remove = (): Promise<void> => {
    if (removed) return Promise.resolve()
    removing ??= (async () => {
      try {
        if (setupComplete && !sqliteSynced) {
          sqliteSynced = true
          for (const entry of sqliteMirrors) {
            await syncSqliteMirrorBack(entry).catch(() => {})
          }
        }
        await removeRunFolder(dir, {
          ...input.cleanup,
          beforeRemove: async () => {
            // The links of a mirror go first, so that nothing of the user's is ever reached from here.
            for (const mirror of input.mirrors ?? []) {
              await removeLinks(path.join(dir, mirror.at), input.cleanup?.removeLinksOps).catch(
                () => {},
              )
            }
          },
          privateFiles: [...privateFiles],
        })
        removed = true
      } finally {
        removing = null
      }
    })()
    return removing
  }
  try {
    await chmod(dir, 0o700)
    for (const [relative, content] of Object.entries(input.files)) {
      const file = path.join(dir, relative)
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(file, content, { mode: 0o600, flag: 'wx' })
    }
    for (const [index, mirror] of (input.mirrors ?? []).entries()) {
      const entries = await mirrorFolder(mirror.source, path.join(dir, mirror.at), {
        overlay: mirror.overlay,
        ...(mirror.keepOut ? { keepOut: mirror.keepOut } : {}),
        ...(mirror.onlyIn ? { onlyIn: mirror.onlyIn } : {}),
        ...(mirror.ensureDirs ? { ensureDirs: mirror.ensureDirs } : {}),
        ...(mirror.sqliteFiles
          ? {
              sqliteFiles: mirror.sqliteFiles,
              sqliteBaselineDir: path.join(dir, SQLITE_BASELINES_DIR, String(index)),
            }
          : {}),
        ...(input.platform ? { platform: input.platform } : {}),
        ...(input.createSymlink ? { createSymlink: input.createSymlink } : {}),
      })
      sqliteMirrors.push(...entries)
    }
    if (sqliteMirrors.length > 0) {
      await writeFile(path.join(dir, SQLITE_MIRRORS_MANIFEST), JSON.stringify(sqliteMirrors), {
        mode: 0o600,
        flag: 'wx',
      })
    }
    setupComplete = true
  } catch (error) {
    await remove().catch(() => {})
    throw error
  }
  const write = async (relative: string, content: string): Promise<void> => {
    if (!withinFolder(relative)) {
      throw new Error(`Provider run file path is not allowed: ${relative}`)
    }
    const file = path.join(dir, relative)
    privateFiles.add(file)
    // Written beside the file and moved over it, so a process that reads it never sees half of it.
    const staged = `${file}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(staged, content, { mode: 0o600, flag: 'wx' })
    try {
      await rename(staged, file)
    } catch (error) {
      await rm(staged, { force: true })
      throw error
    }
  }
  return {
    dir,
    env: Object.fromEntries(
      Object.entries(input.env).map(([name, value]) => [name, substitute(value, dir)]),
    ),
    argsBefore: (input.argsBefore ?? []).map((arg) => substitute(arg, dir)),
    args: input.args.map((arg) => substitute(arg, dir)),
    write,
    remove,
  }
}

/** Removes every run's folder, as when the host starts and no process of a run before it is left. */
export async function sweepPrivateRuns(
  root: string,
  options?: SweepPrivateRunsOptions,
): Promise<void> {
  if (options?.onlyRuns !== undefined) {
    const targets = options.onlyRuns.filter(
      (name) => withinFolder(name) && !name.includes('/') && !name.includes('\\'),
    )
    if (targets.length === 0) return
    let firstError: unknown = null
    for (const name of targets) {
      const entry = path.join(root, name)
      const info = await lstat(entry).catch(() => null)
      if (!info) continue
      if (info.isDirectory() && !info.isSymbolicLink()) {
        await recoverRunSqliteMirrors(entry).catch(() => {})
      }
      try {
        await removeRunFolder(entry, {
          ...options,
          beforeRemove: async () => {
            await removeLinks(entry, options.removeLinksOps).catch(() => {})
          },
        })
      } catch (error) {
        firstError ??= error
      }
    }
    if (firstError !== null) throw firstError
    return
  }
  // Recover any SQLite mirrors left behind by a crashed run before deleting the run folders.
  for (const name of await readdir(root).catch(() => [])) {
    const entry = path.join(root, name)
    const info = await lstat(entry).catch(() => null)
    if (info && info.isDirectory() && !info.isSymbolicLink()) {
      await recoverRunSqliteMirrors(entry).catch(() => {})
    }
  }
  await removeRunFolder(root, {
    ...options,
    beforeRemove: async () => {
      // A run a crash left behind may still hold the links of a mirror.
      await removeLinks(root, options?.removeLinksOps).catch(() => {})
    },
  })
}
