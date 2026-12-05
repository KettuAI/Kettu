// What a command block shows of a shell's output.

import type { HarnessId } from '@shared/agents'
import type { AnyToolContent, ToolEntry } from '@shared/thread'

const FENCED = /^(`{3,})[^\n`]*\n(?:([\s\S]*?)\n)?\1$/

function toLf(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
}

/**
 * The text inside a single fenced code block, or null when the text is not one fenced block.
 * An inner line starting with a fence at least as long would have closed the block early, so
 * multi-block or raw Markdown output stays intact instead of losing outer backticks.
 */
function unwrapFencedBlock(text: string): string | null {
  const match = FENCED.exec(text.trim())
  if (!match) return null
  const [, fence, body = ''] = match
  // 逐行原地扫描，避免对大块命令输出做 split('\n') 分配海量短字符串数组。
  const target = fence!
  let start = 0
  while (start <= body.length) {
    let end = body.indexOf('\n', start)
    if (end === -1) end = body.length
    let i = start
    while (i < end && (body.charCodeAt(i) === 32 || body.charCodeAt(i) === 9)) i++
    if (end - i >= target.length && body.startsWith(target, i)) return null
    if (end === body.length) break
    start = end + 1
  }
  return body
}

function normalizeCommandText(command: string): string {
  return toLf(command)
    .trim()
    .replace(/^\$\s+/, '')
}

/**
 * Whether a tool content item only echoes the command itself (such as `$ <command>` or
 * `` `$ <command>` ``), which some ACP agents send ahead of stdout/stderr.
 */
