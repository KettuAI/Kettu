// Splits a shell command into its steps and words, for whoever judges what the command does.

import type { Shell } from '../command-safety'
import { ENV_ASSIGN } from './agy-shell-variables'
import {
  readPsAssignmentClause,
  readPsBalanced,
  readPsHereString,
  readPsIfClause,
  readPsTryClause,
  type PowerShellAssignment,
  type PowerShellConditionalBranch,
  type PowerShellHereString,
  type PowerShellTryBlock,
} from './powershell-lex'

export type {
  PowerShellAssignment,
  PowerShellConditionalBranch,
  PowerShellHereString,
  PowerShellTryBlock,
}

const PS_ASSIGN_LOOKAHEAD =
  /^\$(?:[A-Za-z_][A-Za-z0-9_]*:)?[A-Za-z_][A-Za-z0-9_]*[ \t]*[+\-*/%]?=(?!=)/

type ClauseOperator = '&&' | '||' | ';' | '&' | '|'

export interface ParsedClause {
  words: string[]
  /** 文件写入重定向目标（已排除 /dev/null 和 fd 重定向）。 */
  writeRedirects: string[]
  /** 文件输入重定向目标。 */
  readRedirects: string[]
  /** heredoc 正文内容（用于检查 python3 - <<'EOF' 等）。 */
  heredocBody: string | null
  /** 该子句与前一个子句之间是否通过管道连接。 */
  pipedFromPrev: boolean
  /** The operator before this clause; a newline counts as `;`. */
  operator: ClauseOperator
  /** A word looks like an assignment, but its quotes make it an ordinary word. */
  quotedAssignment?: boolean
  /** What a subshell holds, when groups are read; `()` stands for it among the words. */
  group?: string
  /** PowerShell `{ ... }` script block bodies attached to this clause (in order). */
  psScriptBlocks?: string[]
  /** Standalone PowerShell here-string clause (`@'...'@` / `@"..."@`). */
  psHereString?: PowerShellHereString
  /** PowerShell `if (...) { ... } [elseif ...] [else ...]` branches. */
  psIf?: PowerShellConditionalBranch[]
  /** PowerShell `try { ... } [catch ...] [finally ...]` blocks. */
  psTry?: PowerShellTryBlock
  /** PowerShell `$var = ...` / `$env:NAME = ...` assignment clause. */
  psAssignment?: PowerShellAssignment
  /** True when an expandable `@"..."@` argument containing `$var`/`$(...)` was passed to this clause. */
  hasPsExpandedHereStringArg?: boolean
}

export interface ParsedCommand {
  clauses: ParsedClause[]
  /** 命令替换 `$(...)` 或反引号内部的子命令文本。 */
  substitutions: string[]
  /** 无法安全解析的语法（未闭合引号、未知重定向、函数定义等）。 */
  unparseable: boolean
  /** Command or side-effecting parameter expansion hidden inside `$((...))` or an unquoted heredoc. */
  hasHiddenExpansion?: boolean
  /** Names of the functions it defines, when groups are read. */
  functions?: string[]
}

