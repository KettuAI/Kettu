// 从 ACP JSON-RPC 错误的 `data` 中安全提取可读诊断细节，避免界面仅呈现裸 `Internal error`。

/** 提取单段细节文本的最大保留长度。 */
export const MAX_RPC_DETAIL_CHARS = 400
/** 顶层消息与细节合并后的最大长度上限。 */
export const MAX_RPC_MESSAGE_CHARS = 500
/** 遍历嵌套 `error.data` 对象的最大递归深度。 */
const MAX_EXTRACT_DEPTH = 4
/** 数组形式 `data.details` 最多合并的条目数。 */
const MAX_ARRAY_ITEMS = 3

/** 无具体排障信息量的通用顶层报错占位词。 */
const OPAQUE_GENERIC_MESSAGE_RE =
  /^(?:internal error|server error|unknown error|request failed|error)\.?$/i
/** 形如 `folder_missing` / `removed_while_starting` 的纯下划线内部机器状态码。 */
const MACHINE_REASON_RE = /^[a-z0-9]+(?:_[a-z0-9]+)+$/
/** 按优先级顺序从结构化 `error.data` 中探测的细节字段名。 */
const DETAIL_FIELDS = [
  'details',
  'detail',
  'message',
  'error',
  'reason',
  'cause',
  'description',
  'stderr',
] as const

/** 按上限安全裁剪文本，超长时追加省略号且保证最终长度不超过 `maxChars`。 */
function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return '…'.slice(0, maxChars)
  return `${text.slice(0, maxChars - 1).trimEnd()}…`
}

/** 归一化文本用于去重比较（忽略大小写、多余空白与尾随标点）。 */
function normalizeForCompare(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.。!！?？:;；]+$/, '')
}

/** 判断文本是否为无具体原因的通用占位文案。 */
function isOpaqueGenericMessage(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.length === 0 || OPAQUE_GENERIC_MESSAGE_RE.test(trimmed)
}

/**
 * 清洗并压缩单段错误细节：
 * - 去除不可见控制字符；
 * - 剥离 JS/Java/Python 堆栈帧，避免超长调用栈刷屏；
 * - 合并多行文本并裁剪到合理长度上限。
 */
function sanitizeRpcText(raw: string, maxChars = MAX_RPC_DETAIL_CHARS): string | null {
  // eslint-disable-next-line no-control-regex
  const withoutControls = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
  const rawLines = withoutControls
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  if (rawLines.length === 0) return null

  let meaningfulLines: string[]
  if (/^traceback \(most recent call last\):$/i.test(rawLines[0]!)) {
    // Python Traceback：提取最后一条非 `File "...", line ...` 的异常描述行。
    const tail = [...rawLines]
      .reverse()
      .find(
        (line) =>
          !/^traceback \(most recent call last\):$/i.test(line) &&
          !/^file\s+"[^"]+",\s+line\s+\d+/i.test(line),
      )
    meaningfulLines = tail ? [tail] : []
  } else {
    meaningfulLines = rawLines.filter(
      (line) => !/^at\s+\S/.test(line) && !/^file\s+"[^"]+",\s+line\s+\d+/i.test(line),
    )
    if (meaningfulLines.length === 0) meaningfulLines = [rawLines[0]!]
  }

  let joined = ''
  for (const line of meaningfulLines) {
    if (!joined) {
      joined = line
    } else if (/[:;.,!?。；，！？]$/.test(joined)) {
      joined = `${joined} ${line}`
    } else {
      joined = `${joined}; ${line}`
    }
  }

  const collapsed = joined.replace(/\s+/g, ' ').trim()
  if (!collapsed) return null
  return truncateText(collapsed, maxChars)
}

/** 从结构化或字符串形态的 JSON-RPC `error.data` 中安全提取最有价值的诊断文本。 */
export function extractRpcErrorDetail(
  data: unknown,
  skipNormalized?: string,
  depth = 0,
  seen: Set<unknown> = new Set(),
): string | null {
  if (data === null || data === undefined || depth > MAX_EXTRACT_DEPTH) return null

  if (typeof data === 'string') {
    const clean = sanitizeRpcText(data)
    if (!clean || isOpaqueGenericMessage(clean)) return null
    if (skipNormalized && normalizeForCompare(clean) === skipNormalized) return null
    return clean
  }

  if (typeof data !== 'object') return null
  if (seen.has(data)) return null
  seen.add(data)

  if (Array.isArray(data)) {
    const parts: string[] = []
    const seenParts = new Set<string>()
    for (const item of data) {
      if (parts.length >= MAX_ARRAY_ITEMS) break
      const extracted = extractRpcErrorDetail(item, skipNormalized, depth + 1, seen)
      if (!extracted) continue
      const norm = normalizeForCompare(extracted)
      if (!norm || seenParts.has(norm)) continue
      seenParts.add(norm)
      parts.push(extracted)
    }
    return parts.length > 0 ? truncateText(parts.join('; '), MAX_RPC_DETAIL_CHARS) : null
  }

  const record = data as Record<string, unknown>
  for (const field of DETAIL_FIELDS) {
    if (!(field in record)) continue
    const value = record[field]
    if (field === 'reason' && typeof value === 'string' && MACHINE_REASON_RE.test(value.trim())) {
      continue
    }
    const extracted = extractRpcErrorDetail(value, skipNormalized, depth + 1, seen)
    if (extracted) return extracted
  }

  return null
}

/**
 * 格式化 ACP JSON-RPC 错误文案：
 * - 无结构化细节时保持原 `error.message` 不变；
 * - 顶层 `message` 为 `Internal error` 等无信息量占位词时，直接透传清洗后的 `data` 细节；
 * - 顶层 `message` 有独立语义且与 `data` 细节不重复时，拼接为 `<message>: <detail>` 并做去重与长度裁剪。
 */
export function formatRpcErrorMessage(error: { message: string; data?: unknown }): string {
  const rawMessage = typeof error.message === 'string' ? error.message : ''
  const cleanBase = sanitizeRpcText(rawMessage, MAX_RPC_MESSAGE_CHARS) ?? ''
  const baseNorm = normalizeForCompare(cleanBase)
  const detail = extractRpcErrorDetail(error.data, baseNorm || undefined)
  if (!detail) return rawMessage

  if (isOpaqueGenericMessage(cleanBase)) return detail

  const detailNorm = normalizeForCompare(detail)
  if (!detailNorm || baseNorm.includes(detailNorm)) return rawMessage
  if (detailNorm.includes(baseNorm)) return detail

  return truncateText(`${cleanBase}: ${detail}`, MAX_RPC_MESSAGE_CHARS)
}
