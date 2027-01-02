// Safe normalization, Git CLI argument construction, and log parsing for filtered commit history.

import {
  GIT_GRAPH_FILTER_MAX_ITEMS,
  GIT_GRAPH_FILTER_MAX_TIMESTAMP_MS,
  GIT_GRAPH_FILTER_MAX_VALUE_LENGTH,
  GIT_GRAPH_FILTER_MIN_TIMESTAMP_MS,
  isValidGraphFilterValue,
  type BranchGraphFilter,
  type CommitCoAuthor,
} from '@shared/git'
import { parseCommitCoAuthors } from './parse'

export interface NormalizedBranchGraphFilter {
  messages: readonly string[]
  authors: readonly string[]
  paths: readonly string[]
  text: string | null
  since: number | null
  until: number | null
}

/** Git log execution timeout for filtered reads without `-S` pickaxe scanning. */
export const GIT_FILTER_TIMEOUT_MS = 30_000
/** Git log execution timeout for `-S` pickaxe searches across large histories. */
export const GIT_PICKAXE_TIMEOUT_MS = 90_000

const OID_RE = /^[0-9a-f]{40,64}$/i
const TRAILER_CO_AUTHOR_PREFIX = '^[[:space:]]*Co-authored-by:.*'

function normalizeStringArray(raw: readonly string[] | undefined, field: string): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error(`Invalid git graph filter ${field}`)
  if (raw.length > GIT_GRAPH_FILTER_MAX_ITEMS) {
    throw new Error(
      `Invalid git graph filter ${field}: at most ${GIT_GRAPH_FILTER_MAX_ITEMS} items`,
    )
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !isValidGraphFilterValue(item)) {
      throw new Error(
        `Invalid git graph filter ${field} value (must be 1..${GIT_GRAPH_FILTER_MAX_VALUE_LENGTH} chars without control characters)`,
      )
    }
    const trimmed = item.trim()
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

function normalizeTimestamp(raw: number | null | undefined, field: string): number | null {
  if (raw === undefined || raw === null) return null
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    raw < GIT_GRAPH_FILTER_MIN_TIMESTAMP_MS ||
    raw > GIT_GRAPH_FILTER_MAX_TIMESTAMP_MS
  ) {
    throw new Error(`Invalid git graph filter ${field} timestamp`)
  }
  return raw
}

/** Validates and canonicalizes a `BranchGraphFilter`, returning null when no filter is active. */
export function normalizeBranchGraphFilter(
  filter: BranchGraphFilter | NormalizedBranchGraphFilter | null | undefined,
): NormalizedBranchGraphFilter | null {
  if (filter === undefined || filter === null) return null
  if (typeof filter !== 'object' || Array.isArray(filter)) {
    throw new Error('Invalid git graph filter')
  }
  const messages = normalizeStringArray(filter.messages, 'messages')
  const authors = normalizeStringArray(filter.authors, 'authors')
  const paths = normalizeStringArray(filter.paths, 'paths')

  let text: string | null = null
  if (filter.text !== undefined && filter.text !== null) {
    if (
      typeof filter.text !== 'string' ||
      !isValidGraphFilterValue(filter.text, { allowTab: true })
    ) {
      throw new Error(
        `Invalid git graph filter text value (must be 1..${GIT_GRAPH_FILTER_MAX_VALUE_LENGTH} chars without newlines or NUL)`,
      )
    }
    text = filter.text
  }

  const since = normalizeTimestamp(filter.since, 'since')
  const until = normalizeTimestamp(filter.until, 'until')

  if (
    messages.length === 0 &&
    authors.length === 0 &&
    paths.length === 0 &&
    text === null &&
    since === null &&
    until === null
  ) {
    return null
  }
  return { messages, authors, paths, text, since, until }
}

/** Escapes every POSIX extended regular expression metacharacter so values match literally. */
export function escapePosixEre(value: string): string {
  return value.replace(/[.^$*+?()[\]{}|\\]/g, '\\$&')
}

/** Escapes Git fnmatch pathspec wildcards so path substring filters never expand globs. */
export function escapePathspecWildcards(value: string): string {
  return value.replace(/[\\*?[\]]/g, '\\$&')
}

