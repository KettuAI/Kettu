// What a client keeps on its own device by a project's folder, such as drafts and open panels,
// once a host gave that project another one.

import { mapStoredPaths } from './stored-paths'

/** A project's folder before and after, as the client names them: with the host's prefix. */
export interface ClientMove {
  from: string
  to: string
}

export interface ClientStorage {
  readonly length: number
  key(index: number): string | null
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

const HOST = 'kettu-host:'
const HOST_PREFIX = /^kettu-host:[0-9a-f]{32}:/
/** What may stand before a folder in a key, as in `draft:new:project:<folder>`. */
const LEAD = /^(?:[a-z][a-z0-9-]*:)*$/i
const WINDOWS = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/

function comparable(value: string, windows: boolean): string {
  return windows ? value.replace(/\//g, '\\').toLowerCase() : value
}

/** `text` with the old folder replaced where it names it or a path under it; null otherwise. */
export function moveClientPath(text: string, move: ClientMove): string | null {
  const prefix = HOST_PREFIX.exec(move.from)?.[0] ?? ''
  const windows = WINDOWS.test(move.from.slice(prefix.length))
  const from = comparable(move.from.slice(prefix.length), windows).replace(/(?<=.)[\\/]$/, '')
  const compared = prefix + from
  const whole = windows
    ? text.replace(/^(.*?)((?:[A-Za-z]:[\\/]|[\\/]{2}).*)$/s, (_, lead: string, rest: string) => {
        return lead + comparable(rest, true)
      })
    : text
  const at = whole.indexOf(compared)
  if (at < 0) return null
  const lead = text.slice(0, at)
  if (!LEAD.test(lead) || lead.includes(HOST)) return null
  const rest = text.slice(at + compared.length)
  if (rest !== '' && rest[0] !== '/' && !(windows && rest[0] === '\\')) return null
  return lead + move.to + rest
}

/** Lists that hosts send again by themselves. */
function isHostCache(key: string): boolean {
  return key.startsWith('hosts.sessions')
}

function movedValue(raw: string, move: ClientMove): string {
  const local = !move.from.startsWith(HOST)
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return raw
  }
  const map = (text: string): string | null => moveClientPath(text, move)
  const moved = mapStoredPaths(value, {
    value: map,
    key: map,
    // A folder without a prefix beside another host's id is that host's.
    skip: (record) => local && typeof record.hostId === 'string' && record.hostId !== '',
  })
  return moved === value ? raw : JSON.stringify(moved)
}

/**
 * Moves what `storage` keeps by a project's old folder to its new one and returns how many entries
 * changed; with `dry` it only counts. An entry that cannot be written stays as it was.
 */
export function moveClientStorage(
  storage: ClientStorage,
  moves: readonly ClientMove[],
  skip: (key: string) => boolean = () => false,
  dry = false,
): number {
  let changed = 0
  for (const move of moves) {
    const keys: string[] = []
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (key !== null && !isHostCache(key) && !skip(key)) keys.push(key)
    }
    for (const key of keys) {
      const raw = storage.getItem(key)
      if (raw === null) continue
      const nextKey = moveClientPath(key, move) ?? key
      const next = movedValue(raw, move)
      if (nextKey === key && next === raw) continue
      changed++
      if (dry) continue
      const replaced = nextKey === key ? null : storage.getItem(nextKey)
      try {
        // Removed first, as a full storage may not hold both.
        if (nextKey !== key) storage.removeItem(key)
        storage.setItem(nextKey, next)
      } catch {
        if (nextKey !== key) {
          if (replaced !== null) storage.setItem(nextKey, replaced)
          storage.setItem(key, raw)
        }
      }
    }
  }
  return changed
}
