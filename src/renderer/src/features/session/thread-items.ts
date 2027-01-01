import {
  diffPathOf,
  isKettuDividerEvent,
  isMemoryStep,
  isStepInfoNotice,
  kettuEventFrom,
  toolContentItems,
  type SshExecEntry,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import { fenceBareJson } from '@shared/markdown-bare-json'
import { linkSshExecs, NO_SSH_LINKS, sshExecChar, type SshExecLinks } from '@shared/ssh-exec-link'
import type { Item } from '@shared/thread-items'
import { isArtifactWrite } from './entries/artifact-writes'
import { isQuietSwarmTool } from './entries/agy-tools'
import { drawnHeight } from './entries/drawn-rows'
import { drawnTiles } from './entries/row-pictures'
import { isWorkflowDraft, isWorkflowRunCard, workflowCardOf } from './entries/workflow-tools'
import { FOLDED_LINES, FOLD_OVER } from './markdown/code-meta'

export {
  buildItems,
  findItemForEntry,
  gapSplitIndex,
  isSshRun,
  lastSent,
  replyKeys,
  stepItems,
  withoutHidden,
  type Item,
  type Step,
  type TurnStepChild,
} from '@shared/thread-items'

interface SignatureSlot {
  value?: string
  sshLinks?: SshExecLinks
}

const stateSlots = new WeakMap<ThreadState, SignatureSlot>()
const entryChars = new WeakMap<ThreadEntry, string>()

interface CachedStructuralEstimate {
  ids: readonly string[]
  endId?: string | null
  height: number
}
// Shared across `byId` snapshots linked by `shareSignatureSlot` (streaming text/output deltas
// that never alter completed tool diffs or completed image-generation calls).
const byIdEstimateCaches = new WeakMap<
  Record<string, ThreadEntry>,
  Map<string, CachedStructuralEstimate>
>()

function sameIdList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function estimateCacheFor(
  byId: Record<string, ThreadEntry>,
): Map<string, CachedStructuralEstimate> {
  let cache = byIdEstimateCaches.get(byId)
  if (!cache) {
    cache = new Map()
    byIdEstimateCaches.set(byId, cache)
  }
  return cache
}

/**
 * Shares the cached signature slot (and structural `estimateOf` cache) from `previous` to `next`
 * when a transition (such as `entry.appendText`, `entry.appendOutput`, or `session.update`) is
 * known not to alter entry order, structural classification, tool diffs, or completed image tools.
 */
export function shareSignatureSlot(previous: ThreadState, next: ThreadState): void {
  if (previous === next) return
  let slot = stateSlots.get(previous)
  if (!slot) {
    slot = {}
    stateSlots.set(previous, slot)
  }
  stateSlots.set(next, slot)
  if (previous.byId !== next.byId) {
    byIdEstimateCaches.set(next.byId, estimateCacheFor(previous.byId))
  }
}

/** Opaque token shared by `ThreadState` snapshots linked via `shareSignatureSlot`. */
export function signatureSlotOf(state: ThreadState): object {
  let slot = stateSlots.get(state)
  if (!slot) stateSlots.set(state, (slot = {}))
  return slot
}

// One character per entry, so the thread re-renders only when its shape changes, not on every
// streamed token: u user, s user message steered into a running turn, a agent, h thought, g
// groupable lookup, t other tool, w tool waiting for permission, r tool whose request was answered,
// p compaction, n plan, which the thread leaves out for the top bar, v a message Kettu sent as a
// card's answer, which the thread leaves out as the card shows it, x a finished write to an
// artifact, which the thread leaves out as its artifact's card stands for it, or a call that only
// waited for another's picture, which shows in that one's place, e normal turn end,
// E abnormal turn end (cancelled, token limit, refusal), m an agent's direct write to project or
// Bot memory, which folds as work, i an agent/extension info notice, which folds alongside turn
// work, k an SSH command that succeeded, K one that runs, failed or was stopped, both for the call
// whose row shows it, its outcome being x, b the line that opens a round background work set off,
// f the card of a suggested or started workflow, which stays below what its agent says, q how a
// workflow ended, which workflow-places.ts places, c the draft of a suggestion, x once its card
// follows and t until then,
// o anything else, which warnings, errors, Kettu notices, a new site's request, an agent's
// question and a proposed write to global or Bot memory are: of their own, never folded into a run.
export function signatureOf(state: ThreadState | null | undefined): string {
  if (!state) return ''
  const slot = stateSlots.get(state)
  if (slot?.value !== undefined) return slot.value
  let signature = ''
  const sshLinks = state.order.some((id) => state.byId[id]?.kind === 'ssh_exec')
    ? linkSshExecs(state.order, state.byId)
    : NO_SSH_LINKS
  for (const id of state.order) {
    const entry = state.byId[id]
    if (!entry) {
      signature += 'o'
      continue
    }
    const sshChar = sshExecChar(entry, state.byId, sshLinks)
    if (sshChar) {
      signature += sshChar
      continue
    }
    let ch = entryChars.get(entry)
    if (ch === undefined) {
      ch = charOf(entry)
      entryChars.set(entry, ch)
    }
    signature += ch
  }
  signature = withoutDrafts(signature)
  if (slot) {
    slot.value = signature
    slot.sshLinks = sshLinks
  } else stateSlots.set(state, { value: signature, sshLinks })
  return signature
}

/** Drafts whose card follows before the user writes again are left out for it; others are work. */
function withoutDrafts(signature: string): string {
  if (!signature.includes('c')) return signature
  return signature.replace(/c(?=[^us]*f)/g, 'x').replaceAll('c', 't')
}

/** The item before a running turn's status, past the workflow cards that stay below its work. */
export function lastWork(items: readonly Item[]): number {
  return items.findLastIndex(
    (item) => item.type !== 'status' && !(item.type === 'entry' && item.char === 'f'),
  )
}

/** What came of the SSH command a tool call ran, which its row shows; null for any other call. */
export function sshExecOfCall(
  state: ThreadState | null | undefined,
  callId: string,
): SshExecEntry | null {
  if (!state) return null
  signatureOf(state)
  const id = stateSlots.get(state)?.sshLinks?.execOf.get(callId)
  const entry = id === undefined ? undefined : state.byId[id]
  return entry?.kind === 'ssh_exec' ? entry : null
}

function charOf(entry: ThreadEntry | undefined): string {
  if (!entry) return 'o'
  if (entry.kind === 'user') {
    if (entry.approval) return 'v'
    if (entry.steered) return 's'
    const event = kettuEventFrom(entry)
    // System resume/retry/file-access dividers continue the current user turn rather than starting a new one.
    if (event && isKettuDividerEvent(event)) return 'o'
    return 'u'
  }
  if (entry.kind === 'agent') return 'a'
  if (entry.kind === 'turn_end') return entry.stopReason === 'end_turn' ? 'e' : 'E'
  if (entry.kind === 'thought') return 'h'
  if (entry.kind === 'plan') return 'n'
  if (entry.kind === 'compaction') return 'p'
  if (entry.kind === 'task_delivery') return 'q'
  if (entry.kind === 'memory') return isMemoryStep(entry) ? 'm' : 'o'
  if (entry.kind === 'notice' && entry.dismissed) return 'd'
  if (entry.kind === 'notice' && entry.backgroundEnded) return 'b'
  if (isStepInfoNotice(entry)) return 'i'
  // A question, a plan and an MCP server's request are the user's to answer, never folded work.
  if (
    entry.kind !== 'tool' ||
    entry.question !== undefined ||
    entry.planVersion !== undefined ||
    entry.elicitation !== undefined ||
    entry.subtask !== undefined
  ) {
    return 'o'
  }
  if (entry.permission) return 'w'
  if (entry.drawingOf !== undefined) return 'x'
  // A call of Kettu's workflow tools that ended is a card of its own, like a question.
  if (workflowCardOf(entry)) return isWorkflowRunCard(entry) ? 'f' : 'o'
  if (isWorkflowDraft(entry)) return 'c'
  // A write to an artifact that succeeded is its card; a failed one stays a step.
  if (entry.status === 'completed' && isArtifactWrite(entry)) return 'x'
  // An answered request keeps its folded card, so it stands on its own as the request did; one a
  // routine or a side chat answered by itself was never asked, and folds as work.
  const result = entry.permissionResult
  const by = typeof result === 'object' ? result?.by : undefined
  if (result && by !== 'routine' && by !== 'side') return 'r'
  if (
    entry.status === 'completed' &&
    (entry.toolKind === 'read' ||
      entry.toolKind === 'search' ||
      entry.toolKind === 'fetch' ||
      isQuietSwarmTool(entry))
  ) {
    return 'g'
  }
  return 't'
}

// An item's height before it renders, laid out at the default text size in a full column: a line
// of prose is 23 px and holds about 112 Latin characters or 62 Chinese ones, a line of code 20 px.
const LINE_PX = 23
const LINE_UNITS = 112
const BLOCK_GAP_PX = 12
const HEADING_PX = 32
const CODE_LINE_PX = 19.5
// A code block's header and padding, and the row that shows a folded block's other lines.
const CODE_FRAME_PX = 45
const CODE_MORE_PX = 22
// A table's head and what is around it, then each row: its padding and its lines.
const TABLE_FRAME_PX = 57
const TABLE_ROW_PX = 19
const TABLE_LINE_PX = 20
// What a table's cells hold side by side in Latin characters, less each column's padding.
const TABLE_UNITS = 115
const TABLE_COLUMN_UNITS = 4
// A sent message's bubble with one line and the row under it, then each further line.
const USER_PX = 66
const USER_LINE_PX = 21.5
const USER_LINE_UNITS = 80
const USER_MAX_LINES = 12
const DIAGRAM_PX = 220
// A reply's actions, and its changes card: the head, a row per file up to three, then one more.
const FOOTER_PX = 28
// The line a reply's footer adds for a turn that did not end on its own.
const ENDING_PX = 24
const CHANGES_HEAD_PX = 58
const CHANGE_ROW_PX = 36
const SHOWN_CHANGES = 3
// An artifact's card by the write it records: a new artifact's page, an update, a deletion.
const ARTIFACT_CARD_PX = { create: 335, update: 154, restore: 154, delete: 74 } as const

/** A line's width in Latin characters, where a character of a wide script takes about two. */
function lineUnits(line: string): number {
  let units = 0
  for (const char of line) {
    const code = char.codePointAt(0)!
    units += (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xff00 && code <= 0xffef) ? 1.8 : 1
  }
  return units
}

/** About the height a table renders at: its wide columns share what the narrow ones leave. */
function tableHeight(rows: readonly string[]): number {
  const cells = rows
    .filter((_, i) => i !== 1)
    .map((row) =>
      row
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((cell) => lineUnits(cell.trim())),
    )
  const columns = Math.max(...cells.map((row) => row.length))
  const widths = Array.from({ length: columns }, (_, c) =>
    Math.max(1, ...cells.map((row) => row[c] ?? 0)),
  )
  let room = Math.max(columns * 8, TABLE_UNITS - columns * TABLE_COLUMN_UNITS)
  let left = columns
  const fits = new Map<number, number>()
  for (const [c, width] of [...widths.entries()].sort((a, b) => a[1] - b[1])) {
    const share = Math.min(width, room / left)
    fits.set(c, share)
    room -= share
    left--
  }
  let height = TABLE_FRAME_PX
  for (const row of cells.slice(1)) {
    const lines = Math.max(1, ...row.map((units, c) => Math.ceil(units / fits.get(c)!)))
    height += TABLE_ROW_PX + lines * TABLE_LINE_PX
  }
  return height
}

/**
 * About the height an agent's Markdown renders at, from its blocks: wrapped lines of prose,
 * headings, code blocks folded past FOLD_OVER lines, tables and diagrams.
 */
export function markdownHeight(markdown: string): number {
  const lines = markdown.split('\n')
  let height = 0
  let blocks = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (line.startsWith('```')) {
      const lang = line.slice(3).split(' ')[0]
      let end = i + 1
      while (end < lines.length && !lines[end]!.trim().startsWith('```')) end++
      const count = end - i - 1
      if (lang === 'mermaid' || lang === 'svg') height += DIAGRAM_PX
      else {
        const folded = count > FOLD_OVER
        height += CODE_FRAME_PX + (folded ? FOLDED_LINES : count) * CODE_LINE_PX
        if (folded) height += CODE_MORE_PX
      }
      blocks++
      i = end
    } else if (line.startsWith('|')) {
      let end = i
      while (end + 1 < lines.length && lines[end + 1]!.trim().startsWith('|')) end++
      height += tableHeight(lines.slice(i, end + 1).map((row) => row.trim()))
      blocks++
      i = end
    } else if (line.startsWith('#')) {
      height += HEADING_PX
      blocks++
    } else if (line) {
      height += LINE_PX * Math.max(1, Math.ceil(lineUnits(line) / LINE_UNITS))
      if (i === 0 || !lines[i - 1]!.trim()) blocks++
    }
  }
  return Math.max(LINE_PX, height + BLOCK_GAP_PX * Math.max(0, blocks - 1))
}

