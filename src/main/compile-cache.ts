import { readdir, rm } from 'node:fs/promises'
import { enableCompileCache, flushCompileCache, getCompileCacheDir } from 'node:module'
import { join } from 'node:path'

// Node.js can keep the code V8 compiled of the scripts it loads, so that the next start of the app
// and of its host processes reads it instead of compiling megabytes again.

const FOLDER = 'compile-cache'
/** By now what starts with a process has been loaded, and a start is no longer held up. */
const FLUSH_DELAY_MS = 20_000

/**
 * Keeps the compiled code of what this process loads from here on in `dir`. Asked for in code and
 * not with `NODE_COMPILE_CACHE`, which the agents and shells a host starts would inherit.
 */
export function startCompileCache(dir: string): void {
  try {
    enableCompileCache(dir)
  } catch {
    // The start only takes as long as without it.
    return
  }
  // It is also written at a clean exit, which a host that is killed never has.
  setTimeout(() => flushCompileCache(), FLUSH_DELAY_MS).unref()
}

/** The folder of this process's cache, for the processes it starts; undefined without one. */
export function compileCacheDir(): string | undefined {
  return getCompileCacheDir()
}

/** One folder a version: the names of the app's scripts change with each, so none is read again. */
export function compileCacheFor(userData: string, version: string): string {
  return join(userData, FOLDER, version)
}

/** Removes what other versions left. */
export async function removeOldCompileCaches(userData: string, version: string): Promise<void> {
  const root = join(userData, FOLDER)
  const names = await readdir(root).catch(() => [])
  await Promise.all(
    names
      .filter((name) => name !== version)
      .map((name) => rm(join(root, name), { recursive: true, force: true }).catch(() => {})),
  )
}
