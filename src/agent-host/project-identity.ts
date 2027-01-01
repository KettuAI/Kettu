// What folder a stored path really is. A folder reached through a link, such as `/tmp` on macOS,
// has more than one spelling; the projects and sessions that name it are matched by the folder,
// while each keeps the spelling it was stored with, which other files may name it by too.

import type { Platform } from '@shared/platform'
import type { ProjectRecord } from './storage'
import { mapLimit } from './map-limit'
import { within } from './path-completion'
import { canonicalizePath, isAbsolutePath, pathKey } from './paths'

/** How many folders are read at once, so a long list of slow disks does not flood the thread pool. */
const READ_AT_ONCE = 8

export interface FolderIdentityOptions {
  platform: Platform
  realpath: (value: string) => Promise<string>
  /** How long one folder may take before it keeps its own key. */
  timeoutMs: number
}

/**
 * The key of the folder each path really is, by the path's own key. A path that cannot be read now,
 * gone, offline, too slow or a broken link, is left out and keeps its own key until it can be.
 */
export async function folderIdentities(
  paths: readonly string[],
  { platform, realpath, timeoutMs }: FolderIdentityOptions,
): Promise<Map<string, string>> {
  const byKey = new Map<string, string>()
  for (const value of paths) {
    if (isAbsolutePath(value, platform)) byKey.set(pathKey(value, platform), value)
  }
  const out = new Map<string, string>()
  await mapLimit([...byKey], READ_AT_ONCE, async ([key, value]) => {
    const asked = canonicalizePath(value, platform, realpath).catch(() => null)
    const real = await within(asked, timeoutMs, null)
    if (real !== null) out.set(key, pathKey(real, platform))
  })
  return out
}

/** The folders the stored spellings are, as far as they could be read, and the records merged. */
export class FolderIdentity {
  /** The key of the folder each stored spelling really is, by the spelling's own key. */
  private identity = new Map<string, string>()
  /** For each record merged into another at load, its folder's key and the spelling kept. */
  private merged = new Map<string, string>()

  constructor(private readonly options: FolderIdentityOptions) {}

  private key(value: string): string {
    return pathKey(value, this.options.platform)
  }

  /** A key equal for every spelling of one folder that was read, and the path's own otherwise. */
  of(value: string): string {
    const key = this.key(value)
    return this.identity.get(key) ?? key
  }

  /** Reads the folders anew, forgetting what was read before. */
  async read(paths: readonly string[]): Promise<void> {
    this.identity = await folderIdentities(paths, this.options)
  }

  /** Reads folders that could not be read before, as when a disk comes back. */
  async learn(paths: readonly string[]): Promise<void> {
    for (const [key, id] of await folderIdentities(paths, this.options)) this.identity.set(key, id)
  }

  /**
   * Reads again the stored spellings taken for `canonical`'s folder, and `value` if it is one, so a
   * link pointed elsewhere since stops matching it. One that cannot be read now matches only itself.
   */
  async recheck(value: string, canonical: string, stored: readonly string[]): Promise<void> {
    const target = this.key(canonical)
    const again = stored.filter((path) => {
      const key = this.key(path)
      return key !== target && (key === this.key(value) || this.identity.get(key) === target)
    })
    if (again.length === 0) return
    const read = await folderIdentities(again, this.options)
    for (const key of again.map((path) => this.key(path))) {
      const id = read.get(key)
      if (id === undefined) this.identity.delete(key)
      else this.identity.set(key, id)
    }
  }

  /**
   * Notes, for each record of `before` that became part of one of `after`, its own key and the
   * spelling the one kept has, which what named the record it went into follows. `carried`: those
   * of an earlier start that its sessions may not have followed yet.
   */
  noteMerged(
    before: readonly ProjectRecord[],
    after: readonly ProjectRecord[],
    carried: Readonly<Record<string, string>> = {},
  ): void {
    const kept = new Map(after.map((record) => [this.of(record.path), record.path]))
    this.merged = new Map(Object.entries(carried))
    for (const record of before) {
      const into = kept.get(this.of(record.path))
      if (into !== undefined && this.key(into) !== this.key(record.path)) {
        this.merged.set(this.key(record.path), into)
      }
    }
  }

  mergedSpellings(): ReadonlyMap<string, string> {
    return this.merged
  }

  /** The other spellings of a project's own folder: what it really is, and records merged in. */
  aliasesOf(own: string): string[] {
    const key = this.key(own)
    const real = this.identity.get(key)
    const merged = [...this.merged].flatMap(([from, into]) =>
      this.key(into) === key ? [from] : [],
    )
    return [...new Set([...(real !== undefined && real !== key ? [real] : []), ...merged])]
  }
}