const EMPTY_PATHS: readonly string[] = []
// By entry, which a change replaces, so diff paths and message heights scan each version once.
const toolDiffPaths = new WeakMap<ThreadEntry, readonly string[]>()
const agentHeights = new WeakMap<ThreadEntry, number>()
const userHeights = new WeakMap<ThreadEntry, number>()

function diffPathsOfTool(entry: ThreadEntry): readonly string[] {
  let cached = toolDiffPaths.get(entry)
  if (cached !== undefined) return cached
  if (entry.kind !== 'tool') {
    toolDiffPaths.set(entry, EMPTY_PATHS)
    return EMPTY_PATHS
  }
  let paths: string[] | null = null
  for (const content of toolContentItems(entry)) {
    const path = diffPathOf(content)
    if (path !== null) {
      paths ??= []
      if (!paths.includes(path)) paths.push(path)
    }
  }
  cached = paths ?? EMPTY_PATHS
  toolDiffPaths.set(entry, cached)
  return cached
}

function userHeight(entry: Extract<ThreadEntry, { kind: 'user' }>): number {
  let lines = 0
  for (const part of entry.content) {
    if (part.type !== 'text') continue
    for (const line of part.text.split('\n', USER_MAX_LINES)) {
      lines += Math.max(1, Math.ceil(lineUnits(line) / USER_LINE_UNITS))
    }
  }
  return USER_PX + (Math.min(Math.max(1, lines), USER_MAX_LINES) - 1) * USER_LINE_PX
}

