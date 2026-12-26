// Masks secrets in text bound for a log file: values Kettu knows, common secret shapes, and the
// home folder, so a log can be shared without leaking keys or the user's name.

export const REDACTED = '<redacted>'

// The shortest value masked by value; anything shorter would mask ordinary words.
const MIN_SECRET_LENGTH = 8

const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g
const AUTH_HEADER_KEY = /\b(?:proxy[_ -]?)?authorization\b(\\"|["'])?\s*[:=]\s*/gi
// Cookie and Set-Cookie headers or fields, matched separately so unquoted multi-value header lines
// and JSON string arrays are masked in full.
const COOKIE_HEADER_KEY = /(?:set[_ -]?cookie|cookies?)\b(\\"|["'])?\s*([:=])\s*/gi
const API_KEY = /\bsk-[A-Za-z0-9_-]{16,}/g
const GITHUB_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g
const AWS_KEY = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g
const JWT = /\beyJ[A-Za-z0-9_-]{8,2048}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@"']+:)[^\s@/"']+@/gi
// Secret-like keywords inside key names, scanned linearly with suffix and `:`/`=` checks so long
// hyphenated or repeated tokens cannot trigger quadratic backtracking.
const NAMED_SECRET_WORD =
  /(?:api[_ -]?key|secret|token|passw(?:or)?d|pwd|pass[_ -]?(?:phrase|code)|credential|(?:private|access|session|signing|(?:en|de)cryption|master|ssh)[_ -]?key|cookie|bearer|auth[_ -]?(?:key|header))/gi
// Longest first word before a space in NAMED_SECRET_WORD (`encryption` / `decryption`), so
// advancing past a non-key identifier run never skips a spaced keyword at its tail.
const MAX_SPACED_KEYWORD_PREFIX = 10
// Non-secret path, file, or fingerprint suffixes on a key name (e.g. sshKeyPath, ssh_key_file,
// signingKeyFingerprint), left intact so paths are handled by the home-folder redactor instead.
const NON_SECRET_KEY_SUFFIX =
  /^(?:[_.-]?(?:(?:file[_.-]?)?paths?|files?|file[_.-]?names?|dirs?|directory|folders?|locations?|fingerprints?))$/i
const MAX_NON_SECRET_SUFFIX_LEN = 20
// Whole-name or prefix-qualified `auth` / `session` keys and bare `pass`; excludes lookalikes such
// as `author`, `authMode`, `sessionCount`, `passCount`, `bypass`, Kettu's own `sessionId` /
// `session_id` / `parent-session` ids, and prose error messages like "... codex session: ENOENT"
// or "... cached auth: EACCES". Matches quoted fields (JSON and escaped JSON), `key=value`
// assignments, and line-start HTTP headers.
const AUTH_KEY_PREFIX = '(?:x(?:-[A-Za-z0-9_]+)*|proxy|basic|http|api|client|user|custom)'
const SESSION_KEY_PREFIX = '(?:x(?:-[A-Za-z0-9_]+)*|user|auth|web|app|http)'

function boundedKeyPattern(prefix: string | null, word: string): RegExp {
  const quotedPrefix = prefix ? `(?:${prefix}[_ -])?` : ''
  const plainPrefix = prefix ? `(?:${prefix}[_-])?` : ''
  const quoted = `(\\\\"|["'])${quotedPrefix}${word}\\1\\s*[:=]\\s*`
  const assigned = `(?<![A-Za-z0-9_./-])${plainPrefix}${word}\\b(?![_.-])[ \\t]*=[ \\t]*`
  const headerLine = `^[ \\t]*${plainPrefix}${word}\\b(?![_.-])[ \\t]*:[ \\t]*`
  return new RegExp(`(?:${quoted}|${assigned}|${headerLine})`, 'gim')
}

const BOUNDED_AUTH_KEY = boundedKeyPattern(AUTH_KEY_PREFIX, 'auth')
const BOUNDED_SESSION_KEY = boundedKeyPattern(SESSION_KEY_PREFIX, 'session')
const BOUNDED_PASS_KEY = boundedKeyPattern(null, 'pass')
// Values that a secret-like name may carry without being a secret: counts such as inputTokens.
const PLAIN_VALUE = /^(?:\d+(?:\.\d+)?|true|false|null|undefined|none|\*+|<redacted>)$/i
const PLAIN_VALUE_NON_NUMERIC = /^(?:true|false|null|undefined|none|\*+|<redacted>)$/i
const NUMERIC_VALUE = /^-?\d+(?:\.\d+)?$/
const BEARER_PREFIX = /^(Bearer|Basic)(\s+)([\s\S]+)$/i
const CLOSING_DELIM = /\s*(?:[,}\]]|$)/y
const UNQUOTED_SECRET_VALUE = /[^\s"'&,;{}[\]]+/y
const UNQUOTED_AUTH_VALUE = /[^\s"',;{}[\]]+/y
// Unquoted HTTP Cookie / Set-Cookie header values span spaces, semicolons, and commas until EOL or
// an enclosing quote/brace delimiter.
const UNQUOTED_COOKIE_HEADER_VALUE = /(?:\\(?![\\"'])|[^\r\n"'\\{}[\]])+/y
const JSON_PRIMITIVE =
  /(?:true|false|null|undefined|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=$|[\s,\]]|\\[nrt])/y
const MAX_ARRAY_DEPTH = 16

interface ScannedValue {
  open: string
  inner: string
  close: string
  end: number
}

/**
 * Reads a single quoted (`\"...\"`, `"..."`, `'...'`) or unquoted value starting at `start`.
 * Quoted values span spaces and punctuation up to their closing quote (or line end if truncated)
 * without crossing into an enclosing JSON string; objects and arrays are left to their own keys.
 */
function isClosingDelim(text: string, index: number): boolean {
  CLOSING_DELIM.lastIndex = index
  return CLOSING_DELIM.test(text)
}

function scanValue(
  text: string,
  start: number,
  keyQuoted: boolean,
  unquotedPattern: RegExp,
): ScannedValue | null {
  if (start >= text.length) return null

  if (text.startsWith('\\"', start)) {
    if (!keyQuoted && isClosingDelim(text, start + 2)) return null
    let i = start + 2
    while (i < text.length) {
      const ch = text[i]!
      if (ch === '\r' || ch === '\n' || ch === '"') break
      if (ch === '\\') {
        const next = text[i + 1]
        if (next === '"') {
          return { open: '\\"', inner: text.slice(start + 2, i), close: '\\"', end: i + 2 }
        }
        if (next === '\\') {
          const third = text[i + 2]
          if (third === '"') break
          if (third === '\\' && (text[i + 3] === '"' || text[i + 3] === '\\')) {
            i += 4
            continue
          }
          if (third !== undefined && third !== '\\' && third !== '\r' && third !== '\n') {
            i += 3
            continue
          }
          i += 2
          continue
        }
        if (next !== undefined && next !== '\r' && next !== '\n') {
          i += 2
          continue
        }
        break
      }
      i++
    }
    return { open: '\\"', inner: text.slice(start + 2, i), close: '', end: i }
  }

  const first = text[start]!
  if (first === '"') {
    if (!keyQuoted && isClosingDelim(text, start + 1)) return null
    let i = start + 1
    while (i < text.length) {
      const ch = text[i]!
      if (ch === '\r' || ch === '\n') break
      if (ch === '\\') {
        if (i + 1 < text.length && text[i + 1] !== '\r' && text[i + 1] !== '\n') {
          i += 2
          continue
        }
        break
      }
      if (ch === '"') {
        return { open: '"', inner: text.slice(start + 1, i), close: '"', end: i + 1 }
      }
      i++
    }
    return { open: '"', inner: text.slice(start + 1, i), close: '', end: i }
  }

  if (first === "'") {
    if (!keyQuoted && isClosingDelim(text, start + 1)) return null
    let i = start + 1
    let firstDoubleQuote = -1
    while (i < text.length) {
      const ch = text[i]!
      if (ch === '\r' || ch === '\n') break
      if (ch === '\\') {
        if (i + 1 < text.length && text[i + 1] !== '\r' && text[i + 1] !== '\n') {
          i += 2
          continue
        }
        break
      }
      if (ch === "'") {
        return { open: "'", inner: text.slice(start + 1, i), close: "'", end: i + 1 }
      }
      if (ch === '"' && firstDoubleQuote === -1) firstDoubleQuote = i
      i++
    }
    const end = firstDoubleQuote !== -1 ? firstDoubleQuote : i
    return { open: "'", inner: text.slice(start + 1, end), close: '', end }
  }

  unquotedPattern.lastIndex = start
  const match = unquotedPattern.exec(text)
  if (!match) return null
  return { open: '', inner: match[0], close: '', end: start + match[0].length }
}

interface ArrayRedaction {
  replacement: string
  end: number
  changed: boolean
  closed: boolean
}

function formatRedactedValue(
  scanned: ScannedValue,
  preserveBearerScheme: boolean,
  maskNumbers = false,
): string | null {
  if (scanned.inner === '') return null
  const plain = maskNumbers ? PLAIN_VALUE_NON_NUMERIC : PLAIN_VALUE
  if (preserveBearerScheme) {
    if (scanned.open === '') {
      return !/^(?:Bearer|Basic)\b/i.test(scanned.inner) && !plain.test(scanned.inner)
        ? REDACTED
        : null
    }
    const bearer = BEARER_PREFIX.exec(scanned.inner)
    if (bearer) return `${bearer[1]}${bearer[2]}${REDACTED}`
    return plain.test(scanned.inner) ? null : REDACTED
  }
  return plain.test(scanned.inner) ? null : REDACTED
}

function redactArray(
  text: string,
  start: number,
  escaped: boolean,
  preserveBearerScheme: boolean,
  depth: number,
  maskNumbers = false,
): ArrayRedaction | null {
  if (text[start] !== '[' || depth >= MAX_ARRAY_DEPTH) return null
  let i = start + 1
  const parts: string[] = ['[']
  let changed = false

  const skipWs = (): void => {
    const wsStart = i
    while (i < text.length) {
      const ch = text[i]!
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i++
        continue
      }
      if (escaped && ch === '\\') {
        const next = text[i + 1]
        if (next === 'n' || next === 'r' || next === 't') {
          i += 2
          continue
        }
      }
      break
    }
    if (i > wsStart) parts.push(text.slice(wsStart, i))
  }

  skipWs()
  if (text[i] === ']') {
    return { replacement: '', end: i + 1, changed: false, closed: true }
  }

  while (i < text.length) {
    if (text[i] === '[') {
      const nested = redactArray(text, i, escaped, preserveBearerScheme, depth + 1, maskNumbers)
      if (!nested) {
        return { replacement: changed ? parts.join('') : '', end: i, changed, closed: false }
      }
      if (nested.changed) {
        parts.push(nested.replacement)
        changed = true
      } else {
        parts.push(text.slice(i, nested.end))
      }
      i = nested.end
      if (!nested.closed) {
        return { replacement: changed ? parts.join('') : '', end: i, changed, closed: false }
      }
    } else if (text.startsWith('\\"', i) || text[i] === '"' || text[i] === "'") {
      const scanned = scanValue(text, i, true, UNQUOTED_SECRET_VALUE)
      if (!scanned) {
        return { replacement: changed ? parts.join('') : '', end: i, changed, closed: false }
      }
      const masked = formatRedactedValue(scanned, preserveBearerScheme, maskNumbers)
      if (masked !== null && masked !== scanned.inner) {
        parts.push(scanned.open + masked + scanned.close)
        changed = true
      } else {
        parts.push(text.slice(i, scanned.end))
      }
      i = scanned.end
      if (scanned.close === '') {
        return { replacement: changed ? parts.join('') : '', end: i, changed, closed: false }
      }
    } else {
      JSON_PRIMITIVE.lastIndex = i
      const primitive = JSON_PRIMITIVE.exec(text)
      if (!primitive) {
        return { replacement: changed ? parts.join('') : '', end: i, changed, closed: false }
      }
      if (maskNumbers && NUMERIC_VALUE.test(primitive[0])) {
        const quote = escaped ? '\\"' : '"'
        parts.push(quote + REDACTED + quote)
        changed = true
      } else {
        parts.push(primitive[0])
      }
      i += primitive[0].length
    }

    skipWs()
    if (text[i] === ',') {
      parts.push(',')
      i++
      skipWs()
      if (text[i] === ']') {
        parts.push(']')
        return { replacement: changed ? parts.join('') : '', end: i + 1, changed, closed: true }
      }
      continue
    }
    if (text[i] === ']') {
      parts.push(']')
      return { replacement: changed ? parts.join('') : '', end: i + 1, changed, closed: true }
    }
    return { replacement: changed ? parts.join('') : '', end: i, changed, closed: false }
  }
  return { replacement: changed ? parts.join('') : '', end: i, changed, closed: false }
}

function applyKeyRedaction(
  text: string,
  keyEnd: number,
  closingQuote: string | undefined,
  unquotedPattern: RegExp,
  preserveBearerScheme: boolean,
  maskNumbers = false,
): { replacement: string | null; end: number } | null {
  if (text[keyEnd] === '[') {
    const arrayResult = redactArray(
      text,
      keyEnd,
      closingQuote === '\\"',
      preserveBearerScheme,
      0,
      maskNumbers,
    )
    if (!arrayResult) return { replacement: null, end: keyEnd + 1 }
    return {
      replacement: arrayResult.changed ? arrayResult.replacement : null,
      end: arrayResult.end,
    }
  }
  const scanned = scanValue(text, keyEnd, closingQuote !== undefined, unquotedPattern)
  if (!scanned) return null
  const masked = formatRedactedValue(scanned, preserveBearerScheme, maskNumbers)
  if (masked === null || masked === scanned.inner) {
    return { replacement: null, end: scanned.end }
  }
  // Keep JSON parseable when masking an unquoted numeric value (e.g. {"passcode":482910}).
  if (maskNumbers && scanned.open === '' && closingQuote !== undefined) {
    return { replacement: closingQuote + masked + closingQuote, end: scanned.end }
  }
  return { replacement: scanned.open + masked + scanned.close, end: scanned.end }
}

function redactCookieValues(text: string): string {
  COOKIE_HEADER_KEY.lastIndex = 0
  const chunks: string[] = []
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = COOKIE_HEADER_KEY.exec(text)) !== null) {
    const keyEnd = match.index + match[0].length
    if (text[keyEnd] === '[') {
      const arrayRedacted = redactArray(text, keyEnd, match[1] === '\\"', false, 0)
      if (arrayRedacted) {
        if (arrayRedacted.changed) {
          chunks.push(text.slice(cursor, keyEnd), arrayRedacted.replacement)
          cursor = arrayRedacted.end
        }
        COOKIE_HEADER_KEY.lastIndex = arrayRedacted.end
      }
      continue
    }
    const unquotedPattern = match[2] === ':' ? UNQUOTED_COOKIE_HEADER_VALUE : UNQUOTED_SECRET_VALUE
    if (
      match[1] === undefined &&
      text.startsWith(REDACTED, keyEnd) &&
      (keyEnd + REDACTED.length >= text.length ||
        /[\s,;)}\]"']/.test(text[keyEnd + REDACTED.length]!))
    ) {
      COOKIE_HEADER_KEY.lastIndex = keyEnd + REDACTED.length
      continue
    }
    const scanned = scanValue(text, keyEnd, match[1] !== undefined, unquotedPattern)
    if (!scanned) continue
    if (scanned.inner !== '' && !PLAIN_VALUE.test(scanned.inner)) {
      chunks.push(text.slice(cursor, keyEnd), scanned.open + REDACTED + scanned.close)
      cursor = scanned.end
    }
    COOKIE_HEADER_KEY.lastIndex = scanned.end
  }
  if (cursor === 0) return text
  chunks.push(text.slice(cursor))
  return chunks.join('')
}

function isKeyChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 45 || // -
    code === 46 // .
  )
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11
}

function isWordOrCamelBoundary(text: string, index: number): boolean {
  if (index === 0) return true
  const prev = text.charCodeAt(index - 1)
  const prevLower = prev >= 97 && prev <= 122
  const prevUpper = prev >= 65 && prev <= 90
  if (!prevLower && !prevUpper) return true
  const first = text.charCodeAt(index)
  const firstUpper = first >= 65 && first <= 90
  if (prevLower && firstUpper) return true
  if (prevUpper && firstUpper) {
    const second = index + 1 < text.length ? text.charCodeAt(index + 1) : 0
    return second >= 97 && second <= 122
  }
  return false
}

function redactNamedSecretValues(text: string): string {
  NAMED_SECRET_WORD.lastIndex = 0
  const chunks: string[] = []
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = NAMED_SECRET_WORD.exec(text)) !== null) {
    if (/^signing/i.test(match[0]) && !isWordOrCamelBoundary(text, match.index)) {
      continue
    }
    const matchEnd = match.index + match[0].length
    let i = matchEnd
    while (i < text.length && isKeyChar(text.charCodeAt(i))) i++
    const identEnd = i

    let closingQuote: string | undefined
    if (text.startsWith('\\"', i)) {
      closingQuote = '\\"'
      i += 2
    } else if (text[i] === '"' || text[i] === "'") {
      closingQuote = text[i]
      i++
    }
    while (i < text.length && isWhitespace(text.charCodeAt(i))) i++
    if (text[i] !== ':' && text[i] !== '=') {
      NAMED_SECRET_WORD.lastIndex =
        i - identEnd > 1 ? i : Math.max(matchEnd, identEnd - MAX_SPACED_KEYWORD_PREFIX)
      continue
    }
    i++
    while (i < text.length && isWhitespace(text.charCodeAt(i))) i++
    const keyEnd = i

    const suffixLen = identEnd - matchEnd
    if (
      suffixLen > 0 &&
      suffixLen <= MAX_NON_SECRET_SUFFIX_LEN &&
      NON_SECRET_KEY_SUFFIX.test(text.slice(matchEnd, identEnd))
    ) {
      NAMED_SECRET_WORD.lastIndex = keyEnd
      continue
    }

    const maskNumbers = suffixLen === 0 && /^pass[_ -]?(?:phrase|code)$/i.test(match[0])
    const result = applyKeyRedaction(
      text,
      keyEnd,
      closingQuote,
      UNQUOTED_SECRET_VALUE,
      false,
      maskNumbers,
    )
    if (!result) {
      NAMED_SECRET_WORD.lastIndex = keyEnd
      continue
    }
    if (result.replacement !== null) {
      chunks.push(text.slice(cursor, keyEnd), result.replacement)
      cursor = result.end
    }
    NAMED_SECRET_WORD.lastIndex = result.end
  }
  if (cursor === 0) return text
  chunks.push(text.slice(cursor))
  return chunks.join('')
}

