// Pure view-model and prompt-formatting helpers for the fullscreen preview floating chat.

import {
  entryTextLineage,
  type ThreadEntry,
  type ThreadState,
  type ToolEntry,
  type UserContent,
} from '@shared/thread'
import { QUOTE_LIMIT } from '@renderer/features/session/entries/quote-block'
import {
  MAX_PREVIEW_CHAT_HEIGHT,
  MIN_PREVIEW_CHAT_HEIGHT,
  type PreviewChatContext,
  type PreviewChatMode,
} from '@renderer/stores/preview-chat'
import { clipPassageText, fileQuote, lineRef } from './file-quote'
import type { NoteSendKey } from './file-note-model'

export type PreviewChatFeedItem =
  | { kind: 'user'; id: string; text: string }
  | { kind: 'agent'; id: string; markdown: string; streaming: boolean; textLineage?: symbol }
  | {
      kind: 'tool'
      id: string
      title: string
      status: ToolEntry['status']
      toolKind: ToolEntry['toolKind']
    }
  | {
      kind: 'notice'
      id: string
      severity: 'info' | 'warning' | 'error'
      title: string
      description?: string
    }

const DEFAULT_RECENT_LIMIT = 24
const SUMMARY_MAX_CHARS = 120

/** Formats the compact chip label shown inside the floating chat input (e.g. `reconnect.ts:42-46`). */
export function formatContextChipLabel(ctx: PreviewChatContext): string {
  if (!ctx.lines) return ctx.name
  const [start, end] = ctx.lines
  const range = end > start ? `${start}-${end}` : `${start}`
  const base = `${ctx.name}:${range}`
  if (ctx.kind === 'diff' && ctx.diffSide === 'deletions') return `${base} (-)`
  if (ctx.kind === 'diff' && ctx.diffSide === 'mixed') return `${base} (±)`
  return base
}

/** Backticks one longer than the longest run in `text`, so fences never close early. */
function fenceTicks(text: string, min = 3): string {
  let longest = 0
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length)
  return '`'.repeat(Math.max(min, longest + 1))
}

function inlineCode(text: string): string {
  const mark = fenceTicks(text, 1)
  const pad = text.includes('`') ? ' ' : ''
  return `${mark}${pad}${text}${pad}${mark}`
}

/** Formats one attached context chip into a structured Markdown excerpt for the agent. */
export function formatContextChipBlock(ctx: PreviewChatContext, limit = QUOTE_LIMIT): string {
  const trimmedText = ctx.text.trim()
  if (!trimmedText) {
    const loc = ctx.lines ? lineRef(ctx.path, ctx.lines) : ctx.path
    return inlineCode(loc)
  }

  if (ctx.kind === 'file') {
    return fileQuote(ctx.path, { lines: ctx.lines, text: ctx.text, prose: ctx.prose }, limit)
  }

  // Diff context: preserve +/- diff lines, hunk header, and old/new side distinction.
  if (ctx.diffSide === 'additions' && !ctx.hunkHeader) {
    return fileQuote(ctx.path, { lines: ctx.lines, text: ctx.text }, limit)
  }

  const loc = ctx.lines ? lineRef(ctx.path, ctx.lines) : ctx.path
  const metaParts: string[] = []
  if (ctx.diffSide === 'deletions') metaParts.push('removed lines')
  else if (ctx.diffSide === 'mixed') metaParts.push('diff selection')
  else metaParts.push('diff')
  if (ctx.hunkHeader) metaParts.push(ctx.hunkHeader)

  const body = ctx.text.length > limit ? `${clipPassageText(ctx.text.slice(0, limit))}` : ctx.text
  const fence = fenceTicks(body, 3)
  return `${inlineCode(loc)} (${metaParts.join(', ')})\n${fence}diff\n${body}\n${fence}`
}

/** Builds the complete prompt text from attached context chips and the user's message. */
export function buildPreviewChatMessage(
  contexts: readonly PreviewChatContext[],
  draft: string,
  limit = QUOTE_LIMIT,
): string {
  const blocks = contexts.map((ctx) => formatContextChipBlock(ctx, limit))
  const trimmed = draft.trim()
  if (blocks.length === 0) return trimmed
  if (!trimmed) return blocks.join('\n\n')
  return `${blocks.join('\n\n')}\n\n${trimmed}`
}

/** Extracts readable plain text from a user thread entry's content items. */
export function extractUserEntryText(content: readonly UserContent[]): string {
  const parts: string[] = []
  for (const item of content) {
    if (item.type === 'text') {
      const text = item.text.trim()
      if (text) parts.push(text)
    } else if (item.type === 'ref') {
      const ref = item.ref
      if (ref.kind === 'attachment') parts.push(`@${ref.attachment.name}`)
      else if (
        ref.kind === 'link' ||
        ref.kind === 'terminal' ||
        ref.kind === 'page' ||
        ref.kind === 'device'
      ) {
        parts.push(ref.name)
      } else if (ref.kind === 'plugin') {
        parts.push(`@${ref.word}`)
      }
    }
  }
  return parts.join('\n').trim()
}

/** Strips basic inline Markdown tokens for single-line summary display in the collapsed capsule. */
function plainSummaryLine(markdown: string): string | null {
  const lines = markdown
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('```'))
  const last = lines[lines.length - 1]
  if (!last) return null
  const cleaned = last
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+\.\s+/, '')
    .replace(/^>\s+/, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return null
  return cleaned.length > SUMMARY_MAX_CHARS
    ? `${cleaned.slice(0, SUMMARY_MAX_CHARS - 1).trimEnd()}…`
    : cleaned
}