/**
 * Wraps a repository path substring in a single `:(icase)*<escaped>*` pathspec argument.
 * The `:(icase)` prefix neutralizes user-supplied pathspec magic (such as `:(exclude)` or `:!`)
 * and leading dashes, while wildcard escaping keeps `*`, `?`, `[`, `]`, and `\` literal.
 */
export function buildPathspecArg(rawPath: string): string {
  return `:(icase)*${escapePathspecWildcards(rawPath)}*`
}

export interface AuthorQueryClause {
  /** Author value matched against the commit author header (`--author=`), or null for co-author-only. */
  primaryAuthor: string | null
  /** Author values matched against `Co-authored-by:` trailers via `--grep=`. */
  coAuthors: readonly string[]
}

/**
 * Expands `authors` into covering `(primaryAuthor, coAuthors)` query clauses so each author token
 * matches either the commit author header or a `Co-authored-by:` trailer, and multiple author
 * tokens narrow via intersection (every listed person must appear on the commit).
 */
export function buildAuthorQueryClauses(authors: readonly string[]): AuthorQueryClause[] {
  if (authors.length === 0) return [{ primaryAuthor: null, coAuthors: [] }]
  const clauses: AuthorQueryClause[] = []
  for (let i = 0; i < authors.length; i++) {
    clauses.push({
      primaryAuthor: authors[i]!,
      coAuthors: authors.filter((_, idx) => idx !== i),
    })
  }
  clauses.push({ primaryAuthor: null, coAuthors: authors })
  return clauses
}

/** Picks the most specific path substring (longest) to pass as Git's primary pathspec filter. */
export function pickPrimaryPath(paths: readonly string[]): string | null {
  if (paths.length === 0) return null
  let best = paths[0]!
  for (let i = 1; i < paths.length; i++) {
    if (paths[i]!.length > best.length) best = paths[i]!
  }
  return best
}

export interface BuildBranchGraphLogArgsOptions {
  revArgs: readonly string[]
  /** Read an explicit batch of OIDs without walking their ancestors or paginating again. */
  fromStdin?: boolean
  skip: number
  maxCount: number
  stats: boolean
  filter: NormalizedBranchGraphFilter | null
  authorClause?: AuthorQueryClause
  /** Uses `--numstat` and `core.quotepath=false` so multi-path AND filtering inspects touched files. */
  includeChangedPaths?: boolean
  /** Includes committer timestamp `%ct` right after `%at` for deterministic author-clause merging. */
  includeCommitTime?: boolean
}

/**
 * Builds the complete `git` argv array for reading one commit history page. Every user-supplied
 * filter value is embedded inside a single option-safe argument (`--grep=`, `--author=`, `-S`,
 * `--since=`, `--until=`, or a `:(icase)*...*` pathspec strictly after `--`) so no value can ever
 * be parsed as a CLI option or revision.
 */