function redactKeyValues(
  text: string,
  keyPattern: RegExp,
  unquotedPattern: RegExp,
  preserveBearerScheme: boolean,
): string {
  keyPattern.lastIndex = 0
  const chunks: string[] = []
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = keyPattern.exec(text)) !== null) {
    const keyEnd = match.index + match[0].length
    const result = applyKeyRedaction(text, keyEnd, match[1], unquotedPattern, preserveBearerScheme)
    if (!result) continue
    if (result.replacement !== null) {
      chunks.push(text.slice(cursor, keyEnd), result.replacement)
      cursor = result.end
    }
    keyPattern.lastIndex = result.end
  }
  if (cursor === 0) return text
  chunks.push(text.slice(cursor))
  return chunks.join('')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export interface Redactor {
  /** Text with every secret masked and the home folder written as `~`. */
  (text: string): string
}

export interface RedactorOptions {
  /** The user's home folder, written as `~`. */
  home?: string
  platform?: NodeJS.Platform
  /** Values to mask wherever they appear, such as tokens Kettu holds. */
  secrets?: () => Iterable<string>
}

export function createRedactor(options: RedactorOptions = {}): Redactor {
  const homes = homePatterns(options.home, options.platform ?? process.platform)
  return (text) => {
    let out = text
    if (options.secrets) {
      for (const secret of options.secrets()) {
        if (secret.length >= MIN_SECRET_LENGTH) out = out.split(secret).join(REDACTED)
      }
    }
    out = out
      .replace(PRIVATE_KEY, REDACTED)
      .replace(BEARER, (_, scheme: string) => `${scheme} ${REDACTED}`)
    out = redactKeyValues(out, AUTH_HEADER_KEY, UNQUOTED_AUTH_VALUE, true)
    out = redactCookieValues(out)
    out = out.replace(API_KEY, REDACTED).replace(GITHUB_TOKEN, REDACTED).replace(AWS_KEY, REDACTED)
    if (out.includes('.eyJ')) out = out.replace(JWT, REDACTED)
    if (out.includes('://') && out.includes('@')) {
      out = out.replace(URL_PASSWORD, (_, prefix: string) => `${prefix}${REDACTED}@`)
    }
    out = redactNamedSecretValues(out)
    out = redactKeyValues(out, BOUNDED_AUTH_KEY, UNQUOTED_AUTH_VALUE, true)
    out = redactKeyValues(out, BOUNDED_SESSION_KEY, UNQUOTED_SECRET_VALUE, false)
    out = redactKeyValues(out, BOUNDED_PASS_KEY, UNQUOTED_SECRET_VALUE, false)
    for (const home of homes) out = out.replace(home, '~')
    return out
  }
}

