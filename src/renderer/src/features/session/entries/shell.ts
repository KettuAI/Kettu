// What a command block shows of a shell's output.

import type { HarnessId } from '@shared/agents'
import {
  SHELL_HISTORY_CHUNK_CHARS,
  SHELL_HISTORY_CHUNK_LINES,
  SHELL_TAIL,
  advanceAnsiTone,
  ansiRuns,
  getShellChunkRuns,
  parseAnsiRuns,
  unwrapFencedBlock,
  updateShellOutputStream,
  type AnsiRun,
  type AnsiTone,
  type ShellOutputChunk,
  type ShellOutputStreamOptions,
  type ShellOutputStreamState,
} from '@shared/shell-output'
import type { AnyToolContent, ToolEntry } from '@shared/thread'

export {
  SHELL_HISTORY_CHUNK_CHARS,
  SHELL_HISTORY_CHUNK_LINES,
  SHELL_TAIL,
  advanceAnsiTone,
  ansiRuns,
  getShellChunkRuns,
  parseAnsiRuns,
  unwrapFencedBlock,
  updateShellOutputStream,
  type AnsiRun,
  type AnsiTone,
  type ShellOutputChunk,
  type ShellOutputStreamOptions,
  type ShellOutputStreamState,
}

const NON_WS = /\S/
const WS_CHAR = /\s/

function isJsWhitespace(text: string, index: number): boolean {
  const code = text.charCodeAt(index)
  if (code === 32 || (code >= 9 && code <= 13)) return true
  if (code < 128) return false
  return WS_CHAR.test(text[index]!)
}

function firstNonWsIndex(text: string, from = 0): number {
  if (from === 0) {
    const match = NON_WS.exec(text)
    return match ? match.index : -1
  }
  for (let i = from; i < text.length; i++) {
    if (!isJsWhitespace(text, i)) return i
  }
  return -1
}

function lastNonWsIndex(text: string): number {
  for (let i = text.length - 1; i >= 0; i--) {
    if (!isJsWhitespace(text, i)) return i
  }
  return -1
}

function toLf(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
}

function stripTrailingNewlines(text: string): string {
  let end = text.length
  while (end > 0 && text.charCodeAt(end - 1) === 10) end--
  return end === text.length ? text : text.slice(0, end)
}

function normalizeCommandText(command: string): string {
  return toLf(command)
    .trim()
    .replace(/^\$\s+/, '')
}

function matchesCommandEchoText(text: string, cmd: string): boolean {
  if (text === `\`$ ${cmd}\``) return true
  const prompt = /^\$\s+([\s\S]+)$/.exec(text)
  if (prompt !== null && prompt[1]!.trim() === cmd) return true
  const inline = /^(`+)\s*\$\s+([\s\S]+?)\s*\1$/.exec(text)
  return inline !== null && inline[2]!.trim() === cmd
}

function maybeCommandEchoRaw(raw: string, start: number): boolean {
  const first = raw[start]!
  if (first !== '`' && first !== '$') return false
  if (first === '`') {
    let ticks = start
    while (ticks < raw.length && raw.charCodeAt(ticks) === 96) ticks++
    const fenceLen = ticks - start
    const afterTicks = firstNonWsIndex(raw, ticks)
    if (afterTicks < 0) return false
    if (fenceLen >= 3) {
      let nl = -1
      for (let i = ticks; i < raw.length; i++) {
        const c = raw.charCodeAt(i)
        if (c === 10 || c === 13) {
          nl = i
          break
        }
      }
      if (nl >= 0) {
        const bodyFirst = firstNonWsIndex(raw, nl + 1)
        const bodyChar = bodyFirst >= 0 ? raw[bodyFirst] : ''
        // Neither a fenced echo body nor inline backtick syntax can match if neither begins with ` or $.
        if (bodyChar !== '`' && bodyChar !== '$' && raw[afterTicks] !== '$') return false
      } else if (raw[afterTicks] !== '$') {
        return false
      }
    } else if (raw[afterTicks] !== '$') {
      return false
    }
  }
  return true
}

/**
 * Whether a tool content item only echoes the command itself (such as `$ <command>` or
 * `` `$ <command>` ``), which some ACP agents send ahead of stdout/stderr.
 */
export function isCommandEcho(item: AnyToolContent, command: string | null | undefined): boolean {
  if (item.type !== 'markdown' || !command) return false
  const raw = item.markdown
  const start = firstNonWsIndex(raw)
  if (start < 0 || !maybeCommandEchoRaw(raw, start)) return false
  const cmd = normalizeCommandText(command)
  if (cmd === '') return false
  if (raw[start] === '$') {
    const afterDollar = firstNonWsIndex(raw, start + 1)
    if (afterDollar < 0) return false
    const end = lastNonWsIndex(raw)
    if (end - afterDollar + 1 > cmd.length * 2) return false
  }
  const normalized = toLf(raw)
  const text = (unwrapFencedBlock(normalized) ?? normalized).trim()
  return matchesCommandEchoText(text, cmd)
}

function isEmptyFencedBlock(text: string, start: number): boolean {
  let ticks = start
  while (ticks < text.length && text.charCodeAt(ticks) === 96) ticks++
  const fenceLen = ticks - start
  if (fenceLen < 3) return false
  let nl = -1
  for (let i = ticks; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 96) return false
    if (c === 10 || c === 13) {
      nl = i
      break
    }
  }
  if (nl < 0) return false
  const bodyStart = text.charCodeAt(nl) === 13 && text.charCodeAt(nl + 1) === 10 ? nl + 2 : nl + 1
  const end = lastNonWsIndex(text)
  const closingStart = end - fenceLen + 1
  if (closingStart < bodyStart) return false
  for (let i = closingStart; i <= end; i++) {
    if (text.charCodeAt(i) !== 96) return false
  }
  if (closingStart > bodyStart) {
    const beforeClose = text.charCodeAt(closingStart - 1)
    if (beforeClose !== 10 && beforeClose !== 13) return false
  }
  for (let i = bodyStart; i < closingStart; i++) {
    if (!isJsWhitespace(text, i)) return false
  }
  return true
}