export function buildBranchGraphLogArgs(options: BuildBranchGraphLogArgsOptions): string[] {
  const {
    revArgs,
    skip,
    maxCount,
    stats,
    filter: input,
    authorClause = { primaryAuthor: null, coAuthors: [] },
    includeChangedPaths = false,
    includeCommitTime = false,
  } = options

  const filter = options.fromStdin && input ? { ...input, since: null, until: null } : input
  const args: string[] = []
  if (includeChangedPaths) {
    args.push('-c', 'core.quotepath=false')
  }

  args.push('log', ...(options.fromStdin ? ['--no-walk=unsorted', '--stdin'] : revArgs))

  if (filter === null) {
    args.push('--date-order')
  }

  args.push('--no-show-signature', '--encoding=UTF-8')
  if (!options.fromStdin) args.push(`--skip=${skip}`, `--max-count=${maxCount}`)

  if (filter !== null) {
    const usesEre = authorClause.coAuthors.length > 0
    const hasAuthorOrMessage =
      authorClause.primaryAuthor !== null ||
      authorClause.coAuthors.length > 0 ||
      filter.messages.length > 0

    if (hasAuthorOrMessage) {
      args.push('--regexp-ignore-case', usesEre ? '--extended-regexp' : '--fixed-strings')
      const grepCount = authorClause.coAuthors.length + filter.messages.length
      if (grepCount > 1 || (grepCount > 0 && authorClause.primaryAuthor !== null)) {
        args.push('--all-match')
      }
      if (authorClause.primaryAuthor !== null) {
        // Match the raw %an and %ae identities shown in history even when log.mailmap is enabled.
        args.push('--no-mailmap')
        const pattern = usesEre
          ? escapePosixEre(authorClause.primaryAuthor)
          : authorClause.primaryAuthor
        args.push(`--author=${pattern}`)
      }
      for (const coAuthor of authorClause.coAuthors) {
        args.push(`--grep=${TRAILER_CO_AUTHOR_PREFIX}${escapePosixEre(coAuthor)}`)
      }
      for (const message of filter.messages) {
        const pattern = usesEre ? escapePosixEre(message) : message
        args.push(`--grep=${pattern}`)
      }
    }

    if (filter.text !== null && (!includeChangedPaths || options.fromStdin)) {
      // Single combined `-S<value>` argument prevents values starting with `-` from acting as flags.
      args.push(`-S${filter.text}`)
    }

    if (filter.since !== null) {
      args.push(`--since=${new Date(filter.since).toISOString()}`)
    }
    if (filter.until !== null) {
      args.push(`--until=${new Date(filter.until).toISOString()}`)
    }
  }

  const timeFields = includeCommitTime ? '%at%x00%ct' : '%at'
  const recordFields = `%H%x00%P%x00%an%x00%ae%x00${timeFields}%x00%s%x00%b`

  if (includeChangedPaths && filter?.text) {
    args.push('--diff-merges=first-parent', '--no-patch', '--format=%H')
    if (options.fromStdin) {
      return [...args, '--pickaxe-all', '--', ...filter.paths.map(buildPathspecArg)]
    }
  } else if (includeChangedPaths) {
    args.push(
      '--diff-merges=first-parent',
      '--full-diff',
      '--numstat',
      `--format=%x1e${recordFields}%x1f`,
    )
  } else if (stats) {
    args.push('--diff-merges=first-parent', '--shortstat', `--format=%x1e${recordFields}%x1f`)
  } else {
    args.push(`--format=${recordFields}%x1e`)
  }

  args.push('--')

  if (filter !== null && filter.paths.length > 0) {
    const primary = includeChangedPaths ? pickPrimaryPath(filter.paths) : filter.paths[0]!
    if (primary !== null) args.push(buildPathspecArg(primary))
  }

  return args
}

/** Unquotes a Git C-quoted path line (only emitted for paths containing quotes or control chars). */
export function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw
  let out = ''
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i]!
    if (ch !== '\\' || i + 1 >= raw.length - 1) {
      out += ch
      continue
    }
    const next = raw[++i]!
    switch (next) {
      case '\\':
      case '"':
        out += next
        break
      case 't':
        out += '\t'
        break
      case 'n':
        out += '\n'
        break
      case 'r':
        out += '\r'
        break
      default:
        out += next
        break
    }
  }
  return out
}

export interface FilteredGraphLogEntry {
  oid: string
  parents: string[]
  authorName: string
  authorEmail: string
  coAuthors: CommitCoAuthor[]
  /** Author timestamp in seconds since epoch. */
  time: number
  /** Committer timestamp in seconds since epoch (for deterministic merging across author clauses). */
  commitTime: number
  subject: string
  insertions?: number
  deletions?: number
  changedPaths?: string[]
}

function parseShortstatLine(section: string): { insertions: number; deletions: number } | null {
  const trimmed = section.trim()
  if (!trimmed) return null
  const ins = /(\d+)\s+insertion/.exec(trimmed)
  const del = /(\d+)\s+deletion/.exec(trimmed)
  if (!ins && !del) return null
  return {
    insertions: ins ? Number(ins[1]) : 0,
    deletions: del ? Number(del[1]) : 0,
  }
}

