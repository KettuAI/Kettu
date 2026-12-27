// PowerShell lexical helpers for `parseShellCommand` (`shell-command.ts`):
// here-strings (`@'...'@` / `@"..."@`), balanced `{ ... }` / `( ... )`, `if`/`elseif`/`else`,
// `try`/`catch`/`finally`, and `$var =` / `$env:VAR =` assignment clauses.

export interface PowerShellHereString {
  /** Verbatim body text between the opening newline and closing column-0 delimiter. */
  body: string
  /** True for literal single-quoted `@'...'@`, false for expandable `@"..."@`. */
  quoted: boolean
  /** True when an expandable `@"..."@` contains unescaped `$var` or `$(...)` expansion. */
  hasExpansion: boolean
}

export interface PowerShellConditionalBranch {
  /** Condition expression inside `(...)`, or null for `else`. */
  condition: string | null
  /** Body text inside `{ ... }`. */
  body: string
}

export interface PowerShellTryBlock {
  tryBody: string
  catches: readonly { type: string | null; body: string }[]
  finallyBody: string | null
}

export interface PowerShellAssignment {
  /** Raw LHS variable token, e.g. `$p` or `$env:NODE_ENV`. */
  target: string
  /** Assignment operator (`=`, `+=`, etc.). */
  operator: string
  /** Raw RHS text of the assignment clause. */
  value: string
  /** Present when the entire RHS is a single here-string literal. */
  hereString?: PowerShellHereString
}

