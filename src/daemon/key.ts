// The data folder and the host's identity. A service that starts with the computer cannot count
// on an unlocked keychain, and servers often have none, so the private key is kept as the desktop
// app keeps it without the system's encryption: in a file only the user can read, 0600 in a 0700
// folder.

import { constants as fsConstants, type Stats } from 'node:fs'
import { access, chmod, lstat, stat } from 'node:fs/promises'
import path from 'node:path'
import { ensurePrivateFolder, makeFolder } from '@shared/log/make-folder'
import { tightenLogFolder } from '@shared/log/rotating-file'
import {
  loadDeviceKey,
  loadIdentity,
  loadRelayKey,
  newIdentity,
  newRelayKey,
  type IdentityCipher,
  type RemoteIdentity,
} from '../main/remote-identity'
import { DATA_ENV, deviceKeyPath, keyPath, type DataPathInput } from './paths'
import { escapeControlChars } from './terminal-text'

const PRIVATE_FOLDER = 0o700
const PRIVATE_FILE = 0o600

/** The data folder cannot be used or made; one line says why, and a stack adds nothing. */
export class DataFolderError extends Error {
  constructor(folder: string, cause: unknown, message?: string) {
    if (message !== undefined) {
      super(message, { cause })
    } else {
      const { code, message: detail } = cause as NodeJS.ErrnoException
      const reason = code === 'ENOENT' ? 'the folder above it takes no new folders' : detail
      super(`The data folder ${escapeControlChars(folder)} cannot be created: ${reason}`, {
        cause,
      })
    }
    this.name = 'DataFolderError'
  }
}

function folderProblem(code: string | undefined, error: unknown): string {
  switch (code) {
    case 'ENOTDIR':
      return 'a part of its path is not a folder'
    case 'EACCES':
    case 'EPERM':
      return 'you have no permission to open it'
    case 'ELOOP':
      return 'it has too many symbolic links'
    case 'ENAMETOOLONG':
      return 'the path is too long'
    default:
      return escapeControlChars((error as Error).message)
  }
}

async function checkFolderPath(folder: string, label: string, hint: string | null): Promise<void> {
  const shown = escapeControlChars(folder)
  const suffix = hint ? `; ${hint}` : ''
  const problem = (reason: string, cause: unknown): DataFolderError =>
    new DataFolderError(folder, cause, `The ${label} ${shown} cannot be used: ${reason}${suffix}`)
  let info: Stats
  try {
    info = await stat(folder)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      const link = await lstat(folder).catch(() => null)
      if (link?.isSymbolicLink()) throw problem('it is a broken symbolic link', error)
      return
    }
    throw problem(folderProblem(code, error), error)
  }
  if (!info.isDirectory()) {
    throw problem('it is not a folder', Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' }))
  }
  try {
    await access(folder, fsConstants.R_OK | fsConstants.X_OK)
  } catch (error) {
    throw problem(folderProblem((error as NodeJS.ErrnoException).code, error), error)
  }
}

/**
 * Verifies that an existing daemon data folder is a readable directory. A missing folder is
 * allowed: read-only commands report a stopped daemon or empty logs, and writers create it.
 */
export function checkDataFolder(folder: string): Promise<void> {
  return checkFolderPath(folder, 'data folder', `set ${DATA_ENV} to a folder`)
}

/** Verifies that an existing log folder is a readable directory (missing is allowed). */
export function checkLogFolder(folder: string): Promise<void> {
  return checkFolderPath(folder, 'log folder', null)
}

function permissionError(
  target: string,
  kind: 'folder' | 'key file',
  cause: unknown,
): DataFolderError {
  const shown = escapeControlChars(target)
  const detail = escapeControlChars(cause instanceof Error ? cause.message : String(cause))
  const what = kind === 'folder' ? `data folder ${shown}` : `key file ${shown}`
  return new DataFolderError(
    target,
    cause,
    `The ${what} cannot be made private: ${detail}; check its ownership or set ${DATA_ENV} to another folder`,
  )
}

export interface PrivateFolderOps {
  make?: typeof makeFolder
  stat?: typeof stat
  chmod?: typeof chmod
}

/** Creates a folder, or narrows an existing one, so only the user can open it. */
export async function privateFolder(folder: string, ops?: PrivateFolderOps): Promise<void> {
  const makeFn = ops?.make ?? makeFolder
  const statFn = ops?.stat ?? stat
  const chmodFn = ops?.chmod ?? chmod
  try {
    await makeFn(folder, PRIVATE_FOLDER)
  } catch (error) {
    throw new DataFolderError(folder, error)
  }
  try {
    if (((await statFn(folder)).mode & 0o777) !== PRIVATE_FOLDER) {
      await chmodFn(folder, PRIVATE_FOLDER)
    }
  } catch (error) {
    throw permissionError(folder, 'folder', error)
  }
}

