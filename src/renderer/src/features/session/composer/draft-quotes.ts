// Inline passage quotes held in a composer draft: compact tokens inside CodeMirror 6 that draw
// as single-line atomic quote chips and expand to standard Markdown blockquotes when sent.

import { create } from 'zustand'
import { isDraftQuote, quoteSource, sameQuote, type SideQuote } from '@shared/prompt-stash'
import { randomId } from '@shared/random-id'
import { fencedPassage, fileNoteMessage, lineRef } from '@renderer/features/files/file-quote'
import { rootFileDisplayPath } from '@renderer/features/files/multi-root'
import { nameOf } from '@renderer/features/files/paths'
import { i18n } from '@renderer/lib/i18n'
import { sameRepoPath } from '@renderer/stores/project-repos'
import { formatSelectionQuoteBlock, normalizeQuoteText } from '../selection-quote'
import {
  fitsDraftQuotes,
  readDraft,
  readDraftQuotes,
  writeDraftQuotes,
  type DraftQuote,
} from './drafts'
import { addStoredRefs } from './stored-refs'

/** Custom clipboard MIME type preserving inline quote chips across copy/cut/paste in composers. */
export const CLIPBOARD_QUOTES_MIME = 'application/x-kettu-quotes'

const QUOTE_TOKEN_RE = /\[\[quote:([A-Za-z0-9_-]+)\]\]/g
const MAX_STORED_QUOTES = 64

export type DraftQuoteInput = Omit<DraftQuote, 'id'>

export interface MatchedQuoteToken {
  from: number
  to: number
  quote: DraftQuote
  label: string
}

interface QuotesStore {
  /** By draft: a session's id, or another composer draft key. */
  byDraft: Record<string, readonly DraftQuote[]>
}

const useQuotesStore = create<QuotesStore>()(() => ({ byDraft: {} }))

const NONE: readonly DraftQuote[] = []

/** The inline document token representing quote `id` inside the composer editor. */
export function quoteToken(id: string): string {
  return `[[quote:${id}]]`
}

/** Where a quote from a side chat comes from, on its chip and ahead of its text when sent. */
export function sideQuoteTitle(side: SideQuote): string {
  return i18n.t(`composer:chips.side.${side.what}`, { name: side.name })
}

/** Has a quote from a side chat hold its summary instead of the whole of it, or the other way. */
export function switchSideQuote(draft: string, id: string): void {
  setDraftQuotes(
    draft,
    draftQuotes(draft).map((quote) => {
      const { side } = quote
      if (quote.id !== id || !side?.other) return quote
      const what = side.what === 'whole' ? 'summary' : 'whole'
      return { ...quote, text: side.other, side: { ...side, what, other: quote.text } }
    }),
  )
}

export function editFileQuote(draft: string, id: string, comment: string): boolean {
  const next = draftQuotes(draft).map((quote) =>
    quote.id === id && quote.file
      ? { ...quote, file: { ...quote.file, comment: comment.trim() } }
      : quote,
  )
  if (!fitsDraftQuotes(draft, readDraft(draft), next)) return false
  setDraftQuotes(draft, next)
  return true
}

/** Single-line collapsed summary shown inside the compact inline quote chip. */
export function quoteSummary(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Computes the document range to delete when removing an inline chip via its close button,
 * swallowing one adjacent space so surrounding text does not keep double or dangling spaces.
 */
export function chipRemovalRange(
  doc: string,
  from: number,
  to: number,
): { from: number; to: number } {
  const before = from > 0 ? doc[from - 1] : ''
  const after = to < doc.length ? doc[to] : ''
  if (after === ' ') return { from, to: to + 1 }
  if (before === ' ') return { from: from - 1, to }
  return { from, to }
}

/** Finds every resolved inline quote chip in `text`, in order. */
export function findQuoteTokens(
  text: string,
  resolve: (id: string) => DraftQuote | null,
): MatchedQuoteToken[] {
  const matches: MatchedQuoteToken[] = []
  QUOTE_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(QUOTE_TOKEN_RE)) {
    const id = match[1]!
    const quote = resolve(id)
    if (!quote) continue
    const { file } = quote
    matches.push({
      from: match.index,
      to: match.index + match[0].length,
      quote,
      label: file
        ? lineRef(nameOf(file.path), [file.startLine, file.endLine])
        : quote.side
          ? sideQuoteTitle(quote.side)
          : quoteSummary(quote.text),
    })
  }
  return matches
}