export function isCommandEcho(item: AnyToolContent, command: string | null | undefined): boolean {
  if (item.type !== 'markdown' || !command) return false
  const cmd = normalizeCommandText(command)
  if (cmd === '') return false
  const normalized = toLf(item.markdown)
  const text = (unwrapFencedBlock(normalized) ?? normalized).trim()
  if (text === `\`$ ${cmd}\``) return true
  const prompt = /^\$\s+([\s\S]+)$/.exec(text)
  if (prompt !== null && prompt[1]!.trim() === cmd) return true
  const inline = /^(`+)\s*\$\s+([\s\S]+?)\s*\1$/.exec(text)
  return inline !== null && inline[2]!.trim() === cmd
}

/** A remaining tool content item paired with its original index in `entry.content`. */
export interface IndexedToolContent<T extends AnyToolContent = AnyToolContent> {
  item: T
  index: number
}

/**
 * Splits a command tool's content into merged plain-text output for `ShellBlock` and any
 * non-text items (diffs, images, links, digests) kept with their original indices.
 *
 * Accepts both fenced code blocks and non-fenced plain text, skips standalone `$ <command>`
 * echoes, and deduplicates equivalent text blocks so command output never falls back to Markdown.
 */
export function extractCommandContent<T extends AnyToolContent>(
  content: readonly T[],
  command?: string | null,
): { output: string | null; rest: IndexedToolContent<T>[] } {
  const parts: string[] = []
  const seen = new Set<string>()
  const rest: IndexedToolContent<T>[] = []

  for (let index = 0; index < content.length; index++) {
    const item = content[index]!
    if (item.type !== 'markdown') {
      rest.push({ item, index })
      continue
    }
    if (isCommandEcho(item, command)) continue
    const normalized = toLf(item.markdown)
    const unwrapped = unwrapFencedBlock(normalized)
    const body = unwrapped ?? (normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized)
    if (body.trim() === '') continue
    const key = body.replace(/\n+$/, '')
    if (seen.has(key)) continue
    seen.add(key)
    parts.push(body)
  }

  return {
    output: parts.length > 0 ? parts.join('\n') : null,
    rest,
  }
}

/**
 * Plain-text output of a command tool, accepting both fenced code blocks and non-fenced plain
 * text while skipping `$ <command>` echoes and duplicate blocks; null when there is no output.
 */
export function commandOutput(
  content: readonly AnyToolContent[],
  command?: string | null,
): string | null {
  return extractCommandContent(content, command).output
}

/** A shell block shows this many of the output's last lines until opened. */
export const SHELL_TAIL = 12

function findTailSplit(trimmed: string): { cut: number; earlier: number } {
  let cut = trimmed.length
  for (let i = 0; i < SHELL_TAIL; i++) {
    if (cut <= 0) return { cut: -1, earlier: 0 }
    cut = trimmed.lastIndexOf('\n', cut - 1)
    if (cut === -1) return { cut: -1, earlier: 0 }
  }
  let earlier = 1
  let pos = cut
  while (pos > 0) {
    pos = trimmed.lastIndexOf('\n', pos - 1)
    if (pos === -1) break
    earlier++
  }
  return { cut, earlier }
}

/**
 * The output's last `SHELL_TAIL` lines, how many lines precede them, and the index of the newline
 * separating earlier lines from `shown` (-1 when `earlier === 0`), computed by backward scanning
 * without allocating a full array of lines.
 */
export function splitShellTail(output: string): {
  shown: string
  earlier: number
  splitAt: number
} {
  const trimmed = output.endsWith('\n') ? output.slice(0, -1) : output
  const { cut, earlier } = findTailSplit(trimmed)
  if (cut === -1) return { shown: trimmed, earlier: 0, splitAt: -1 }
  return { shown: trimmed.slice(cut + 1), earlier, splitAt: cut }
}

/** The output's last lines, and how many come before them. */
export function shellTail(output: string): { shown: string; earlier: number } {
  const { shown, earlier } = splitShellTail(output)
  return { shown, earlier }
}

// Claude Code's Bash puts a failed command's code on the result's first line.
const EXIT_LINE = /^(?:Error: )?Exit code (\d+)\r?\n?/

/**
 * The command's exit code and its output without the line that reported it. Only what is known
 * counts: a code the output states, or 0 for a command that completed under Claude Code or Codex,
 * which both fail a command that exits with any other code.
 */
export function exitOf(
  output: string | null,
  status: ToolEntry['status'],
  harness: HarnessId | null,
): { code: number | null; output: string | null } {
  const stated = output === null ? null : EXIT_LINE.exec(output)
  if (stated) return { code: Number(stated[1]), output: output!.slice(stated[0].length) }
  const strict = harness === 'claude-code' || harness === 'codex'
  return { code: status === 'completed' && strict ? 0 : null, output }
}

/** A run of output in one of the colors a shell block keeps. */
export interface AnsiRun {
  text: string
  tone: 'red' | 'green' | 'dim' | 'bold' | null
}

// Every escape sequence a terminal reads: CSI (colors, cursor moves), OSC (titles, links) and the
// two-character ones.
// eslint-disable-next-line no-control-regex
const ESCAPE = /\x1b(?:\[([0-9;?]*)([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

/**
 * The output split by color, keeping only red, green, dim and bold, the colors that carry
 * meaning in test and build output; every other escape sequence is dropped.
 */
export function ansiRuns(text: string): AnsiRun[] {
  if (!text) return []
  if (!text.includes('\x1b')) return [{ text, tone: null }]
  const runs: AnsiRun[] = []
  let tone: AnsiRun['tone'] = null
  let at = 0
  const push = (part: string) => {
    if (!part) return
    const last = runs[runs.length - 1]
    if (last && last.tone === tone) last.text += part
    else runs.push({ text: part, tone })
  }
  for (const match of text.matchAll(ESCAPE)) {
    push(text.slice(at, match.index))
    at = match.index + match[0].length
    if (match[2] !== 'm') continue
    const codes = (match[1] || '0').split(';').map(Number)
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i]
      // A foreground, background or underline color by index (5;n) or by value (2;r;g;b).
      if (code === 38 || code === 48 || code === 58) {
        i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0
        continue
      }
      if (code === 0 || code === 39 || code === 22) tone = null
      else if (code === 31 || code === 91) tone = 'red'
      else if (code === 32 || code === 92) tone = 'green'
      else if (code === 2 || code === 90) tone = 'dim'
      else if (code === 1) tone = tone ?? 'bold'
    }
  }
  push(text.slice(at))
  return runs
}
