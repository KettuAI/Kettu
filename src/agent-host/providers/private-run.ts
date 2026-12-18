// The files one provider session's process reads, such as a harness's own config file, which hold
// the endpoint and request headers the session was started with. Each run gets a folder of its own
// in Kettu's data that only the user can read, removed once the process ends; the host empties the
// parent folder as it starts, for the runs a crash left behind.

import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Stands for the run's folder in a launch's environment and arguments, which are built before it. */
export const PRIVATE_DIR_TOKEN = '<kettu-private-dir>'

export interface PrivateRunInput {
  /** File contents by path relative to the run's folder. */
  files: Readonly<Record<string, string>>
  env: Readonly<Record<string, string>>
  args: readonly string[]
}

export interface PrivateRun {
  /** The environment and arguments with the run's folder in place of the token. */
  env: Record<string, string>
  args: string[]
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

/** Writes `input.files` into a new folder under `root` and resolves the launch's paths to it. */
export async function createPrivateRun(root: string, input: PrivateRunInput): Promise<PrivateRun> {
  for (const relative of Object.keys(input.files)) {
    if (!withinFolder(relative))
      throw new Error(`Provider run file path is not allowed: ${relative}`)
  }
  await mkdir(root, { recursive: true, mode: 0o700 })
  // A folder that was already there keeps its mode otherwise.
  await chmod(root, 0o700)
  const dir = await mkdtemp(path.join(root, 'run-'))
  const remove = async (): Promise<void> => {
    await rm(dir, { recursive: true, force: true })
  }
  try {
    await chmod(dir, 0o700)
    for (const [relative, content] of Object.entries(input.files)) {
      const file = path.join(dir, relative)
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(file, content, { mode: 0o600, flag: 'wx' })
    }
  } catch (error) {
    await remove().catch(() => {})
    throw error
  }
  return {
    env: Object.fromEntries(
      Object.entries(input.env).map(([name, value]) => [name, substitute(value, dir)]),
    ),
    args: input.args.map((arg) => substitute(arg, dir)),
    remove,
  }
}

/** Removes every run's folder, as when the host starts and no process of a run before it is left. */
export async function sweepPrivateRuns(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true })
}
