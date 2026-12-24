// Creates a folder and the ones above it. Node.js's own recursive mkdir tries forever where a
// folder exists but takes no new one and says so with ENOENT, as Linux's /proc does.

import fs from 'node:fs'
import path from 'node:path'

/** The calls it makes, which a test replaces. */
export interface FolderCalls {
  mkdir(folder: string, options: { mode?: number }): Promise<unknown>
  stat(folder: string): Promise<{ isDirectory(): boolean }>
}

export interface FolderCallsSync {
  mkdirSync(folder: string, options: { mode?: number }): unknown
  statSync(folder: string): { isDirectory(): boolean }
}

/** The folder above, when it may be all that is missing. */
function missingParent(folder: string, error: unknown): string | null {
  const parent = path.dirname(folder)
  return (error as NodeJS.ErrnoException).code === 'ENOENT' && parent !== folder ? parent : null
}

export async function makeFolder(
  folder: string,
  mode?: number,
  calls: FolderCalls = fs.promises,
): Promise<void> {
  const make = async (): Promise<unknown> => {
    try {
      await calls.mkdir(folder, { mode })
      return null
    } catch (error) {
      const exists = await calls.stat(folder).then(
        (info) => info.isDirectory(),
        () => false,
      )
      return exists ? null : error
    }
  }
  let error = await make()
  const parent = error === null ? null : missingParent(folder, error)
  if (parent !== null) {
    await makeFolder(parent, mode, calls)
    error = await make()
  }
  if (error !== null) throw error
}

export function makeFolderSync(folder: string, mode?: number, calls: FolderCallsSync = fs): void {
  const make = (): unknown => {
    try {
      calls.mkdirSync(folder, { mode })
      return null
    } catch (error) {
      try {
        return calls.statSync(folder).isDirectory() ? null : error
      } catch {
        return error
      }
    }
  }
  let error = make()
  const parent = error === null ? null : missingParent(folder, error)
  if (parent !== null) {
    makeFolderSync(parent, mode, calls)
    error = make()
  }
  if (error !== null) throw error
}