/**
 * Whether a command tool's content has any non-echo output or non-markdown item to show,
 * short-circuiting at the first qualifying item without copying or merging full output.
 */
export function hasCommandContent(
  content: readonly AnyToolContent[],
  command?: string | null,
): boolean {
  for (let index = 0; index < content.length; index++) {
    const item = content[index]!
    if (item.type !== 'markdown') return true
    const start = firstNonWsIndex(item.markdown)
    if (start < 0) continue
    const first = item.markdown[start]!
    if (first !== '`' && first !== '$') return true
    if (isCommandEcho(item, command)) continue
    if (first === '$') return true
    if (!isEmptyFencedBlock(item.markdown, start)) return true
  }
  return false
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
  let seen: Set<string> | null = null
  const rest: IndexedToolContent<T>[] = []
  let normalizedCmd: string | null | undefined

  for (let index = 0; index < content.length; index++) {
    const item = content[index]!
    if (item.type !== 'markdown') {
      rest.push({ item, index })
      continue
    }
    const raw = item.markdown
    const start = firstNonWsIndex(raw)
    if (start < 0) continue
    const normalized = toLf(raw)
    const unwrapped = unwrapFencedBlock(normalized)
    if (command && maybeCommandEchoRaw(raw, start)) {
      if (normalizedCmd === undefined) {
        const cmd = normalizeCommandText(command)
        normalizedCmd = cmd === '' ? null : cmd
      }
      if (normalizedCmd !== null) {
        let canEcho = true
        if (raw[start] === '$') {
          const afterDollar = firstNonWsIndex(raw, start + 1)
          const end = afterDollar >= 0 ? lastNonWsIndex(raw) : -1
          canEcho = afterDollar >= 0 && end - afterDollar + 1 <= normalizedCmd.length * 2
        }
        if (canEcho) {
          const candidate = (unwrapped ?? normalized).trim()
          if (matchesCommandEchoText(candidate, normalizedCmd)) continue
        }
      }
    }
    const body = unwrapped ?? (normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized)
    if (firstNonWsIndex(body) < 0) continue
    if (parts.length === 0) {
      parts.push(body)
      continue
    }
    if (seen === null) {
      seen = new Set([stripTrailingNewlines(parts[0]!)])
    }
    const key = stripTrailingNewlines(body)
    if (seen.has(key)) continue
    seen.add(key)
    parts.push(body)
  }

  return {
    output: parts.length === 0 ? null : parts.length === 1 ? parts[0]! : parts.join('\n'),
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
