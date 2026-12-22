import { tooLargeForHighlight } from './code-highlight-limit'

/**
 * A reply that is one JSON object or array over several lines and nothing else, as a `json` code
 * block, since Markdown would drop its indentation and read marks inside its strings. Null for any
 * other text. The JSON is only checked, never written anew, so its numbers, key order and repeated
 * keys stay as they were sent.
 */
export function fenceBareJson(markdown: string): string | null {
  if (!/^[ \t\r\n]*[[{]/.test(markdown)) return null
  // Blank lines around it go; the first line keeps its indentation.
  const json = markdown.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd()
  if (!/[\]}]$/.test(json) || !json.includes('\n') || tooLargeForHighlight(json)) return null
  try {
    JSON.parse(json)
  } catch {
    return null
  }
  // No line of valid JSON can start with a backtick, so three always close the block.
  return `\`\`\`json\n${json}\n\`\`\``
}