/** Words of the shell's own grammar that a command may follow. */
const GROUP_LEADS = new Set('! if then elif else while until do time {'.split(' '))
/** One pattern of a `case`, up to its closing parenthesis. */
const CASE_PATTERN = /\s*\(?[\w\s.*?[\]\-+/:,!|"']*\)/y

/**
 * 解析一条 shell 命令行：
 * - 拆分 `&&`、`||`、`;`、`|`、`&` 与非引号内换行；
 * - 识别并剥离无害重定向（`2>/dev/null`、`2>&1`、`>/dev/null` 等），单独提取文件读写重定向；
 * - 收集 `$(...)` 与反引号子命令供递归风险检查；
 * - 提取 heredoc 正文。
 *
 * `groups` also reads subshells, `{ }`, `case`, `<( )` and function definitions, for a caller that
 * judges what they hold. Without it they stay unparseable.
 * `powershellConstructs` (when `shell === 'powershell'`) also reads PowerShell script blocks
 * (`{ ... }`), here-strings (`@'...'@` / `@"..."@`), `if`/`try` blocks, and `$var =` assignments.
 */
export function parseShellCommand(
  command: string,
  shell: Shell = 'posix',
  {
    groups = false,
    powershellConstructs = false,
  }: { groups?: boolean; powershellConstructs?: boolean } = {},
): ParsedCommand {
  const ps = shell === 'powershell' && powershellConstructs
  const clauses: ParsedClause[] = []
  const substitutions: string[] = []
  let hasHiddenExpansion = false
  let words: string[] = []
  let writeRedirects: string[] = []
  let readRedirects: string[] = []
  interface PendingHeredoc {
    clauseIndex: number
    delimiter: string
    quoted: boolean
    stripTabs: boolean
  }
  const pendingHeredocs: PendingHeredoc[] = []
  let pendingHeredocStripTabs = false
  let heredocBody: string | null = null
  let word: string | null = null
  let wordQuoted = false
  // The word had its first `=` before any quote.
  let wordAssigns = false
  let quotedAssignment = false
  let pipedFromPrev = false
  let operator: ClauseOperator = ';'
  let pendingRedirect: 'read' | 'write' | 'heredoc' | null = null
  let group: string | undefined
  let psScriptBlocks: string[] | undefined
  let psHereString: PowerShellHereString | undefined
  let psIf: PowerShellConditionalBranch[] | undefined
  let psTry: PowerShellTryBlock | undefined
  let psAssignment: PowerShellAssignment | undefined
  let hasPsExpandedHereStringArg = false
  let caseDepth = 0
  let atPattern = false
  // Every word of the step so far may stand before a command.
  let leading = true
  const functions: string[] = []

  const result = (unparseable: boolean): ParsedCommand => ({
    clauses,
    substitutions,
    unparseable,
    hasHiddenExpansion,
    ...(functions.length > 0 ? { functions } : {}),
  })
  const unparseableResult = (): ParsedCommand => result(true)
  const atCommand = (): boolean => group === undefined && pendingRedirect === null && leading

  const pushWord = (text: string, quoted: boolean): void => {
    if (pendingRedirect === 'write') {
      const discarded =
        text === '/dev/null' || (shell === 'powershell' && !quoted && /^\$null$/i.test(text))
      if (!discarded && !/^&[12]$/.test(text)) writeRedirects.push(text)
      pendingRedirect = null
    } else if (pendingRedirect === 'read') {
      if (text !== '/dev/null') readRedirects.push(text)
      pendingRedirect = null
    } else if (pendingRedirect === 'heredoc') {
      pendingHeredocs.push({
        clauseIndex: clauses.length,
        delimiter: text,
        quoted,
        stripTabs: pendingHeredocStripTabs,
      })
      pendingHeredocStripTabs = false
      pendingRedirect = null
    } else {
      words.push(text)
      leading &&= GROUP_LEADS.has(text)
    }
  }

  const endWord = (): void => {
    if (word !== null) {
      if (!wordAssigns && ENV_ASSIGN.test(word)) quotedAssignment = true
      pushWord(word, wordQuoted)
      word = null
      wordQuoted = false
      wordAssigns = false
    }
  }

  const endClause = (nextOperator: ClauseOperator): boolean => {
    endWord()
    if (pendingRedirect !== null) return false
    if (words.length > 0 || writeRedirects.length > 0 || readRedirects.length > 0) {
      clauses.push({
        words,
        writeRedirects,
        readRedirects,
        heredocBody,
        pipedFromPrev,
        operator,
        ...(quotedAssignment ? { quotedAssignment } : {}),
        ...(group === undefined ? {} : { group }),
        ...(psScriptBlocks ? { psScriptBlocks } : {}),
        ...(psHereString ? { psHereString } : {}),
        ...(psIf ? { psIf } : {}),
        ...(psTry ? { psTry } : {}),
        ...(psAssignment ? { psAssignment } : {}),
        ...(hasPsExpandedHereStringArg ? { hasPsExpandedHereStringArg: true } : {}),
      })
      quotedAssignment = false
      group = undefined
      psScriptBlocks = undefined
      psHereString = undefined
      psIf = undefined
      psTry = undefined
      psAssignment = undefined
      hasPsExpandedHereStringArg = false
      operator = nextOperator
      words = []
      leading = true
      writeRedirects = []
      readRedirects = []
      heredocBody = null
      pipedFromPrev = nextOperator === '|'
    } else if (nextOperator !== ';') {
      // A line break after an operator continues the list, so it keeps that operator.
      operator = nextOperator
      pipedFromPrev = nextOperator === '|'
    }
    return true
  }

  // Parse backtick command substitution starting right after the opening backtick.
  const readBacktickIn = (src: string, start: number): number => {
    let k = start
    let inner = ''
    while (k < src.length) {
      const ch = src[k]!
      if (ch === '\\' && shell === 'posix' && k + 1 < src.length) {
        const nextCh = src[k + 1]!
        if (nextCh === '$' || nextCh === '`' || nextCh === '\\') {
          inner += nextCh
          k += 2
          continue
        }
      }
      if (ch === '`') {
        substitutions.push(inner)
        return k
      }
      inner += ch
      k++
    }
    return -1
  }

  // Parse command substitution $(...) starting right after `$(`; returns closing `)` index or -1.
  const readDollarParenIn = (src: string, start: number): number => {
    if (ps) {
      const close = readPsBalanced(src, start, '(', ')')
      if (close === -1) return -1
      substitutions.push(src.slice(start, close))
      return close
    }
    let depth = 1
    let k = start
    while (k < src.length && depth > 0) {
      const ch = src[k]!
      if (ch === "'") {
        const close = src.indexOf("'", k + 1)
        if (close === -1) return -1
        k = close + 1
        continue
      }
      if (ch === '"') {
        k++
        while (k < src.length && src[k] !== '"') {
          if (src[k] === '\\' && shell === 'posix') k += 2
          else k++
        }
        if (k >= src.length) return -1
        k++
        continue
      }
      if (ch === '`') {
        k++
        while (k < src.length && src[k] !== '`') {
          if (src[k] === '\\' && shell === 'posix') k += 2
          else k++
        }
        if (k >= src.length) return -1
        k++
        continue
      }
      if (ch === '\\' && shell === 'posix') {
        k += 2
        continue
      }
      if (ch === '(') depth++
      else if (ch === ')') depth--
      k++
    }
    if (depth !== 0) return -1
    substitutions.push(src.slice(start, k - 1))
    return k - 1
  }

  // Parse double-quoted string starting right after the opening `"`.
  const readDoubleQuotedIn = (
    src: string,
    start: number,
  ): {
    end: number
    text: string
    hasAnyCommandSub: boolean
    hasArithCommandSub: boolean
  } | null => {
    let text = ''
    let hasAnyCommandSub = false
    let hasArithCommandSub = false
    let j = start
    while (j < src.length) {
      const d = src[j]!
      const dn = src[j + 1]
      if (d === '"') {
        if (ps && dn === '"') {
          text += '"'
          j += 2
          continue
        }
        break
      }
      if (d === '\\' && shell === 'posix' && dn !== undefined) {
        text += dn
        j += 2
      } else if (d === '`' && ps) {
        if (dn === undefined) return null
        text += dn
        j += 2
      } else if (d === '$' && dn === '(') {
        if (!ps && src[j + 2] === '(') {
          const arith = readArithmeticIn(src, j + 3)
          if (arith === null) return null
          if (arith.hasCommandSub) {
            hasAnyCommandSub = true
            hasArithCommandSub = true
          }
          text += src.slice(j, arith.end + 1)
          j = arith.end + 1
        } else {
          const close = readDollarParenIn(src, j + 2)
          if (close === -1) return null
          hasAnyCommandSub = true
          text += src.slice(j, close + 1)
          j = close + 1
        }
      } else if (d === '`') {
        const close = readBacktickIn(src, j + 1)
        if (close === -1) return null
        hasAnyCommandSub = true
        text += src.slice(j, close + 1)
        j = close + 1
      } else {
        text += d
        j++
      }
    }
    if (j >= src.length) return null
    return { end: j, text, hasAnyCommandSub, hasArithCommandSub }
  }

  // Parse arithmetic expansion $((...)) starting right after `$((`, scanning nested `$(...)`,
  // backticks, nested `$((...))`, and rejecting `$((cmd); ...)` subshell ambiguity.
  const readArithmeticIn = (
    src: string,
    start: number,
  ): { end: number; hasCommandSub: boolean } | null => {
    let parenDepth = 0
    let hasCommandSub = false
    let k = start
    while (k < src.length) {
      const ch = src[k]!
      const nextCh = src[k + 1]
      if (ch === '\\' && shell === 'posix') {
        if (nextCh === undefined) return null
        k += 2
        continue
      }
      if (ch === "'") {
        const close = src.indexOf("'", k + 1)
        if (close === -1) return null
        k = close + 1
        continue
      }
      if (ch === '"') {
        const dq = readDoubleQuotedIn(src, k + 1)
        if (dq === null) return null
        if (dq.hasAnyCommandSub) hasCommandSub = true
        k = dq.end + 1
        continue
      }
      if (ch === '$' && nextCh === '(') {
        if (src[k + 2] === '(') {
          const nested = readArithmeticIn(src, k + 3)
          if (nested === null) return null
          if (nested.hasCommandSub) hasCommandSub = true
          k = nested.end + 1
          continue
        }
        const close = readDollarParenIn(src, k + 2)
        if (close === -1) return null
        hasCommandSub = true
        k = close + 1
        continue
      }
      if (ch === '`') {
        const close = readBacktickIn(src, k + 1)
        if (close === -1) return null
        hasCommandSub = true
        k = close + 1
        continue
      }
      if (ch === '(') {
        parenDepth++
        k++
        continue
      }
      if (ch === ')') {
        if (parenDepth === 0) {
          if (nextCh === ')') return { end: k + 1, hasCommandSub }
          return null
        }
        parenDepth--
        k++
        continue
      }
      k++
    }
    return null
  }

  // Scan an unquoted heredoc body for command, arithmetic, and active parameter expansions.
  // Quotes inside an unquoted heredoc are literal and do not suppress shell expansion.
  const scanUnquotedHeredocBody = (body: string): boolean => {
    let k = 0
    while (k < body.length) {
      const ch = body[k]!
      const nextCh = body[k + 1]
      if (ch === '\\' && shell === 'posix' && nextCh !== undefined) {
        if (nextCh === '$' || nextCh === '`' || nextCh === '\\' || nextCh === '\n') {
          k += 2
          continue
        }
      }
      if (ch === '$' && nextCh === '(') {
        if (body[k + 2] === '(') {
          const arith = readArithmeticIn(body, k + 3)
          if (arith === null) return false
          if (arith.hasCommandSub) hasHiddenExpansion = true
          k = arith.end + 1
          continue
        }
        const close = readDollarParenIn(body, k + 2)
        if (close === -1) return false
        hasHiddenExpansion = true
        k = close + 1
        continue
      }
      if (ch === '`') {
        const close = readBacktickIn(body, k + 1)
        if (close === -1) return false
        hasHiddenExpansion = true
        k = close + 1
        continue
      }
      if (ch === '$' && nextCh === '{') {
        let braceDepth = 1
        k += 2
        while (k < body.length && braceDepth > 0) {
          const bc = body[k]!
          const bn = body[k + 1]
          if (bc === '\\' && shell === 'posix' && bn !== undefined) {
            k += 2
            continue
          }
          if (bc === '$' && bn === '(') {
            if (body[k + 2] === '(') {
              const arith = readArithmeticIn(body, k + 3)
              if (arith === null) return false
              if (arith.hasCommandSub) hasHiddenExpansion = true
              k = arith.end + 1
              continue
            }
            const close = readDollarParenIn(body, k + 2)
            if (close === -1) return false
            hasHiddenExpansion = true
            k = close + 1
            continue
          }
          if (bc === '`') {
            const close = readBacktickIn(body, k + 1)
            if (close === -1) return false
            hasHiddenExpansion = true
            k = close + 1
            continue
          }
          if (bc === '@' || bc === '[' || bc === '=') {
            hasHiddenExpansion = true
          }
          if (bc === '{') braceDepth++
          else if (bc === '}') braceDepth--
          k++
        }
        if (braceDepth !== 0) return false
        continue
      }
      k++
    }
    return true
  }

  let i = 0
  while (i < command.length) {
    const c = command[i]!
    const next = command[i + 1]

    if (groups) {
      if (c === ' ' || c === '\t' || c === '\n') endWord()
      // Nothing but redirections may follow a subshell.
      if (group !== undefined && words.at(-1) !== '()') return unparseableResult()
      if (word === null && words.at(-1) === 'in' && words.at(-3) === 'case') {
        if (!words.slice(0, -3).every((lead) => GROUP_LEADS.has(lead))) return unparseableResult()
        if (!endClause(';')) return unparseableResult()
        caseDepth++
        atPattern = true
      }
      if (atPattern && !/\s/.test(c)) {
        atPattern = false
        if (/^esac(?![\w-])/.test(command.slice(i, i + 5))) {
          caseDepth--
        } else {
          CASE_PATTERN.lastIndex = i
          const pattern = CASE_PATTERN.exec(command)
          if (!pattern) return unparseableResult()
          i += pattern[0].length
          continue
        }
      }
      if (c === ';' && (next === ';' || next === '&') && caseDepth > 0) {
        if (!endClause(';')) return unparseableResult()
        i += command[i + 2] === '&' ? 3 : 2
        atPattern = true
        continue
      }
      if (c === '(' && word === null && next !== '(' && atCommand()) {
        const close = readDollarParenIn(command, i + 1)
        if (close === -1) return unparseableResult()
        group = substitutions.pop()!
        // A comment or a here-document may hold a parenthesis that closes nothing.
        if (/(?:^|[\s;])#|<</.test(group)) return unparseableResult()
        words.push('()')
        i = close + 1
        continue
      }
      if (c === '<' && next === '(' && !wordQuoted) {
        const close = readDollarParenIn(command, i + 2)
        if (close === -1 || /(?:^|[\s;])#|<</.test(substitutions.at(-1)!)) {
          return unparseableResult()
        }
        word = (word ?? '') + command.slice(i, close + 1)
        i = close + 1
        continue
      }
      const alone = next === undefined || /[\s;&|<>]/.test(next)
      if (word === null && alone && (c === '{' || c === '}') && atCommand()) {
        words.push(c)
        leading &&= GROUP_LEADS.has(c)
        i++
        continue
      }
      const defines =
        c === '(' && !wordQuoted && atCommand() && /^[A-Za-z_][\w-]*$/.test(word ?? '')
      if (defines && /^\(\s*\)\s*\{\s/.test(command.slice(i, i + 40))) {
        functions.push(word!)
        word = null
        i = command.indexOf(')', i) + 1
        continue
      }
      if (c === ')') return unparseableResult()
    }

    // At end of line, consume any queued heredocs in declaration order.
    if (c === '\n') {
      if (!endClause(';')) return unparseableResult()
      i++
      while (pendingHeredocs.length > 0) {
        const heredoc = pendingHeredocs.shift()!
        const bodyLines: string[] = []
        let closed = false
        while (i < command.length) {
          const nl = command.indexOf('\n', i)
          const line = nl === -1 ? command.slice(i) : command.slice(i, nl)
          i = nl === -1 ? command.length : nl + 1
          const rawLine = line.endsWith('\r') ? line.slice(0, -1) : line
          const matched = heredoc.stripTabs
            ? rawLine.replace(/^\t+/, '') === heredoc.delimiter
            : rawLine === heredoc.delimiter
          if (matched) {
            closed = true
            break
          }
          bodyLines.push(rawLine)
        }
        if (!closed) return unparseableResult()
        const bodyText = bodyLines.join('\n')
        if (!heredoc.quoted && !scanUnquotedHeredocBody(bodyText)) {
          return unparseableResult()
        }
        const targetClause = clauses[heredoc.clauseIndex]
        if (targetClause) {
          targetClause.heredocBody =
            targetClause.heredocBody === null
              ? bodyText
              : `${targetClause.heredocBody}\n${bodyText}`
        }
      }
      continue
    }

    if (c === '\r') {
      i++
      continue
    }

    if (c === ' ' || c === '\t') {
      endWord()
      i++
      continue
    }

    // 注释：词首 # 忽略到行尾。
    if (c === '#' && word === null) {
      const nl = command.indexOf('\n', i)
      i = nl === -1 ? command.length : nl
      continue
    }

    // PowerShell structured clause-start constructs (`if`, `try`, `$var =`, and call operator `&`).
    if (ps && words.length === 0 && word === null && pendingRedirect === null) {
      if ((c === 'i' || c === 'I') && /^if(?=[\s(])/i.test(command.slice(i))) {
        const parsedIf = readPsIfClause(command, i)
        if (parsedIf === null) return unparseableResult()
        psIf = parsedIf.branches
        words.push('if')
        i = parsedIf.end
        continue
      }
      if ((c === 't' || c === 'T') && /^try(?=[\s{])/i.test(command.slice(i))) {
        const parsedTry = readPsTryClause(command, i)
        if (parsedTry === null) return unparseableResult()
        psTry = parsedTry.tryBlock
        words.push('try')
        i = parsedTry.end
        continue
      }
      if (c === '$' && PS_ASSIGN_LOOKAHEAD.test(command.slice(i))) {
        const parsedAssign = readPsAssignmentClause(command, i, substitutions)
        if (parsedAssign === null) return unparseableResult()
        psAssignment = parsedAssign.assignment
        words.push(parsedAssign.assignment.target, parsedAssign.assignment.operator)
        i = parsedAssign.end
        continue
      }
      if (c === '&' && next !== '&' && next !== '>') {
        // PowerShell call operator `&` fails closed.
        return unparseableResult()
      }
    }

    // Nothing but redirections or operators may follow a PowerShell structured clause or here-string.
    if (
      ps &&
      pendingRedirect === null &&
      (psHereString !== undefined ||
        psIf !== undefined ||
        psTry !== undefined ||
        psAssignment !== undefined) &&
      c !== '>' &&
      c !== '<' &&
      c !== '&' &&
      c !== '|' &&
      c !== ';' &&
      !(c >= '0' && c <= '9' && next === '>')
    ) {
      return unparseableResult()
    }

    // PowerShell here-strings (`@'...'@` / `@"..."@`).
    if (ps && word === null && c === '@' && (next === "'" || next === '"')) {
      const hs = readPsHereString(command, i, substitutions)
      if (hs === null) return unparseableResult()
      if (words.length === 0 && pendingRedirect === null) {
        psHereString = hs.hereString
      } else if (!hs.hereString.quoted && hs.hereString.hasExpansion) {
        hasPsExpandedHereStringArg = true
      }
      pushWord(hs.hereString.body, true)
      i = hs.end
      continue
    }

    // 单引号字面量。
    if (c === "'") {
      if (ps) {
        let j = i + 1
        let text = ''
        while (j < command.length) {
          if (command[j] === "'") {
            if (command[j + 1] === "'") {
              text += "'"
              j += 2
              continue
            }
            break
          }
          text += command[j]!
          j++
        }
        if (j >= command.length) return unparseableResult()
        word = (word ?? '') + text
        wordQuoted = true
        i = j + 1
        continue
      }
      const close = command.indexOf("'", i + 1)
      if (close === -1) return unparseableResult()
      word = (word ?? '') + command.slice(i + 1, close)
      wordQuoted = true
      i = close + 1
      continue
    }

    // 双引号字符串（提取其中的 $(...)、$((...)) 内嵌替换与反引号）。
    if (c === '"') {
      const dq = readDoubleQuotedIn(command, i + 1)
      if (dq === null) return unparseableResult()
      if (dq.hasArithCommandSub) hasHiddenExpansion = true
      word = (word ?? '') + dq.text
      wordQuoted = true
      i = dq.end + 1
      continue
    }

    // 反斜杠转义（POSIX）。
    if (c === '\\' && shell === 'posix') {
      if (next === '\n') {
        // 续行符。
        i += 2
        continue
      }
      if (next === undefined) return unparseableResult()
      word = (word ?? '') + next
      wordQuoted = true
      i += 2
      continue
    }

    // 裸命令替换 $(...) 或算术 $((...))。
    if (c === '$' && next === '(') {
      if (!ps && command[i + 2] === '(') {
        const arith = readArithmeticIn(command, i + 3)
        if (arith === null) return unparseableResult()
        if (arith.hasCommandSub) hasHiddenExpansion = true
        word = (word ?? '') + command.slice(i, arith.end + 1)
        i = arith.end + 1
        continue
      }
      const close = readDollarParenIn(command, i + 2)
      if (close === -1) return unparseableResult()
      word = (word ?? '') + command.slice(i, close + 1)
      i = close + 1
      continue
    }

    // Backtick: PowerShell escape / line continuation, or POSIX command substitution.
    if (c === '`') {
      if (ps) {
        if (next === '\n') {
          i += 2
          continue
        }
        if (next === '\r' && command[i + 2] === '\n') {
          i += 3
          continue
        }
        if (next === undefined) return unparseableResult()
        word = (word ?? '') + next
        wordQuoted = true
        i += 2
        continue
      }
      const close = readBacktickIn(command, i + 1)
      if (close === -1) return unparseableResult()
      word = (word ?? '') + command.slice(i, close + 1)
      i = close + 1
      continue
    }

    // Redirections and process substitutions (`<`, `>`, `<(...)`, `>(...)`) anywhere outside quotes.
    if (c === '>' || c === '<') {
      // Process substitution `<(...)` / `>(...)` anywhere outside quotes fails closed.
      if (next === '(') return unparseableResult()
      // Read-write `<>` and input fd duplication `<&` fail closed.
      if (c === '<' && (next === '>' || next === '&')) return unparseableResult()

      let fd: string | null = null
      if (pendingRedirect === null && word !== null && !wordQuoted && /^\d+$/.test(word)) {
        fd = word
        word = null
      } else {
        if (pendingRedirect !== null && word === null) return unparseableResult()
        endWord()
      }

      if (c === '>' && next === '&') {
        const targetFd = command[i + 2]
        const afterTarget = command[i + 3]
        const atBoundary = afterTarget === undefined || /[\s;&|)\n\r]/.test(afterTarget)
        if (
          (fd === null || fd === '1' || fd === '2') &&
          (targetFd === '1' || targetFd === '2' || targetFd === '-') &&
          atBoundary
        ) {
          i += 3
          continue
        }
        if (fd !== null) return unparseableResult()
        pendingRedirect = 'write'
        i += 2
        continue
      }
      if (c === '>') {
        if (next === '>' || next === '|') i += 2
        else i += 1
        pendingRedirect = 'write'
        continue
      }
      if (fd !== null && fd !== '0') return unparseableResult()
      if (next === '<') {
        if (command[i + 2] === '<') {
          i += 3
          pendingRedirect = 'read'
          continue
        }
        pendingHeredocStripTabs = command[i + 2] === '-'
        i += pendingHeredocStripTabs ? 3 : 2
        pendingRedirect = 'heredoc'
        continue
      }
      pendingRedirect = 'read'
      i += 1
      continue
    }

    // &>/file 或 &>>/file 重定向。
    if (c === '&' && next === '>') {
      if (pendingRedirect !== null && word === null) return unparseableResult()
      endWord()
      i += command[i + 2] === '>' ? 3 : 2
      pendingRedirect = 'write'
      continue
    }

    // 分隔符 &&、||、;、|、&。
    if (c === '&' || c === '|' || c === ';') {
      if (c === '&' && next === '&') {
        if (!endClause('&&')) return unparseableResult()
        i += 2
        continue
      }
      if (c === '&') {
        // 单个 & 后台执行。
        if (!endClause('&')) return unparseableResult()
        i += 1
        continue
      }
      if (c === '|' && next === '|') {
        if (!endClause('||')) return unparseableResult()
        i += 2
        continue
      }
      if (c === '|' && next === '&') {
        if (!endClause('|')) return unparseableResult()
        i += 2
        continue
      }
      if (c === '|') {
        if (!endClause('|')) return unparseableResult()
        i += 1
        continue
      }
      if (c === ';') {
        if (next === ';') return unparseableResult()
        if (!endClause(';')) return unparseableResult()
        i += 1
        continue
      }
    }

    // PowerShell script block `{ ... }` passed as an argument to a command (e.g. `Where-Object { ... }`).
    if (
      ps &&
      c === '{' &&
      pendingRedirect === null &&
      ((word === null && words.length > 0) ||
        (word !== null && !wordQuoted && !word.endsWith('$') && !word.endsWith('@')))
    ) {
      if (word !== null) endWord()
      const close = readPsBalanced(command, i + 1, '{', '}')
      if (close === -1) return unparseableResult()
      ;(psScriptBlocks ??= []).push(command.slice(i + 1, close))
      pushWord('{...}', false)
      i = close + 1
      continue
    }

    // 子 shell / 代码块分组 / 函数定义（() { ... }）：保守标记不可安全解析。
    if ((c === '(' || c === ')' || c === '{' || c === '}') && word === null) {
      return unparseableResult()
    }
    if (c === '(' && next === ')') {
      // 函数定义 foo()。
      return unparseableResult()
    }

    if (c === '=' && !wordQuoted) wordAssigns = true
    word = (word ?? '') + c
    i++
  }

  const cutShort = group !== undefined && word !== null
  if (cutShort || !endClause(';') || pendingHeredocs.length > 0 || caseDepth > 0 || atPattern) {
    return unparseableResult()
  }
  return result(false)
}
