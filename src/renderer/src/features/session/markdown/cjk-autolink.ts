/**
 * Adapted from `micromark-extension-gfm-autolink-literal`:
 * https://github.com/micromark/micromark-extension-gfm-autolink-literal
 *
 * (The MIT License)
 * Copyright (c) 2020 Titus Wormer <tituswormer@gmail.com>
 *
 * Permission is hereby granted, free of charge, to any person obtaining
 * a copy of this software and associated documentation files (the
 * 'Software'), to deal in the Software without restriction, including
 * without limitation the rights to use, copy, modify, merge, publish,
 * distribute, sublicense, and/or sell copies of the Software, and to
 * permit persons to whom the Software is furnished to do so, subject to
 * the following conditions:
 *
 * The above copyright notice and this permission notice shall be
 * included in all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
 * EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
 * MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
 * IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
 * CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
 * TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
 * SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

type Code = number | null
type State = (code: Code) => State | undefined

interface Token {
  type: string
  _balanced?: boolean
  _gfmAutolinkLiteralWalkedInto?: boolean
}

type Event = [string, Token, unknown]

interface Construct {
  name?: string
  partial?: boolean
  tokenize: (this: TokenizeContext, effects: Effects, ok: State, nok: State) => State
  previous?: (this: TokenizeContext, code: Code) => boolean
}

interface Effects {
  enter: (type: string) => Token
  exit: (type: string) => Token
  consume: (code: Code) => void
  attempt: (construct: Construct, ok: State, nok?: State) => State
  check: (construct: Construct, ok: State, nok?: State) => State
}

interface TokenizeContext {
  previous: Code
  events: Event[]
}

interface MicromarkExtension {
  text?: Record<number, Construct | Construct[]>
}

const ASCII_ALPHA = /[A-Za-z]/
const UNICODE_PUNCTUATION = /\p{P}|\p{S}/u
const UNICODE_WHITESPACE = /\s/
const CJK_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

function matchesCode(regex: RegExp, code: Code): boolean {
  return code !== null && code > -1 && regex.test(String.fromCodePoint(code))
}

function asciiAlpha(code: Code): code is number {
  return matchesCode(ASCII_ALPHA, code)
}

function asciiControl(code: Code): boolean {
  return code !== null && (code < 32 || code === 127)
}

function markdownLineEndingOrSpace(code: Code): boolean {
  return code !== null && (code < 0 || code === 32)
}

function unicodePunctuation(code: Code): boolean {
  return matchesCode(UNICODE_PUNCTUATION, code)
}

function unicodeWhitespace(code: Code): boolean {
  return matchesCode(UNICODE_WHITESPACE, code)
}

// Non-ASCII punctuation or symbols (e.g. CJK full-width marks and emoji) never belong after
// trailing punctuation in a GFM autolink literal.
function nonAsciiPunctuationOrSymbol(code: Code): boolean {
  return code !== null && code >= 0x80 && unicodePunctuation(code)
}

function isCjkLetter(code: Code): boolean {
  return code !== null && code >= 0x80 && matchesCode(CJK_LETTER, code)
}

// micromark feeds UTF-16 code units, so astral characters (emoji, CJK Ext-B+) arrive as a high
// surrogate (`0xD800..0xDBFF`) first.
function isHighSurrogate(code: Code): boolean {
  return code !== null && code >= 0xd800 && code <= 0xdbff
}

function isTrailPunctuation(code: Code): boolean {
  return (
    code === 33 ||
    code === 34 ||
    code === 39 ||
    code === 41 ||
    code === 42 ||
    code === 44 ||
    code === 46 ||
    code === 58 ||
    code === 59 ||
    code === 63 ||
    code === 95 ||
    code === 126
  )
}

function isMarkdownWrapperTrail(code: Code): boolean {
  return code === 41 || code === 42 || code === 126
}

function previousWww(this: TokenizeContext, code: Code): boolean {
  return (
    code === null ||
    code === 40 ||
    code === 42 ||
    code === 95 ||
    code === 91 ||
    code === 93 ||
    code === 126 ||
    markdownLineEndingOrSpace(code)
  )
}

function previousProtocol(code: Code): boolean {
  return !asciiAlpha(code)
}

function previousUnbalanced(events: Event[]): boolean {
  let index = events.length
  let result = false
  while (index--) {
    const token = events[index]![1]
    if ((token.type === 'labelLink' || token.type === 'labelImage') && !token._balanced) {
      result = true
      break
    }
    if (token._gfmAutolinkLiteralWalkedInto) {
      result = false
      break
    }
  }
  if (events.length > 0 && !result) {
    events[events.length - 1]![1]._gfmAutolinkLiteralWalkedInto = true
  }
  return result
}

const wwwPrefix: Construct = {
  tokenize: tokenizeWwwPrefix,
  partial: true,
}

const domain: Construct = {
  tokenize: tokenizeDomain,
  partial: true,
}

const path: Construct = {
  tokenize: tokenizePath,
  partial: true,
}

const trail: Construct = {
  tokenize: tokenizeTrail,
  partial: true,
}

function tokenizeWwwPrefix(effects: Effects, ok: State, nok: State): State {
  let size = 0

  function wwwPrefixInside(code: Code): State | undefined {
    if ((code === 87 || code === 119) && size < 3) {
      size++
      effects.consume(code)
      return wwwPrefixInside
    }
    if (code === 46 && size === 3) {
      effects.consume(code)
      return wwwPrefixAfter
    }
    return nok(code)
  }

  function wwwPrefixAfter(code: Code): State | undefined {
    return code === null ? nok(code) : ok(code)
  }

  return wwwPrefixInside
}

function tokenizeDomain(effects: Effects, ok: State, nok: State): State {
  let underscoreInLastSegment: boolean | undefined
  let underscoreInLastLastSegment: boolean | undefined
  let seen: boolean | undefined

  function domainInside(code: Code): State | undefined {
    if (code === 46 || code === 95) {
      return effects.check(trail, domainAfter, domainAtPunctuation)(code)
    }
    if (
      code === null ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code) ||
      (code !== 45 && unicodePunctuation(code))
    ) {
      return domainAfter(code)
    }
    seen = true
    effects.consume(code)
    return domainInside
  }

  function domainAtPunctuation(code: Code): State | undefined {
    if (code === 95) {
      underscoreInLastSegment = true
    } else {
      underscoreInLastLastSegment = underscoreInLastSegment
      underscoreInLastSegment = undefined
    }
    effects.consume(code)
    return domainInside
  }

  function domainAfter(code: Code): State | undefined {
    if (underscoreInLastLastSegment || underscoreInLastSegment || !seen) {
      return nok(code)
    }
    return ok(code)
  }

  return domainInside
}

function tokenizePath(effects: Effects, ok: State): State {
  let sizeOpen = 0
  let sizeClose = 0

  function pathInside(code: Code): State | undefined {
    if (code === 40) {
      sizeOpen++
      effects.consume(code)
      return pathInside
    }
    if (code === 41 && sizeClose < sizeOpen) {
      return pathAtPunctuation(code)
    }
    if (code === 38 || code === 60 || code === 93 || isTrailPunctuation(code)) {
      return effects.check(trail, ok, pathAtPunctuation)(code)
    }
    if (code === null || markdownLineEndingOrSpace(code) || unicodeWhitespace(code)) {
      return ok(code)
    }
    effects.consume(code)
    return pathInside
  }

  function pathAtPunctuation(code: Code): State | undefined {
    if (code === 41) {
      sizeClose++
    }
    effects.consume(code)
    return pathInside
  }

  return pathInside
}

function tokenizeTrail(effects: Effects, ok: State, nok: State): State {
  // Treat CJK letters as a trail boundary only when the trail ends with `)`, `*`, or `~` so
  // emphasized/parenthesized links like `**https://a.com**打开` close cleanly without truncating
  // valid CJK path separators such as `Portal:首页` or `foo_中文`.
  let lastWasWrapper = false

  function trailState(code: Code): State | undefined {
    if (isTrailPunctuation(code)) {
      lastWasWrapper = isMarkdownWrapperTrail(code)
      effects.consume(code)
      return trailState
    }
    if (code === 38) {
      lastWasWrapper = false
      effects.consume(code)
      return trailCharacterReferenceStart
    }
    if (code === 93) {
      lastWasWrapper = false
      effects.consume(code)
      return trailBracketAfter
    }
    if (
      code === 60 ||
      code === null ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code) ||
      nonAsciiPunctuationOrSymbol(code) ||
      (lastWasWrapper && (isCjkLetter(code) || isHighSurrogate(code)))
    ) {
      return ok(code)
    }
    return nok(code)
  }

  function trailBracketAfter(code: Code): State | undefined {
    if (
      code === null ||
      code === 40 ||
      code === 91 ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code) ||
      nonAsciiPunctuationOrSymbol(code)
    ) {
      return ok(code)
    }
    return trailState(code)
  }

  function trailCharacterReferenceStart(code: Code): State | undefined {
    return asciiAlpha(code) ? trailCharacterReferenceInside(code) : nok(code)
  }

  function trailCharacterReferenceInside(code: Code): State | undefined {
    if (code === 59) {
      effects.consume(code)
      return trailState
    }
    if (asciiAlpha(code)) {
      effects.consume(code)
      return trailCharacterReferenceInside
    }
    return nok(code)
  }

  return trailState
}

function tokenizeWwwAutolink(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const wwwStart = (code: Code): State | undefined => {
    if (
      (code !== 87 && code !== 119) ||
      !previousWww.call(this, this.previous) ||
      previousUnbalanced(this.events)
    ) {
      return nok(code)
    }
    effects.enter('literalAutolink')
    effects.enter('literalAutolinkWww')
    return effects.check(
      wwwPrefix,
      effects.attempt(domain, effects.attempt(path, wwwAfter), nok),
      nok,
    )(code)
  }

  function wwwAfter(code: Code): State | undefined {
    effects.exit('literalAutolinkWww')
    effects.exit('literalAutolink')
    return ok(code)
  }

  return wwwStart
}

function tokenizeProtocolAutolink(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  let buffer = ''
  let seen = false

  const protocolStart = (code: Code): State | undefined => {
    if (
      (code === 72 || code === 104) &&
      previousProtocol(this.previous) &&
      !previousUnbalanced(this.events)
    ) {
      effects.enter('literalAutolink')
      effects.enter('literalAutolinkHttp')
      buffer += String.fromCodePoint(code)
      effects.consume(code)
      return protocolPrefixInside
    }
    return nok(code)
  }

  function protocolPrefixInside(code: Code): State | undefined {
    if (asciiAlpha(code) && buffer.length < 5) {
      buffer += String.fromCodePoint(code)
      effects.consume(code)
      return protocolPrefixInside
    }
    if (code === 58) {
      const protocol = buffer.toLowerCase()
      if (protocol === 'http' || protocol === 'https') {
        effects.consume(code)
        return protocolSlashesInside
      }
    }
    return nok(code)
  }

  function protocolSlashesInside(code: Code): State | undefined {
    if (code === 47) {
      effects.consume(code)
      if (seen) return afterProtocol
      seen = true
      return protocolSlashesInside
    }
    return nok(code)
  }

  function afterProtocol(code: Code): State | undefined {
    return code === null ||
      asciiControl(code) ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code) ||
      unicodePunctuation(code)
      ? nok(code)
      : effects.attempt(domain, effects.attempt(path, protocolAfter), nok)(code)
  }

  function protocolAfter(code: Code): State | undefined {
    effects.exit('literalAutolinkHttp')
    effects.exit('literalAutolink')
    return ok(code)
  }

  return protocolStart
}

const cjkProtocolAutolink: Construct = {
  name: 'protocolAutolink',
  tokenize: tokenizeProtocolAutolink,
  previous: previousProtocol,
}

const cjkWwwAutolink: Construct = {
  name: 'wwwAutolink',
  tokenize: tokenizeWwwAutolink,
  previous: previousWww,
}

const CONSTRUCT_REPLACEMENTS: Record<string, Construct> = {
  protocolAutolink: cjkProtocolAutolink,
  wwwAutolink: cjkWwwAutolink,
}

function replaceAutolinkConstruct(entry: Construct | Construct[]): Construct | Construct[] | null {
  if (Array.isArray(entry)) {
    let changed = false
    const next = entry.map((item) => {
      const replacement = item.name ? CONSTRUCT_REPLACEMENTS[item.name] : undefined
      if (!replacement) return item
      changed = true
      return replacement
    })
    return changed ? next : null
  }
  return (entry.name ? CONSTRUCT_REPLACEMENTS[entry.name] : undefined) ?? null
}

function patchAutolinkText(
  text: Record<number, Construct | Construct[]>,
): Record<number, Construct | Construct[]> | null {
  let patched: Record<number, Construct | Construct[]> | null = null
  for (const key of Object.keys(text)) {
    const code = Number(key)
    const entry = text[code]
    if (!entry) continue
    const replacement = replaceAutolinkConstruct(entry)
    if (!replacement) continue
    patched ??= { ...text }
    patched[code] = replacement
  }
  return patched
}

/**
 * Remark plugin that upgrades `remark-gfm`'s autolink literal tokenizer so trailing punctuation
 * (such as `**`, `*`, `~~`, and `)`) is stripped before CJK punctuation/symbols and before CJK
 * text following emphasis/strikethrough/parenthesis delimiters.
 */
export function remarkCjkAutolinkBoundary(this: {
  data: () => { micromarkExtensions?: MicromarkExtension[] }
}): void {
  const extensions = this.data().micromarkExtensions
  if (!extensions) return
  for (let i = 0; i < extensions.length; i++) {
    const ext = extensions[i]
    if (!ext?.text) continue
    const patchedText = patchAutolinkText(ext.text)
    if (patchedText) {
      extensions[i] = { ...ext, text: patchedText }
    }
  }
}