/**
 * The home folder as it appears in text: plain, with backslashes escaped as in JSON, and
 * percent-encoded as in a URL or an id built from a path.
 */
function homePatterns(home: string | undefined, platform: NodeJS.Platform): RegExp[] {
  if (!home || home.length < 2) return []
  const trimmed = home.replace(/[\\/]+$/, '')
  const forms = new Set([trimmed, trimmed.replace(/\\/g, '\\\\')])
  if (platform === 'win32') forms.add(trimmed.replace(/\\/g, '/'))
  const flags = platform === 'win32' ? 'gi' : 'g'
  // Only a whole path segment: /Users/ann must not match /Users/anna.
  const plain = [...forms].map(
    (form) => new RegExp(`${escapeRegExp(form)}(?=$|[\\\\/"'\\s:;,)\\]}])`, flags),
  )
  const encoded = new Set([encodeURIComponent(trimmed), encodeURI(trimmed)])
  if (platform === 'win32') encoded.add(encodeURI(trimmed.replace(/\\/g, '/')))
  // A whole segment here ends where an encoded or a plain separator follows.
  const percent = [...encoded]
    .filter((form) => form.includes('%'))
    .map(
      (form) => new RegExp(`${anyHexCase(form)}(?=$|%2[Ff]|%5[Cc]|[\\\\/"'\\s:;,)\\]}&#?])`, flags),
    )
  return [...plain, ...percent]
}

/** A percent-encoded text as a pattern whose escapes match in either case, as `%2f` and `%2F`. */
function anyHexCase(form: string): string {
  return escapeRegExp(form).replace(/%([0-9A-F]{2})/g, (_, hex: string) => {
    const digits = [...hex].map((digit) =>
      /[A-F]/.test(digit) ? `[${digit}${digit.toLowerCase()}]` : digit,
    )
    return `%${digits.join('')}`
  })
}
