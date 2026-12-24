// Protects agent-visible terminal output (`terminal_read` / `terminal_wait`) from leaking
// plaintext passwords or sensitive user keystrokes entered during `terminals.takeOver` or
// password prompts, while preserving non-sensitive output and post-handover prompt continuity.

import { looksLikePasswordPrompt } from './password'

/**
 * Window after `handBack` or password-line submission during which delayed PTY echoes of
 * user keystrokes still receive full takeover/echo line suppression.
 */
export const POST_TAKEOVER_GRACE_MS = 5_000

const MAX_TRACKED_SECRETS = 64
const MIN_SUBSTRING_SECRET_LEN = 4
const MAX_PREFIX_CHARS = 256
const REDACTED = '[redacted]'

/** The longest line staged while echoes are held back: as much as an agent can read at once. */
export const MAX_STAGED_CHARS = 64 * 1024
/** What an agent reads in place of a line over the limit. */
export const LINE_OMITTED = '[this line is too long and was left out]'
const OSC_START = '\x1b]'
// Ends an OSC sequence the output before it left open, and takes the place of the line's start.
const OMIT_LINE = `\x1b\\\r${LINE_OMITTED}`

/* eslint-disable no-control-regex */
const BRACKETED_PASTE = /\x1b\[20[01]~/g
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const SS3 = /\x1bO[ -~]/g
const ESCAPE = /\x1b[@-Z\\-_]?/g
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g
/* eslint-enable no-control-regex */

// Interactive password/passphrase/passcode prompt followed by leaked text on the same line.
// Excludes JSON/code lines like `{"password": "abc"}` or `"password": "abc"`.
const PASSWORD_PROMPT_WITH_SUFFIX =
  /^([^"\n]{0,120}?(?:\b(?:password|passphrase|pass phrase|passcode)\b|密码|口令)[^:"\n]{0,80}(?<!")[:：])[ \t]*(\S.*)$/i

// Shell prompt prefix ending in a standard prompt sigil + whitespace (e.g. `% `, `$ `, `user@host:~$ `, `PS C:\> `).
const SHELL_PROMPT_PREFIX = /^(?:.*[\s\]~):/\\])?[#$%>❯➜λ]\s+$/

// Common shell error templates that echo back a mistyped password as a command name.
const SHELL_ERROR_PATTERNS: readonly RegExp[] = [
  /^((?:-[a-z]+|[a-z]+sh|zsh|bash|dash|ash|ksh|fish|csh|tcsh):\s*(?:\d+:\s*)?command not found:\s*)(.+)$/i,
  /^((?:-[a-z]+|[a-z]+sh|zsh|bash|dash|ash|ksh|fish|csh|tcsh):\s*(?:\d+:\s*)?)(.+?)(:\s*(?:command not found|not found|No such file or directory|permission denied))$/i,
  /^(fish:\s*Unknown command:\s*)(.+)$/i,
  /^()(.*?)(:\s*command not found)$/i,
  /^(The term ')(.+?)(' is not recognized.*)$/i,
]

function stripAnsiOnly(raw: string): string {
  return raw
    .replace(OSC, '')
    .replace(CSI, '')
    .replace(SS3, '')
    .replace(ESCAPE, '')
    .replace(CONTROL, '')
}

/** Plain text of one terminal line after applying `\r` overwrites and `\b` erasures. */
function settlePlainLine(raw: string): string {
  const text = raw.replace(OSC, '').replace(CSI, '').replace(SS3, '').replace(ESCAPE, '')
  const shown = text.slice(text.lastIndexOf('\r') + 1)
  let out = ''
  for (const char of shown) out = char === '\b' ? out.slice(0, -1) : out + char
  return out.replace(CONTROL, '').trimEnd()
}

/**
 * The escape sequence still open after `text`: an OSC sequence, which can run over several lines,
 * or an escape character that may start one. `open` is the one open before it.
 */
function openSequence(open: string, text: string): string {
  if (text.length === 0) return open
  const escapeAt = text.lastIndexOf('\x1b')
  const tail = escapeAt === -1 ? text : text.slice(escapeAt)
  if (tail === '\x1b') return tail
  const inOsc =
    escapeAt !== -1
      ? tail.startsWith(OSC_START)
      : open === OSC_START || (open === '\x1b' && text.startsWith(']'))
  return inOsc && !tail.includes('\x07') ? OSC_START : ''
}

/** Strips any echoed secret trailing a password/passphrase prompt colon on a plain line. */
export function stripPasswordPromptSuffix(line: string): { text: string; redacted: boolean } {
  const trimmedStart = line.trimStart()
  if (trimmedStart.startsWith('{') || trimmedStart.startsWith('"')) {
    return { text: line, redacted: false }
  }
  const match = PASSWORD_PROMPT_WITH_SUFFIX.exec(line)
  if (!match) return { text: line, redacted: false }
  return { text: match[1]!.trimEnd(), redacted: true }
}

function addBounded(set: Set<string>, value: string): void {
  if (!value) return
  if (set.has(value)) {
    set.delete(value)
    set.add(value)
    return
  }
  set.add(value)
  while (set.size > MAX_TRACKED_SECRETS) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

function longestFirst(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => b.length - a.length)
}

function matchesExactInput(line: string, exactInputs: readonly string[]): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  for (const candidate of exactInputs) {
    if (line === candidate || trimmed === candidate || trimmed === candidate.trim()) return true
  }
  return false
}

function isEchoPrefixOfSecret(segment: string, exactInputs: readonly string[]): boolean {
  const trimmed = segment.trim()
  if (trimmed.length < 2) return false
  if (SHELL_PROMPT_PREFIX.test(segment) || /^[#$%>❯➜λ]$/.test(trimmed)) return false
  for (const candidate of exactInputs) {
    if (candidate === segment || candidate.startsWith(segment)) return true
    const trimmedCandidate = candidate.trim()
    if (trimmedCandidate.length > 0 && trimmedCandidate.startsWith(trimmed)) return true
  }
  return false
}

function stripShellPromptEcho(
  fullPlain: string,
  exactInputs: readonly string[],
): { text: string; redacted: boolean } {
  for (const candidate of exactInputs) {
    if (!candidate) continue
    if (!fullPlain.endsWith(candidate)) continue
    const prefix = fullPlain.slice(0, fullPlain.length - candidate.length)
    if (SHELL_PROMPT_PREFIX.test(prefix)) {
      return { text: prefix.trimEnd(), redacted: true }
    }
  }
  return { text: fullPlain, redacted: false }
}

function redactShellErrorEcho(
  line: string,
  exactInputs: readonly string[],
): { text: string; redacted: boolean } {
  if (exactInputs.length === 0) return { text: line, redacted: false }
  for (const pattern of SHELL_ERROR_PATTERNS) {
    const match = pattern.exec(line)
    if (!match) continue
    const token = match[2] ?? ''
    if (token && matchesExactInput(token, exactInputs)) {
      const suffix = match[3] ?? ''
      return { text: `${match[1] ?? ''}${REDACTED}${suffix}`, redacted: true }
    }
  }
  return { text: line, redacted: false }
}

function redactSubstringsWithFlag(
  line: string,
  secrets: readonly string[],
): { text: string; redacted: boolean } {
  if (secrets.length === 0 || line.length === 0) return { text: line, redacted: false }
  let out = line
  let redacted = false
  for (const secret of secrets) {
    if (!secret || !out.includes(secret)) continue
    out = out.split(secret).join(REDACTED)
    redacted = true
  }
  return { text: out, redacted }
}

function containsAnySubstring(text: string, secrets: readonly string[]): boolean {
  if (secrets.length === 0 || text.length === 0) return false
  for (const secret of secrets) {
    if (secret && text.includes(secret)) return true
  }
  return false
}

function popCodePoint(text: string): string {
  if (text.length === 0) return ''
  const chars = Array.from(text)
  chars.pop()
  return chars.join('')
}

function deleteLastWord(text: string): string {
  return text.replace(/\S+\s*$/, '')
}

/**
 * Per-terminal guard that tracks user keystrokes entered during human takeover (`takeOver`) or
 * password prompts and scrubs any echoed or error-reflected plaintext from agent-visible output.
 * Kept purely in memory and cleared on terminal restart, kill, or shutdown.
 */
export class SensitiveOutputGuard {
  private inTakeover = false
  private inPasswordInput = false
  private echoGraceUntil = 0
  private lastLinePrefix = ''
  private stagedLine = ''
  /** The current line went over the limit: nothing more of it is staged or passed on. */
  private omittingLine = false
  /** Whether that line would still be staged, were there no limit. */
  private omittedIsStaged = false
  /** The escape sequence the output so far leaves open. */
  private openEscape = ''

  /** Line-edited printable text currently being typed during takeover or password entry. */
  private currentInput = ''
  /** Raw concatenated printable characters of the current sensitive line (survives CSI edits). */
  private rawCurrent = ''
  /** Pre-edit fragments saved on Backspace / Ctrl+U / Ctrl+W during the current sensitive line. */
  private rawFragments: string[] = []

  /** Tier-1 exact inputs (any length >= 1) used for contextual echo/prompt/shell-error removal. */
  private readonly exactInputs = new Set<string>()
  /** Tier-2 inputs (length >= 4) redacted anywhere in agent-visible output. */
  private readonly substringSecrets = new Set<string>()

  /** Resets all state and wipes tracked secrets from memory. */
  reset(): void {
    this.inTakeover = false
    this.inPasswordInput = false
    this.echoGraceUntil = 0
    this.lastLinePrefix = ''
    this.stagedLine = ''
    this.omittingLine = false
    this.omittedIsStaged = false
    this.openEscape = ''
    this.currentInput = ''
    this.rawCurrent = ''
    this.rawFragments = []
    this.exactInputs.clear()
    this.substringSecrets.clear()
  }

  /** Marks the start of human takeover (`terminals.takeOver`). */
  beginTakeover(now: number): void {
    this.inTakeover = true
    this.echoGraceUntil = Math.max(this.echoGraceUntil, now + POST_TAKEOVER_GRACE_MS)
  }

  /**
   * Marks the end of human takeover (`terminals.handBack` or turn end), committing any
   * unsubmitted input and keeping a post-handover echo grace window for in-flight PTY bytes.
   */
  endTakeover(now: number): void {
    if (!this.inTakeover) return
    this.commitCurrentLine(now)
    this.inTakeover = false
    this.echoGraceUntil = Math.max(this.echoGraceUntil, now + POST_TAKEOVER_GRACE_MS)
  }

  /** Records user keystrokes sent through `terminals.input` while in takeover or password mode. */
  recordUserInput(
    data: string,
    context: { inTakeover: boolean; isPasswordPrompt: boolean; now: number },
  ): void {
    if (!context.inTakeover && !context.isPasswordPrompt) return
    if (context.inTakeover) this.inTakeover = true
    if (context.isPasswordPrompt) this.inPasswordInput = true

    // Strip bracketed paste wrappers and xterm control/focus/cursor reports before tracking input.
    const cleaned = data
      .replace(BRACKETED_PASTE, '')
      .replace(OSC, '')
      .replace(CSI, '')
      .replace(SS3, '')
      .replace(ESCAPE, '')

    for (const ch of cleaned) {
      const code = ch.charCodeAt(0)
      if (ch === '\r' || ch === '\n' || ch === '\x03' || ch === '\x04') {
        this.commitCurrentLine(context.now)
        this.inPasswordInput = false
        this.echoGraceUntil = Math.max(this.echoGraceUntil, context.now + POST_TAKEOVER_GRACE_MS)
        continue
      }
      if (ch === '\x7f' || ch === '\b') {
        if (this.currentInput.length > 0) this.rawFragments.push(this.currentInput)
        this.currentInput = popCodePoint(this.currentInput)
        this.echoGraceUntil = Math.max(this.echoGraceUntil, context.now + POST_TAKEOVER_GRACE_MS)
        continue
      }
      if (ch === '\x15') {
        if (this.currentInput.length > 0) this.rawFragments.push(this.currentInput)
        this.currentInput = ''
        this.echoGraceUntil = Math.max(this.echoGraceUntil, context.now + POST_TAKEOVER_GRACE_MS)
        continue
      }
      if (ch === '\x17') {
        if (this.currentInput.length > 0) this.rawFragments.push(this.currentInput)
        this.currentInput = deleteLastWord(this.currentInput)
        this.echoGraceUntil = Math.max(this.echoGraceUntil, context.now + POST_TAKEOVER_GRACE_MS)
        continue
      }
      if (code >= 0x20 || ch === '\t') {
        this.currentInput += ch
        this.rawCurrent += ch
        this.echoGraceUntil = Math.max(this.echoGraceUntil, context.now + POST_TAKEOVER_GRACE_MS)
      }
    }
  }

  /**
   * Filters a newly flushed PTY output chunk before it enters the agent-visible replay buffer.
   * Returns only safe text to append to `agentReplay`.
   */
  ingestOutput(rawChunk: string, now: number): string {
    if (rawChunk.length === 0) return ''

    const inWindow = this.inTakeover || this.inPasswordInput || now <= this.echoGraceUntil
    const protecting =
      inWindow || this.hasAnySecrets() || this.stagedLine.length > 0 || this.omittedIsStaged

    let out = ''
    let cursor = 0
    if (this.omittingLine) {
      const nl = rawChunk.indexOf('\n')
      if (nl === -1) {
        this.openEscape = openSequence(this.openEscape, rawChunk)
        this.omittedIsStaged = inWindow
        return ''
      }
      out = this.endOmittedLine(rawChunk.slice(0, nl + 1))
      cursor = nl + 1
    }

    if (!protecting) {
      const passed = rawChunk.slice(cursor)
      this.openEscape = openSequence(this.openEscape, passed)
      const lastNewline = passed.lastIndexOf('\n')
      if (lastNewline === -1) {
        this.lastLinePrefix = settlePlainLine(`${this.lastLinePrefix}${passed}`).slice(
          -MAX_PREFIX_CHARS,
        )
      } else {
        this.lastLinePrefix = settlePlainLine(passed.slice(lastNewline + 1)).slice(
          -MAX_PREFIX_CHARS,
        )
      }
      return out + passed
    }

    // Only the new output is searched: reading the staged line would copy it on every chunk.
    for (;;) {
      const nl = rawChunk.indexOf('\n', cursor)
      if (nl === -1) break
      const segment = rawChunk.slice(cursor, nl + 1)
      cursor = nl + 1
      if (this.isOverLimit(segment.slice(0, -1), inWindow)) {
        out += this.omitLine() + this.endOmittedLine(segment)
        continue
      }
      this.openEscape = openSequence(this.openEscape, segment)
      const line = this.stagedLine + segment
      this.stagedLine = ''
      const lineEnding = line.endsWith('\r\n') ? '\r\n' : '\n'
      out += this.scrubCompleteLine(line.slice(0, -lineEnding.length), lineEnding, now)
    }

    const rest = rawChunk.slice(cursor)
    this.openEscape = openSequence(this.openEscape, rest)
    if (this.isOverLimit(rest, inWindow)) {
      this.omittedIsStaged = inWindow
      return out + this.omitLine()
    }
    this.stagedLine += rest
    if (this.stagedLine.length > 0 && !inWindow) {
      const line = this.stagedLine
      this.stagedLine = ''
      out += this.scrubIncompleteSegment(line, now, true)
    }
    return out
  }

  /**
   * Whether the staged line gets too long with `added`, which has no line feed. Outside the window
   * nothing more is staged, so only a line that already is counts. A carriage return at the end
   * may belong to the line ending and does not count.
   */
  private isOverLimit(added: string, inWindow: boolean): boolean {
    if (!inWindow && this.stagedLine.length === 0) return false
    const length = this.stagedLine.length + added.length
    if (length <= MAX_STAGED_CHARS) return false
    return length > MAX_STAGED_CHARS + 1 || !(added || this.stagedLine).endsWith('\r')
  }

  /** Drops the current line, staged part included, up to its line feed; returns what stands in. */
  private omitLine(): string {
    this.stagedLine = ''
    this.lastLinePrefix = ''
    this.omittingLine = true
    return OMIT_LINE
  }

  /** Ends the dropped line, whose last part is `segment`. */
  private endOmittedLine(segment: string): string {
    this.openEscape = openSequence(this.openEscape, segment)
    this.omittingLine = false
    this.omittedIsStaged = false
    // An OSC sequence that goes on in the next lines stays one, so its text is not shown.
    return this.openEscape === OSC_START ? `${OSC_START}\n` : '\n'
  }

  /**
   * Returns safe agent-visible text for any staged incomplete trailing line (for example, a
   * remote shell prompt `user@host:~$ ` that has no trailing newline yet). While inside the
   * post-takeover echo grace window, previews without draining `stagedLine` so split-packet
   * password echoes across `handBack` still coalesce and drop cleanly.
   */
  drainOrPreviewStaged(now: number): { append: string; preview: string } {
    const inWindow = this.inTakeover || this.inPasswordInput || now <= this.echoGraceUntil
    if (!inWindow) this.omittedIsStaged = false
    if (this.stagedLine.length === 0) return { append: '', preview: '' }
    if (!inWindow) {
      const rest = this.stagedLine
      this.stagedLine = ''
      return { append: this.scrubIncompleteSegment(rest, now, true), preview: '' }
    }
    return { append: '', preview: this.scrubIncompleteSegment(this.stagedLine, now, false) }
  }

  /**
   * Final defense-in-depth pass over plain text returned by `terminal_read` / `terminal_wait`.
   */
  sanitizePlainOutput(plain: string): string {
    if (plain.length === 0) return ''
    const subs = this.allSubstringSecrets()
    const exact = this.allExactInputs()
    const lines = plain.split('\n')
    const out: string[] = []
    for (const line of lines) {
      const promptCheck = stripPasswordPromptSuffix(line)
      let next = promptCheck.text
      const errCheck = redactShellErrorEcho(next, exact)
      next = errCheck.text
      const subCheck = redactSubstringsWithFlag(next, subs)
      next = subCheck.text
      out.push(next)
    }
    while (out.length > 0 && out[out.length - 1] === '') out.pop()
    while (out.length > 0 && out[0] === '') out.shift()
    return out.join('\n')
  }

  private hasAnySecrets(): boolean {
    return (
      this.exactInputs.size > 0 ||
      this.substringSecrets.size > 0 ||
      this.currentInput.length > 0 ||
      this.rawCurrent.length > 0 ||
      this.rawFragments.length > 0
    )
  }

  private commitCurrentLine(now: number): void {
    const candidates = [this.currentInput, this.rawCurrent, ...this.rawFragments]
    for (const raw of candidates) {
      if (raw.length === 0) continue
      this.recordCandidate(raw)
      const trimmed = raw.trim()
      if (trimmed.length > 0 && trimmed !== raw) this.recordCandidate(trimmed)
    }
    if (candidates.some((c) => c.length > 0)) {
      this.echoGraceUntil = Math.max(this.echoGraceUntil, now + POST_TAKEOVER_GRACE_MS)
    }
    this.currentInput = ''
    this.rawCurrent = ''
    this.rawFragments = []
  }

  private recordCandidate(candidate: string): void {
    addBounded(this.exactInputs, candidate)
    if (candidate.length >= MIN_SUBSTRING_SECRET_LEN) {
      addBounded(this.substringSecrets, candidate)
    }
  }

  private allExactInputs(): string[] {
    const all = new Set(this.exactInputs)
    for (const active of [this.currentInput, this.rawCurrent, ...this.rawFragments]) {
      if (!active) continue
      all.add(active)
      const trimmed = active.trim()
      if (trimmed) all.add(trimmed)
    }
    return longestFirst(all)
  }

  private allSubstringSecrets(): string[] {
    const all = new Set(this.substringSecrets)
    for (const active of [this.currentInput, this.rawCurrent, ...this.rawFragments]) {
      if (active.length >= MIN_SUBSTRING_SECRET_LEN) all.add(active)
      const trimmed = active.trim()
      if (trimmed.length >= MIN_SUBSTRING_SECRET_LEN) all.add(trimmed)
    }
    return longestFirst(all)
  }

  private scrubCompleteLine(rawLine: string, lineEnding: string, now: number): string {
    const hadPrefix = this.lastLinePrefix.length > 0
    const prefix = this.lastLinePrefix
    this.lastLinePrefix = ''

    const settledSegment = settlePlainLine(rawLine)
    const fullPlain = hadPrefix ? `${prefix}${settledSegment}` : settledSegment
    const unsettledPlain = stripAnsiOnly(rawLine)

    // 1. Continuation of an incomplete password prompt line already in agentReplay.
    if (hadPrefix && looksLikePasswordPrompt(prefix)) {
      if (settledSegment.trim().length > 0 || unsettledPlain.trim().length > 0) {
        return lineEnding
      }
      return `${rawLine}${lineEnding}`
    }

    // 2. Complete password prompt line that has echoed characters after the colon.
    const promptCheck = stripPasswordPromptSuffix(fullPlain)
    if (promptCheck.redacted) {
      if (hadPrefix && promptCheck.text.startsWith(prefix)) {
        return `${promptCheck.text.slice(prefix.length)}${lineEnding}`
      }
      return hadPrefix ? lineEnding : `${promptCheck.text}${lineEnding}`
    }

    const exact = this.allExactInputs()
    const subs = this.allSubstringSecrets()
    const inWindow = this.inTakeover || this.inPasswordInput || now <= this.echoGraceUntil

    // 3. Standalone echoed user input line during takeover / password / post-handover grace.
    if (
      inWindow &&
      ((settledSegment.trim().length > 0 && matchesExactInput(settledSegment, exact)) ||
        (unsettledPlain.trim().length > 0 && matchesExactInput(unsettledPlain, exact)))
    ) {
      return hadPrefix ? lineEnding : ''
    }

    // 4. Shell prompt line echoing a user takeover/password input (`% <secret>`, `user@host:~$ <secret>`).
    if (inWindow) {
      const shellPrompt = stripShellPromptEcho(fullPlain, exact)
      if (shellPrompt.redacted) {
        const scrubbed = redactSubstringsWithFlag(shellPrompt.text, subs).text
        if (hadPrefix && prefix.trimEnd() === scrubbed.trimEnd()) return lineEnding
        return `${scrubbed}${lineEnding}`
      }
    }

    // 5. Shell error echoing a mistyped password (`zsh: command not found: <secret>`).
    const errCheck = redactShellErrorEcho(settledSegment, exact)
    let nextPlain = errCheck.text
    let changed = errCheck.redacted

    // 6. Substring redaction for any tracked takeover/password secret (including ANSI-split or pre-\r text).
    const subCheck = redactSubstringsWithFlag(nextPlain, subs)
    if (subCheck.redacted) {
      nextPlain = subCheck.text
      changed = true
    } else if (containsAnySubstring(unsettledPlain, subs)) {
      changed = true
    }

    if (changed) {
      if (inWindow && nextPlain.trim() === REDACTED) {
        return hadPrefix ? lineEnding : ''
      }
      return `${nextPlain}${lineEnding}`
    }

    return `${rawLine}${lineEnding}`
  }

  private scrubIncompleteSegment(rest: string, now: number, commitPrefix: boolean): string {
    const hadPrefix = this.lastLinePrefix.length > 0
    const prefix = this.lastLinePrefix
    const settled = settlePlainLine(rest)
    const fullPlain = hadPrefix ? `${prefix}${settled}` : settled
    const unsettled = stripAnsiOnly(rest)

    // 1. Continuation of a password prompt line: never expose echoed chars after colon.
    if (hadPrefix && looksLikePasswordPrompt(prefix)) {
      if (settled.trim().length > 0 || unsettled.trim().length > 0) return ''
    }

    // 2. Password prompt line with leaked suffix.
    const promptCheck = stripPasswordPromptSuffix(fullPlain)
    if (promptCheck.redacted) {
      if (hadPrefix && promptCheck.text.startsWith(prefix)) {
        const suffix = promptCheck.text.slice(prefix.length)
        if (commitPrefix) this.lastLinePrefix = promptCheck.text.slice(-MAX_PREFIX_CHARS)
        return suffix
      }
      if (hadPrefix) return ''
      if (commitPrefix) this.lastLinePrefix = promptCheck.text.slice(-MAX_PREFIX_CHARS)
      return promptCheck.text
    }

    const exact = this.allExactInputs()
    const subs = this.allSubstringSecrets()
    const inWindow = this.inTakeover || this.inPasswordInput || now <= this.echoGraceUntil

    // 3. Standalone echoed input (or in-flight partial prefix of a takeover/password input).
    if (
      inWindow &&
      ((settled.trim().length > 0 &&
        (matchesExactInput(settled, exact) || isEchoPrefixOfSecret(settled, exact))) ||
        (unsettled.trim().length > 0 &&
          (matchesExactInput(unsettled, exact) || isEchoPrefixOfSecret(unsettled, exact))))
    ) {
      return ''
    }

    // 4. Shell prompt echoing a takeover input without newline yet.
    if (inWindow) {
      const shellPrompt = stripShellPromptEcho(fullPlain, exact)
      if (shellPrompt.redacted) {
        const scrubbed = redactSubstringsWithFlag(shellPrompt.text, subs).text
        if (hadPrefix && prefix.trimEnd() === scrubbed.trimEnd()) return ''
        if (commitPrefix) this.lastLinePrefix = scrubbed.slice(-MAX_PREFIX_CHARS)
        return scrubbed
      }
    }

    // 5. Substring redaction on the incomplete line.
    const subCheck = redactSubstringsWithFlag(settled, subs)
    if (subCheck.redacted || containsAnySubstring(unsettled, subs)) {
      if (inWindow && subCheck.text.trim() === REDACTED) return ''
      if (commitPrefix) {
        this.lastLinePrefix = (hadPrefix ? `${prefix}${subCheck.text}` : subCheck.text).slice(
          -MAX_PREFIX_CHARS,
        )
      }
      return subCheck.text
    }

    if (commitPrefix) {
      this.lastLinePrefix = (hadPrefix ? `${prefix}${settled}` : settled).slice(-MAX_PREFIX_CHARS)
    }
    return rest
  }
}
