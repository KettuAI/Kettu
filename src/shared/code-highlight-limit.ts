// 跳过超大粘贴块的 TextMate 正则分词，避免阻塞主线程与堆内存膨胀。
export const MAX_HIGHLIGHT_CHARS = 60_000
export const MAX_HIGHLIGHT_LINES = 1_500

/** Whether a code block is over the limit past which it shows without highlighting. */
export function tooLargeForHighlight(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_CHARS) return true
  let lines = 1
  for (let i = code.indexOf('\n'); i !== -1; i = code.indexOf('\n', i + 1)) {
    if (++lines > MAX_HIGHLIGHT_LINES) return true
  }
  return false
}
