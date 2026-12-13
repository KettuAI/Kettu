// Inline `<svg>` in a reply, rewritten as an `svg` code block before the text is parsed.

// As raw HTML the sanitizer drops its tags and keeps their text, and a blank line inside it ends
// the HTML block, so the rest of the picture shows as text and code.

import { closesFence, openingFence } from './code-fence'

const OPEN = /^ {0,3}<svg(?=[\s>/])/i
const TAG = /<(\/?)svg(?=[\s>/])/gi
const SVG_HINT = /<svg[\s>/]/i

/** Incremental scan state up to the last settled newline boundary. */
export interface InlineSvgState {
  input: string
  live: boolean
  output: string
  /** True once `<svg` has appeared and the scanner tracks code fences across chunks. */
  active: boolean
  settledInput: string
  settledOutput: string
  fence: string | null
}

/** Where the `<svg>` element that starts on `line` ends, as an index, or -1 when it goes on. */
function elementEnd(line: string, depth: { value: number }): number {
  for (const tag of line.matchAll(TAG)) {
    if (tag[1] === '/') {
      depth.value -= 1
    } else {
      const close = line.indexOf('>', tag.index)
      if (close === -1 || line[close - 1] !== '/') depth.value += 1
    }
    if (depth.value <= 0) return line.indexOf('>', tag.index) + 1
  }
  return -1
}

function scanInlineSvg(
  tail: string,
  live: boolean,
  initialFence: string | null,
): {
  tailOut: string
  settledEnd: number
  settledTailOut: string
  settledFence: string | null
} {
  const lines = tail.split(/(?<=\n)/)
  let tailOut = ''
  let fence = initialFence
  let consumed = 0
  let canSettle = true
  let settledEnd = 0
  let settledTailOut = ''
  let settledFence = initialFence

  const settle = () => {
    settledEnd = consumed
    settledTailOut = tailOut
    settledFence = fence
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (fence !== null) {
      tailOut += line
      consumed += line.length
      if (closesFence(line, fence)) {
        fence = null
      }
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }
    const open = openingFence(line)
    if (open !== null) {
      fence = open
      tailOut += line
      consumed += line.length
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }
    if (!OPEN.test(line)) {
      tailOut += line
      consumed += line.length
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }
    const depth = { value: 0 }
    let element = ''
    let rest = ''
    let closed = false
    let blockLen = 0
    for (let j = i; j < lines.length && !closed; j++) {
      const current = lines[j]!
      blockLen += current.length
      const end = elementEnd(current, depth)
      if (end === -1) {
        element += current
        continue
      }
      element += current.slice(0, end)
      rest = current.slice(end)
      closed = true
      i = j
    }
    if (!closed) {
      canSettle = false
      if (!live) {
        tailOut += line
        consumed += line.length
        continue
      }
      const ticks = '`'.repeat(Math.max(3, longestRun(element) + 1))
      tailOut += `${ticks}svg\n${element}`
      break
    }
    const ticks = '`'.repeat(Math.max(3, longestRun(element) + 1))
    tailOut += `${ticks}svg\n${element}`
    tailOut += `${element.endsWith('\n') ? '' : '\n'}${ticks}\n`
    if (rest.trim() !== '') tailOut += rest.replace(/^\s+/, '')
    consumed += blockLen
    if (canSettle && lines[i]!.endsWith('\n')) settle()
  }

  return { tailOut, settledEnd, settledTailOut, settledFence }
}

/**
 * Incremental version of `fenceInlineSvg`: reuses the settled prefix from `previous` while
 * `markdown` only grows, scanning only the unsettled tail on each streaming frame.
 */
export function fenceInlineSvgIncremental(
  markdown: string,
  live: boolean,
  previous?: InlineSvgState,
  trustedAppend = false,
): InlineSvgState {
  if (previous && previous.input === markdown && previous.live === live) return previous

  if (
    previous &&
    !previous.active &&
    markdown.length >= previous.input.length &&
    (trustedAppend || markdown.startsWith(previous.input))
  ) {
    // Rewind 4 chars so `<svg` split across chunk boundaries (e.g. `<sv` + `g>`) is still caught.
    const probeStart = Math.max(0, previous.input.length - 4)
    if (!SVG_HINT.test(markdown.slice(probeStart))) {
      return {
        input: markdown,
        live,
        output: markdown,
        active: false,
        settledInput: '',
        settledOutput: '',
        fence: null,
      }
    }
  }

  if (
    previous &&
    previous.active &&
    previous.settledInput.length > 0 &&
    markdown.length >= previous.settledInput.length &&
    (trustedAppend || markdown.startsWith(previous.settledInput))
  ) {
    const baseOffset = previous.settledInput.length
    const tail = markdown.slice(baseOffset)
    const { tailOut, settledEnd, settledTailOut, settledFence } = scanInlineSvg(
      tail,
      live,
      previous.fence,
    )
    const output = previous.settledOutput + tailOut
    if (!live) {
      return {
        input: markdown,
        live,
        output,
        active: true,
        settledInput: '',
        settledOutput: '',
        fence: null,
      }
    }
    const settledInput =
      settledEnd > 0 ? markdown.slice(0, baseOffset + settledEnd) : previous.settledInput
    const settledOutput =
      settledEnd > 0 ? previous.settledOutput + settledTailOut : previous.settledOutput
    const fence = settledEnd > 0 ? settledFence : previous.fence
    return { input: markdown, live, output, active: true, settledInput, settledOutput, fence }
  }

  if (!SVG_HINT.test(markdown)) {
    return {
      input: markdown,
      live,
      output: markdown,
      active: false,
      settledInput: '',
      settledOutput: '',
      fence: null,
    }
  }

  const { tailOut, settledEnd, settledTailOut, settledFence } = scanInlineSvg(markdown, live, null)
  return {
    input: markdown,
    live,
    output: tailOut,
    active: true,
    settledInput: live && settledEnd > 0 ? markdown.slice(0, settledEnd) : '',
    settledOutput: live && settledEnd > 0 ? settledTailOut : '',
    fence: live && settledEnd > 0 ? settledFence : null,
  }
}

/**
 * Writes each `<svg>` element that starts a line as an `svg` code block, which draws it as a
 * picture. Code blocks and lines indented as code stay as written. While `live`, an element that
 * has not closed yet becomes an open block, so it never shows as text first; a finished text
 * leaves one that never closes alone, so it does not swallow what follows.
 */
export function fenceInlineSvg(markdown: string, live: boolean): string {
  return fenceInlineSvgIncremental(markdown, live).output
}

function longestRun(text: string): number {
  let longest = 0
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length)
  return longest
}