const PS_HERE_BOUNDARY = /[\s;|&><)}\r\n]/
const PS_CLAUSE_AFTER_BLOCK = /^[\t ]*(?:$|[\r\n;|&><#])/
const PS_ASSIGN_START =
  /^(\$(?:[A-Za-z_][A-Za-z0-9_]*:)?[A-Za-z_][A-Za-z0-9_]*)[ \t]*([+\-*/%]?=)(?!=)[ \t]*/
const PS_CATCH_TYPES = /^\[[A-Za-z0-9_.\s]+\](?:\s*,\s*\[[A-Za-z0-9_.\s]+\])*/

/** Skips a PowerShell single-quoted string starting at the opening `'`. Returns index after closing `'` or -1. */
export function skipPsSingleQuoted(src: string, start: number): number {
  let k = start + 1
  while (k < src.length) {
    if (src[k] === "'") {
      if (src[k + 1] === "'") {
        k += 2
        continue
      }
      return k + 1
    }
    k++
  }
  return -1
}

/** Skips a PowerShell double-quoted string starting at the opening `"`. Returns index after closing `"` or -1. */
function skipPsDoubleQuoted(src: string, start: number): number {
  let k = start + 1
  while (k < src.length) {
    const ch = src[k]!
    if (ch === '`') {
      if (k + 1 >= src.length) return -1
      k += 2
      continue
    }
    if (ch === '"') {
      if (src[k + 1] === '"') {
        k += 2
        continue
      }
      return k + 1
    }
    k++
  }
  return -1
}

/**
 * Reads a PowerShell here-string (`@'\n...\n'@` or `@"\n...\n"@`) starting at `@`.
 * For expandable `@"..."@`, scans `$(...)` subexpressions into `substitutions` and flags any
 * unescaped `$var` / `$(...)` expansion. Returns null if malformed or unclosed.
 */
export function readPsHereString(
  src: string,
  start: number,
  substitutions: string[] | null,
): { end: number; hereString: PowerShellHereString } | null {
  if (src[start] !== '@') return null
  const quote = src[start + 1]
  if (quote !== "'" && quote !== '"') return null
  let bodyStart = start + 2
  if (src[bodyStart] === '\r') bodyStart++
  if (src[bodyStart] !== '\n') return null
  bodyStart++

  const closeMark = `${quote}@`
  let pos = bodyStart
  while (pos <= src.length) {
    if (src.startsWith(closeMark, pos)) {
      const after = src[pos + 2]
      if (after === undefined || PS_HERE_BOUNDARY.test(after)) {
        let rawEnd = pos
        if (rawEnd > bodyStart && src[rawEnd - 1] === '\n') rawEnd--
        if (rawEnd > bodyStart && src[rawEnd - 1] === '\r') rawEnd--
        const body = src.slice(bodyStart, rawEnd)
        if (quote === "'") {
          return { end: pos + 2, hereString: { body, quoted: true, hasExpansion: false } }
        }
        const scanned = scanPsExpandableText(body, substitutions)
        if (scanned === null) return null
        return {
          end: pos + 2,
          hereString: { body, quoted: false, hasExpansion: scanned.hasExpansion },
        }
      }
    }
    const nl = src.indexOf('\n', pos)
    if (nl === -1) return null
    pos = nl + 1
  }
  return null
}

/** Scans PowerShell double-quoted / expandable here-string text for `$(...)` and `$var` expansions. */
function scanPsExpandableText(
  body: string,
  substitutions: string[] | null,
): { hasExpansion: boolean } | null {
  let hasExpansion = false
  let k = 0
  while (k < body.length) {
    const ch = body[k]!
    const next = body[k + 1]
    if (ch === '`') {
      if (next === undefined) return null
      k += 2
      continue
    }
    if (ch === '$' && next === '(') {
      const close = readPsBalanced(body, k + 2, '(', ')')
      if (close === -1) return null
      if (substitutions) substitutions.push(body.slice(k + 2, close))
      hasExpansion = true
      k = close + 1
      continue
    }
    if (ch === '$' && next !== undefined && /[A-Za-z_{?*$]/.test(next)) {
      hasExpansion = true
    }
    k++
  }
  return { hasExpansion }
}

/**
 * Reads a balanced PowerShell `{ ... }` or `( ... )` starting right after the opening delimiter.
 * Respects single/double quotes, PowerShell here-strings, backtick escapes, and line comments.
 * Returns the index of the matching closing delimiter, or -1 if unclosed.
 */
export function readPsBalanced(
  src: string,
  start: number,
  openChar: '{' | '(',
  closeChar: '}' | ')',
): number {
  let depth = 1
  let k = start
  while (k < src.length && depth > 0) {
    const ch = src[k]!
    if (ch === '@' && (src[k + 1] === "'" || src[k + 1] === '"')) {
      const hs = readPsHereString(src, k, null)
      if (hs === null) return -1
      k = hs.end
      continue
    }
    if (ch === "'") {
      const next = skipPsSingleQuoted(src, k)
      if (next === -1) return -1
      k = next
      continue
    }
    if (ch === '"') {
      const next = skipPsDoubleQuoted(src, k)
      if (next === -1) return -1
      k = next
      continue
    }
    if (ch === '`') {
      if (k + 1 >= src.length) return -1
      k += 2
      continue
    }
    if (ch === '#' && (k === start || /[\s;{(]/.test(src[k - 1]!))) {
      const nl = src.indexOf('\n', k)
      k = nl === -1 ? src.length : nl + 1
      continue
    }
    if (ch === openChar) depth++
    else if (ch === closeChar) depth--
    k++
  }
  return depth === 0 ? k - 1 : -1
}

function skipWs(src: string, pos: number): number {
  let k = pos
  while (k < src.length && /\s/.test(src[k]!)) k++
  return k
}

function skipHws(src: string, pos: number): number {
  let k = pos
  while (k < src.length && (src[k] === ' ' || src[k] === '\t')) k++
  return k
}

/** Parses a PowerShell `if (...) { ... } [elseif (...) { ... }]* [else { ... }]` clause. */
export function readPsIfClause(
  src: string,
  start: number,
): { end: number; branches: PowerShellConditionalBranch[] } | null {
  if (!/^if(?=[\s(])/i.test(src.slice(start))) return null
  const branches: PowerShellConditionalBranch[] = []
  let k = skipWs(src, start + 2)
  if (src[k] !== '(') return null
  let closeParen = readPsBalanced(src, k + 1, '(', ')')
  if (closeParen === -1) return null
  let condition: string | null = src.slice(k + 1, closeParen)
  k = skipWs(src, closeParen + 1)
  if (src[k] !== '{') return null
  let closeBrace = readPsBalanced(src, k + 1, '{', '}')
  if (closeBrace === -1) return null
  branches.push({ condition, body: src.slice(k + 1, closeBrace) })
  let afterBranch = closeBrace + 1

  for (;;) {
    const next = skipWs(src, afterBranch)
    const slice = src.slice(next)
    if (/^elseif(?=[\s(])/i.test(slice)) {
      k = skipWs(src, next + 6)
      if (src[k] !== '(') return null
      closeParen = readPsBalanced(src, k + 1, '(', ')')
      if (closeParen === -1) return null
      condition = src.slice(k + 1, closeParen)
      k = skipWs(src, closeParen + 1)
      if (src[k] !== '{') return null
      closeBrace = readPsBalanced(src, k + 1, '{', '}')
      if (closeBrace === -1) return null
      branches.push({ condition, body: src.slice(k + 1, closeBrace) })
      afterBranch = closeBrace + 1
      continue
    }
    if (/^else(?=[\s{])/i.test(slice)) {
      k = skipWs(src, next + 4)
      if (src[k] !== '{') return null
      closeBrace = readPsBalanced(src, k + 1, '{', '}')
      if (closeBrace === -1) return null
      branches.push({ condition: null, body: src.slice(k + 1, closeBrace) })
      afterBranch = closeBrace + 1
      break
    }
    break
  }

  if (!PS_CLAUSE_AFTER_BLOCK.test(src.slice(afterBranch))) return null
  return { end: afterBranch, branches }
}

/** Parses a PowerShell `try { ... } [catch [Type] { ... }]* [finally { ... }]` clause. */
export function readPsTryClause(
  src: string,
  start: number,
): { end: number; tryBlock: PowerShellTryBlock } | null {
  if (!/^try(?=[\s{])/i.test(src.slice(start))) return null
  let k = skipWs(src, start + 3)
  if (src[k] !== '{') return null
  let closeBrace = readPsBalanced(src, k + 1, '{', '}')
  if (closeBrace === -1) return null
  const tryBody = src.slice(k + 1, closeBrace)
  let afterBlock = closeBrace + 1
  const catches: { type: string | null; body: string }[] = []
  let finallyBody: string | null = null

  for (;;) {
    const next = skipWs(src, afterBlock)
    if (!/^catch(?=[\s[{])/i.test(src.slice(next))) break
    k = skipHws(src, next + 5)
    let type: string | null = null
    if (src[k] === '[') {
      const m = PS_CATCH_TYPES.exec(src.slice(k))
      if (!m) return null
      type = m[0]
      k += m[0].length
    }
    k = skipWs(src, k)
    if (src[k] !== '{') return null
    closeBrace = readPsBalanced(src, k + 1, '{', '}')
    if (closeBrace === -1) return null
    catches.push({ type, body: src.slice(k + 1, closeBrace) })
    afterBlock = closeBrace + 1
  }

  const nextFinally = skipWs(src, afterBlock)
  if (/^finally(?=[\s{])/i.test(src.slice(nextFinally))) {
    k = skipWs(src, nextFinally + 7)
    if (src[k] !== '{') return null
    closeBrace = readPsBalanced(src, k + 1, '{', '}')
    if (closeBrace === -1) return null
    finallyBody = src.slice(k + 1, closeBrace)
    afterBlock = closeBrace + 1
  }

  if (catches.length === 0 && finallyBody === null) return null
  if (!PS_CLAUSE_AFTER_BLOCK.test(src.slice(afterBlock))) return null
  return { end: afterBlock, tryBlock: { tryBody, catches, finallyBody } }
}

/**
 * Parses a PowerShell `$var = <rhs>` or `$env:NAME = <rhs>` assignment clause up to the next
 * statement separator (`;`, `\n`, `&&`, `||`, or EOF). Preserves pipes inside the RHS so
 * `$files = Get-ChildItem . | Where-Object { ... }` stays a single assignment.
 */
export function readPsAssignmentClause(
  src: string,
  start: number,
  substitutions: string[],
): { end: number; assignment: PowerShellAssignment } | null {
  const match = PS_ASSIGN_START.exec(src.slice(start))
  if (!match) return null
  const target = match[1]!
  const operator = match[2]!
  const rhsStart = start + match[0].length

  // Fast path: entire RHS is a single here-string (`$code = @'...'@`).
  if (src[rhsStart] === '@' && (src[rhsStart + 1] === "'" || src[rhsStart + 1] === '"')) {
    const hs = readPsHereString(src, rhsStart, substitutions)
    if (hs === null) return null
    const afterHs = skipHws(src, hs.end)
    if (
      afterHs >= src.length ||
      src[afterHs] === ';' ||
      src[afterHs] === '\n' ||
      src[afterHs] === '\r' ||
      src[afterHs] === '#' ||
      (src[afterHs] === '&' && src[afterHs + 1] === '&') ||
      (src[afterHs] === '|' && src[afterHs + 1] === '|')
    ) {
      return {
        end: hs.end,
        assignment: {
          target,
          operator,
          value: src.slice(rhsStart, hs.end),
          hereString: hs.hereString,
        },
      }
    }
  }

  let k = rhsStart
  while (k < src.length) {
    const ch = src[k]!
    const next = src[k + 1]
    if (ch === ';' || ch === '\n' || ch === '\r') break
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) break
    if (ch === '|' && next !== '|') {
      k++
      const afterPipe = skipHws(src, k)
      if (src[afterPipe] === '\r' && src[afterPipe + 1] === '\n') {
        k = afterPipe + 2
        continue
      }
      if (src[afterPipe] === '\n') {
        k = afterPipe + 1
        continue
      }
      continue
    }
    if (ch === '#' && (k === rhsStart || /\s/.test(src[k - 1]!))) break
    if (ch === '@' && (next === "'" || next === '"')) {
      const hs = readPsHereString(src, k, null)
      if (hs === null) return null
      k = hs.end
      continue
    }
    if (ch === "'") {
      const end = skipPsSingleQuoted(src, k)
      if (end === -1) return null
      k = end
      continue
    }
    if (ch === '"') {
      const end = skipPsDoubleQuoted(src, k)
      if (end === -1) return null
      k = end
      continue
    }
    if (ch === '`') {
      if (next === undefined) return null
      if (next === '\r' && src[k + 2] === '\n') {
        k += 3
        continue
      }
      k += 2
      continue
    }
    if (ch === '{') {
      const close = readPsBalanced(src, k + 1, '{', '}')
      if (close === -1) return null
      k = close + 1
      continue
    }
    if (ch === '(') {
      const close = readPsBalanced(src, k + 1, '(', ')')
      if (close === -1) return null
      k = close + 1
      continue
    }
    if (ch === '}' || ch === ')') return null
    k++
  }

  const value = src.slice(rhsStart, k).trim()
  if (value === '') return null
  return { end: k, assignment: { target, operator, value } }
}
