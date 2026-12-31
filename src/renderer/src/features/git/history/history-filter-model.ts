// Pure model for unified commit history filter tokens, suggestions, date presets, and recent filters.

import type { TFunction } from 'i18next'
import {
  GIT_GRAPH_FILTER_MAX_ITEMS,
  GIT_GRAPH_FILTER_MAX_VALUE_LENGTH,
  hasBranchGraphFilter,
  type BranchGraphCommit,
  type BranchGraphFilter,
} from '@shared/git'
import { readJson, writeJson } from '@renderer/lib/storage'

export type HistoryFilterDatePreset = '7d' | '30d' | '90d'

export type HistoryFilterToken =
  | { kind: 'message'; value: string }
  | { kind: 'author'; value: string; email?: string }
  | { kind: 'path'; value: string }
  | { kind: 'text'; value: string }
  | { kind: 'date'; preset: HistoryFilterDatePreset; sinceMs?: number }
  | { kind: 'since'; date: string }

export interface HistoryKnownAuthor {
  name: string
  email: string
  commitOid?: string
  onRemote?: boolean
}

export interface HistoryFilterSuggestion {
  id: string
  token: HistoryFilterToken
  /** Visual presentation: `'offer'` uses `"Message contains …"`, `'token'` uses `"Author: …"`. */
  mode: 'offer' | 'token'
  authorMeta?: HistoryKnownAuthor
}

export interface HistoryFilterSuggestionGroups {
  filterItems: readonly HistoryFilterSuggestion[]
  recentItems: readonly HistoryFilterSuggestion[]
}

const RECENT_STORAGE_KEY = 'git:history-recent-filters:v1'
const MAX_RECENT_PER_REPO = 6
const MAX_STORED_REPOS = 16
const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
// eslint-disable-next-line no-control-regex
const STRIP_CONTROL_RE = /[\x00-\x1f\x7f]+/g
// eslint-disable-next-line no-control-regex
const STRIP_PICKAXE_CONTROL_RE = /[\x00-\x08\x0a-\x1f\x7f]+/g

const DATE_PRESET_DAYS: Record<HistoryFilterDatePreset, number> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
}

const DATE_PRESETS: readonly HistoryFilterDatePreset[] = ['7d', '30d', '90d']

/** Sanitizes user-typed filter text to stay within host validation bounds without control chars. */
export function sanitizeFilterText(raw: string, allowTab = false): string {
  // Only pickaxe values can still contain tabs after control character removal.
  const cleaned = raw
    .replace(allowTab ? STRIP_PICKAXE_CONTROL_RE : STRIP_CONTROL_RE, ' ')
    .replace(/^[^\S\t]+/, '')
    .slice(0, GIT_GRAPH_FILTER_MAX_VALUE_LENGTH)
    .replace(/[^\S\t]+$/, '')
  return cleaned.trim() ? cleaned : ''
}

/** Computes a minute-quantized lower-bound Unix ms timestamp for a relative date preset. */
export function datePresetSinceMs(preset: HistoryFilterDatePreset, nowMs = Date.now()): number {
  const raw = Math.max(0, nowMs - DATE_PRESET_DAYS[preset] * DAY_MS)
  return Math.floor(raw / MINUTE_MS) * MINUTE_MS
}

/** Parses a `YYYY-MM-DD` date string into local start-of-day Unix ms, or null if invalid. */
export function parseIsoDateStartMs(dateStr: string): number | null {
  const match = ISO_DATE_RE.exec(dateStr)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(year, month - 1, day, 0, 0, 0, 0)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null
  }
  return date.getTime()
}

/** Stable canonical key identifying one filter token (for deduplication and React keys). */
export function historyFilterTokenKey(token: HistoryFilterToken): string {
  switch (token.kind) {
    case 'message':
      return `message:${token.value.toLowerCase()}`
    case 'author':
      return `author:${(token.email || token.value).toLowerCase()}`
    case 'path':
      return `path:${token.value.toLowerCase()}`
    case 'text':
      return `text:${token.value}`
    case 'date':
      return `date:${token.preset}`
    case 'since':
      return `since:${token.date}`
  }
}

/**
 * Adds a token to the active token list:
 * - Date tokens replace any prior date token (single active time range).
 * - Pickaxe (`-S`) text tokens replace any prior pickaxe token (Git evaluates one `-S`).
 * - Message, author, and path tokens deduplicate and narrow further up to host limits.
 */