/** The changed files a reply's changes card lists, short-circuiting past `maxCount`. */
function changedFiles(
  toolIds: string[],
  byId: Record<string, ThreadEntry>,
  maxCount = Number.POSITIVE_INFINITY,
): number {
  let singlePath: string | null = null
  let paths: Set<string> | null = null
  for (const id of toolIds) {
    const entry = byId[id]
    if (entry?.kind !== 'tool') continue
    for (const path of diffPathsOfTool(entry)) {
      if (paths !== null) {
        paths.add(path)
        if (paths.size >= maxCount) return paths.size
      } else if (singlePath === null) {
        singlePath = path
        if (maxCount <= 1) return 1
      } else if (singlePath !== path) {
        paths = new Set([singlePath, path])
        if (paths.size >= maxCount) return paths.size
      }
    }
  }
  return paths !== null ? paths.size : singlePath !== null ? 1 : 0
}

/**
 * The height an item is laid out at until it renders: from its content where that varies, an
 * agent's message and a reply with its changes card, else the shortest its kind renders at,
 * measured on macOS and rounded down. A close estimate keeps the scrollbar steady as the thread
 * scrolls back through items not rendered yet.
 */
export function estimateOf(item: Item, byId: Record<string, ThreadEntry> | undefined): number {
  if (item.type === 'run' || item.type === 'turn_steps') {
    const base = item.type === 'run' ? 30 : 32
    if (!byId || item.ids.length === 0) return base
    const cache = estimateCacheFor(byId)
    const cacheKey = `${item.type}\0${item.key}`
    const hit = cache.get(cacheKey)
    if (hit && sameIdList(hit.ids, item.ids)) {
      hit.ids = item.ids
      return hit.height
    }
    const height = base + drawnHeight(drawnTiles(item.ids.map((id) => byId[id])))
    cache.set(cacheKey, { ids: item.ids, height })
    return height
  }
  if (item.type === 'history_gap') return 52
  if (item.type === 'group' || item.type === 'status') return 24
  if (item.type === 'reply') {
    if (!byId) return FOOTER_PX
    const cache = estimateCacheFor(byId)
    const cacheKey = `reply\0${item.key}`
    const hit = cache.get(cacheKey)
    if (hit && hit.endId === item.endId && sameIdList(hit.ids, item.toolIds)) {
      hit.ids = item.toolIds
      return hit.height
    }
    const files = changedFiles(item.toolIds, byId, SHOWN_CHANGES + 1)
    const end = item.endId ? byId[item.endId] : undefined
    const ending = end?.kind === 'turn_end' && end.stopReason !== 'end_turn' ? ENDING_PX : 0
    const height =
      files === 0
        ? FOOTER_PX + ending
        : FOOTER_PX +
          ending +
          CHANGES_HEAD_PX +
          (Math.min(files, SHOWN_CHANGES) + (files > SHOWN_CHANGES ? 1 : 0)) * CHANGE_ROW_PX
    cache.set(cacheKey, { ids: item.toolIds, endId: item.endId, height })
    return height
  }
  switch (item.char) {
    // The bubble and the row under it: the time, Copy and the steered label.
    case 'u':
    case 's': {
      const entry = byId?.[item.id]
      if (entry?.kind !== 'user') return USER_PX
      let height = userHeights.get(entry)
      if (height === undefined) userHeights.set(entry, (height = userHeight(entry)))
      return height
    }
    case 'a': {
      const entry = byId?.[item.id]
      if (entry?.kind !== 'agent') return 20
      let height = agentHeights.get(entry)
      if (height === undefined) {
        const shown = (!entry.streaming && fenceBareJson(entry.markdown)) || entry.markdown
        agentHeights.set(entry, (height = markdownHeight(shown)))
      }
      return height
    }
    case 'g':
    case 't':
    case 'r':
      return 24
    case 'w':
      return 200
    // A compaction's divider.
    case 'p':
      return 28
    // A workflow's card with a few steps, which is shorter folded.
    case 'f':
      return 200
    // A notice, a marker, a git event or a card.
    default: {
      const entry = byId?.[item.id]
      if (entry?.kind === 'artifact') return ARTIFACT_CARD_PX[entry.action]
      if (entry?.kind === 'task_delivery') return 150
      if (entry?.kind === 'decision') return entry.status === 'waiting' ? 210 : 44
      if (entry?.kind === 'tool') {
        if (entry.permission?.plan) return 420
        if (entry.permission) return 200
        if (entry.planVersion !== undefined) return 48
      }
      return 20
    }
  }
}