/** Deduplicated list of quotes from `quotes` that are actually referenced in `text`. */
export function referencedDraftQuotes(text: string, quotes: readonly DraftQuote[]): DraftQuote[] {
  if (quotes.length === 0 || !text.includes('[[quote:')) return []
  const byId = new Map(quotes.map((quote) => [quote.id, quote]))
  const seen = new Set<string>()
  const out: DraftQuote[] = []
  QUOTE_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(QUOTE_TOKEN_RE)) {
    const id = match[1]!
    if (seen.has(id)) continue
    const quote = byId.get(id)
    if (!quote) continue
    seen.add(id)
    out.push(quote)
  }
  return out
}

/**
 * Expands resolved inline quote tokens in `text` into standard Markdown blockquotes separated by
 * blank lines so the sent message and agent prompt receive clean, unambiguous quote semantics.
 * Text without resolved quote tokens is returned verbatim.
 */
export function serializeComposerQuotes(text: string, quotes: readonly DraftQuote[]): string {
  if (quotes.length === 0 || !text.includes('[[quote:')) return text
  const byId = new Map(quotes.map((quote) => [quote.id, quote]))
  const tokens = findQuoteTokens(text, (id) => byId.get(id) ?? null)
  if (tokens.length === 0) return text

  const parts: string[] = []
  let cursor = 0

  const pushText = (raw: string, afterQuote: boolean, beforeQuote: boolean): void => {
    let chunk = raw
    if (afterQuote) chunk = chunk.replace(/^\s+/, '')
    if (beforeQuote) chunk = chunk.replace(/\s+$/, '')
    if (chunk.length > 0) parts.push(chunk)
  }

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    pushText(text.slice(cursor, token.from), i > 0, true)
    const { side, file, text: passage } = token.quote
    const block = file
      ? fileNoteMessage(
          rootFileDisplayPath(file.root, file.path, file.projectPath),
          { lines: [file.startLine, file.endLine], text: passage },
          file.comment,
        )
      : formatSelectionQuoteBlock(
          side ? `${sideQuoteTitle(side)}\n\n${token.quote.text}` : token.quote.text,
        )
    if (block) parts.push(block)
    cursor = token.to
  }
  pushText(text.slice(cursor), true, false)

  return parts.join('\n\n')
}

export function draftQuotes(draft: string): readonly DraftQuote[] {
  return useQuotesStore.getState().byDraft[draft] ?? NONE
}

/** A composer's inline quotes, returning a stable empty array when none are held. */
export function useDraftQuotes(draft: string): readonly DraftQuote[] {
  return useQuotesStore((s) => s.byDraft[draft] ?? NONE)
}

export function setDraftQuotes(draft: string, items: readonly DraftQuote[]): void {
  useQuotesStore.setState((s) => {
    const byDraft = { ...s.byDraft }
    if (items.length > 0) byDraft[draft] = items
    else delete byDraft[draft]
    return { byDraft }
  })
  writeDraftQuotes(draft, [...items])
}

/** Hydrates saved inline quotes once when a session composer mounts. */
export function hydrateDraftQuotes(draft: string): void {
  if (draft in useQuotesStore.getState().byDraft) return
  const saved = readDraftQuotes(draft)
  if (saved.length > 0) {
    useQuotesStore.setState((s) => ({ byDraft: { ...s.byDraft, [draft]: saved } }))
  }
}

/** Restores inline quotes after a failed send; newer quotes with the same id win. */
export function restoreDraftQuotes(draft: string, items: readonly DraftQuote[]): void {
  if (items.length === 0) return
  const now = draftQuotes(draft)
  const existing = new Set(now.map((item) => item.id))
  setDraftQuotes(draft, [...items.filter((item) => !existing.has(item.id)), ...now])
}

function nextQuoteId(used: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const random = randomId().replace(/-/g, '').slice(0, 8)
    const id = `q${random}`
    if (!used.has(id)) return id
  }
  let n = 1
  while (used.has(`q${n}`)) n++
  return `q${n}`
}

/** Use the same spacing and selection for the size check and the actual editor insertion. */
export function inlineInsertion(
  current: string,
  added: string,
  selection = { from: current.length, to: current.length },
) {
  const before = current.slice(0, selection.from)
  const after = current.slice(selection.to)
  const leading = before.length > 0 && !/\s$/.test(before)
  const trailing = after.length === 0 || !/^\s/.test(after)
  const snippet = `${leading ? ' ' : ''}${added}${trailing ? ' ' : ''}`
  return { before, snippet, after }
}