function parseNumstatSection(
  section: string,
  includeStats: boolean,
): { paths: string[]; insertions?: number; deletions?: number } {
  const paths: string[] = []
  let insertions = 0
  let deletions = 0
  let sawNumeric = false

  for (const rawLine of section.split(/\r?\n/)) {
    if (!rawLine) continue
    const firstTab = rawLine.indexOf('\t')
    if (firstTab < 0) continue
    const secondTab = rawLine.indexOf('\t', firstTab + 1)
    if (secondTab < 0) continue
    const insStr = rawLine.slice(0, firstTab)
    const delStr = rawLine.slice(firstTab + 1, secondTab)
    const rawPath = rawLine.slice(secondTab + 1)
    if (rawPath) paths.push(unquoteGitPath(rawPath))
    if (includeStats && insStr !== '-' && delStr !== '-') {
      const insNum = Number(insStr)
      const delNum = Number(delStr)
      if (Number.isFinite(insNum) && Number.isFinite(delNum)) {
        insertions += insNum
        deletions += delNum
        sawNumeric = true
      }
    }
  }

  return {
    paths,
    ...(includeStats && sawNumeric ? { insertions, deletions } : {}),
  }
}

/**
 * Parses filtered `git log` output produced by `buildBranchGraphLogArgs`, supporting optional
 * `%ct` committer timestamps, `--shortstat`, and `--numstat` changed-path lists.
 */
export function parseFilteredGraphLog(
  output: string,
  options: {
    includeCommitTime: boolean
    includeChangedPaths: boolean
    includeStats: boolean
  },
): FilteredGraphLogEntry[] {
  const { includeCommitTime, includeChangedPaths, includeStats } = options
  const entries: FilteredGraphLogEntry[] = []

  for (const rawRecord of output.split('\x1e')) {
    const record = rawRecord.replace(/^\r?\n+|\r?\n+$/g, '')
    if (!record) continue
    const statSep = record.lastIndexOf('\x1f')
    const metaPart = statSep >= 0 ? record.slice(0, statSep) : record
    const statPart = statSep >= 0 ? record.slice(statSep + 1) : null
    const fields = metaPart.split('\0')

    const oid = fields[0]
    if (!oid || !OID_RE.test(oid.trim())) continue
    const parentsRaw = fields[1] ?? ''
    const authorName = fields[2] ?? ''
    const authorEmail = (fields[3] ?? '').trim()
    const timeRaw = fields[4]
    if (timeRaw === undefined) continue
    const time = Number(timeRaw) || 0

    let commitTime = time
    let subjectIdx = 5
    if (includeCommitTime) {
      commitTime = Number(fields[5]) || time
      subjectIdx = 6
    }
    const subject = (fields[subjectIdx] ?? '').replace(/\r$/, '')
    const rawBody = fields.length > subjectIdx + 1 ? fields.slice(subjectIdx + 1).join('\0') : ''
    const { coAuthors } = rawBody ? parseCommitCoAuthors(rawBody, authorEmail) : { coAuthors: [] }

    let insertions: number | undefined
    let deletions: number | undefined
    let changedPaths: string[] | undefined

    if (statPart !== null) {
      if (includeChangedPaths) {
        const parsed = parseNumstatSection(statPart, includeStats)
        changedPaths = parsed.paths
        insertions = parsed.insertions
        deletions = parsed.deletions
      } else if (includeStats) {
        const parsed = parseShortstatLine(statPart)
        if (parsed !== null) {
          insertions = parsed.insertions
          deletions = parsed.deletions
        }
      }
    }

    entries.push({
      oid: oid.trim(),
      parents: parentsRaw
        .trim()
        .split(/\s+/)
        .filter((p) => OID_RE.test(p)),
      authorName,
      authorEmail,
      coAuthors,
      time,
      commitTime,
      subject,
      ...(insertions !== undefined ? { insertions } : {}),
      ...(deletions !== undefined ? { deletions } : {}),
      ...(changedPaths !== undefined ? { changedPaths } : {}),
    })
  }

  return entries
}

/** True when a commit's changed paths satisfy every path substring filter (case-insensitive). */
export function commitMatchesAllPaths(
  changedPaths: readonly string[],
  requiredPaths: readonly string[],
): boolean {
  if (requiredPaths.length <= 1) return true
  const lowered = changedPaths.map((p) => p.toLowerCase())
  for (const needle of requiredPaths) {
    const q = needle.toLowerCase()
    if (!lowered.some((p) => p.includes(q))) return false
  }
  return true
}
