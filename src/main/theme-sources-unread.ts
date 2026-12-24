import { readJsonFile } from './json-file'
import { createLogger } from './log'
import type { ThemeSources } from './themes'
import { noteUnread } from './unread-files'

const log = createLogger('themes')

/** Adds what `from` has that `to` does not. */
function fill<T>(to: Map<string, T>, from: ReadonlyMap<string, T>): void {
  for (const [id, source] of from) if (!to.has(id)) to.set(id, source)
}

/**
 * `theme-sources.json` at `path` could not be read: nothing is saved to it until it is, when
 * `sources`, which the theme store holds, gets what it says of the other themes.
 */
export function noteUnreadThemeSources(
  path: string,
  reason: string,
  sources: ThemeSources,
  read: (path: string) => Promise<ThemeSources>,
): void {
  log.error(`Could not read ${path}: ${reason}; it stays as it is and nothing is saved to it`)
  noteUnread(path, async () => {
    if ((await readJsonFile(path)).kind === 'failed') return false
    const stored = await read(path)
    fill(sources.catalog, stored.catalog)
    fill(sources.marketplace, stored.marketplace)
    fill(sources.github, stored.github)
    return true
  })
}
