// How large a node's words are and how they break into lines, worked out from the characters alone,
// so the host, the app, a published page and an exported picture all lay them out the same.

import type { DiagramNode, NodeShape } from './format'

export const FONT_SIZE = 13
export const LINE_HEIGHT = 18
export const LABEL_SIZE = 12
/** The strip of a lane that holds its name. */
export const LANE_TITLE = 36

/** Scripts and signs drawn a whole em wide. */
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u

function charWidth(char: string): number {
  if (char <= '~') {
    if (/[ijl.,:;'!|]/.test(char)) return 0.29
    if (/[ frt()[\]{}/\\I"`-]/.test(char)) return 0.38
    if (/[mwMW@%]/.test(char)) return 0.9
    if (/[A-Z&#+=<>~]/.test(char)) return 0.69
    return 0.58
  }
  if (/\p{M}|\u200d|\ufe0f/u.test(char)) return 0
  return WIDE.test(char) ? 1.02 : 0.62
}

export function textWidth(text: string, size: number = FONT_SIZE): number {
  let width = 0
  for (const char of text) width += charWidth(char)
  return width * size
}

/** Marks that close what stands before them, and those that open what comes after. */
const CLOSING =
  /[!?,.:;)\]}%\u2019\u201d\u2026\u3001\u3002\u3009\u300b\u300d\u300f\u3011\u3015\uff01\uff05\uff09\uff0c\uff0e\uff1a\uff1b\uff1f\uff3d\uff5d\uff5e\u30fc]/
const OPENING = /[\u2018\u201c\u3008\u300a\u300c\u300e\u3010\u3014\uff08\uff3b\uff5b]/

/**
 * What may stand on a line by itself: a word, a space, or one wide character, each with the marks
 * that open and close it, which never end or start a line.
 */
function pieces(text: string): string[] {
  const out: string[] = []
  let word = ''
  const chars = [...text]
  const end = (): void => {
    if (word) out.push(word)
    word = ''
  }
  chars.forEach((char, i) => {
    const last = out.at(-1)
    if (char === ' ') {
      end()
      out.push(char)
    } else if (/\p{M}|\u200d|\ufe0f/u.test(char)) {
      if (word === '' && last !== undefined && last !== ' ') out[out.length - 1] += char
      else word += char
    } else if (CLOSING.test(char) && !(char <= '~' && /[A-Za-z0-9]/.test(chars[i + 1] ?? ''))) {
      if (word === '' && last !== undefined && last !== ' ') out[out.length - 1] += char
      else word += char
      if (char > '~') end()
    } else if (OPENING.test(char)) {
      end()
      word = char
    } else if (WIDE.test(char)) {
      if (!OPENING.test(word)) end()
      word += char
      end()
    } else word += char
  })
  end()
  return out
}

/** `text` in lines of at most `width`; a word longer than a line is broken where it must be. */
export function wrapText(text: string, width: number, size: number = FONT_SIZE): string[] {
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    let used = 0
    const flush = (): void => {
      lines.push(line.trimEnd())
      line = ''
      used = 0
    }
    for (const piece of pieces(paragraph)) {
      const w = textWidth(piece, size)
      if (used + w <= width) {
        if (line !== '' || piece !== ' ') {
          line += piece
          used += w
        }
        continue
      }
      if (piece === ' ') continue
      if (line !== '') flush()
      if (w <= width) {
        line = piece
        used = w
        continue
      }
      for (const char of piece) {
        const c = textWidth(char, size)
        if (line !== '' && used + c > width && !CLOSING.test(char)) flush()
        line += char
        used += c
      }
    }
    flush()
  }
  return lines
}

/** How wide the longest word of a text is, which a line holds whole where it can. */
function longestWord(text: string): number {
  return Math.max(
    0,
    ...text
      .split('\n')
      .flatMap(pieces)
      .map((piece) => textWidth(piece)),
  )
}

/** As `wrapText`, with the lines of each paragraph about as long, for words in a shape's middle. */
function wrapEven(text: string, width: number): string[] {
  return text.split('\n').flatMap((paragraph) => {
    const lines = wrapText(paragraph, width)
    if (lines.length === 1) return lines
    // The narrowest they go without a line more, and without a word that breaks.
    let low = Math.max(textWidth(paragraph) / lines.length / 2, longestWord(paragraph))
    let high = width
    if (low >= high) return lines
    if (wrapText(paragraph, low).length <= lines.length) return wrapText(paragraph, low)
    while (high - low > 0.5) {
      const middle = (low + high) / 2
      if (wrapText(paragraph, middle).length > lines.length) low = middle
      else high = middle
    }
    return wrapText(paragraph, high)
  })
}

/** `text` on one line of at most `width`, its end cut when it is longer. */
export function clipText(text: string, width: number, size: number = FONT_SIZE): string {
  const flat = text.replace(/\s*\n\s*/g, ' ')
  if (textWidth(flat, size) <= width) return flat
  let out = ''
  let used = textWidth('...', size)
  for (const char of flat) {
    used += charWidth(char) * size
    if (used > width) break
    out += char
  }
  return `${out.trimEnd()}\u2026`
}

interface Room {
  /** Its smallest size. */
  w: number
  h: number
  /** The widest it grows on its own before its words take more lines. */
  max: number
}

const ROOM: Readonly<Record<NodeShape, Room>> = {
  step: { w: 148, h: 52, max: 220 },
  decision: { w: 148, h: 84, max: 260 },
  'start-end': { w: 124, h: 44, max: 220 },
  data: { w: 132, h: 68, max: 220 },
  text: { w: 48, h: 26, max: 260 },
  note: { w: 168, h: 60, max: 240 },
  lane: { w: 480, h: 140, max: 480 },
}

/** One part of a lane's name: its words, how far down it they stand, and how they are turned. */
export interface TitlePart {
  text: string
  /** Its middle, from the top of the name. */
  at: number
  turn: 0 | 90
}

/** How far the characters of a name that runs down stand apart. */
const STACKED = 16
/** Signs that lie along the way the words run, so they turn with it. */
const ALONG = /^[\u2014\u2026\u3008-\u3011\u3014\u3015\u30fc\uff08\uff09\uff5e]$/

/**
 * A lane's name running down in at most `room`, one wide character to a line, or null when it has
 * none and is turned whole. Its words in Latin letters turn, unless they are short enough to
 * stand across.
 */
export function stackedTitle(
  text: string,
  room: number,
): { parts: TitlePart[]; length: number } | null {
  if (![...text].some((char) => WIDE.test(char))) return null
  const runs: string[] = []
  let narrow = false
  for (const char of text.replace(/\s+/g, ' ').trim()) {
    const wide = WIDE.test(char)
    if (/\p{M}|\u200d|\ufe0f/u.test(char) && runs.length > 0) runs[runs.length - 1] += char
    else if (!wide && narrow) runs[runs.length - 1] += char
    else {
      runs.push(char)
      narrow = !wide
    }
  }
  const parts: TitlePart[] = []
  let length = 0
  for (const run of runs) {
    const words = run.trim()
    if (words === '') {
      length += STACKED / 4
      continue
    }
    const wide = WIDE.test(words)
    const turn = ALONG.test(words) || (!wide && textWidth(words) > 24) ? 90 : 0
    const long = turn && !wide ? textWidth(words) + 6 : STACKED
    if (length + long > room && parts.length > 0) {
      // What does not fit is cut, as other words are.
      const last = parts.at(-1)!
      if (length + STACKED / 2 > room) length = last.at - STACKED / 2
      else parts.push(last)
      parts[parts.length - 1] = { text: '\u2026', at: length + STACKED / 2, turn: 90 }
      return { parts, length: length + STACKED }
    }
    parts.push({ text: words, at: length + long / 2, turn })
    length += long
  }
  return { parts, length }
}

/** The part of a node's box its words may take. */
export function textRoom(shape: NodeShape, w: number, h: number): { w: number; h: number } {
  switch (shape) {
    case 'decision':
      return { w: w * 0.6, h: h * 0.52 }
    case 'data':
      return { w: w - 24, h: h - 28 }
    case 'start-end':
      return { w: w - 32, h: h - 8 }
    case 'text':
      return { w, h }
    default:
      return { w: w - 24, h: h - 14 }
  }
}

/** The words of a node in the lines its box has room for, the last one cut when there are more. */
export function nodeLines(node: { shape: NodeShape; text: string; w: number; h: number }): {
  lines: string[]
  cut: boolean
} {
  const room = textRoom(node.shape, node.w, node.h)
  const width = Math.max(room.w, FONT_SIZE)
  const lines = wrapText(node.text, width)
  const most = Math.max(1, Math.floor((room.h + 2) / LINE_HEIGHT))
  if (lines.length <= most) {
    const start = node.shape === 'note' || node.shape === 'text'
    return { lines: start ? lines : wrapEven(node.text, width), cut: false }
  }
  const kept = lines.slice(0, most)
  kept[most - 1] = clipText(`${kept[most - 1]!} ${lines[most]!}\u2026`, width)
  return { lines: kept, cut: true }
}

/** The size a node takes for its words, keeping the width or height it was given. */
export function nodeSize(node: DiagramNode): { w: number; h: number } {
  const room = ROOM[node.shape]
  if (node.shape === 'lane') return { w: node.w ?? room.w, h: node.h ?? room.h }
  const heightAt = (w: number): number => {
    const inner = textRoom(node.shape, w, 1000)
    const lines = wrapText(node.text, Math.max(inner.w, FONT_SIZE)).length
    const words = lines * LINE_HEIGHT
    const h =
      node.shape === 'decision' ? words / 0.52 : words + (1000 - textRoom(node.shape, w, 1000).h)
    return Math.max(room.h, Math.ceil(h / 2) * 2)
  }
  let w = node.w ?? room.w
  if (node.w === undefined) {
    // A word breaks only when it is longer than the widest the shape grows to.
    const word = longestWord(node.text)
    let least = room.w
    while (least < room.max && textRoom(node.shape, least, 1000).w < word) least += 2
    w = least
    if (node.shape === 'text') {
      const longest = Math.max(...node.text.split('\n').map((line) => textWidth(line)))
      w = Math.min(room.max, Math.max(room.w, Math.ceil(longest / 2) * 2 + 4))
    } else {
      // A little wider rather than a line more, as far as the shape goes.
      while (w < room.max && heightAt(w) > room.h) w = Math.min(room.max, w + 12)
      while (w - 12 >= least && heightAt(w - 12) === heightAt(w)) w -= 12
    }
  }
  return { w, h: node.h ?? heightAt(w) }
}
