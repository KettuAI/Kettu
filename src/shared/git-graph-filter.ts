// Shared commit history filter types, validation bounds, and RPC contract for `git.graph`.

import type { BranchGraphPage } from './git'

export const GIT_GRAPH_FILTER_MAX_ITEMS = 8
export const GIT_GRAPH_FILTER_MAX_VALUE_LENGTH = 256
export const GIT_GRAPH_FILTER_MIN_TIMESTAMP_MS = 0
export const GIT_GRAPH_FILTER_MAX_TIMESTAMP_MS = 8_640_000_000_000_000

// Rejects NUL, CR, LF, DEL, and ASCII control bytes; tab (0x09) is optionally allowed for `-S`.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_FILTER_CHAR_RE = /[\x00-\x1f\x7f]/
// eslint-disable-next-line no-control-regex
const FORBIDDEN_PICKAXE_CHAR_RE = /[\x00-\x08\x0a-\x1f\x7f]/

/** Structured commit history filter evaluated on the host by Git. */
export interface BranchGraphFilter {
  /** Commit message substrings (`--grep`, case-insensitive literal, all must match). */
  messages?: readonly string[]
  /** Author or co-author substrings; each matches the commit author or a Co-authored-by trailer. */
  authors?: readonly string[]
  /** Repository path substrings (`-- <pathspec>`, case-insensitive literal substring). */
  paths?: readonly string[]
  /** Literal string added or removed by a commit (`-S`). */
  text?: string
  /** Inclusive lower bound on commit timestamp in Unix milliseconds (`--since`). */
  since?: number
  /** Inclusive upper bound on commit timestamp in Unix milliseconds (`--until`). */
  until?: number
}

/** True when `value` fits the filter length bound and has no forbidden control characters. */
export function isValidGraphFilterValue(value: string, options?: { allowTab?: boolean }): boolean {
  if (value.length === 0 || value.length > GIT_GRAPH_FILTER_MAX_VALUE_LENGTH) return false
  if (value.trim().length === 0) return false
  const forbidden = options?.allowTab ? FORBIDDEN_PICKAXE_CHAR_RE : FORBIDDEN_FILTER_CHAR_RE
  return !forbidden.test(value)
}

/** True when `filter` contains at least one active commit filter criterion. */
export function hasBranchGraphFilter(filter: BranchGraphFilter | null | undefined): boolean {
  if (!filter) return false
  return (
    (filter.messages !== undefined && filter.messages.length > 0) ||
    (filter.authors !== undefined && filter.authors.length > 0) ||
    (filter.paths !== undefined && filter.paths.length > 0) ||
    (filter.text !== undefined && filter.text.length > 0) ||
    filter.since !== undefined ||
    filter.until !== undefined
  )
}

export const GIT_GRAPH_METHODS = ['git.graph', 'git.cancelGraph'] as const

export interface GitGraphContract {
  // Read-only paginated commit graph across branches, tags, and HEAD (or HEAD first-parent when
  // `head` is true), optionally filtered by Git and cancellable via `requestId`.
  'git.graph': {
    params: {
      projectPath: string
      limit?: number
      skip?: number
      head?: boolean
      ref?: string
      stats?: boolean
      filter?: BranchGraphFilter
      requestId?: string
    }
    result: BranchGraphPage
  }
  // Cancels an in-flight `git.graph` request issued with the matching `requestId` on this port.
  'git.cancelGraph': {
    params: { projectPath: string; requestId: string }
    result: { cancelled: boolean }
  }
}
