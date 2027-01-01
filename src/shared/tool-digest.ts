// A folded tool call's long outputs and inputs as digests, which are most of a thread's bytes;
// `sessions.entry` reads the call whole.

import { diffHunkStats, hunksOfDiff } from './diff-hunks'
import { workflowToolOfCall } from './mcp-call'
import type {
  DiffContent,
  DigestedToolEntry,
  ToolContent,
  ToolContentDigest,
  ToolEntry,
  ToolInputDigest,
} from './thread'

type ByteLength = (text: string) => number

/** The lines a change adds and removes, null for both when they are not known. */
export interface ChangedLines {
  added: number | null
  removed: number | null
}

// Inline card calls (permissions, plans, questions, elicitations, and Kettu's workflow cards)
// read their own rawInput and content inline instead of unfolding a ToolBody.
function isInlineCardTool(entry: ToolEntry): boolean {
  return (
    entry.permission !== null ||
    entry.planVersion !== undefined ||
    entry.question !== undefined ||
    entry.elicitation !== undefined ||
    workflowToolOfCall(entry.title, entry.rawInput) !== null
  )
}

/** An input this long or shorter, in UTF-8 bytes, stays whole: nearly every command. */
export const DIGEST_INPUT_BYTES = 2 * 1024
/** A text output this long or shorter stays whole. */
export const DIGEST_OUTPUT_BYTES = 1024
/** A diff whose old and new text are together this long or shorter stays whole: most edits. */
export const DIGEST_DIFF_BYTES = 8 * 1024
/** The steps comparing a diff's lines may take, a few milliseconds, before its counts are null. */
export const DIFF_WORK = 2_000_000

/**
 * The call with each long output and input as a digest; the same entry when it has none. One
 * rendered as an inline card or waiting for an answer stays whole. `byteLength` measures a text in
 * UTF-8, and `countsOf` gives a change's counts where they are known already.
 */
export function digestToolCall(
  entry: ToolEntry,
  byteLength: ByteLength,
  countsOf?: (diff: DiffContent) => ChangedLines | null,
): ToolEntry | DigestedToolEntry {
  if (isInlineCardTool(entry)) return entry
  let content: (ToolContent | ToolContentDigest)[] | null = null
  entry.content.forEach((item, index) => {
    const digest = digestContent(item, byteLength, countsOf)
    if (digest) (content ??= [...entry.content])[index] = digest
  })
  const input = entry.rawInput === undefined ? null : digestInput(entry.rawInput, byteLength)
  if (!content && !input) return entry
  const digested: DigestedToolEntry = { ...entry, content: content ?? entry.content }
  if (input) {
    delete digested.rawInput
    digested.rawInputDigest = input
  }
  return digested
}

function digestContent(
  item: ToolContent | ToolContentDigest,
  byteLength: ByteLength,
  countsOf?: (diff: DiffContent) => ChangedLines | null,
): ToolContentDigest | null {
  if (item.type === 'digest') return null
  if (item.type === 'markdown') {
    const size = byteLength(item.markdown)
    if (size <= DIGEST_OUTPUT_BYTES) return null
    return { type: 'digest', of: 'markdown', size, lines: lineCount(item.markdown) }
  }
  if (item.type === 'diff') {
    const hunks = hunksOfDiff(item)
    if (hunks) {
      let size = 0
      for (const hunk of hunks) {
        size += byteLength(hunk.oldText) + byteLength(hunk.newText)
      }
      if (size <= DIGEST_DIFF_BYTES) return null
      // 结构化 Diff 按 O(H) 逐块精确汇总增删行，彻底避免大文件整文对比超时返回 null。
      const stats = diffHunkStats(item)
      return {
        type: 'digest',
        of: 'diff',
        path: item.path,
        size,
        added: stats ? stats.additions : null,
        removed: stats ? stats.deletions : null,
      }
    }
    const size = byteLength(item.oldText ?? '') + byteLength(item.newText)
    if (size <= DIGEST_DIFF_BYTES) return null
    const { added, removed } = countsOf?.(item) ?? diffCounts(item.oldText, item.newText)
    return { type: 'digest', of: 'diff', path: item.path, size, added, removed }
  }
  return null
}

function digestInput(input: string, byteLength: ByteLength): ToolInputDigest | null {
  const size = byteLength(input)
  return size > DIGEST_INPUT_BYTES ? { size, lines: lineCount(input) } : null
}

/** A text's lines, a final line break ending the last rather than starting another. */
function lines(text: string): string[] {
  if (text === '') return []
  const all = text.split('\n')
  if (all.at(-1) === '') all.pop()
  return all
}

function lineCount(text: string): number {
  if (text === '') return 0
  let count = text.endsWith('\n') ? 0 : 1
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count++
  return count
}

/** The lines a change adds and removes; null for both when comparing them takes too long. */
export function diffCounts(oldText: string | null, newText: string): ChangedLines {
  const after = lines(newText)
  if (oldText === null) return { added: after.length, removed: 0 }
  const before = lines(oldText)
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let end = 0
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end++
  }
  const a = before.slice(start, before.length - end)
  const b = after.slice(start, after.length - end)
  const distance = editDistance(a, b)
  if (distance === null) return { added: null, removed: null }
  const common = (a.length + b.length - distance) / 2
  return { added: b.length - common, removed: a.length - common }
}

/**
 * The fewest lines to remove and add to turn `a` into `b`, by Myers' O(ND) algorithm; null past
 * `DIFF_WORK` steps. Node's `util.diff` would also do, but it keeps a copy of its frontier for
 * every step, so a rewritten file of a few thousand lines takes hundreds of megabytes, with no
 * bound on its time.
 */
function editDistance(a: readonly string[], b: readonly string[]): number | null {
  const n = a.length
  const m = b.length
  if (n === 0 || m === 0) return n + m
  const max = n + m
  const offset = max + 1
  // The furthest x reached on each diagonal k = x - y, at index offset + k.
  const reach = new Int32Array(2 * max + 3)
  let work = 0
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && reach[offset + k - 1]! < reach[offset + k + 1]!)
      const from = down ? reach[offset + k + 1]! : reach[offset + k - 1]! + 1
      let x = from
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      work += 1 + x - from
      reach[offset + k] = x
      if (x >= n && y >= m) return d
    }
    if (work > DIFF_WORK) return null
  }
  return max
}
