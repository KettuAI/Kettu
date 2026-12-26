// What a change of a project's folder replaces: a path equal to the old folder or under it,
// compared segment by segment, so `/a/proj` never touches `/a/proj-2`.

import path from 'node:path'
import type { Platform } from '@shared/platform'
import { mapStoredPaths } from '@shared/stored-paths'
import { isAbsolutePath, pathKey } from '../paths'

export interface PathMove {
  from: string
  to: string
  platform: Platform
}

const FILE_URI = /^file:\/\//i

function encodeSegments(value: string): string {
  return value
    .split('/')
    .map((segment) => (/^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)))
    .join('/')
}

function moveUri(value: string, move: PathMove): string | null {
  const local = value.replace(FILE_URI, '')
  const end = local.search(/[?#]/)
  const pathname = end < 0 ? local : local.slice(0, end)
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  const win = move.platform === 'win32'
  const moved = movePath(win ? decoded.replace(/^\/(?=[A-Za-z]:)/, '') : decoded, move)
  if (moved === null) return null
  const slashed = win ? moved.replace(/\\/g, '/') : moved
  const lead = win && /^[A-Za-z]:/.test(slashed) ? '/' : ''
  return `file://${lead}${encodeSegments(slashed)}${end < 0 ? '' : local.slice(end)}`
}

/** Whether a POSIX suffix under the project root never climbs above depth 0 via `..`. */
function staysWithinRoot(rest: string): boolean {
  let depth = 0
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      depth -= 1
      if (depth < 0) return false
    } else {
      depth += 1
    }
  }
  return true
}

/** `value` under the new folder, or null when it is neither the old folder nor inside it. */
export function movePath(value: string, move: PathMove): string | null {
  if (FILE_URI.test(value)) return moveUri(value, move)
  const { from, to, platform } = move
  if (!isAbsolutePath(value, platform)) return null
  const p = platform === 'win32' ? path.win32 : path.posix
  const fromKey = pathKey(from, platform)
  const key = pathKey(value, platform)
  if (key === fromKey) return to
  const base = fromKey.endsWith(p.sep) ? fromKey : `${fromKey}${p.sep}`
  if (!key.startsWith(base)) return null
  const lead = from.replace(/[\\/]+$/, '')
  // What follows the folder stays as it was written unless `..` climbs above the project root.
  if (platform !== 'win32' && value.startsWith(`${lead}/`)) {
    const rest = value.slice(lead.length + 1)
    if (rest === '') return to
    if (staysWithinRoot(rest)) return `${to.replace(/\/+$/, '')}/${rest}`
  }
  const rest = p.relative(p.normalize(from), p.normalize(value))
  const moved = p.join(to, rest)
  // Keeps the separators the value was written with.
  return platform === 'win32' && !value.includes('\\') ? moved.replace(/\\/g, '/') : moved
}

/** A path used as an object's key, which on Windows may be stored in its comparable form. */
export function moveKey(key: string, move: PathMove): string | null {
  const moved = movePath(key, move)
  if (moved === null || move.platform !== 'win32') return moved
  return key === pathKey(key, 'win32') ? pathKey(moved, 'win32') : moved
}

/** Whatever names another computer holds that computer's paths. */
function onOtherComputer(value: Record<string, unknown>): boolean {
  return (
    (typeof value.hostId === 'string' && value.hostId !== '') ||
    (typeof value.targetHostId === 'string' && value.targetHostId !== '')
  )
}

/** `value` with every stored path moved; the same object when nothing in it moves. */
export function moveJson<T>(value: T, move: PathMove): T {
  return mapStoredPaths(value, {
    value: (text) => movePath(text, move),
    key: (key) => moveKey(key, move),
    skip: onOtherComputer,
  })
}