export function addHistoryFilterToken(
  tokens: readonly HistoryFilterToken[],
  rawNext: HistoryFilterToken,
  nowMs = Date.now(),
): HistoryFilterToken[] {
  let next: HistoryFilterToken = rawNext
  if (rawNext.kind === 'date') {
    next = {
      kind: 'date',
      preset: rawNext.preset,
      sinceMs: datePresetSinceMs(rawNext.preset, nowMs),
    }
  } else if (rawNext.kind === 'message' || rawNext.kind === 'author' || rawNext.kind === 'path') {
    const value = sanitizeFilterText(rawNext.value)
    if (!value) return [...tokens]
    next =
      rawNext.kind === 'author'
        ? { kind: 'author', value, ...(rawNext.email ? { email: rawNext.email } : {}) }
        : { kind: rawNext.kind, value }
  } else if (rawNext.kind === 'text') {
    const value = sanitizeFilterText(rawNext.value, true)
    if (!value) return [...tokens]
    next = { kind: 'text', value }
  } else if (rawNext.kind === 'since') {
    if (parseIsoDateStartMs(rawNext.date) === null) return [...tokens]
  }

  const nextKey = historyFilterTokenKey(next)

  if (next.kind === 'date' || next.kind === 'since') {
    const withoutDate = tokens.filter((item) => item.kind !== 'date' && item.kind !== 'since')
    return [...withoutDate, next]
  }
  if (next.kind === 'text') {
    const withoutText = tokens.filter((item) => item.kind !== 'text')
    return [...withoutText, next]
  }

  if (tokens.some((item) => historyFilterTokenKey(item) === nextKey)) {
    return [...tokens]
  }

  const sameKindCount = tokens.filter((item) => item.kind === next.kind).length
  if (sameKindCount >= GIT_GRAPH_FILTER_MAX_ITEMS) return [...tokens]
  return [...tokens, next]
}

