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
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import {
  mirrorFolder,
  removeLinks,
  type MirrorOptions,
  type SqliteMirrorEntry,
  type SymlinkFn,
} from './mirrored-home'
import { syncSqliteMirrorBack } from './sqlite-mirror'

/** Stands for the run's folder in a launch's environment and arguments, which are built before it. */
export const PRIVATE_DIR_TOKEN = '<kettu-private-dir>'

const SQLITE_MIRRORS_MANIFEST = '.sqlite-mirrors.json'
const SQLITE_BASELINES_DIR = '.sqlite-baselines'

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

/** Removes a folder of a run; one a harness made read-only is made removable first. */
async function removeRunFolder(folder: string): Promise<void> {
  try {
    await rm(folder, { recursive: true, force: true })
  } catch {
    await makeRemovable(folder)
    await rm(folder, { recursive: true, force: true })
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
  const sqliteMirrors: SqliteMirrorEntry[] = []
  let setupComplete = false
  let removing: Promise<void> | null = null
  const remove = (): Promise<void> => {
    removing ??= (async () => {
      if (setupComplete) {
        for (const entry of sqliteMirrors) {
          await syncSqliteMirrorBack(entry).catch(() => {})
        }
      }
      // The links of a mirror go first, so that nothing of the user's is ever reached from here.
      for (const mirror of input.mirrors ?? []) {
        await removeLinks(path.join(dir, mirror.at)).catch(() => {})
      }
      await removeRunFolder(dir)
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
export async function sweepPrivateRuns(root: string): Promise<void> {
  // Recover any SQLite mirrors left behind by a crashed run before deleting the run folders.
  for (const name of await readdir(root).catch(() => [])) {
    const entry = path.join(root, name)
    const info = await lstat(entry).catch(() => null)
    if (info && info.isDirectory() && !info.isSymbolicLink()) {
      await recoverRunSqliteMirrors(entry).catch(() => {})
    }
  }
  // A run a crash left behind may still hold the links of a mirror.
  await removeLinks(root).catch(() => {})
  await removeRunFolder(root)
}
