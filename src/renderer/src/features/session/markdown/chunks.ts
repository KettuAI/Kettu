import { parseMarkdownIntoBlocks } from 'streamdown'

/** 尾部文本超过该字符数后尝试按块边界切出已稳定块。 */
export const CHUNK_SIZE = 3_000

// 末尾若干块在流式输出时仍可能变化（例如普通段落变成 setext 标题、列表继续追加条目等），
// 因此切块时始终保留最后 LIVE_BLOCKS 块在活跃尾部。
const LIVE_BLOCKS = 2

// Streamdown 内部会用这两个宽泛正则检测脚注并在命中时放弃分块，导致代码里的正则字符组
// （如 `[^a-z0-9-]`、`r"[^0-9]"`、`[^_]`）全部被误判。
const STREAMDOWN_FOOTNOTE = /\[\^[\w-]{1,200}\]/
// 仅当正文（围栏代码块之外）实际存在脚注定义行或链接定义行时，才需要跨块整段解析。
const FOOTNOTE_DEFINITION_QUICK = /^ {0,3}\[\^[^\]\s]+\]:/m
const FOOTNOTE_DEFINITION_LINE = /^ {0,3}\[\^[^\]\s]+\]:/
const LINK_DEFINITION_QUICK = /^ {0,3}\[[^\]]+\]:/m
const LINK_DEFINITION_LINE = /^ {0,3}\[[^\]]+\]:/
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
// 等长私用区占位符：仅在调用 Streamdown 分块时替换 `[^`，还原时按块长度从原文切片，
// 绝不做反向替换，因此即便原文恰好包含该字符也不会损坏任何内容。
const FOOTNOTE_MASK = '[\uE000'

/** 检测围栏代码块之外是否存在匹配 `linePattern` 的定义行。 */
function hasOutsideFenceLine(text: string, quickPattern: RegExp, linePattern: RegExp): boolean {
  if (!quickPattern.test(text)) return false
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0
  let pos = 0
  const len = text.length
  while (pos <= len) {
    let end = text.indexOf('\n', pos)
    if (end === -1) end = len
    const rawLine =
      end > pos && text.charCodeAt(end - 1) === 13 ? text.slice(pos, end - 1) : text.slice(pos, end)
    if (fenceChar === null) {
      const open = FENCE_OPEN.exec(rawLine)
      if (open) {
        const marker = open[1]!
        const info = open[2]!
        if (marker[0] === '~' || !info.includes('`')) {
          fenceChar = marker[0] as '`' | '~'
          fenceLen = marker.length
        } else if (linePattern.test(rawLine)) {
          return true
        }
      } else if (linePattern.test(rawLine)) {
        return true
      }
    } else {
      const trimmed = rawLine.replace(/^ {0,3}/, '').trimEnd()
      if (
        trimmed.length >= fenceLen &&
        trimmed.charCodeAt(0) === fenceChar.charCodeAt(0) &&
        [...trimmed].every((ch) => ch === fenceChar)
      ) {
        fenceChar = null
        fenceLen = 0
      }
    }
    if (end === len) break
    pos = end + 1
  }
  return false
}

/** 判断文本在围栏代码块之外是否包含真实的 GFM 脚注定义行。 */
export function hasFootnoteDefinition(text: string): boolean {
  return hasOutsideFenceLine(text, FOOTNOTE_DEFINITION_QUICK, FOOTNOTE_DEFINITION_LINE)
}

/** 判断文本在围栏代码块之外是否包含链接定义行。 */
function hasLinkDefinition(text: string): boolean {
  return hasOutsideFenceLine(text, LINK_DEFINITION_QUICK, LINK_DEFINITION_LINE)
}

/** 将归一化（`\r\n`/`\r` -> `\n`）后的块长度映射回原字符串的字节切片长度。 */
function consumeNormalizedLength(raw: string, start: number, normalizedLength: number): number {
  let rawIdx = start
  let consumed = 0
  const rawLen = raw.length
  while (consumed < normalizedLength && rawIdx < rawLen) {
    const ch = raw.charCodeAt(rawIdx)
    if (ch === 13 && rawIdx + 1 < rawLen && raw.charCodeAt(rawIdx + 1) === 10) {
      rawIdx += 2
    } else {
      rawIdx += 1
    }
    consumed += 1
  }
  return consumed === normalizedLength ? rawIdx - start : -1
}

/** Detaches a V8 sliced string from its parent backing string. */
function detachSlice(value: string): string {
  return value.length === 0 ? '' : ` ${value}`.slice(1)
}

