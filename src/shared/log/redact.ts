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
const COOKIE_HEADER_KEY = /\b[A-Za-z0-9_.-]*(?:set[_ -]?cookie|cookies?)\b(\\"|["'])?\s*([:=])\s*/gi
const API_KEY = /\bsk-[A-Za-z0-9_-]{16,}/g
const GITHUB_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g
const AWS_KEY = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:)[^\s@/"']+@/gi
// A name like api_key, token, password, cookie, bearer, or spaced key names, then `=` or `:`.
// A quoted name is matched with its closing quote, as in JSON, including JSON-escaped quotes.
const NAMED_SECRET_KEY =
  /\b[A-Za-z0-9_.-]*(?:api[_ -]?key|secret|token|passw(?:or)?d|pwd|credential|private[_ -]?key|access[_ -]?key|cookie|bearer|auth[_ -]?(?:key|header)|session[_ -]?key)[A-Za-z0-9_.-]*(\\"|["'])?\s*[:=]\s*/gi
// Whole-name or prefix-qualified `auth` / `session` keys; excludes lookalikes such as `author`,
// `authMode`, `sessionCount`, Kettu's own `sessionId` / `session_id` / `parent-session` ids, and
// prose error messages like "... codex session: ENOENT" or "... cached auth: EACCES". Matches
// quoted fields (JSON and escaped JSON), `key=value` assignments, and line-start HTTP headers.
const AUTH_KEY_PREFIX = '(?:x(?:-[A-Za-z0-9_]+)*|proxy|basic|http|api|client|user|custom)'
const SESSION_KEY_PREFIX = '(?:x(?:-[A-Za-z0-9_]+)*|user|auth|web|app|http)'

function boundedKeyPattern(prefix: string, word: string): RegExp {
  const quoted = `(\\\\"|["'])(?:${prefix}[_ -])?${word}\\1\\s*[:=]\\s*`
  const assigned = `(?<![A-Za-z0-9_./-])(?:${prefix}[_-])?${word}\\b(?![_.-])[ \\t]*=[ \\t]*`
  const headerLine = `^[ \\t]*(?:${prefix}[_-])?${word}\\b(?![_.-])[ \\t]*:[ \\t]*`
  return new RegExp(`(?:${quoted}|${assigned}|${headerLine})`, 'gim')
}

const BOUNDED_AUTH_KEY = boundedKeyPattern(AUTH_KEY_PREFIX, 'auth')
const BOUNDED_SESSION_KEY = boundedKeyPattern(SESSION_KEY_PREFIX, 'session')
// Values that a secret-like name may carry without being a secret: counts such as inputTokens.
const PLAIN_VALUE = /^(?:\d+(?:\.\d+)?|true|false|null|undefined|none|\*+|<redacted>)$/i
const BEARER_PREFIX = /^(Bearer|Basic)(\s+)([\s\S]+)$/i
const CLOSING_DELIM = /\s*(?:[,}\]]|$)/y
const UNQUOTED_SECRET_VALUE = /[^\s"'&,;{}[\]]+/y
const UNQUOTED_AUTH_VALUE = /[^\s"',;]+/y
// Unquoted HTTP Cookie / Set-Cookie header values span spaces, semicolons, and commas until EOL or
// an enclosing quote/brace delimiter.
const UNQUOTED_COOKIE_HEADER_VALUE = /(?:\\(?![\\"'])|[^\r\n"'\\{}[\]])+/y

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

function redactStringArray(
  text: string,
  start: number,
): { replacement: string; end: number } | null {
  if (text[start] !== '[') return null
  let i = start + 1
  let out = '['
  let changed = false
  const skipWs = (): void => {
    const wsStart = i
    while (i < text.length && /\s/.test(text[i]!)) i++
    out += text.slice(wsStart, i)
  }
  skipWs()
  if (text[i] === ']') return { replacement: `${out}]`, end: i + 1 }
  while (i < text.length) {
    if (!text.startsWith('\\"', i) && text[i] !== '"' && text[i] !== "'") return null
    const scanned = scanValue(text, i, true, UNQUOTED_SECRET_VALUE)
    if (!scanned) return null
    if (scanned.inner !== '' && !PLAIN_VALUE.test(scanned.inner)) {
      out += scanned.open + REDACTED + scanned.close
      changed = true
    } else {
      out += text.slice(i, scanned.end)
    }
    i = scanned.end
    if (scanned.close === '') {
      return changed ? { replacement: out, end: i } : null
    }
    skipWs()
    if (text[i] === ',') {
      out += ','
      i++
      skipWs()
      continue
    }
    if (text[i] === ']') {
      out += ']'
      return changed ? { replacement: out, end: i + 1 } : null
    }
    return null
  }
  return changed ? { replacement: out, end: i } : null
}

function redactCookieValues(text: string): string {
  COOKIE_HEADER_KEY.lastIndex = 0
  let out = ''
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = COOKIE_HEADER_KEY.exec(text)) !== null) {
    const keyEnd = match.index + match[0].length
    if (text[keyEnd] === '[') {
      const arrayRedacted = redactStringArray(text, keyEnd)
      if (arrayRedacted) {
        out += text.slice(cursor, keyEnd) + arrayRedacted.replacement
        cursor = arrayRedacted.end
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
      out += text.slice(cursor, keyEnd) + scanned.open + REDACTED + scanned.close
      cursor = scanned.end
    }
    COOKIE_HEADER_KEY.lastIndex = scanned.end
  }
  return cursor === 0 ? text : out + text.slice(cursor)
}

function redactKeyValues(
  text: string,
  keyPattern: RegExp,
  unquotedPattern: RegExp,
  preserveBearerScheme: boolean,
): string {
  keyPattern.lastIndex = 0
  let out = ''
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = keyPattern.exec(text)) !== null) {
    const keyEnd = match.index + match[0].length
    const scanned = scanValue(text, keyEnd, match[1] !== undefined, unquotedPattern)
    if (!scanned) continue
    if (scanned.inner === '') {
      keyPattern.lastIndex = scanned.end
      continue
    }

    let replacement: string | null = null
    if (preserveBearerScheme) {
      if (scanned.open === '') {
        if (!/^(?:Bearer|Basic)\b/i.test(scanned.inner) && !PLAIN_VALUE.test(scanned.inner)) {
          replacement = REDACTED
        }
      } else {
        const bearer = BEARER_PREFIX.exec(scanned.inner)
        if (bearer) {
          replacement = `${bearer[1]}${bearer[2]}${REDACTED}`
        } else if (!PLAIN_VALUE.test(scanned.inner)) {
          replacement = REDACTED
        }
      }
    } else if (!PLAIN_VALUE.test(scanned.inner)) {
      replacement = REDACTED
    }

    if (replacement !== null) {
      out += text.slice(cursor, keyEnd) + scanned.open + replacement + scanned.close
      cursor = scanned.end
    }
    keyPattern.lastIndex = scanned.end
  }
  return cursor === 0 ? text : out + text.slice(cursor)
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
    out = out
      .replace(API_KEY, REDACTED)
      .replace(GITHUB_TOKEN, REDACTED)
      .replace(AWS_KEY, REDACTED)
      .replace(JWT, REDACTED)
      .replace(URL_PASSWORD, (_, prefix: string) => `${prefix}${REDACTED}@`)
    out = redactKeyValues(out, NAMED_SECRET_KEY, UNQUOTED_SECRET_VALUE, false)
    out = redactKeyValues(out, BOUNDED_AUTH_KEY, UNQUOTED_AUTH_VALUE, true)
    out = redactKeyValues(out, BOUNDED_SESSION_KEY, UNQUOTED_SECRET_VALUE, false)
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
