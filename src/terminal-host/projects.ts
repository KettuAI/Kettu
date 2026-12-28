import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import type { Platform } from '@shared/platform'

export type Canonicalize = (path: string) => Promise<string>

export const DEFAULT_CANONICALIZE_TIMEOUT_MS = 3_000

const nativeRealpath: Canonicalize = (path) => realpath(path)

/** How two canonical paths compare: case-insensitively on Windows, as they are on its volumes. */
export function pathKey(canonical: string, platform: Platform): string {
  return platform === 'win32' ? canonical.toLowerCase() : canonical
}

export interface ProjectMatch {
  projectPath: string // the path as the agent host knows it
  cwd: string // canonical, for the shell
}

interface RegistrySnapshot {
  readonly byCanonical: Map<string, ProjectMatch>
  readonly byCanonicalIndex: Map<string, number>
  pending: number
  readonly waiters: Set<() => void>
}

function emptySnapshot(): RegistrySnapshot {
  return {
    byCanonical: new Map(),
    byCanonicalIndex: new Map(),
    pending: 0,
    waiters: new Set(),
  }
}

/**
 * The project folders a terminal may open in, from the list the agent host keeps. Paths are
 * compared after `path.resolve` and `realpath`, never as raw strings. Each path canonicalization
 * is bounded and isolated so one hung filesystem mount cannot block healthy projects.
 */
export class ProjectRegistry {
  private snapshot: RegistrySnapshot = emptySnapshot()

  constructor(
    private readonly platform: Platform,
    private readonly canonicalize: Canonicalize = nativeRealpath,
    private readonly homeFolder: () => string = homedir,
    private readonly canonicalizeTimeoutMs: number = DEFAULT_CANONICALIZE_TIMEOUT_MS,
  ) {}

  private canonicalizeBounded(target: string): Promise<string | null> {
    const timeoutMs =
      Number.isFinite(this.canonicalizeTimeoutMs) && this.canonicalizeTimeoutMs > 0
        ? this.canonicalizeTimeoutMs
        : DEFAULT_CANONICALIZE_TIMEOUT_MS
    return new Promise<string | null>((resolve) => {
      let settled = false
      const finish = (value: string | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      }
      const timer = setTimeout(() => finish(null), timeoutMs)
      timer.unref?.()
      Promise.resolve()
        .then(() => this.canonicalize(target))
        .then(
          (canonical) => finish(canonical),
          () => finish(null),
        )
    })
  }

  /** The user's home folder, where a sign-in runs without a project; null when it is missing. */
  async home(): Promise<ProjectMatch | null> {
    let raw: string
    try {
      raw = this.homeFolder()
    } catch {
      return null
    }
    const cwd = await this.canonicalizeBounded(raw)
    return cwd === null ? null : { projectPath: cwd, cwd }
  }

  set(paths: string[]): void {
    const resolve = this.platform === 'win32' ? win32.resolve : posix.resolve
    const snapshot: RegistrySnapshot = {
      byCanonical: new Map(),
      byCanonicalIndex: new Map(),
      pending: paths.length,
      waiters: new Set(),
    }
    this.snapshot = snapshot
    const notify = (): void => {
      const current = [...snapshot.waiters]
      snapshot.waiters.clear()
      for (const wake of current) wake()
    }
    for (const [index, projectPath] of paths.entries()) {
      void this.canonicalizeBounded(resolve(projectPath)).then((cwd) => {
        if (cwd !== null) {
          const key = pathKey(cwd, this.platform)
          const prevIndex = snapshot.byCanonicalIndex.get(key)
          if (prevIndex === undefined || index > prevIndex) {
            snapshot.byCanonicalIndex.set(key, index)
            snapshot.byCanonical.set(key, { projectPath, cwd })
          }
        }
        snapshot.pending--
        notify()
      })
    }
  }

  /** The known project a path names, or null when it is not one or no longer exists. */
  async match(path: string): Promise<ProjectMatch | null> {
    const isAbsolute = this.platform === 'win32' ? win32.isAbsolute : posix.isAbsolute
    if (!isAbsolute(path)) return null
    const resolve = this.platform === 'win32' ? win32.resolve : posix.resolve
    const canonical = await this.canonicalizeBounded(resolve(path))
    if (canonical === null) return null
    const key = pathKey(canonical, this.platform)
    const snapshot = this.snapshot
    for (;;) {
      const found = snapshot.byCanonical.get(key)
      if (found) return found
      if (snapshot.pending === 0) return null
      await new Promise<void>((wake) => {
        snapshot.waiters.add(wake)
      })
    }
  }

  /**
   * The canonical path of `folder`, relative to the project, when it is the project's folder or
   * one inside it after links are followed; null otherwise or when it does not exist.
   */
  async folderIn(project: ProjectMatch, folder: string): Promise<string | null> {
    const paths = this.platform === 'win32' ? win32 : posix
    const canonical = await this.canonicalizeBounded(paths.resolve(project.cwd, folder))
    if (canonical === null) return null
    const top = pathKey(project.cwd, this.platform)
    const key = pathKey(canonical, this.platform)
    const prefix = top.endsWith(paths.sep) ? top : top + paths.sep
    return key === top || key.startsWith(prefix) ? canonical : null
  }
}