/**
 * 安全的 Markdown 块切分函数（同时供 `splitIntoChunks` 与 `<Streamdown parseMarkdownIntoBlocksFn>` 复用）：
 * - 真实脚注定义行存在时按整块返回，确保跨块脚注引用与定义正确关联；
 * - 否则屏蔽代码中的 `[^...]` 字符组，避免触发 Streamdown 内置脚注正则导致整段退化为单块。
 */
export function parseMarkdownBlocks(markdown: string): string[] {
  if (hasFootnoteDefinition(markdown)) return [markdown]
  if (!STREAMDOWN_FOOTNOTE.test(markdown)) return parseMarkdownIntoBlocks(markdown)

  const masked = markdown.replace(/\[\^/g, FOOTNOTE_MASK)
  const maskedBlocks = parseMarkdownIntoBlocks(masked)
  if (maskedBlocks.length <= 1) return [markdown]

  const hasCr = markdown.includes('\r')
  const restored: string[] = []
  let pos = 0
  for (const block of maskedBlocks) {
    const step = hasCr ? consumeNormalizedLength(markdown, pos, block.length) : block.length
    if (step < 0 || pos + step > markdown.length) return [markdown]
    restored.push(detachSlice(markdown.slice(pos, pos + step)))
    pos += step
  }
  return pos === markdown.length ? restored : [markdown]
}

export interface Chunks {
  /** 拼接后等于完整文本；除最后一块为活跃尾部外，其余均为已稳定块。 */
  chunks: string[]
  /** 活跃尾部再次尝试切块时的目标文本长度。 */
  retryAt: number
  /** Combined length of all settled chunks (excluding the active tail). */
  settledLength?: number
}

/**
 * 按块边界将长 Markdown 拆分为已稳定块 + 活跃尾部，使流式增量渲染只需处理尾部而非整条消息。
 * 当文本相对 `previous` 仅向后追加时，直接复用已稳定块，并按块长间隔延迟重新切分尾部。
 */
export function splitIntoChunks(text: string, previous?: Chunks, trustedAppend = false): Chunks {
  const chunks: string[] = []
  let offset = 0
  const prevSettledCount = previous ? Math.max(0, previous.chunks.length - 1) : 0
  if (
    trustedAppend &&
    previous &&
    prevSettledCount > 0 &&
    previous.settledLength !== undefined &&
    text.length >= previous.settledLength
  ) {
    for (let i = 0; i < prevSettledCount; i++) chunks.push(previous.chunks[i]!)
    offset = previous.settledLength
  } else if (previous && prevSettledCount > 0) {
    for (let i = 0; i < prevSettledCount; i++) {
      const chunk = previous.chunks[i]!
      if (!text.startsWith(chunk, offset)) break
      chunks.push(chunk)
      offset += chunk.length
    }
  }
  const kept = previous !== undefined && chunks.length === prevSettledCount
  // 已稳定块中必然不含脚注定义或链接定义，只需检查尚未稳定的剩余部分。
  const rest = text.slice(offset)
  if (hasFootnoteDefinition(rest) || hasLinkDefinition(rest)) {
    return { chunks: [text], retryAt: 0, settledLength: 0 }
  }
  if (kept && text.length < previous.retryAt)
    return {
      chunks: [...chunks, offset > 0 ? detachSlice(rest) : rest],
      retryAt: previous.retryAt,
      settledLength: offset,
    }
  for (;;) {
    const length = settledLength(text, offset)
    if (length === 0) break
    chunks.push(detachSlice(text.slice(offset, offset + length)))
    offset += length
  }
  const tail = text.length - offset
  const tailChunk = offset > 0 ? detachSlice(text.slice(offset)) : text
  return {
    chunks: [...chunks, tailChunk],
    // 若尾部超过 CHUNK_SIZE 仍无法稳定（例如单个超长代码块仍在输出），每增加半块再尝试一次。
    retryAt: tail > CHUNK_SIZE ? text.length + CHUNK_SIZE / 2 : offset + CHUNK_SIZE + 1,
    settledLength: offset,
  }
}

/** 返回从 `offset` 起下一段可稳定切出的字符长度；仍处于活跃态时返回 0。 */
function settledLength(text: string, offset: number): number {
  const rest = text.length - offset
  if (rest <= CHUNK_SIZE) return 0
  // 使用倍增窗口替代全量扫描，使已结束的长消息切块保持线性复杂度。
  for (let window = 2 * CHUNK_SIZE; ; window *= 2) {
    const blocks = parseMarkdownBlocks(text.slice(offset, offset + window))
    let length = 0
    for (const block of blocks.slice(0, -LIVE_BLOCKS)) {
      length += block.length
      if (length >= CHUNK_SIZE) break
    }
    if (length > 0 || window >= rest) return length
  }
}
