/** 合法紧跟在句末标点之后的闭合引号与括号集合 */
const CLOSING_PUNCT_RE = /["')\]}\u201d\u2019\u300d\u300f\uff09\u3011\u300b]/

/** 常见技术文本拉丁缩写，不作为英文句末断句点 */
const ABBREVIATION_RE = /(?:^|[\s([{"'\u2018\u201c])(?:e\.g|i\.e|vs)\.$/i

/**
 * 剥离行首 Markdown 块级前缀（引用 `>`、标题 `#`、无序星号列表 `* `），
 * 同时保留正文中的 `#4303`、`C#`、`a -> b`、`x > 0` 等普通文本字符。
 */
function stripBlockPrefix(line: string): string {
  let rest = line
  for (;;) {
    const next = rest.replace(/^(?:>\s*|#{1,6}(?:\s+|$)|\*\s+)/, '')
    if (next === rest) return rest
    rest = next
  }
}

/**
 * 查找从 `from` 开始的反引号序列对应的闭合反引号位置（长度必须严格相等）。
 * 未找到闭合反引号时返回 -1（常见于流式输出中途）。
 */
function findCodeSpanEnd(text: string, from: number, run: number): number {
  let i = from + run
  while (i < text.length) {
    if (text[i] === '`') {
      let len = 1
      while (text[i + len] === '`') len++
      if (len === run) return i
      i += len
      continue
    }
    i++
  }
  return -1
}

/**
 * 提取行首领先加粗标题（`**...**`、`__...__`、`***...***`、`___...___`）。
 * 扫描闭合标记时跳过反引号行内代码，并避免将 `__init__.py` 这类带扩展名的标识符误判为加粗标题。
 */
function extractLeadingBold(line: string): string | null {
  const candidates: string[] = []
  if (line.startsWith('***')) candidates.push('***', '**')
  else if (line.startsWith('**')) candidates.push('**')
  else if (line.startsWith('___')) candidates.push('___', '__')
  else if (line.startsWith('__')) candidates.push('__')
  else return null

  for (const marker of candidates) {
    const markerLen = marker.length
    const isUnderscore = marker[0] === '_'
    let codeFence = 0
    for (let i = markerLen; i <= line.length - markerLen; i++) {
      const ch = line[i]!
      if (ch === '`') {
        let run = 1
        while (line[i + run] === '`') run++
        if (codeFence === 0) codeFence = run
        else if (codeFence === run) codeFence = 0
        i += run - 1
        continue
      }
      if (codeFence > 0) continue

      if (line.startsWith(marker, i)) {
        const after = line.slice(i + markerLen)
        // 下划线定界符后紧跟单词字符或 `.ext`（如 `__init__.py`）时属于标识符而非强调闭合
        if (isUnderscore && /^(?:[\p{L}\p{N}_]|\.\w)/u.test(after)) continue
        const inner = line.slice(markerLen, i)
        if (inner.trim() !== '') return inner
        break
      }
    }
  }
  return null
}

/** 判断字符是否为全角句末标点（。！？） */
function isCjkSentenceEnd(ch: string): boolean {
  return ch === '\u3002' || ch === '\uff01' || ch === '\uff1f'
}

/**
 * 提取首行中的第一个完整句子：
 * - 跳过 Markdown 行内代码（含多反引号定界符），流式未闭合时回退整行；
 * - 跳过行首有序列表编号（如 `1. Check ...`）；
 * - 全角句末标点（。！？）后无需空格即可断句；
 * - 半角句末标点（. ! ?）仅在非连续省略号、非前缀为空白的运算符、非常见缩写，
 *   且后接空白或行尾（允许中间紧跟闭合引号/括号）时才断句。
 */
function firstSentence(line: string): string {
  let codeFence = 0
  let i = /^\d+\.\s+/.exec(line)?.[0].length ?? 0

  for (; i < line.length; i++) {
    const ch = line[i]!

    if (ch === '`') {
      let run = 1
      while (line[i + run] === '`') run++
      if (codeFence === 0) codeFence = run
      else if (codeFence === run) codeFence = 0
      i += run - 1
      continue
    }
    if (codeFence > 0) continue

    // 全角句末标点：吞并连续全角句末标点（如 ？！）及闭合引号/括号
    if (isCjkSentenceEnd(ch)) {
      let end = i + 1
      while (end < line.length && isCjkSentenceEnd(line[end]!)) end++
      while (end < line.length && CLOSING_PUNCT_RE.test(line[end]!)) end++
      return line.slice(0, end)
    }

    // 半角叹号与问号：整串处理（如 ?! / ?? / !!），跳过前缀为空白或行首的操作符（如 x ? a : b、a ?? b、! flag）
    if (ch === '!' || ch === '?') {
      const runStart = i
      let runEnd = i + 1
      while (runEnd < line.length && (line[runEnd] === '!' || line[runEnd] === '?')) runEnd++
      i = runEnd - 1
      if (runStart === 0 || /\s/.test(line[runStart - 1]!)) continue
      let end = runEnd
      while (end < line.length && CLOSING_PUNCT_RE.test(line[end]!)) end++
      if (end === line.length || /\s/.test(line[end]!)) return line.slice(0, end)
      continue
    }

    // 半角句点：跳过省略号/连续点号（.. / ...）、孤立点号（. / /.）与常见缩写（e.g. / i.e. / vs.）
    if (ch === '.') {
      if (line[i - 1] === '.' || line[i + 1] === '.') continue
      if (i === 0 || /[\s/]/.test(line[i - 1]!)) continue
      if (ABBREVIATION_RE.test(line.slice(0, i + 1))) continue
      let end = i + 1
      while (end < line.length && CLOSING_PUNCT_RE.test(line[end]!)) end++
      if (end === line.length || /\s/.test(line[end]!)) return line.slice(0, end)
    }
  }

  return line
}

/**
 * 清洗行内 Markdown 语法（反引号行内代码与成对强调符），
 * 保留代码片段与标识符内部的 `_`、`#`、`>` 以及两侧带空白的 `*`。
 */
function stripInlineMarkdown(text: string): string {
  // 1. 提取行内代码并用无冲突占位符保护其内容，同时允许外层强调符跨代码片段配对
  let sentinel = '\uE000'
  while (text.includes(sentinel)) sentinel += '\uE000'

  const codeSpans: string[] = []
  let masked = ''
  let i = 0
  while (i < text.length) {
    if (text[i] === '`') {
      let run = 1
      while (text[i + run] === '`') run++
      const close = findCodeSpanEnd(text, i, run)
      if (close !== -1) {
        let inner = text.slice(i + run, close)
        // 按 CommonMark 规则：首尾皆为空格且不全为空格时剥离一对包裹空格
        if (
          inner.length >= 2 &&
          inner.startsWith(' ') &&
          inner.endsWith(' ') &&
          /[^ ]/.test(inner)
        ) {
          inner = inner.slice(1, -1)
        }
        masked += `${sentinel}${codeSpans.length}${sentinel}`
        codeSpans.push(inner)
        i = close + run
        continue
      }
      // 流式输出尚未闭合的反引号：剥离定界符并保护后续代码内容
      masked += `${sentinel}${codeSpans.length}${sentinel}`
      codeSpans.push(text.slice(i + run))
      break
    }
    masked += text[i]!
    i++
  }

  // 2. 清洗非代码区域中的成对强调标记，保护词内下划线与带扩展名的双下划线文件名
  let cleaned = masked
    .replace(/(?<!\*)\*\*\*(\S(?:.*?\S)?)\*\*\*(?!\*)/g, '$1')
    .replace(/(?<!\*)\*\*(\S(?:.*?\S)?)\*\*(?!\*)/g, '$1')
    .replace(/(?<!\*)\*(\S(?:.*?\S)?)\*(?!\*)/g, '$1')
    .replace(/(?<![\p{L}\p{N}_])___(\S(?:.*?\S)?)___(?![\p{L}\p{N}_]|\.\w)/gu, '$1')
    .replace(/(?<![\p{L}\p{N}_])__(\S(?:.*?\S)?)__(?![\p{L}\p{N}_]|\.\w)/gu, '$1')
    .replace(/(?<![\p{L}\p{N}_])_(\S(?:.*?\S)?)_(?![\p{L}\p{N}_]|\.\w)/gu, '$1')

  // 3. 剥离流式输出行首尚未闭合的粗体标记以及纯星号/下划线分隔线
  cleaned = cleaned.replace(/^\*{2,3}(?=\S)/, '')
  if (/^[*_]+$/.test(cleaned.trim())) cleaned = ''

  // 4. 还原受保护的行内代码文本（使用函数回调避免 `$` 替换转义）
  if (codeSpans.length > 0) {
    const escapedSentinel = sentinel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    cleaned = cleaned.replace(
      new RegExp(`${escapedSentinel}(\\d+)${escapedSentinel}`, 'g'),
      (_, idx: string) => codeSpans[Number(idx)] ?? '',
    )
  }

  return cleaned.trim()
}

/**
 * 提取思考条目的纯文本标题：优先使用首行领先的加粗文本，否则提取首行第一句。
 */
export function thoughtTitle(markdown: string): string | null {
  const start = markdown.trimStart()
  if (start === '') return null
  const nl = start.indexOf('\n')
  const rawLine = (nl === -1 ? start : start.slice(0, nl)).replace(/\r$/, '')
  const line = stripBlockPrefix(rawLine.trimStart())
  if (line === '') return null
  const first = extractLeadingBold(line) ?? firstSentence(line)
  const title = stripInlineMarkdown(first)
  return title === '' ? null : title
}
