// The text of a file or a diff as it is shown: UTF-8 first, else the encoding the user chose or the
// one its bytes are recognized as. Only what is shown goes through here; git and every write work on
// the bytes themselves.

import type { TextEncoding } from '@shared/text-encoding'
import { detectLegacyEncoding } from './detect'

/** Bytes looked at for a NUL, which text never has. */
const BINARY_SNIFF = 8_000

/** What the user chose for a file, and for the other files of its project that are not UTF-8. */
export interface EncodingChoice {
  file: TextEncoding | null
  project: TextEncoding | null
  /** The file's choice was made although the text reads badly in it, so it is always followed. */
  insisted?: boolean
}

export const NO_CHOICE: EncodingChoice = { file: null, project: null }

export interface DecodedText {
  text: string
  encoding: TextEncoding
  /** The choice it was read by, or null when the encoding was recognized. */
  chosen: TextEncoding | null
  /** Whether every byte was valid in `encoding`. */
  exact: boolean
  /** The file's choice when it was left aside because the text read badly in it. */
  passedOver?: TextEncoding
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const utf8Lossy = new TextDecoder('utf-8', { ignoreBOM: true })

function strict(bytes: Uint8Array, decoder: InstanceType<typeof TextDecoder>): string | null {
  try {
    return decoder.decode(bytes)
  } catch {
    return null
  }
}

function decodeAs(
  bytes: Uint8Array,
  encoding: TextEncoding,
  chosen: TextEncoding | null,
): DecodedText {
  const exact =
    encoding === 'utf-8'
      ? strict(bytes, utf8)
      : strict(bytes, new TextDecoder(encoding, { fatal: true }))
  const lossy = (): string =>
    encoding === 'utf-8' ? utf8Lossy.decode(bytes) : new TextDecoder(encoding).decode(bytes)
  return { text: exact ?? lossy(), encoding, chosen, exact: exact !== null }
}

/** Text in UTF-16, or null when the bytes are not that. */
function decodeUtf16(
  bytes: Uint8Array,
  encoding: 'utf-16le' | 'utf-16be',
  chosen: TextEncoding | null,
): DecodedText | null {
  const text = strict(bytes, new TextDecoder(encoding, { fatal: true }))
  if (text === null || text.includes('\0') || /[\ufffe\uffff]/.test(text)) return null
  return { text, encoding, chosen, exact: true }
}

const hasNul = (bytes: Uint8Array): boolean => bytes.subarray(0, BINARY_SNIFF).includes(0)

const UTF8_MARK = Buffer.from([0xef, 0xbb, 0xbf])

const hasUtf8Mark = (bytes: Uint8Array): boolean =>
  UTF8_MARK.every((byte, index) => bytes[index] === byte)

/** The text by the byte order mark it starts with, or null when it has none or is not that. */
function decodeMarked(bytes: Uint8Array): DecodedText | null {
  // UTF-16 is full of NUL bytes, so its mark is looked at before them.
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return decodeUtf16(bytes, 'utf-16le', null)
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decodeUtf16(bytes, 'utf-16be', null)
  if (!hasUtf8Mark(bytes) || hasNul(bytes)) return null
  const text = strict(bytes, utf8)
  return text === null ? null : { text, encoding: 'utf-8', chosen: null, exact: true }
}

function decodeChosen(bytes: Uint8Array, file: TextEncoding): DecodedText | null {
  if (file === 'utf-16le' || file === 'utf-16be') {
    const text = decodeUtf16(bytes, file, file)
    if (text) return text
  }
  return hasNul(bytes) ? null : decodeAs(bytes, file, file)
}

function decodeAutomatic(
  bytes: Uint8Array,
  project: TextEncoding | null,
  like: TextEncoding | null,
): DecodedText | null {
  if (hasNul(bytes)) return null
  const text = strict(bytes, utf8)
  if (text !== null) return { text, encoding: 'utf-8', chosen: null, exact: true }
  if (project !== null) {
    const read = decodeAs(bytes, project, project)
    if (read.exact) return read
  }
  const found = detectLegacyEncoding(bytes)
  if (found !== null) return decodeAs(bytes, found, null)
  if (like !== null) {
    const read = decodeAs(bytes, like, null)
    if (read.exact) return read
  }
  return decodeAs(bytes, 'utf-8', null)
}

/** Fewer replacement and control characters than this are damage, not a wrong encoding. */
const MISREAD_MIN = 4
/** Their share of the characters that are not plain ASCII text from which the text is misread. */
const MISREAD_SHARE = 0.2

/** Whether the text has the many replacement or control characters of a wrong encoding. */
function isMisread(text: string): boolean {
  let bad = 0
  let good = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    // Tab to carriage return and the escape of a terminal's colors are in text too.
    if (code < 0x20 ? (code < 0x09 || code > 0x0d) && code !== 0x1b : code >= 0x7f && code < 0xa0) {
      bad++
    } else if (code === 0xfffd) bad++
    else if (code >= 0xa0) good++
  }
  return bad >= MISREAD_MIN && bad >= (bad + good) * MISREAD_SHARE
}

/**
 * The bytes as text, or null when they are binary. A byte order mark says more than a choice made
 * for another version of the file, and so does text the choice no longer fits, unless the user
 * insisted on it. `like` is what the file's other side is in.
 */
export function decodeText(
  bytes: Uint8Array,
  choice: EncodingChoice,
  like: TextEncoding | null = null,
): DecodedText | null {
  const { file, project, insisted } = choice
  const marked = decodeMarked(bytes)
  if (marked) return marked
  if (file === null) return decodeAutomatic(bytes, project, like)
  const read = decodeChosen(bytes, file)
  if (read && !insisted && isMisread(read.text)) {
    const automatic = decodeAutomatic(bytes, project, like)
    if (automatic && !isMisread(automatic.text)) return { ...automatic, passedOver: file }
  }
  return read
}

