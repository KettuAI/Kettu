// The folder picker's path field and the places beside its folders: what to complete while a path
// is typed, whose answer counts, why a path cannot be gone to, and where home and the disks are.

import type { Platform } from '@shared/platform'
import type { PathCompletion, PathPlaces } from '@shared/remote/host-admin'
import { listing, type HostFolder } from '@renderer/features/session/new-session/host-folders'
import { homeStart, joinPath, pathEntries, typedFolder } from './host-path'

/**
 * What to ask the host to complete for a path being typed, or null while it is no full path yet.
 * Spaces and quotes around it stay until Enter, as a name may hold them; a Windows share needs its
 * server and its own name first, since a server's shares cannot be listed as folders.
 */
export function completing(typed: string, platform: Platform): string | null {
  const text = typed.trimStart()
  if (typedFolder(text, platform) === null || /^["']/.test(text)) return null
  if (platform !== 'win32') return text
  if (/^[A-Za-z]:$/.test(text)) return null
  return /^[\\/]{2}/.test(text) && !/^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]/.test(text) ? null : text
}

/** The folders that go on from what was typed; hidden ones once a dot starts the name. */
export function suggestionsOf(
  typed: string,
  completion: PathCompletion,
  platform: Platform,
): HostFolder[] {
  const repos = new Set(completion.entries.filter((e) => e.repo).map((e) => e.name))
  return pathEntries(typed, completion, 'folder', platform).map(({ name }) => ({
    name,
    path: joinPath(completion.folder, name, platform),
    repo: repos.has(name),
  }))
}

/**
 * Why a typed path is no folder to go to, or null when it is one. An older host names no error,
 * and only leaves out what the path is.
 */
export function typedProblem(
  found: PathCompletion,
): 'notFolder' | NonNullable<PathCompletion['error']> | null {
  if (found.exact?.kind === 'file') return 'notFolder'
  if (found.error) return found.error
  return found.exact ? null : 'missing'
}

/** The host's places; null from a host before `paths.places`, which is not asked, or on failure. */
export async function askPlaces(
  supported: boolean,
  ask: () => Promise<PathPlaces>,
): Promise<PathPlaces | null> {
  if (!supported) return null
  return ask().catch(() => null)
}

/** How long typing pauses before the host is asked. */
const TYPING_MS = 120

/**
 * Asks for the completions of the text typed last: `answer` gets no answer to an older text, even
 * when it arrives after the newer one's. A failure answers null, as there is nothing to offer.
 */
export function createCompleter(
  ask: (typed: string) => Promise<PathCompletion>,
  answer: (typed: string, completion: PathCompletion | null) => void,
): { type(typed: string): void; stop(): void } {
  let latest = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = (): void => {
    latest++
    clearTimeout(timer)
  }
  return {
    stop,
    type(typed) {
      stop()
      const asked = latest
      const settle = (completion: PathCompletion | null): void => {
        if (asked === latest) answer(typed, completion)
      }
      timer = setTimeout(() => void ask(typed).then(settle, () => settle(null)), TYPING_MS)
    },
  }
}

export interface Place {
  kind: 'home' | 'root' | 'disk'
  name: string
  path: string
}

/**
 * The places beside the folders: the home folder, the root and the data disks, or a Windows host's
 * drives in place of the last two. `known` is null until the host has answered, or when it cannot.
 */
export function placesOf(known: PathPlaces | null, platform: Platform): Place[] {
  const home: Place = { kind: 'home', name: '', path: known?.home ?? homeStart(platform) }
  const disks = (known?.volumes ?? []).map((volume): Place => ({ kind: 'disk', ...volume }))
  return platform === 'win32'
    ? [home, ...disks]
    : [home, { kind: 'root', name: '', path: '/' }, ...disks]
}

/** The place `folder` is in, the innermost one, as a disk inside the home folder is itself. */
export function placeAt(
  places: readonly Place[],
  folder: string,
  platform: Platform,
): Place | null {
  const fold = (path: string): string => {
    const full = listing(path, platform)
    return platform === 'win32' ? full.replaceAll('/', '\\').toLowerCase() : full
  }
  const at = fold(folder)
  let found: Place | null = null
  for (const place of places) {
    if (!at.startsWith(fold(place.path))) continue
    if (!found || fold(place.path).length > fold(found.path).length) found = place
  }
  return found
}