/**
 * Extracts a compact feed of recent conversation items for the expanded floating chat panel,
 * preserving user messages, agent responses (including live streaming), active/edit tools, and
 * error/warning notices.
 */
export function extractRecentChatItems(
  state: ThreadState | null | undefined,
  limit = DEFAULT_RECENT_LIMIT,
): PreviewChatFeedItem[] {
  if (!state || state.order.length === 0) return []
  // Newest first, so a long thread costs no more per streamed frame than a short one.
  const items: PreviewChatFeedItem[] = []
  for (let i = state.order.length - 1; i >= 0 && items.length < limit; i--) {
    const entry: ThreadEntry | undefined = state.byId[state.order[i]!]
    if (!entry) continue
    if (entry.kind === 'user') {
      if (entry.approval) continue
      const text = extractUserEntryText(entry.content)
      if (text) items.push({ kind: 'user', id: entry.id, text })
    } else if (entry.kind === 'agent') {
      if (entry.markdown.trim() || entry.streaming) {
        items.push({
          kind: 'agent',
          id: entry.id,
          markdown: entry.markdown,
          streaming: entry.streaming,
          textLineage: entryTextLineage(entry),
        })
      }
    } else if (entry.kind === 'tool') {
      const active = entry.status === 'pending' || entry.status === 'in_progress'
      const fileEdit =
        entry.toolKind === 'edit' || entry.toolKind === 'move' || entry.toolKind === 'delete'
      if (active || fileEdit) {
        items.push({
          kind: 'tool',
          id: entry.id,
          title: entry.title,
          status: entry.status,
          toolKind: entry.toolKind,
        })
      }
    } else if (
      entry.kind === 'notice' &&
      (entry.severity === 'error' || entry.severity === 'warning')
    ) {
      items.push({
        kind: 'notice',
        id: entry.id,
        severity: entry.severity,
        title: entry.title,
        description: entry.description,
      })
    }
  }
  return items.reverse()
}

/**
 * Extracts a single-line live summary of what the agent is currently outputting or running,
 * displayed in the collapsed capsule while the session is active.
 */
export function latestAgentSummary(state: ThreadState | null | undefined): string | null {
  if (!state || state.order.length === 0) return null
  const start = Math.max(0, state.order.length - 48)
  for (let i = state.order.length - 1; i >= start; i--) {
    const entry = state.byId[state.order[i]!]
    if (!entry) continue
    if (entry.kind === 'user') return null
    if (entry.kind === 'agent') {
      const line = plainSummaryLine(entry.markdown)
      if (line) return line
    } else if (entry.kind === 'tool') {
      if ((entry.status === 'in_progress' || entry.status === 'pending') && entry.title.trim()) {
        return entry.title.trim()
      }
    } else if (entry.kind === 'thought' && entry.streaming) {
      const line = plainSummaryLine(entry.markdown)
      if (line) return line
    }
  }
  return null
}

export interface FloatingChatEscapeInput {
  mode: PreviewChatMode
  isExplicitlyMaximized: boolean
  isComposing: boolean
  defaultPrevented: boolean
  hasInnerOverlay: boolean
}

export type FloatingChatEscapeAction = 'ignore' | 'collapse' | 'exit-fullscreen'

/**
 * Two-layer Escape state machine for fullscreen preview:
 * 1. Expanded floating chat -> collapses back to the bottom capsule first.
 * 2. Collapsed or hidden floating chat -> exits maximized fullscreen preview.
 * Inner overlays (menus, dialogs, search bars, review popovers) always take priority.
 */
export function resolveFloatingChatEscape(
  input: FloatingChatEscapeInput,
): FloatingChatEscapeAction {
  if (input.isComposing || input.defaultPrevented || input.hasInnerOverlay) {
    return 'ignore'
  }
  if (input.mode === 'expanded') {
    return 'collapse'
  }
  return input.isExplicitlyMaximized ? 'exit-fullscreen' : 'ignore'
}

export interface PreviewChatKeyEventLike {
  key: string
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
  ctrlKey: boolean
  isComposing: boolean
  keyCode: number
}

export type PreviewChatKeyAction = 'send' | 'collapse' | 'ignore'

/** Keyboard action decision for the floating chat composer textarea with IME protection. */
export function previewChatKeyAction(
  event: PreviewChatKeyEventLike,
  sendKey: NoteSendKey,
  mode: PreviewChatMode,
): PreviewChatKeyAction {
  if (event.isComposing || event.keyCode === 229) return 'ignore'
  if (event.key === 'Escape') {
    return mode === 'expanded' ? 'collapse' : 'ignore'
  }
  if (event.key !== 'Enter') return 'ignore'
  if (sendKey === 'enter') {
    return !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey ? 'send' : 'ignore'
  }
  return (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey ? 'send' : 'ignore'
}

/** Clamps the user-resized expanded floating chat panel height to safe viewport bounds. */
export function clampFloatingChatHeight(height: number, viewportHeight: number): number {
  const maxByViewport = Math.max(MIN_PREVIEW_CHAT_HEIGHT, Math.round(viewportHeight * 0.72))
  const upper = Math.min(MAX_PREVIEW_CHAT_HEIGHT, maxByViewport)
  return Math.round(Math.max(MIN_PREVIEW_CHAT_HEIGHT, Math.min(upper, height)))
}