/**
 * Records a new inline quote for `draft` and returns it with a unique token id. Unreferenced older
 * quotes stay in memory up to a small cap so CodeMirror undo restores deleted quote chips cleanly.
 */
export function addDraftQuote(
  draft: string,
  currentText: string,
  input: DraftQuoteInput,
  selection?: { from: number; to: number },
): DraftQuote | null {
  const text = input.file ? input.text : normalizeQuoteText(input.text)
  if (!text.trim()) return null
  const current = draftQuotes(draft)
  const used = new Set(current.map((item) => item.id))
  QUOTE_TOKEN_RE.lastIndex = 0
  for (const match of currentText.matchAll(QUOTE_TOKEN_RE)) used.add(match[1]!)
  const quote: DraftQuote = {
    id: nextQuoteId(used),
    text,
    ...quoteSource(input),
  }
  const next = addStoredRefs(current, [quote], currentText, QUOTE_TOKEN_RE, MAX_STORED_QUOTES)
  if (quote.file) {
    const { before, snippet, after } = inlineInsertion(currentText, quoteToken(quote.id), selection)
    if (!fitsDraftQuotes(draft, before + snippet + after, next)) return null
  }
  setDraftQuotes(draft, next)
  return quote
}

interface ClipboardQuotesPayload {
  raw: string
  quotes: DraftQuote[]
}

/** Serializes selected composer text and its referenced quotes for internal clipboard transfer. */
export function encodeClipboardQuotes(raw: string, quotes: readonly DraftQuote[]): string | null {
  const referenced = referencedDraftQuotes(raw, quotes)
  if (referenced.length === 0) return null
  return JSON.stringify({ raw, quotes: referenced } satisfies ClipboardQuotesPayload)
}

/** Decodes an internal clipboard quote payload, returning null on invalid or empty input. */
export function decodeClipboardQuotes(payload: string): ClipboardQuotesPayload | null {
  if (!payload) return null
  try {
    const parsed: unknown = JSON.parse(payload)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (typeof record.raw !== 'string' || !Array.isArray(record.quotes)) return null
    const quotes: DraftQuote[] = []
    for (const item of record.quotes) {
      if (!isDraftQuote(item)) continue
      quotes.push({
        id: item.id,
        text: item.file ? item.text : normalizeQuoteText(item.text),
        ...quoteSource(item),
      })
    }
    if (quotes.length === 0) return null
    return { raw: record.raw, quotes }
  } catch {
    return null
  }
}

/**
 * Imports quotes pasted from a Kettu composer clipboard payload into `draft`, remapping any id that
 * would collide with a different quote already in `draft`, and returns the updated text to insert.
 */
export function importDraftQuotes(
  draft: string,
  currentText: string,
  raw: string,
  incoming: readonly DraftQuote[],
  projectPath: string | null = null,
  selection = { from: currentText.length, to: currentText.length },
): string {
  const current = draftQuotes(draft)
  const byId = new Map(current.map((item) => [item.id, item]))
  const used = new Set(byId.keys())
  QUOTE_TOKEN_RE.lastIndex = 0
  for (const match of currentText.matchAll(QUOTE_TOKEN_RE)) used.add(match[1]!)

  const replacements = new Map<string, string>()
  const added: DraftQuote[] = []

  for (const item of referencedDraftQuotes(raw, incoming)) {
    // A relative path in a different project or worktree could point the agent at the wrong file.
    if (item.file && !sameRepoPath(item.file.projectPath, projectPath)) {
      const code = fencedPassage(item.file.path, item.text)
      const note = item.file.comment.trim()
      replacements.set(item.id, `\n\n${code}${note ? `\n\n${note}` : ''}\n\n`)
      continue
    }
    const existing = byId.get(item.id)
    if (existing && !item.file && sameQuote(existing, item)) {
      continue
    }
    const targetId = used.has(item.id) ? nextQuoteId(used) : item.id
    used.add(targetId)
    replacements.set(item.id, quoteToken(targetId))
    added.push({ ...item, id: targetId })
  }

  QUOTE_TOKEN_RE.lastIndex = 0
  const inserted = raw.replace(QUOTE_TOKEN_RE, (full, id: string) => replacements.get(id) ?? full)
  const next = addStoredRefs(current, added, currentText, QUOTE_TOKEN_RE, MAX_STORED_QUOTES)
  if (incoming.some((item) => item.file)) {
    const text = currentText.slice(0, selection.from) + inserted + currentText.slice(selection.to)
    if (!fitsDraftQuotes(draft, text, next)) return ''
  }
  if (added.length > 0) setDraftQuotes(draft, next)
  return inserted
}