export interface DecodedSides {
  /** Null for a side that is binary. */
  before: DecodedText | null
  after: DecodedText | null
}

/** A legacy encoding a side was recognized in, for the other side when it has too little to tell. */
function recognized(side: DecodedText | null): TextEncoding | null {
  return side && side.encoding !== 'utf-8' && !side.encoding.startsWith('utf-16')
    ? side.encoding
    : null
}

/** Whether the bytes are UTF-8 for certain: valid, and more than ASCII, which any encoding has. */
function isUtf8(bytes: Uint8Array): boolean {
  return bytes.some((byte) => byte >= 0x80) && strict(bytes, utf8) !== null
}

/**
 * Both sides of a file's change, each in its own encoding, since the change may be the conversion
 * itself. The file's choice then belongs to the side that is not UTF-8.
 */
export function decodeSides(
  before: Uint8Array,
  after: Uint8Array,
  choice: EncodingChoice,
): DecodedSides {
  let beforeChoice = choice
  let afterChoice = choice
  if (choice.file !== null && choice.file !== 'utf-8') {
    const [was, is] = [isUtf8(before), isUtf8(after)]
    const isLegacy = (bytes: Uint8Array): boolean => strict(bytes, utf8) === null
    if (was && isLegacy(after)) beforeChoice = NO_CHOICE
    if (is && isLegacy(before)) afterChoice = NO_CHOICE
  }
  let old = decodeText(before, beforeChoice)
  let now = decodeText(after, afterChoice)
  if (old?.encoding === 'utf-8' && !old.exact && old.chosen === null) {
    old = decodeText(before, beforeChoice, recognized(now))
  } else if (now?.encoding === 'utf-8' && !now.exact && now.chosen === null) {
    now = decodeText(after, afterChoice, recognized(old))
  }
  return { before: old, after: now }
}

export interface DecodedPatch {
  patch: string
  before: TextEncoding
  after: TextEncoding
  chosen: TextEncoding | null
  passedOver?: TextEncoding
}

/** The choice a change's sides left aside, unless one of them was still read by it. */
export function passedOverIn({ before, after }: DecodedSides): { passedOver?: TextEncoding } {
  const passedOver = before?.passedOver ?? after?.passedOver
  if (!passedOver || before?.chosen === passedOver || after?.chosen === passedOver) return {}
  return { passedOver }
}

const MINUS = 0x2d
const PLUS = 0x2b
const SPACE = 0x20
const AT = 0x40

/**
 * A unified patch of one file as text, its removed lines read as the old side and the others as the
 * new one. `sample` gives the start of a side of the file, asked for only when its lines are not
 * UTF-8 and no choice says what they are.
 */
export async function decodePatch(
  bytes: Uint8Array,
  choice: EncodingChoice,
  sample: (side: 'before' | 'after') => Promise<Uint8Array | null>,
): Promise<DecodedPatch> {
  if (choice.file === null && strict(bytes, utf8) !== null) {
    return { patch: utf8.decode(bytes), before: 'utf-8', after: 'utf-8', chosen: null }
  }
  const lines: Uint8Array[] = []
  for (let start = 0; start < bytes.length;) {
    const feed = bytes.indexOf(0x0a, start)
    const end = feed === -1 ? bytes.length : feed + 1
    lines.push(bytes.subarray(start, end))
    start = end
  }
  const firstHunk = lines.findIndex((line) => line[0] === AT && line[1] === AT)
  const body = firstHunk === -1 ? [] : lines.slice(firstHunk)
  const sideOf = (marker: number): Uint8Array =>
    Buffer.concat(
      body
        .filter((line) => line[0] === marker || line[0] === SPACE)
        .map((line) => line.subarray(1)),
    )
  const evidence = async (side: 'before' | 'after'): Promise<Uint8Array> => {
    const own = sideOf(side === 'before' ? MINUS : PLUS)
    if (choice.file !== null) {
      // The mark is on the file's first line, which the patch may not have.
      const start = await sample(side)
      return start && hasUtf8Mark(start) ? Buffer.concat([UTF8_MARK, own]) : own
    }
    if (strict(own, utf8) !== null) return own
    if (detectLegacyEncoding(own) !== null) return own
    const start = await sample(side)
    if (!start) return own
    // Up to its last line feed, so the sample does not end in the middle of a character.
    return Buffer.concat([own, start.subarray(0, start.lastIndexOf(0x0a) + 1)])
  }
  const sides = decodeSides(await evidence('before'), await evidence('after'), choice)
  const { before, after } = sides
  const old = before?.encoding ?? 'utf-8'
  const now = after?.encoding ?? 'utf-8'
  const decoderOf = (encoding: TextEncoding) =>
    encoding === 'utf-8' ? utf8Lossy : new TextDecoder(encoding)
  const [oldDecoder, nowDecoder] = [decoderOf(old), decoderOf(now)]
  const patch = lines
    .map((line, i) => {
      if (firstHunk === -1 || i < firstHunk) return utf8Lossy.decode(line)
      // A hunk's heading repeats a line of the old side.
      return (line[0] === MINUS || line[0] === AT ? oldDecoder : nowDecoder).decode(line)
    })
    .join('')
  return {
    patch,
    before: old,
    after: now,
    chosen: before?.chosen ?? after?.chosen ?? null,
    ...passedOverIn(sides),
  }
}