/** Creates the data folder, or narrows an existing one, so only the user can open it. */
export async function prepareDataFolder(
  data: string,
  make = makeFolder,
  ops?: Omit<PrivateFolderOps, 'make'>,
): Promise<void> {
  await privateFolder(data, { make, ...ops })
}

/**
 * Ensures Kettu's own daemon log directory (and on Linux's default XDG state layout, Kettu's own
 * `kettu` state directory directly above `logs`) is 0700 and tightens existing regular log files
 * to 0600 on POSIX. Shared ancestor folders such as `~/.local`, `~/.local/state`, and
 * `~/Library/Logs` are never modified, and symbolic links are never followed.
 */
export async function prepareDaemonLogFolder(
  input: Pick<DataPathInput, 'platform' | 'env'>,
  logDir: string,
): Promise<void> {
  if (input.platform === 'win32' || process.platform === 'win32') return
  const usesDefaultLinuxState = !input.env[DATA_ENV]?.trim() && input.platform !== 'darwin'
  if (usesDefaultLinuxState) {
    const kettuStateDir = path.dirname(logDir)
    const stateLink = await lstat(kettuStateDir).catch(() => null)
    if (stateLink?.isSymbolicLink()) return
    await ensurePrivateFolder(kettuStateDir)
  }
  const dirLink = await lstat(logDir).catch(() => null)
  if (dirLink?.isSymbolicLink()) return
  await ensurePrivateFolder(logDir)
  await tightenLogFolder(logDir)
}

export const NO_SYSTEM_ENCRYPTION: IdentityCipher = {
  available: async () => false,
  encrypt: () => Promise.reject(new Error('The daemon keeps its key without system encryption')),
  // A key the desktop app encrypted, in a data folder copied from it.
  decrypt: () =>
    Promise.reject(
      new Error("The host's key is encrypted by the system; the daemon cannot read it"),
    ),
  plainText: () => true,
}

async function tightenKeyFile(
  file: string,
  warn: (message: string) => void,
  chmodFn: typeof chmod = chmod,
): Promise<void> {
  let isPrivate: boolean | null
  try {
    isPrivate = await keyIsPrivate(file)
  } catch (error) {
    throw permissionError(file, 'key file', error)
  }
  if (isPrivate === false) {
    try {
      await chmodFn(file, PRIVATE_FILE)
    } catch (error) {
      throw permissionError(file, 'key file', error)
    }
    warn(`Others could read ${file}; it is readable only by you again`)
  }
}

/** The host's identity, made on first start and kept in the data folder from then on. */
export async function loadHostKey(
  data: string,
  warn: (message: string) => void,
  ops?: { chmod?: typeof chmod },
): Promise<RemoteIdentity> {
  const file = keyPath(data)
  await privateFolder(path.dirname(file))
  const identity = await loadIdentity(data, NO_SYSTEM_ENCRYPTION)
  await tightenKeyFile(file, warn, ops?.chmod)
  return identity
}

/** A new identity in place of the old, as resetting remote access makes, kept as the first. */
export function newHostKey(data: string): Promise<RemoteIdentity> {
  return newIdentity(data, NO_SYSTEM_ENCRYPTION)
}

/** The key the host signs in to the relay with, kept beside the identity the same way. */
export function loadRelayHostKey(data: string): Promise<RemoteIdentity> {
  return loadRelayKey(data, NO_SYSTEM_ENCRYPTION)
}

/** A new relay key, as resetting remote access makes. */
export function newRelayHostKey(data: string): Promise<RemoteIdentity> {
  return newRelayKey(data, NO_SYSTEM_ENCRYPTION)
}

/** daemon 出向连接其他主机使用的独立 X25519 设备私钥，与主机入向身份隔离。 */
export async function loadDeviceHostKey(
  data: string,
  warn: (message: string) => void,
  ops?: { chmod?: typeof chmod },
): Promise<RemoteIdentity> {
  const file = deviceKeyPath(data)
  await privateFolder(path.dirname(file))
  const identity = await loadDeviceKey(data, NO_SYSTEM_ENCRYPTION)
  await tightenKeyFile(file, warn, ops?.chmod)
  return identity
}

/** Whether only the user can read the key file, for `kettu status`; null when it is missing. */
export async function keyIsPrivate(file: string): Promise<boolean | null> {
  try {
    return ((await stat(file)).mode & 0o077) === 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