/** Converts active tokens and optional live draft text into a host `BranchGraphFilter`, or null. */
export function toBranchGraphFilter(
  tokens: readonly HistoryFilterToken[],
  liveDraft = '',
): BranchGraphFilter | null {
  const messages: string[] = []
  const authors: string[] = []
  const paths: string[] = []
  let text: string | undefined
  let since: number | undefined

  const pushUnique = (list: string[], value: string) => {
    if (list.length >= GIT_GRAPH_FILTER_MAX_ITEMS) return
    if (!list.includes(value)) list.push(value)
  }

  for (const token of tokens) {
    switch (token.kind) {
      case 'message': {
        const clean = sanitizeFilterText(token.value)
        if (clean) pushUnique(messages, clean)
        break
      }
      case 'author': {
        const clean = sanitizeFilterText(token.email || token.value)
        if (clean) pushUnique(authors, clean)
        break
      }
      case 'path': {
        const clean = sanitizeFilterText(token.value)
        if (clean) pushUnique(paths, clean)
        break
      }
      case 'text': {
        const clean = sanitizeFilterText(token.value, true)
        if (clean) text = clean
        break
      }
      case 'date': {
        since = token.sinceMs ?? datePresetSinceMs(token.preset)
        break
      }
      case 'since': {
        const ms = parseIsoDateStartMs(token.date)
        if (ms !== null) since = ms
        break
      }
    }
  }

  const cleanDraft = sanitizeFilterText(liveDraft)
  if (cleanDraft) {
    const prefixed = parsePrefixedDraft(cleanDraft)
    if (prefixed) {
      switch (prefixed.kind) {
        case 'message':
          pushUnique(messages, prefixed.value)
          break
        case 'author':
          pushUnique(authors, prefixed.value)
          break
        case 'path':
          pushUnique(paths, prefixed.value)
          break
        case 'text':
          // Wait for explicit selection before triggering a heavy `-S` scan while still typing.
          break
      }
    } else {
      pushUnique(messages, cleanDraft)
    }
  }

  const filter: BranchGraphFilter = {
    ...(messages.length > 0 ? { messages } : {}),
    ...(authors.length > 0 ? { authors } : {}),
    ...(paths.length > 0 ? { paths } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(since !== undefined ? { since } : {}),
  }
  return hasBranchGraphFilter(filter) ? filter : null
}

/** Produces a stable serialization key for a `BranchGraphFilter` (empty string when null). */
export function branchGraphFilterKey(filter: BranchGraphFilter | null): string {
  if (!filter || !hasBranchGraphFilter(filter)) return ''
  return JSON.stringify([
    filter.messages ?? [],
    filter.authors ?? [],
    filter.paths ?? [],
    filter.text ?? null,
    filter.since ?? null,
    filter.until ?? null,
  ])
}

/** Merges primary authors and co-authors from loaded commits into a deduplicated known-author map. */
export function mergeKnownAuthors(
  existing: readonly HistoryKnownAuthor[],
  commits: readonly BranchGraphCommit[],
): HistoryKnownAuthor[] {
  if (commits.length === 0) return existing as HistoryKnownAuthor[]
  const byKey = new Map<string, HistoryKnownAuthor>()
  for (const author of existing) {
    const key = (author.email || author.name).trim().toLowerCase()
    if (key) byKey.set(key, author)
  }

  let changed = false
  const add = (name: string, email: string, commitOid?: string, onRemote?: boolean) => {
    const cleanName = name.trim()
    const cleanEmail = email.trim()
    if (!cleanName && !cleanEmail) return
    const key = (cleanEmail || cleanName).toLowerCase()
    const prev = byKey.get(key)
    if (!prev) {
      byKey.set(key, {
        name: cleanName || cleanEmail,
        email: cleanEmail,
        ...(commitOid ? { commitOid } : {}),
        ...(onRemote !== undefined ? { onRemote } : {}),
      })
      changed = true
    } else if (!prev.commitOid && commitOid) {
      byKey.set(key, { ...prev, commitOid, onRemote })
      changed = true
    }
  }

  for (const commit of commits) {
    add(commit.authorName, commit.authorEmail, commit.oid, commit.onRemote)
    if (commit.coAuthors) {
      for (const co of commit.coAuthors) {
        add(co.name, co.email, commit.oid, commit.onRemote)
      }
    }
  }

  return changed ? [...byKey.values()] : (existing as HistoryKnownAuthor[])
}

type PrefixedDraft =
  | { kind: 'author'; value: string }
  | { kind: 'path'; value: string }
  | { kind: 'message'; value: string }
  | { kind: 'text'; value: string }

function parsePrefixedDraft(trimmed: string, draft = trimmed): PrefixedDraft | null {
  const match =
    /^(author|作者|path|路径|msg|message|说明|text|code|diff|改动|-s)[:：]\s*(.+)$/i.exec(trimmed)
  if (!match) return null
  const prefix = match[1]!.toLowerCase()
  const value = sanitizeFilterText(match[2]!)
  if (!value) return null
  if (prefix === 'author' || prefix === '作者') return { kind: 'author', value }
  if (prefix === 'path' || prefix === '路径') return { kind: 'path', value }
  if (prefix === 'msg' || prefix === 'message' || prefix === '说明') {
    return { kind: 'message', value }
  }
  // Read the pickaxe value from the original draft before tabs become spaces.
  const text = sanitizeFilterText(draft.slice(draft.search(/[:：]/) + 1), true)
  return { kind: 'text', value: text }
}

function matchingDatePresets(query: string): HistoryFilterDatePreset[] {
  const q = query.toLowerCase()
  const out: HistoryFilterDatePreset[] = []
  if (
    q === '7' ||
    q === '7d' ||
    q === '7天' ||
    q.includes('7 天') ||
    q.includes('7 day') ||
    q === 'week' ||
    q === '周' ||
    q === '一周'
  ) {
    out.push('7d')
  }
  if (
    q === '30' ||
    q === '30d' ||
    q === '30天' ||
    q.includes('30 天') ||
    q.includes('30 day') ||
    q === 'month' ||
    q === '月' ||
    q === '一月'
  ) {
    out.push('30d')
  }
  if (q === '90' || q === '90d' || q === '90天' || q.includes('90 天') || q.includes('90 day')) {
    out.push('90d')
  }
  return out
}

function findAuthorMeta(
  token: HistoryFilterToken,
  knownAuthors: readonly HistoryKnownAuthor[],
): HistoryKnownAuthor | undefined {
  if (token.kind !== 'author') return undefined
  const needle = (token.email || token.value).toLowerCase()
  return (
    knownAuthors.find(
      (a) => a.email.toLowerCase() === needle || a.name.toLowerCase() === needle,
    ) ?? {
      name: token.value,
      email: token.email ?? '',
    }
  )
}

/**
 * Builds the `Filter` and `Recently used` suggestion sections for the unified search dropdown.
 */
export function buildHistoryFilterSuggestions(
  draft: string,
  activeTokens: readonly HistoryFilterToken[],
  knownAuthors: readonly HistoryKnownAuthor[],
  recentTokens: readonly HistoryFilterToken[],
): HistoryFilterSuggestionGroups {
  const activeKeys = new Set(activeTokens.map(historyFilterTokenKey))
  const trimmed = sanitizeFilterText(draft)
  const filterItems: HistoryFilterSuggestion[] = []
  const seenFilterKeys = new Set<string>()

  const pushFilter = (
    token: HistoryFilterToken,
    mode: 'offer' | 'token',
    authorMeta?: HistoryKnownAuthor,
  ) => {
    const key = historyFilterTokenKey(token)
    if (seenFilterKeys.has(key)) return
    seenFilterKeys.add(key)
    filterItems.push({
      id: `filter:${key}`,
      token,
      mode,
      ...(authorMeta ? { authorMeta } : {}),
    })
  }

  if (trimmed.length > 0) {
    const prefixed = parsePrefixedDraft(trimmed, draft)
    if (prefixed) {
      if (prefixed.kind === 'author') {
        const needle = prefixed.value.toLowerCase()
        const matched = knownAuthors.filter(
          (a) => a.name.toLowerCase().includes(needle) || a.email.toLowerCase().includes(needle),
        )
        for (const author of matched.slice(0, 4)) {
          const token: HistoryFilterToken = {
            kind: 'author',
            value: author.name,
            ...(author.email ? { email: author.email } : {}),
          }
          if (!activeKeys.has(historyFilterTokenKey(token))) pushFilter(token, 'token', author)
        }
        pushFilter({ kind: 'author', value: prefixed.value }, 'token', {
          name: prefixed.value,
          email: prefixed.value.includes('@') ? prefixed.value : '',
        })
      } else if (prefixed.value) {
        pushFilter({ kind: prefixed.kind, value: prefixed.value }, 'offer')
      }
    } else {
      pushFilter({ kind: 'message', value: trimmed }, 'offer')
      pushFilter({ kind: 'path', value: trimmed }, 'offer')
      const text = sanitizeFilterText(draft, true)
      if (text) pushFilter({ kind: 'text', value: text }, 'offer')

      // Matching authors (primary authors and co-authors seen in this repository).
      const needle = trimmed.toLowerCase()
      const matchedAuthors = knownAuthors.filter(
        (a) => a.name.toLowerCase().includes(needle) || a.email.toLowerCase().includes(needle),
      )
      for (const author of matchedAuthors.slice(0, 4)) {
        const token: HistoryFilterToken = {
          kind: 'author',
          value: author.name,
          ...(author.email ? { email: author.email } : {}),
        }
        if (!activeKeys.has(historyFilterTokenKey(token))) {
          pushFilter(token, 'token', author)
        }
      }
      if (matchedAuthors.length === 0 && trimmed.includes('@') && !trimmed.includes(' ')) {
        const token: HistoryFilterToken = { kind: 'author', value: trimmed, email: trimmed }
        if (!activeKeys.has(historyFilterTokenKey(token))) {
          pushFilter(token, 'token', { name: trimmed, email: trimmed })
        }
      }

      if (parseIsoDateStartMs(trimmed) !== null) {
        const token: HistoryFilterToken = { kind: 'since', date: trimmed }
        if (!activeKeys.has(historyFilterTokenKey(token))) pushFilter(token, 'token')
      }
      for (const preset of matchingDatePresets(trimmed)) {
        const token: HistoryFilterToken = { kind: 'date', preset }
        if (!activeKeys.has(historyFilterTokenKey(token))) pushFilter(token, 'token')
      }
    }
  } else {
    // Empty draft: offer date presets and top known authors not already active or in recent.
    const recentKeySet = new Set(recentTokens.map(historyFilterTokenKey))
    for (const preset of DATE_PRESETS.slice(0, 2)) {
      const token: HistoryFilterToken = { kind: 'date', preset }
      const key = historyFilterTokenKey(token)
      if (!activeKeys.has(key) && !recentKeySet.has(key)) pushFilter(token, 'token')
    }
    let addedAuthors = 0
    for (const author of knownAuthors) {
      if (addedAuthors >= 3) break
      const token: HistoryFilterToken = {
        kind: 'author',
        value: author.name,
        ...(author.email ? { email: author.email } : {}),
      }
      const key = historyFilterTokenKey(token)
      if (!activeKeys.has(key) && !recentKeySet.has(key)) {
        pushFilter(token, 'token', author)
        addedAuthors++
      }
    }
  }

  const recentItems: HistoryFilterSuggestion[] = []
  const seenRecentKeys = new Set<string>()
  for (const token of recentTokens) {
    if (recentItems.length >= 4) break
    const key = historyFilterTokenKey(token)
    if (activeKeys.has(key) || seenFilterKeys.has(key) || seenRecentKeys.has(key)) continue
    seenRecentKeys.add(key)
    recentItems.push({
      id: `recent:${key}`,
      token,
      mode: 'token',
      authorMeta: findAuthorMeta(token, knownAuthors),
    })
  }

  return { filterItems, recentItems }
}

/** Formats a token chip label such as `作者：Mia Zhou` / `Author: Mia Zhou` or `最近 7 天`. */
export function formatFilterTokenLabel(token: HistoryFilterToken, t: TFunction<'git'>): string {
  switch (token.kind) {
    case 'message':
      return t('pane.history.filter.tokenMessage', { value: token.value })
    case 'author':
      return t('pane.history.filter.tokenAuthor', { value: token.value })
    case 'path':
      return t('pane.history.filter.tokenPath', { value: token.value })
    case 'text':
      return t('pane.history.filter.tokenText', { value: token.value })
    case 'date':
      return t(`pane.history.filter.date${token.preset}` as const)
    case 'since':
      return t('pane.history.filter.dateSince', { date: token.date })
  }
}

/** Formats one dropdown suggestion row label (`说明里有“keep”` or `作者：Lin Chen`). */
export function formatFilterSuggestionLabel(
  item: HistoryFilterSuggestion,
  t: TFunction<'git'>,
): string {
  if (item.mode === 'offer') {
    switch (item.token.kind) {
      case 'message':
        return t('pane.history.filter.offerMessage', { value: item.token.value })
      case 'path':
        return t('pane.history.filter.offerPath', { value: item.token.value })
      case 'text':
        return t('pane.history.filter.offerText', { value: item.token.value })
      default:
        break
    }
  }
  return formatFilterTokenLabel(item.token, t)
}

interface StoredRecentEntry {
  repo: string
  tokens: HistoryFilterToken[]
}

function isStoredToken(raw: unknown): raw is HistoryFilterToken {
  if (!raw || typeof raw !== 'object') return false
  const t = raw as Partial<HistoryFilterToken>
  if (t.kind === 'message' || t.kind === 'path' || t.kind === 'text') {
    return typeof t.value === 'string' && t.value.length > 0
  }
  if (t.kind === 'author') {
    return (
      typeof t.value === 'string' &&
      t.value.length > 0 &&
      (t.email === undefined || typeof t.email === 'string')
    )
  }
  if (t.kind === 'date') {
    return t.preset === '7d' || t.preset === '30d' || t.preset === '90d'
  }
  if (t.kind === 'since') {
    return typeof t.date === 'string' && parseIsoDateStartMs(t.date) !== null
  }
  return false
}

function readAllRecent(): StoredRecentEntry[] {
  const raw = readJson<unknown>(RECENT_STORAGE_KEY, [])
  if (!Array.isArray(raw)) return []
  const out: StoredRecentEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { repo?: unknown; tokens?: unknown }
    if (typeof rec.repo !== 'string' || !Array.isArray(rec.tokens)) continue
    const tokens = rec.tokens.filter(isStoredToken).slice(0, MAX_RECENT_PER_REPO)
    if (tokens.length > 0) out.push({ repo: rec.repo, tokens })
  }
  return out
}

/** Loads recently used filter tokens for `repoKey`. */
export function loadRecentHistoryFilters(repoKey: string): HistoryFilterToken[] {
  if (!repoKey) return []
  const entry = readAllRecent().find((item) => item.repo === repoKey)
  return entry ? entry.tokens : []
}

/** Persists a newly selected filter token at the front of `repoKey`'s recently-used list. */
export function recordRecentHistoryFilter(
  repoKey: string,
  token: HistoryFilterToken,
): HistoryFilterToken[] {
  if (!repoKey) return []
  const stored: HistoryFilterToken =
    token.kind === 'date' ? { kind: 'date', preset: token.preset } : token
  const key = historyFilterTokenKey(stored)
  const all = readAllRecent()
  const existing = all.find((item) => item.repo === repoKey)?.tokens ?? []
  const nextTokens = [
    stored,
    ...existing.filter((item) => historyFilterTokenKey(item) !== key),
  ].slice(0, MAX_RECENT_PER_REPO)
  const nextAll = [
    { repo: repoKey, tokens: nextTokens },
    ...all.filter((item) => item.repo !== repoKey),
  ].slice(0, MAX_STORED_REPOS)
  writeJson(RECENT_STORAGE_KEY, nextAll)
  return nextTokens
}
