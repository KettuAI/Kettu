// Pure prompt-turn indexing, filtering, and right-edge rail geometry for the prompt jump directory.

import {
  stripLegacyBotContextFromContent,
  type ThreadState,
  type UserContent,
} from '@shared/thread'

/** Minimum number of user turns required before showing the right-edge tick rail. */
export const MIN_TURNS_FOR_RAIL = 3

/** Maximum characters kept in a single-line prompt excerpt. */
export const MAX_EXCERPT_CHARS = 120

/** Maximum characters kept in the search haystack per prompt to bound memory on huge pastes. */
const MAX_SEARCH_CHARS = 1000

/** Duration in milliseconds of the post-jump highlight pulse on the target user message. */
export const HIGHLIGHT_PULSE_MS = 850

/** Keyboard shortcut that toggles the prompt jump directory (Mod+J is reserved for side chat). */
export const PROMPT_JUMP_SHORTCUT = 'Mod+Shift+J'

// Right-edge rail geometry: the rail sits inside the viewport right edge and must stay clear of
// the thread column's text and right width grip hit zone (9..23px inside the column's right edge).
export const RIGHT_RAIL_WIDTH_PX = 28
export const RIGHT_RAIL_CLEARANCE_PX = 4
export const RIGHT_GRIP_INSET_PX = 9
export const RIGHT_RAIL_ROOM_PX = RIGHT_RAIL_WIDTH_PX + RIGHT_RAIL_CLEARANCE_PX

const TICK_PITCH_PX = 7
const DEFAULT_MAX_TICKS = 36

/** A single user prompt turn derived directly from the loaded thread replica. */
export interface PromptTurn {
  /** Thread entry id (matches data-message-id on the rendered MessageScrollerItem). */
  entryId: string
  /** 1-based user turn index (#1, #2, ...). */
  index: number
  /** Concise single-line display excerpt; empty when the turn has no text or named attachments. */
  excerpt: string
  /** Named file or media attachments carried by this prompt. */
  attachmentNames: string[]
  /** Total attachment count carried by this prompt (including unnamed ones). */
  attachmentCount: number
  /** Unix timestamp in milliseconds when present on the live entry, else null. */
  at: number | null
  /** True when the session is actively working on this turn. */
  running: boolean
  /** Normalized lowercase search haystack combining #index, text, attachments, and links. */
  searchText: string
}

/** A visual tick along the right-edge rail, representing one turn or a bucket of turns. */
export interface RailTick {
  /** Index of the representative turn in the extracted turns array. */
  turnIndex: number
  /** Entry id of the representative turn. */
  entryId: string
  /** 1-based turn number shown in accessible labels. */
  index: number
  /** True when the active/visible turn falls on this tick. */
  active: boolean
  /** True when the currently running turn falls on this tick. */
  running: boolean
}

/** Whether the right-edge tick rail should be shown for a session with `turnCount` user turns. */
export function shouldShowPromptJumpRail(turnCount: number): boolean {
  return turnCount >= MIN_TURNS_FOR_RAIL
}

/** Whether the right margin beside the thread column fits the tick rail without crowding the grip. */
export function hasRightRailRoom(rightGapPx: number, paddingRightPx: number): boolean {
  const safeGap = Number.isFinite(rightGapPx) ? rightGapPx : 0
  const safePadding = Number.isFinite(paddingRightPx) ? Math.max(0, paddingRightPx) : 0
  const available = safeGap + Math.min(safePadding, RIGHT_GRIP_INSET_PX)
  return available >= RIGHT_RAIL_ROOM_PX
}

/** Maximum number of ticks that fit comfortably in the viewport height without overflowing. */
export function maxRailTicks(viewportHeightPx: number): number {
  if (!Number.isFinite(viewportHeightPx) || viewportHeightPx <= 0) return DEFAULT_MAX_TICKS
  return Math.max(MIN_TURNS_FOR_RAIL, Math.floor((viewportHeightPx * 0.56) / TICK_PITCH_PX))
}

