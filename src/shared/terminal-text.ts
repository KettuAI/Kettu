// A terminal's output as plain text, as an agent reads it and a reply's command bar shows it.

const MAX_CHARS = 64 * 1024

/* eslint-disable no-control-regex */
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const ESCAPE = /\x1b[@-Z\\-_]?/g
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
const LOCAL_URL =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{1,5}(?!\d)(?:[/?#][^\s"'<>`\x00-\x1f\x7f]*)?/gi
/* eslint-enable no-control-regex */
const TRAILING_PUNCTUATION = /[.,;:!?'")\]}]/

/** Drops the punctuation after a URL, but not a closing bracket that pairs with one inside it. */
function trimUrl(url: string): string {
  // How many more of each closing bracket the URL has than opening ones.
  const spare: Record<string, number> = {}
  for (const [open, close] of ['()', '[]', '{}']) {
    spare[close!] = url.split(close!).length - url.split(open!).length
  }
  let end = url.length
  for (; TRAILING_PUNCTUATION.test(url.charAt(end - 1)); end--) {
    const left = spare[url.charAt(end - 1)]
    if (left === undefined) continue
    if (left <= 0) break
    spare[url.charAt(end - 1)] = left - 1
  }
  return url.slice(0, end)
}

/**
 * The last address on this computer with a port in a terminal's output, such as a dev server's
 * `http://localhost:5173/`. An address on 0.0.0.0, every interface, opens as localhost.
 */
export function findLocalUrl(text: string): string | null {
  let found: string | null = null
  for (const match of text.replace(ESCAPES, '').matchAll(LOCAL_URL)) found = match[0]
  if (!found) return null
  return trimUrl(found).replace(/^(https?:\/\/)0\.0\.0\.0/i, '$1localhost')
}

/** One line as it ends up on screen: a carriage return starts it over, a backspace erases. */
function settle(line: string): string {
  const shown = line.slice(line.lastIndexOf('\r') + 1)
  let out = ''
  for (const char of shown) out = char === '\b' ? out.slice(0, -1) : out + char
  return out.replace(CONTROL, '').trimEnd()
}

/** The last `lines` lines of `raw` output as plain text, at most 64 KiB of it. */
export function plainTail(raw: string, lines: number): string {
  const text = raw.replace(OSC, '').replace(CSI, '').replace(ESCAPE, '').replace(/\r\n/g, '\n')
  const settled = text.split('\n').map(settle)
  while (settled.length > 0 && settled[settled.length - 1] === '') settled.pop()
  const kept = settled.slice(-lines)
  while (kept.length > 0 && kept[0] === '') kept.shift()
  const tail = kept.join('\n')
  return tail.length > MAX_CHARS ? tail.slice(-MAX_CHARS) : tail
}
