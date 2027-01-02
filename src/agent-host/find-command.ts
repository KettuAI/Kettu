// Finding executables on PATH, the way the platform's shell does, without spawning one.

import { constants } from 'node:fs'
import { access, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'

export type Env = Record<string, string | undefined>

/** Reads an environment variable; names are case-insensitive on Windows. */
export function getEnv(env: Env, name: string, platform: Platform): string | undefined {
  if (platform !== 'win32') return env[name]
  if (env[name] !== undefined) return env[name]
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper) return value
  }
  return undefined
}

/** Removes every case variant of a name on Windows, the exact name elsewhere. */
export function deleteEnv(env: Env, name: string, platform: Platform): void {
  if (platform !== 'win32') {
    delete env[name]
    return
  }
  const upper = name.toUpperCase()
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) delete env[key]
  }
}

export function pathEntries(env: Env, platform: Platform): string[] {
  const value = getEnv(env, 'PATH', platform) ?? ''
  const separator = platform === 'win32' ? ';' : ':'
  return value
    .split(separator)
    .map((entry) => (platform === 'win32' ? entry.replace(/^"(.*)"$/, '$1') : entry))
    .filter((entry) => entry !== '')
}

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'

function pathExtensions(env: Env): string[] {
  const value = getEnv(env, 'PATHEXT', 'win32') || DEFAULT_PATHEXT
  return value
    .split(';')
    .map((ext) => ext.trim())
    .filter((ext) => ext.startsWith('.'))
}

/** The names to try for `command` in one directory. */
export function candidateNames(command: string, env: Env, platform: Platform): string[] {
  if (platform !== 'win32') return [command]
  const extensions = pathExtensions(env)
  const ext = path.win32.extname(command).toLowerCase()
  const hasKnownExt = ext !== '' && extensions.some((known) => known.toLowerCase() === ext)
  return hasKnownExt ? [command] : extensions.map((known) => command + known.toLowerCase())
}

/** The names in a folder, in lower case; null when only asking for each file can tell. */
export type ListFolder = (folder: string) => Promise<ReadonlySet<string> | null>

export interface FindCommandOptions {
  platform: Platform
  env: Env
  /** Whether a file exists and can be executed; injected so tests run on any OS. */
  isExecutable(file: string): Promise<boolean>
  /**
   * Spares asking for files that are not there. Only used on Windows: elsewhere a folder is asked
   * for one name, and macOS has the user allow the listing of some folders.
   */
  listFolder?: ListFolder
}

/**
 * Lists each folder once, for the commands looked up in one go: asking every folder of PATH for
 * every command with every extension takes thousands of questions. What is installed later is not in
 * the lists, so whoever looks again needs new ones.
 */
export function folderLists(): ListFolder {
  const lists = new Map<string, Promise<ReadonlySet<string> | null>>()
  return (folder) => {
    let list = lists.get(folder)
    if (!list) lists.set(folder, (list = namesIn(folder)))
    return list
  }
}

async function namesIn(folder: string): Promise<ReadonlySet<string> | null> {
  try {
    return new Set((await readdir(folder)).map((name) => name.toLowerCase()))
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    // A folder may let its files be used and not let them be listed.
    return code === 'ENOENT' || code === 'ENOTDIR' ? new Set() : null
  }
}

/** Names as a folder lists them. Windows finds a file by others too, such as `LONGNA~1`. */
const PLAIN_NAME = /^[\w@+.-]*[\w@+-]$/

/**
 * Resolves a command to an absolute path: a path is checked as is, a bare name is looked
 * up on PATH, trying each PATHEXT extension on Windows. The current directory is never
 * searched, unlike cmd.exe, so a project folder cannot shadow `npx`.
 */
export async function findCommand(
  command: string,
  options: FindCommandOptions,
): Promise<string | null> {
  for await (const file of findCommands(command, options)) return file
  return null
}

/**
 * Every file `command` resolves to, in the order the shell would try them: the one each PATH
 * folder would run, a folder listed twice once. Looked up only as far as the caller reads.
 */
export async function* findCommands(
  command: string,
  options: FindCommandOptions,
): AsyncGenerator<string> {
  const { platform, env } = options
  const p = platform === 'win32' ? path.win32 : path.posix
  const names = candidateNames(command, env, platform)
  if (p.isAbsolute(command)) {
    for (const name of names) {
      if (await options.isExecutable(name)) {
        yield name
        return
      }
    }
    return
  }
  if (command.includes('/') || (platform === 'win32' && command.includes('\\'))) return
  const listFolder =
    platform === 'win32' && PLAIN_NAME.test(command) ? options.listFolder : undefined
  const seen = new Set<string>()
  for (const dir of pathEntries(env, platform)) {
    if (!p.isAbsolute(dir)) continue
    const listed = await listFolder?.(dir)
    for (const name of names) {
      if (listed && !listed.has(name.toLowerCase())) continue
      const file = p.join(dir, name)
      if (!(await options.isExecutable(file))) continue
      const key = platform === 'win32' ? file.toLowerCase() : file
      if (!seen.has(key)) {
        seen.add(key)
        yield file
      }
      break
    }
  }
}

/** A regular file that the user may execute; on Windows the extension decides, so any file. */
export async function isExecutableFile(file: string, platform: Platform): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false
    if (platform !== 'win32') await access(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Looks commands up on this computer. Those looked up in one go share a lookup, or its lists. */
export function commandLookup(platform: Platform, env: Env, listFolder = folderLists()) {
  const isExecutable = (file: string): Promise<boolean> => isExecutableFile(file, platform)
  return { platform, env, isExecutable, listFolder }
}

/** Node.js refuses to spawn these without a shell (CVE-2024-27980). */
export function needsShell(file: string, platform: Platform): boolean {
  if (platform !== 'win32') return false
  const ext = path.win32.extname(file).toLowerCase()
  return ext === '.cmd' || ext === '.bat'
}
