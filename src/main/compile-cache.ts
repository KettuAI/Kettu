import { closeSync, openSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { enableCompileCache, flushCompileCache, getCompileCacheDir } from 'node:module'
import { join } from 'node:path'

// Node.js can keep the code V8 compiled of the scripts it loads, so that the next start of the app
// and of its host processes reads it instead of compiling megabytes again.

const FOLDER = 'compile-cache'
/**
 * Where an AppImage runs from: a folder with another name at every start. Node.js finds compiled code
 * by the path of its script, so what such a start keeps is never read, and the next adds its own.
 */
const APPIMAGE_MOUNT = /\/\.mount_[^/]+\//
/** By now what starts with a process has been loaded, and a start is no longer held up. */
const FLUSH_DELAY_MS = 20_000

let folder: string | undefined

/**
 * Keeps the compiled code of what this process loads from here on in `dir`. Asked for in code and
 * not with `NODE_COMPILE_CACHE`, which the agents and shells a host starts would inherit.
 */
export function startCompileCache(dir: string): void {
  try {
    // Portable: a script is known by where it is from `dir`, which no installation changes.
    enableCompileCache({ directory: dir, portable: true })
  } catch {
    // The start only takes as long as without it.
    return
  }
  if (getCompileCacheDir() === undefined) return
  folder = dir
  // It is also written at a clean exit, which a host that is killed never has.
  setTimeout(() => flushCompileCache(), FLUSH_DELAY_MS).unref()
}

/** The folder of this process's cache, for the processes it starts; undefined without one. */
export function compileCacheDir(): string | undefined {
  return folder
}

/**
 * The code the Windows app is packaged with (tools/workflow/win-compiled-code.mjs), so the first
 * start of a version need not compile it. What the app loads besides is kept beside it, so this is
 * null where its user cannot write, as in an installation for all users.
 */
export function packagedCompileCache(resources: string): string | null {
  const dir = join(resources, FOLDER)
  try {
    closeSync(openSync(join(dir, 'writable'), 'a'))
    return dir
  } catch {
    return null
  }
}

/** One folder a version: the names of the app's scripts change with each, so none is read again. */
export function compileCacheFor(userData: string, version: string): string {
  return join(userData, FOLDER, version)
}

/** Whether the next start of the app would find what this one keeps. */
export function keepsCompileCache(execPath = process.execPath): boolean {
  return !APPIMAGE_MOUNT.test(execPath)
}

/** Removes what other versions left, and everything when this start keeps nothing. */
export async function removeOldCompileCaches(
  userData: string,
  version: string | null,
): Promise<void> {
  const root = join(userData, FOLDER)
  if (version === null) return rm(root, { recursive: true, force: true }).catch(() => {})
  const names = await readdir(root).catch(() => [])
  await Promise.all(
    names
      .filter((name) => name !== version)
      .map((name) => rm(join(root, name), { recursive: true, force: true }).catch(() => {})),
  )
}