function truncateChars(value: string, limit: number): string {
  const chars = Array.from(value)
  if (chars.length <= limit) return value
  return `${chars
    .slice(0, limit - 1)
    .join('')
    .trimEnd()}...`
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

interface ExtractedContent {
  excerpt: string
  attachmentNames: string[]
  attachmentCount: number
  searchBody: string
}

/** Extracts a concise single-line excerpt and attachment metadata from user message content. */
export function extractPromptContent(content: readonly UserContent[]): ExtractedContent {
  const cleaned = stripLegacyBotContextFromContent(content) ?? content
  const textParts: string[] = []
  const attachmentNames: string[] = []
  const linkLabels: string[] = []
  let attachmentCount = 0

  for (const part of cleaned) {
    if (part.type === 'text') {
      const normalized = collapseWhitespace(part.text)
      if (normalized) textParts.push(normalized)
    } else if (part.type === 'ref') {
      if (part.ref.kind === 'attachment') {
        attachmentCount++
        const name = collapseWhitespace(part.ref.attachment.name)
        if (name) attachmentNames.push(name)
      } else if (part.ref.kind === 'link') {
        const label = collapseWhitespace(part.ref.name || part.ref.uri)
        if (label) linkLabels.push(label)
      }
    }
  }

  const joinedText = textParts.join(' ')
  const joinedAttachments = attachmentNames.join(', ')
  const joinedLinks = linkLabels.join(', ')

  let excerpt = ''
  if (joinedText) {
    excerpt = truncateChars(joinedText, MAX_EXCERPT_CHARS)
  } else if (joinedAttachments) {
    excerpt = truncateChars(joinedAttachments, MAX_EXCERPT_CHARS)
  } else if (joinedLinks) {
    excerpt = truncateChars(joinedLinks, MAX_EXCERPT_CHARS)
  }

  const searchBody = [joinedText, joinedAttachments, joinedLinks]
    .filter(Boolean)
    .join(' ')
    .slice(0, MAX_SEARCH_CHARS)

  return { excerpt, attachmentNames, attachmentCount, searchBody }
}

/**
 * Extracts user prompt turns directly from the currently loaded thread replica without any RPC.
 * Excludes non-user prompts (agent-to-agent `from`, approval replies, and Kettu system prompts).
 */
export function extractPromptTurns(
  state: Pick<ThreadState, 'order' | 'byId'> | null | undefined,
  options: { working?: boolean } = {},
): PromptTurn[] {
  if (!state) return []
  const working = options.working === true
  const raw: Array<Extract<ThreadState['byId'][string], { kind: 'user' }>> = []

  for (const id of state.order) {
    const entry = state.byId[id]
    if (!entry || entry.kind !== 'user') continue
    if (entry.from || entry.approval || entry.kettu) continue
    raw.push(entry)
  }

  let runningId: string | null = null
  if (working && raw.length > 0) {
    for (let i = raw.length - 1; i >= 0; i--) {
      if (!raw[i]!.steered) {
        runningId = raw[i]!.id
        break
      }
    }
    runningId ??= raw[raw.length - 1]!.id
  }

  return raw.map((entry, i) => {
    const index = i + 1
    const extracted = extractPromptContent(entry.content)
    const searchText = `#${index} ${index} ${extracted.searchBody}`.toLowerCase()
    return {
      entryId: entry.id,
      index,
      excerpt: extracted.excerpt,
      attachmentNames: extracted.attachmentNames,
      attachmentCount: extracted.attachmentCount,
      at: typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : null,
      running: runningId === entry.id,
      searchText,
    }
  })
}

/**
 * Computes a lightweight signature over user entries in the thread replica so React selectors can
 * skip re-renders while agent output streams into non-user entries.
 */
export function promptTurnsSignature(
  state: Pick<ThreadState, 'order' | 'byId'> | null | undefined,
): string {
  if (!state) return ''
  const parts: string[] = []
  for (const id of state.order) {
    const entry = state.byId[id]
    if (!entry || entry.kind !== 'user') continue
    if (entry.from || entry.approval || entry.kettu) continue
    parts.push(`${entry.id}:${entry.at ?? ''}:${entry.steered ? '1' : '0'}:${entry.content.length}`)
  }
  return parts.join('|')
}

/** Filters prompt turns using case-insensitive whitespace-separated token matching. */
export function filterPromptTurns(turns: readonly PromptTurn[], query: string): PromptTurn[] {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return [...turns]
  const tokens = trimmed.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return [...turns]
  return turns.filter((turn) => tokens.every((token) => turn.searchText.includes(token)))
}

/**
 * Maps prompt turns onto right-edge rail ticks. When turns fit within `maxTicks`, every turn gets
 * its own tick; otherwise turns are bucketed evenly while preserving active and running highlights.
 */
export function buildRailTicks(
  turns: readonly PromptTurn[],
  activeEntryId: string | null,
  maxTicks: number,
): RailTick[] {
  const total = turns.length
  if (total === 0) return []
  const count = Math.max(1, Math.min(total, Math.floor(maxTicks)))

  if (count === total) {
    return turns.map((turn, i) => ({
      turnIndex: i,
      entryId: turn.entryId,
      index: turn.index,
      active: turn.entryId === activeEntryId,
      running: turn.running,
    }))
  }

  const ticks: RailTick[] = []
  for (let bucket = 0; bucket < count; bucket++) {
    const start = Math.floor((bucket * total) / count)
    const end = Math.max(start + 1, Math.floor(((bucket + 1) * total) / count))
    let repIndex = start
    let active = false
    let running = false

    for (let i = start; i < end && i < total; i++) {
      const turn = turns[i]!
      if (turn.entryId === activeEntryId) {
        active = true
        repIndex = i
      }
      if (turn.running) {
        running = true
        if (!active) repIndex = i
      }
    }

    const rep = turns[repIndex]!
    ticks.push({
      turnIndex: repIndex,
      entryId: rep.entryId,
      index: rep.index,
      active,
      running,
    })
  }
  return ticks
}

/** Steps the keyboard highlight index across a list of `length` items, wrapping at the edges. */
export function nextHighlightIndex(current: number, length: number, delta: -1 | 1): number {
  if (length <= 0) return -1
  if (current < 0 || current >= length) return delta > 0 ? 0 : length - 1
  return (current + delta + length) % length
}
