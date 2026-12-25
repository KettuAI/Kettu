// `paths.complete`: what a device typing a path on the host is offered, the entries of the folder
// the typed path's last part is in that start with it. It only reads, and lists nothing where the
// folder cannot be read. `paths.drives`: the drives of a Windows host, to go up past a drive's
// root. `paths.mkdir`: creates a single folder inside an existing parent directory on the host.

import { mkdir, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { folderNameErrorMessage, validateFolderName } from '@shared/folder-name'
import type { Platform } from '@shared/platform'
import type { PathCompletion } from '@shared/remote/host-admin'
import { isExecutableFile } from '../main/executable'
import { HostError, invalidParams, notFound } from './errors'
import { t } from './i18n'
import { isAbsolutePath } from './paths'

/** The most entries one completion lists. */
export const MAX_COMPLETIONS = 200

/** How long a drive may take to answer before it counts as not ready, as a lost network drive. */
export const DRIVE_WAIT_MS = 2_000

/** How long a folder may take to be read, as on a disk that has to spin up first. */
export const FOLDER_WAIT_MS = 10_000

/** What `asked` answers, or `late` once `ms` have passed without an answer. */
export async function within<T, L>(asked: Promise<T>, ms: number, late: L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<L>((resolve) => {
    timer = setTimeout(() => resolve(late), ms)
  })
  try {
    return await Promise.race([asked, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * `ask`, with one question per path at a time. A lost network folder holds each question's thread
 * until the system gives up, so asking it again per typed letter would leave none for the rest.
 */
export function onePerPath<T>(ask: (target: string) => Promise<T>): (target: string) => Promise<T> {
  const pending = new Map<string, Promise<T>>()
  return (target) => {
    const asked = pending.get(target)
    if (asked) return asked
    const asking = ask(target).finally(() => pending.delete(target))
    pending.set(target, asking)
    return asking
  }
}

const statOnce = onePerPath((target) => stat(target))
const readOnce = onePerPath((folder) => readdir(folder, { withFileTypes: true }))

type Kind = PathCompletion['entries'][number]['kind']

function api(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

/** `~` alone or followed by a separator, which stands for the home folder. */
export function isHomePath(value: string, platform: Platform): boolean {
  return (
    value === '~' || value.startsWith('~/') || (platform === 'win32' && value.startsWith('~\\'))
  )
}

/** A path a completion takes: absolute, or under the home folder. */
export function isCompletablePath(value: string, platform: Platform): boolean {
  return isAbsolutePath(value, platform) || isHomePath(value, platform)
}

export interface CompletePathDeps {
  readdir?: (folder: string) => Promise<
    Array<{
      name: string
      isDirectory(): boolean
      isFile(): boolean
      isSymbolicLink(): boolean
    }>
  >
  stat?: (file: string) => Promise<{ isDirectory(): boolean; isFile(): boolean }>
}

async function kindOf(
  file: string,
  statFn: (target: string) => Promise<{ isDirectory(): boolean; isFile(): boolean }> = statOnce,
): Promise<Kind | null> {
  try {
    const info = await statFn(file)
    if (info.isDirectory()) return 'folder'
    return info.isFile() ? 'file' : null
  } catch {
    return null
  }
}

/** Whether `target` is a folder the host's user can get to. */
export async function isFolder(target: string): Promise<boolean> {
  return (await kindOf(target)) === 'folder'
}

/** The completions of `typed`, which `isCompletablePath` accepts. */
export async function completePath(
  typed: string,
  platform: Platform,
  home: string,
  deps: CompletePathDeps = {},
): Promise<PathCompletion> {
  const p = api(platform)
  const readdirFn = deps.readdir ?? readOnce
  const statFn = deps.stat ?? statOnce
  const written = isHomePath(typed, platform) ? home + typed.slice(1) : typed
  const separators = platform === 'win32' ? /[\\/]/ : /\//
  let cut = written.length
  while (cut > 0 && !separators.test(written[cut - 1]!)) cut--
  const folder = p.resolve(written.slice(0, cut) || p.sep)
  const start = written.slice(cut)
  const fold = (name: string): string => (platform === 'win32' ? name.toLowerCase() : name)
  const wanted = fold(start)

  let found: Array<{
    name: string
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }> = []
  let readError: PathCompletion['error']
  let answered = true
  try {
    const read = await within(readdirFn(folder), FOLDER_WAIT_MS, null)
    if (read === null) {
      answered = false
      readError = 'unreadable'
    } else {
      found = read
    }
  } catch (error) {
    const code = fsErrorCode(error)
    if (code === 'EACCES' || code === 'EPERM') readError = 'denied'
    else if (code === 'ENOENT' || code === 'ENOTDIR') readError = 'missing'
    else readError = 'unreadable'
  }
  const matching = found.filter(
    ({ name }) => fold(name).startsWith(wanted) && (start.startsWith('.') || !name.startsWith('.')),
  )
  const typedEntries = await Promise.all(
    matching.map(async (entry) => {
      // A link is what it points at; one that points nowhere is left out.
      const kind: Kind | null = entry.isDirectory()
        ? 'folder'
        : entry.isFile()
          ? 'file'
          : entry.isSymbolicLink()
            ? await within(kindOf(p.join(folder, entry.name), statFn), DRIVE_WAIT_MS, null)
            : null
      return kind ? { name: entry.name, kind } : null
    }),
  )
  const listed = typedEntries
    .filter((entry) => entry !== null)
    .sort((a, b) =>
      a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'folder' ? -1 : 1,
    )
    .slice(0, MAX_COMPLETIONS)
  const runnable = (name: string): Promise<boolean> =>
    isExecutableFile(p.join(folder, name), platform, { allowNodeScripts: true })
  // A repository's `.git` is a folder, or a file in a worktree or a submodule.
  const repo = async (name: string): Promise<boolean> =>
    (await within(kindOf(p.join(folder, name, '.git'), statFn), DRIVE_WAIT_MS, null)) !== null
  const entries = await Promise.all(
    listed.map(async ({ name, kind }) =>
      kind === 'folder'
        ? { name, kind, executable: false, repo: await repo(name) }
        : { name, kind, executable: await runnable(name) },
    ),
  )

  // A folder that does not answer is not asked again for what it is.
  const exactKind = answered
    ? await within(kindOf(p.resolve(written), statFn), FOLDER_WAIT_MS, null)
    : null
  const exact = exactKind
    ? {
        kind: exactKind,
        executable:
          exactKind === 'file' &&
          (await isExecutableFile(p.resolve(written), platform, { allowNodeScripts: true })),
      }
    : null
  return { folder, entries, exact, ...(readError ? { error: readError } : {}) }
}

/**
 * The drives of a Windows host that answer now, by their roots (`C:\`), in letter order; one
 * without its disc, a network drive that is not connected or one too slow to answer is left out.
 * Other systems have one root and list none.
 */
export async function listDrives(
  platform: Platform,
  read: (path: string) => Promise<{ isDirectory(): boolean }> = statOnce,
): Promise<string[]> {
  if (platform !== 'win32') return []
  const roots = Array.from({ length: 26 }, (_, i) => `${String.fromCharCode(65 + i)}:\\`)
  const ready = await Promise.all(roots.map((root) => answers(read, root)))
  return roots.filter((_, i) => ready[i])
}

async function answers(
  read: (path: string) => Promise<{ isDirectory(): boolean }>,
  root: string,
): Promise<boolean> {
  const found = read(root).then(
    (info) => info.isDirectory(),
    () => false,
  )
  return within(found, DRIVE_WAIT_MS, false)
}

export interface CreateDirectoryDeps {
  stat?: (target: string) => Promise<{ isDirectory(): boolean }>
  mkdir?: (target: string) => Promise<unknown>
}

function fsErrorCode(error: unknown): string | null {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : null
}

/**
 * Creates a single folder named `name` directly inside `parent` without creating intermediate
 * directories. Validates both `parent` and `name`, checks that `parent` exists and is a folder,
 * and surfaces conflict/permission/not-found errors cleanly.
 */
export async function createDirectory(
  parent: string,
  name: string,
  platform: Platform,
  home: string,
  deps: CreateDirectoryDeps = {},
): Promise<{ path: string }> {
  if (parent.includes('\0') || !isCompletablePath(parent, platform)) {
    throw invalidParams('parent must be an absolute path or start with ~')
  }
  const nameProblem = validateFolderName(name, platform)
  if (nameProblem !== null) {
    throw invalidParams(folderNameErrorMessage(nameProblem, platform))
  }

  const p = api(platform)
  const written = isHomePath(parent, platform) ? home + parent.slice(1) : parent
  const resolvedParent = p.resolve(written)
  const statFn = deps.stat ?? stat
  const mkdirFn = deps.mkdir ?? mkdir

  let parentInfo: { isDirectory(): boolean }
  try {
    parentInfo = await statFn(resolvedParent)
  } catch (error) {
    const code = fsErrorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw notFound(t('paths.parentNotFound', { path: resolvedParent }))
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      throw new HostError('restricted', t('paths.permissionDenied', { path: resolvedParent }))
    }
    throw error
  }
  if (!parentInfo.isDirectory()) {
    throw invalidParams(t('paths.parentNotFolder', { path: resolvedParent }))
  }

  const target = p.join(resolvedParent, name)
  if (p.dirname(target) !== resolvedParent || p.basename(target) !== name) {
    throw invalidParams(t('paths.invalidName', { name }))
  }

  try {
    await mkdirFn(target)
  } catch (error) {
    const code = fsErrorCode(error)
    if (code === 'EEXIST') {
      throw new HostError('conflict', t('paths.alreadyExists', { name }))
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      throw new HostError('restricted', t('paths.permissionDenied', { path: resolvedParent }))
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw notFound(t('paths.parentNotFound', { path: resolvedParent }))
    }
    if (code === 'ENAMETOOLONG' || code === 'EINVAL') {
      throw invalidParams(t('paths.invalidName', { name }))
    }
    throw error
  }

  return { path: target }
}
