// PowerShell policy evaluation for Antigravity Auto mode:
// safely evaluates script blocks (`{ ... }`), here-strings (`@'...'@` / `@"..."@`),
// `if`/`elseif`/`else` conditionals, `try`/`catch`/`finally` blocks, `$var =` / `$env:VAR =`
// assignments, and PowerShell file/network/system cmdlets while staying strictly fail-closed.

import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { Shell } from '../command-safety'
import { t } from '../i18n'
import { SAFE_ENV_VAR } from './agy-shell-variables'
import { readPsBalanced, skipPsSingleQuoted } from './powershell-lex'
import {
  parseShellCommand,
  type ParsedCommand,
  type PowerShellAssignment,
  type PowerShellConditionalBranch,
  type PowerShellHereString,
  type PowerShellTryBlock,
} from './shell-command'

export interface PowerShellVerdict {
  safe: boolean
  risk: 'safe' | 'risky' | 'destructive'
  reason?: string
  grantPrefix?: readonly string[] | null
}

export interface PowerShellEvalContext {
  readonly cwd: string | null
  readonly workspace?: string | null
  readonly platform?: Platform
  readonly shell?: Shell
  readonly homeDir?: string
  readonly tempDirs?: readonly string[]
  readonly agentHome?: string
}

export interface PowerShellEvalDeps<Ctx extends PowerShellEvalContext> {
  evaluateCommand: (command: string, ctx: Ctx, depth: number) => PowerShellVerdict
  evaluateClauseWords: (
    words: readonly string[],
    heredocBody: string | null,
    ctx: Ctx,
    depth: number,
  ) => PowerShellVerdict
  commandBaseName: (word: string) => string
  worseVerdict: (a: PowerShellVerdict, b: PowerShellVerdict) => PowerShellVerdict
  isSensitiveReadPath: (
    rawPath: string,
    cwd: string | null,
    platform: Platform,
    home: string,
    workspace?: string | null,
  ) => boolean
  isSensitiveWritePath: (
    rawPath: string,
    cwd: string | null,
    platform: Platform,
    home: string,
    agentHome?: string,
    workspace?: string | null,
  ) => { sensitive: boolean; label: string }
  isInSafeWriteArea: (rawPath: string, ctx: Ctx) => boolean
  isCoreProjectPath: (
    rawPath: string,
    cwd: string | null,
    platform: Platform,
    home: string,
    workspace?: string | null,
  ) => boolean
  workspaceOf: (ctx: Ctx) => string | null
  folderChangeOf: (words: readonly string[], shell: Shell) => unknown
}

const SAFE_VERDICT: PowerShellVerdict = { safe: true, risk: 'safe' }

/** PowerShell cmdlets that may safely host `{ ... }` script blocks when their bodies are safe. */
const SAFE_SCRIPT_BLOCK_HOSTS = new Set([
  'where-object',
  'where',
  '?',
  'foreach-object',
  'foreach',
  '%',
  'select-object',
  'select',
  'sort-object',
  'sort',
  'group-object',
  'group',
  'format-table',
  'ft',
  'format-list',
  'fl',
  'measure-command',
  'tee-object',
  'tee',
])

/** PowerShell cmdlets that delete or uninstall items (always destructive). */
const PS_DESTRUCTIVE_CMDLETS = new Set([
  'clear-itemproperty',
  'clp',
  'uninstall-module',
  'uninstall-package',
  'uninstall-script',
])

/** PowerShell / Windows commands that mutate system policy, services, ACLs, or firewall (destructive). */
const PS_SYSTEM_MUTATION_CMDLETS = new Set([
  'set-acl',
  'set-executionpolicy',
  'stop-service',
  'spsv',
  'restart-service',
  'suspend-service',
  'set-service',
  'new-service',
  'remove-service',
  'set-netfirewallprofile',
  'disable-netfirewallrule',
  'remove-netfirewallrule',
  'new-netfirewallrule',
  'set-mppreference',
  'add-mppreference',
  'register-scheduledtask',
  'unregister-scheduledtask',
  'set-scheduledtask',
  'schtasks',
  'netsh',
  'bcdedit',
  'vssadmin',
  'wmic',
  'cipher',
  'attrib',
])

/** PowerShell opaque / code-execution / alias-or-variable-mutating cmdlets (always prompt). */
const PS_OPAQUE_CMDLETS = new Set([
  'start-process',
  'saps',
  'start',
  'invoke-item',
  'ii',
  'add-type',
  'import-module',
  'ipmo',
  'install-module',
  'install-script',
  'install-package',
  'start-job',
  'sajb',
  'start-threadjob',
  'enter-pssession',
  'etsn',
  'new-pssession',
  'nsn',
  'set-variable',
  'sv',
  'new-variable',
  'nv',
  'remove-variable',
  'rv',
  'clear-variable',
  'clv',
  'set-alias',
  'sal',
  'new-alias',
  'nal',
  'remove-alias',
  'new-object',
  'start-bitstransfer',
])

/** PowerShell file-read cmdlets whose path arguments must pass sensitive-read checks. */
const PS_FILE_READ_CMDLETS = new Set([
  'get-content',
  'gc',
  'type',
  'select-string',
  'sls',
  'import-csv',
  'import-clixml',
  'import-psdatafile',
  'get-filehash',
  'get-item',
  'gi',
  'get-itemproperty',
  'gp',
  'get-itempropertyvalue',
  'gpv',
  'get-childitem',
  'gci',
  'dir',
])

/** PowerShell file-write / copy / move / rename cmdlets. */
const PS_FILE_WRITE_CMDLETS = new Set([
  'set-content',
  'sc',
  'add-content',
  'ac',
  'out-file',
  'export-csv',
  'export-clixml',
  'tee-object',
  'new-item',
  'ni',
  'set-item',
  'si',
  'set-itemproperty',
  'sp',
  'new-itemproperty',
  'copy-item',
  'cpi',
  'copy',
  'move-item',
  'mi',
  'move',
  'rename-item',
  'rni',
  'ren',
])

/** PowerShell network cmdlets (evaluated like curl/wget; GET read-only is safe). */
export const PS_NETWORK_CMDLETS = new Set(['invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm'])

/** Interpreters that execute code read from stdin or arguments. */
const CODE_EXEC_HEADS = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'mksh',
  'ash',
  'yash',
  'csh',
  'tcsh',
  'cmd',
  'pwsh',
  'powershell',
  'node',
  'nodejs',
  'tsx',
  'ts-node',
  'bun',
  'deno',
  'perl',
  'ruby',
  'php',
  'invoke-expression',
  'iex',
  'invoke-command',
  'icm',
])
const PYTHON_HEAD_RE = /^(?:python|pypy)[\d.]*$|^py$/

/** Benign display/filter cmdlets that may inspect an unknown local PowerShell variable safely. */
const PS_SAFE_UNKNOWN_VAR_CONSUMERS = new Set([
  'write-output',
  'write-host',
  'echo',
  'format-table',
  'ft',
  'format-list',
  'fl',
  'select-object',
  'select',
  'measure-object',
  'measure',
  'sort-object',
  'sort',
  'where-object',
  'where',
  '?',
  'convertto-json',
  'out-string',
])

/** PowerShell special / automatic / safety-critical local variable names (lowercase). */
const PS_PROTECTED_LOCAL_VARS = new Set([
  'psdefaultparametervalues',
  'executioncontext',
  'profile',
  'psmoduleautoloadingpreference',
  'confirmpreference',
  'whatifpreference',
  'host',
  'myinvocation',
  'psboundparameters',
  'pscmdlet',
  'psscriptroot',
  'pscommandpath',
  'pwd',
  'home',
  'input',
  'args',
  '_',
  'psitem',
  'matches',
  'lastexitcode',
  'error',
  'stacktrace',
  'maximumfunctioncount',
  'maximumvariablecount',
  'ofs',
  'outputencoding',
  'consolefilename',
])

const PS_PROVIDER_DRIVE_RE = /^(?:hk(?:lm|cu|cr|u|cc)|registry|env|function|alias|cert|variable):/i
const CLOUD_METADATA_RE =
  /169\.254\.169\.254|metadata\.google\.internal|metadata\.goog|100\.100\.100\.200/i
const PS_SPLAT_ARG_RE = /^@[A-Za-z_][A-Za-z0-9_]*$/
const PS_BINOP_RE =
  /^-(?:[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|is|isnot|replace|split)|and|or|xor|join|band|bor|bxor|bnot|f)(?![A-Za-z0-9_-])/i
const PS_VAR_ATOM_RE =
  /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|(?:env:)?[A-Za-z_][A-Za-z0-9_]*)(?:\.[A-Za-z_][A-Za-z0-9_]*)*/i
const PS_INDEX_RE = /^\[(?:-?\d+|'[^']*')\]/
const PS_NUMBER_RE = /^(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:kb|mb|gb|tb|pb)?)(?![A-Za-z0-9_])/i

/**
 * Validates that `raw` is a pure, side-effect-free PowerShell value or filter expression
 * (property reads like `$_.Name -match 'json'`, `$_.Exception.Message`, `$files.Count`, literals,
 * comparisons, and logical operators). Strictly rejects method calls (`$_.Delete()`), static .NET
 * calls (`[System.IO.File]::Delete(...)`), casts, assignments, subexpressions `$(...)`, call
 * operators, and commands.
 */
export function isSafePowerShellExpression(raw: string): boolean {
  const src = raw.trim()
  if (src === '') return false
  type Token = 'ATOM' | 'UNARY' | 'BINOP'
  const tokens: Token[] = []
  let i = 0

  while (i < src.length) {
    const ch = src[i]!
    if (/\s/.test(ch)) {
      i++
      continue
    }

    if (ch === "'") {
      const next = skipPsSingleQuoted(src, i)
      if (next === -1) return false
      tokens.push('ATOM')
      i = next
      continue
    }

    if (ch === '"') {
      let j = i + 1
      let closed = false
      while (j < src.length) {
        const d = src[j]!
        if (d === '`') {
          if (j + 1 >= src.length) return false
          j += 2
          continue
        }
        if (d === '$' && src[j + 1] === '(') {
          // Reject embedded `$(...)` so full command evaluation inspects it.
          return false
        }
        if (d === '"') {
          if (src[j + 1] === '"') {
            j += 2
            continue
          }
          j++
          closed = true
          break
        }
        j++
      }
      if (!closed) return false
      tokens.push('ATOM')
      i = j
      continue
    }

    if (ch === '!' && src[i + 1] !== '=') {
      tokens.push('UNARY')
      i++
      continue
    }

    if (/^-not(?![A-Za-z0-9_-])/i.test(src.slice(i))) {
      tokens.push('UNARY')
      i += 4
      continue
    }

    const binop = PS_BINOP_RE.exec(src.slice(i))
    if (binop) {
      tokens.push('BINOP')
      i += binop[0].length
      continue
    }

    if (ch === '$' && src[i + 1] !== '(') {
      const m = PS_VAR_ATOM_RE.exec(src.slice(i))
      if (!m) return false
      i += m[0].length
      // Allow simple numeric/quoted-string indexing (e.g. `$arr[0].Name`), never method calls `(...)`.
      while (src[i] === '[') {
        const idx = PS_INDEX_RE.exec(src.slice(i))
        if (!idx) return false
        i += idx[0].length
        const prop = /^(?:\.[A-Za-z_][A-Za-z0-9_]*)+/.exec(src.slice(i))
        if (prop) i += prop[0].length
      }
      // Reject method invocations like `$_.Delete()` or `$a.b ()` and property assignments.
      let look = i
      while (look < src.length && (src[look] === ' ' || src[look] === '\t')) look++
      if (src[i] === '(' || src[look] === '(') return false
      if (src[look] === '=' || (src[look] === '+' && src[look + 1] === '+')) return false
      tokens.push('ATOM')
      continue
    }

    if (ch === '(') {
      // Only allow grouping parens where an atom is expected (never after another atom).
      if (tokens.at(-1) === 'ATOM') return false
      const close = readPsBalanced(src, i + 1, '(', ')')
      if (close === -1) return false
      if (!isSafePowerShellExpression(src.slice(i + 1, close))) return false
      i = close + 1
      // Reject method call on grouped result, e.g. `($x).Delete()`.
      if (src[i] === '.') return false
      tokens.push('ATOM')
      continue
    }

    if (
      (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%') &&
      src[i + 1] !== '='
    ) {
      if ((ch === '+' && src[i + 1] === '+') || (ch === '-' && src[i + 1] === '-')) return false
      const prev = tokens.at(-1)
      if (ch === '-' && (prev === undefined || prev === 'BINOP' || prev === 'UNARY')) {
        const num = PS_NUMBER_RE.exec(src.slice(i + 1))
        if (num) {
          tokens.push('ATOM')
          i += 1 + num[0].length
          continue
        }
        return false
      }
      tokens.push('BINOP')
      i++
      continue
    }

    if (ch === ',') {
      tokens.push('BINOP')
      i++
      continue
    }

    const num = PS_NUMBER_RE.exec(src.slice(i))
    if (num) {
      tokens.push('ATOM')
      i += num[0].length
      continue
    }

    return false
  }

  // Validate grammar: (UNARY* ATOM) (BINOP UNARY* ATOM)*
  if (tokens.length === 0) return false
  let expectAtom = true
  for (const tok of tokens) {
    if (expectAtom) {
      if (tok === 'UNARY') continue
      if (tok === 'ATOM') {
        expectAtom = false
        continue
      }
      return false
    }
    if (tok === 'BINOP') {
      expectAtom = true
      continue
    }
    return false
  }
  return !expectAtom
}

/**
 * Validates parsed words of a PowerShell expression clause (where quotes were already stripped by
 * `parseShellCommand`), such as `['$n', '-match', 'json']` or `['$_.Length', '-gt', '0']`.
 * Requires the expression to begin with a variable/property read (or `-not`/`!` before one),
 * rejects method calls / static .NET calls / assignments / shell syntax, and only permits
 * PowerShell comparison, logical, or arithmetic operators between operands.
 */
function isSafePowerShellWords(words: readonly string[]): boolean {
  if (words.length === 0) return false
  let i = 0
  while (i < words.length && (words[i] === '!' || /^-not$/i.test(words[i]!))) i++
  if (i >= words.length) return false
  const first = words[i]!
  if (!PS_VAR_ATOM_RE.test(first)) return false
  // Ensure the entire first token is a valid variable/property/simple-index chain without `(`.
  const afterVar = first.replace(PS_VAR_ATOM_RE, '')
  if (
    afterVar !== '' &&
    !/^(?:\[(?:-?\d+|'[^']*')\](?:\.[A-Za-z_][A-Za-z0-9_]*)*)+$/.test(afterVar)
  ) {
    return false
  }
  i++
  while (i < words.length) {
    const op = words[i]!
    const isBinop =
      PS_BINOP_RE.test(op) || op === '+' || op === '-' || op === '*' || op === '/' || op === '%'
    if (!isBinop) return false
    i++
    while (i < words.length && (words[i] === '!' || /^-not$/i.test(words[i]!))) i++
    if (i >= words.length) return false
    const val = words[i]!
    if (/[(){}&;=<>`:]/.test(val) && !PS_VAR_ATOM_RE.test(val)) return false
    if (val.includes('(') || val.includes('::')) return false
    i++
  }
  return true
}

/** Expands known PowerShell environment/location variables in a path; returns null if any `$` remains. */
export function expandPowerShellPath(raw: string, ctx: PowerShellEvalContext): string | null {
  const home = ctx.homeDir ?? os.homedir()
  const temp = ctx.tempDirs?.[0] ?? os.tmpdir()
  const expanded = raw.replace(
    /\$(?:\{(env:USERPROFILE|env:HOME|env:TEMP|env:TMP|HOME|PWD)\}|(env:USERPROFILE|env:HOME|env:TEMP|env:TMP|HOME|PWD)(?![A-Za-z0-9_]))/gi,
    (whole, braced?: string, bare?: string) => {
      const name = (braced ?? bare ?? '').toLowerCase()
      if (name === 'env:userprofile' || name === 'env:home' || name === 'home') return home
      if (name === 'pwd') return ctx.cwd ?? whole
      if (name === 'env:temp' || name === 'env:tmp') return temp
      return whole
    },
  )
  return /[$`]/.test(expanded) ? null : expanded
}

function isCodeExecHead(head: string): boolean {
  return CODE_EXEC_HEADS.has(head) || PYTHON_HEAD_RE.test(head)
}

function substitutePsVars(text: string, known: ReadonlyMap<string, string>): string {
  if (known.size === 0 || !text.includes('$')) return text
  return text.replace(
    /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(?![A-Za-z0-9_:])/g,
    (whole, braced?: string, bare?: string) => {
      const key = (braced ?? bare ?? '').toLowerCase()
      const value = known.get(key)
      return value !== undefined ? value : whole
    },
  )
}

function mentionsUnknownPsVar(text: string, unknown: ReadonlySet<string>): boolean {
  if (unknown.size === 0 || !text.includes('$')) return false
  const re = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(?![A-Za-z0-9_:])/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const key = (m[1] ?? m[2] ?? '').toLowerCase()
    if (unknown.has(key)) return true
  }
  return false
}

/** Resolves simple static PowerShell assignment values (string literals, here-strings, `Join-Path`). */
function resolvePowerShellStaticValue(
  assignment: PowerShellAssignment,
  known: ReadonlyMap<string, string>,
  ctx: PowerShellEvalContext,
): string | null {
  if (assignment.operator !== '=') return null
  if (assignment.hereString) {
    return assignment.hereString.hasExpansion ? null : assignment.hereString.body
  }
  const substituted = substitutePsVars(assignment.value, known)
  const parsed = parseShellCommand(substituted, 'powershell', { powershellConstructs: true })
  if (
    parsed.unparseable ||
    parsed.hasHiddenExpansion ||
    parsed.substitutions.length > 0 ||
    parsed.clauses.length !== 1
  ) {
    return null
  }
  const clause = parsed.clauses[0]!
  if (
    clause.writeRedirects.length > 0 ||
    clause.readRedirects.length > 0 ||
    clause.psScriptBlocks ||
    clause.psIf ||
    clause.psTry ||
    clause.psAssignment
  ) {
    return null
  }
  if (clause.psHereString) {
    return clause.psHereString.hasExpansion ? null : clause.psHereString.body
  }
  if (clause.words.length === 1) {
    const raw = clause.words[0]!
    // Accept quoted string literals or expanded path expressions only (never bare commands).
    if (/^['"]/.test(assignment.value.trim()) || /\$env:|\$HOME|\$PWD/i.test(assignment.value)) {
      return expandPowerShellPath(raw, ctx)
    }
    return null
  }
  if (clause.words[0]?.toLowerCase() === 'join-path') {
    const segments: string[] = []
    const args = clause.words.slice(1)
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (/^-(?:path|childpath|additionalchildpath)$/i.test(arg)) {
        const next = args[++i]
        if (next === undefined) return null
        segments.push(next)
        continue
      }
      const colonVal = /^-(?:path|childpath|additionalchildpath):(.+)$/i.exec(arg)
      if (colonVal) {
        segments.push(colonVal[1]!)
        continue
      }
      if (/^-(?:resolve)$/i.test(arg)) continue
      if (arg.startsWith('-')) return null
      segments.push(arg)
    }
    if (segments.length === 0) return null
    const expanded: string[] = []
    for (const seg of segments) {
      const resolved = expandPowerShellPath(seg, ctx)
      if (resolved === null || /[*?]/.test(resolved)) return null
      expanded.push(resolved)
    }
    const platform = ctx.platform ?? (process.platform as Platform)
    return platform === 'win32' ? path.win32.join(...expanded) : path.posix.join(...expanded)
  }
  return null
}

/** Splits a PowerShell conditional expression on top-level `-and` / `-or`. */
function splitPsLogicalCondition(raw: string): string[] | null {
  const parts: string[] = []
  let start = 0
  let i = 0
  let parenDepth = 0
  while (i < raw.length) {
    const ch = raw[i]!
    if (ch === "'") {
      const end = skipPsSingleQuoted(raw, i)
      if (end === -1) return null
      i = end
      continue
    }
    if (ch === '"') {
      let j = i + 1
      while (j < raw.length && raw[j] !== '"') {
        if (raw[j] === '`') j += 2
        else j++
      }
      if (j >= raw.length) return null
      i = j + 1
      continue
    }
    if (ch === '(') {
      parenDepth++
      i++
      continue
    }
    if (ch === ')') {
      parenDepth--
      if (parenDepth < 0) return null
      i++
      continue
    }
    if (parenDepth === 0 && (i === 0 || /\s/.test(raw[i - 1]!))) {
      const m = /^-(?:and|or)(?=\s|\()/i.exec(raw.slice(i))
      if (m) {
        parts.push(raw.slice(start, i).trim())
        i += m[0].length
        start = i
        continue
      }
    }
    i++
  }
  if (parenDepth !== 0) return null
  parts.push(raw.slice(start).trim())
  return parts.length > 1 ? parts : null
}

/** Unwraps matching outer `(...)` and leading `-not` / `!` on a PowerShell condition. */
function unwrapPsCondition(raw: string): string | null {
  let text = raw.trim()
  for (let guard = 0; guard < 8; guard++) {
    if (text === '') return null
    if (/^-not(?=\s|\()/i.test(text)) {
      text = text.slice(4).trim()
      continue
    }
    if (text.startsWith('!') && !text.startsWith('!=')) {
      text = text.slice(1).trim()
      continue
    }
    if (text.startsWith('(')) {
      const close = readPsBalanced(text, 1, '(', ')')
      if (close === text.length - 1) {
        text = text.slice(1, -1).trim()
        continue
      }
    }
    break
  }
  return text === '' ? null : text
}

/** Evaluates a PowerShell `if`/`elseif` condition expression. */
function evaluatePowerShellCondition<Ctx extends PowerShellEvalContext>(
  rawCondition: string,
  ctx: Ctx,
  depth: number,
  known: ReadonlyMap<string, string>,
  unknown: ReadonlySet<string>,
  deps: PowerShellEvalDeps<Ctx>,
): PowerShellVerdict {
  if (depth > 6) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    }
  }
  const substituted = substitutePsVars(rawCondition, known)
  const unwrapped = unwrapPsCondition(substituted)
  if (unwrapped === null) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    }
  }
  if (isSafePowerShellExpression(unwrapped)) return SAFE_VERDICT

  const parts = splitPsLogicalCondition(unwrapped)
  if (parts) {
    let verdict: PowerShellVerdict = SAFE_VERDICT
    for (const part of parts) {
      verdict = deps.worseVerdict(
        verdict,
        evaluatePowerShellCondition(part, ctx, depth + 1, known, unknown, deps),
      )
    }
    return verdict
  }

  return evaluatePowerShellBlock(unwrapped, ctx, depth + 1, known, unknown, deps)
}

/** Extracts path arguments from a PowerShell file-read cmdlet invocation. */
function extractPsReadPaths(head: string, args: readonly string[]): string[] {
  const paths: string[] = []
  const skipValueFlags =
    /^-(?:pattern|filter|include|exclude|encoding|totalcount|head|first|last|tail|readcount|depth|context|delimiter|header|algorithm|attributes|erroraction|ea|errorvariable|ev|warningaction|wa|outvariable|ov|pipelinevariable|pv|stream)$/i
  const pathValueFlags = /^-(?:path|literalpath|lp|file)$/i
  const pathColonFlag = /^-(?:path|literalpath|lp|file):(.+)$/i

  // For Select-String, the first positional argument is `-Pattern` unless `-Pattern` was passed.
  const hasExplicitPattern = args.some((a) => /^-pattern(?::|$)/i.test(a))
  let skippedSelectStringPattern =
    !(head === 'select-string' || head === 'sls') || hasExplicitPattern

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const colon = pathColonFlag.exec(arg)
    if (colon) {
      paths.push(colon[1]!)
      continue
    }
    if (pathValueFlags.test(arg)) {
      const val = args[++i]
      if (val !== undefined) paths.push(val)
      continue
    }
    if (skipValueFlags.test(arg)) {
      i++
      continue
    }
    if (arg.startsWith('-')) continue
    if (!skippedSelectStringPattern) {
      skippedSelectStringPattern = true
      continue
    }
    paths.push(arg)
  }
  return paths
}

/** Evaluates PowerShell file-write, copy, move, and rename cmdlets. */
function evaluatePsFileWrite<Ctx extends PowerShellEvalContext>(
  head: string,
  args: readonly string[],
  ctx: Ctx,
  deps: PowerShellEvalDeps<Ctx>,
): PowerShellVerdict {
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const workspace = deps.workspaceOf(ctx)

  const checkWriteTarget = (raw: string): PowerShellVerdict => {
    if (PS_PROVIDER_DRIVE_RE.test(raw)) {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.sensitiveWrite', { target: raw }),
        grantPrefix: null,
      }
    }
    const expanded = expandPowerShellPath(raw, ctx)
    if (expanded === null) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.outsideWrite', { target: raw }),
        grantPrefix: null,
      }
    }
    const sensitive = deps.isSensitiveWritePath(
      expanded,
      ctx.cwd,
      platform,
      home,
      ctx.agentHome,
      workspace,
    )
    if (sensitive.sensitive) {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.sensitiveWrite', { target: sensitive.label }),
        grantPrefix: null,
      }
    }
    if (!deps.isInSafeWriteArea(expanded, ctx)) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.outsideWrite', { target: raw }),
        grantPrefix: null,
      }
    }
    return SAFE_VERDICT
  }

  const checkReadSource = (raw: string, isMove: boolean): PowerShellVerdict => {
    const expanded = expandPowerShellPath(raw, ctx)
    if (expanded === null) {
      return {
        safe: false,
        risk: isMove ? 'destructive' : 'risky',
        reason: t('antigravity.auto.reason.sensitiveRead', { target: raw }),
        grantPrefix: null,
      }
    }
    if (isMove && deps.isCoreProjectPath(expanded, ctx.cwd, platform, home, workspace)) {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.moveCore', { target: raw }),
        grantPrefix: null,
      }
    }
    if (deps.isSensitiveReadPath(expanded, ctx.cwd, platform, home, workspace)) {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.sensitiveRead', { target: raw }),
        grantPrefix: null,
      }
    }
    return SAFE_VERDICT
  }

  const targets: string[] = []
  const sources: string[] = []
  const positional: string[] = []
  const isMove =
    head === 'move-item' ||
    head === 'mi' ||
    head === 'move' ||
    head === 'rename-item' ||
    head === 'rni' ||
    head === 'ren'
  const isCopy = head === 'copy-item' || head === 'cpi' || head === 'copy'
  const isPropertyWrite =
    head === 'set-itemproperty' || head === 'sp' || head === 'new-itemproperty'

  const skipValueFlags =
    /^-(?:value|encoding|width|delimiter|itemtype|type|propertytype|name|filter|include|exclude|credential|erroraction|ea|warningaction|wa|outvariable|ov|depth)$/i
  const targetFlags = /^-(?:filepath|file|destination|newname)$/i
  const targetColonFlag = /^-(?:filepath|file|destination|newname):(.+)$/i
  const pathFlags = /^-(?:path|literalpath|lp)$/i
  const pathColonFlag = /^-(?:path|literalpath|lp):(.+)$/i

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const tc = targetColonFlag.exec(arg)
    if (tc) {
      targets.push(tc[1]!)
      continue
    }
    if (targetFlags.test(arg)) {
      const val = args[++i]
      if (val !== undefined) targets.push(val)
      continue
    }
    const pc = pathColonFlag.exec(arg)
    if (pc) {
      if (isMove || isCopy) sources.push(pc[1]!)
      else targets.push(pc[1]!)
      continue
    }
    if (pathFlags.test(arg)) {
      const val = args[++i]
      if (val !== undefined) {
        if (isMove || isCopy) sources.push(val)
        else targets.push(val)
      }
      continue
    }
    if (skipValueFlags.test(arg)) {
      i++
      continue
    }
    if (arg.startsWith('-')) continue
    positional.push(arg)
  }

  if (isMove || isCopy) {
    if (sources.length === 0 && positional.length >= 1) sources.push(positional[0]!)
    if (targets.length === 0 && positional.length >= 2) targets.push(positional[1]!)
  } else if (targets.length === 0 && positional.length >= 1) {
    targets.push(positional[0]!)
  }

  if (targets.length === 0) {
    return {
      safe: false,
      risk: isPropertyWrite ? 'destructive' : 'risky',
      reason: t('antigravity.auto.reason.outsideWrite', { target: head }),
      grantPrefix: null,
    }
  }

  let verdict: PowerShellVerdict = SAFE_VERDICT
  for (const src of sources) verdict = deps.worseVerdict(verdict, checkReadSource(src, isMove))
  for (const dst of targets) verdict = deps.worseVerdict(verdict, checkWriteTarget(dst))
  return verdict
}

/** Evaluates PowerShell `Invoke-WebRequest` / `Invoke-RestMethod` (`iwr` / `irm`). */
function evaluatePsNetwork<Ctx extends PowerShellEvalContext>(
  head: string,
  args: readonly string[],
  ctx: Ctx,
  deps: PowerShellEvalDeps<Ctx>,
): PowerShellVerdict {
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const workspace = deps.workspaceOf(ctx)
  let verdict: PowerShellVerdict = SAFE_VERDICT

  for (const arg of args) {
    if (CLOUD_METADATA_RE.test(arg)) {
      return {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.sensitiveUrl'),
        grantPrefix: null,
      }
    }
  }

  const checkUri = (uri: string): void => {
    const trimmed = uri.trim()
    if (CLOUD_METADATA_RE.test(trimmed)) {
      verdict = deps.worseVerdict(verdict, {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.sensitiveUrl'),
        grantPrefix: null,
      })
      return
    }
    if (/[$`]/.test(trimmed)) {
      verdict = deps.worseVerdict(verdict, {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.complexCommand'),
        grantPrefix: null,
      })
      return
    }
    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(trimmed)?.[1]?.toLowerCase()
    if (scheme !== undefined && scheme !== 'http' && scheme !== 'https') {
      verdict = deps.worseVerdict(verdict, {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.sensitiveUrl'),
        grantPrefix: null,
      })
    }
  }

  const checkMethod = (rawMethod: string | undefined): void => {
    const upper = (rawMethod ?? '').trim().toUpperCase()
    if (upper === 'GET' || upper === 'HEAD') return
    if (upper === 'DELETE') {
      verdict = deps.worseVerdict(verdict, {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteWrite', { command: `${head} -Method DELETE` }),
        grantPrefix: null,
      })
      return
    }
    verdict = deps.worseVerdict(verdict, {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.remoteWrite', {
        command: upper ? `${head} -Method ${upper}` : head,
      }),
      grantPrefix: null,
    })
  }

  const checkOutFile = (raw: string | undefined): void => {
    const expanded = raw ? expandPowerShellPath(raw, ctx) : null
    if (expanded === null || expanded.trim() === '') {
      verdict = deps.worseVerdict(verdict, {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.outsideWrite', { target: raw ?? '' }),
        grantPrefix: null,
      })
      return
    }
    const sensitive = deps.isSensitiveWritePath(
      expanded,
      ctx.cwd,
      platform,
      home,
      ctx.agentHome,
      workspace,
    )
    if (sensitive.sensitive) {
      verdict = deps.worseVerdict(verdict, {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.sensitiveWrite', { target: sensitive.label }),
        grantPrefix: null,
      })
    } else if (!deps.isInSafeWriteArea(expanded, ctx)) {
      verdict = deps.worseVerdict(verdict, {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.outsideWrite', { target: raw ?? '' }),
        grantPrefix: null,
      })
    }
  }

  const checkInFile = (raw: string | undefined): void => {
    const expanded = raw ? expandPowerShellPath(raw, ctx) : null
    const sensitive =
      expanded === null ||
      deps.isSensitiveReadPath(expanded, ctx.cwd, platform, home, workspace) ||
      deps.isSensitiveWritePath(expanded, ctx.cwd, platform, home, ctx.agentHome, workspace)
        .sensitive
    verdict = deps.worseVerdict(verdict, {
      safe: false,
      risk: sensitive ? 'destructive' : 'risky',
      reason: sensitive
        ? t('antigravity.auto.reason.sensitiveRead', { target: raw ?? '' })
        : t('antigravity.auto.reason.remoteWrite', { command: head }),
      grantPrefix: null,
    })
  }

  const skipValueFlags =
    /^-(?:headers|contenttype|useragent|timeoutsec|maximumredirection|maximumretrycount|retryintervalsec|proxy|proxycredential|credential|websession|sessionvariable|statuscodevariable|responseheadersvariable|authentication|token|certificate|certificatethumbprint|erroraction|ea)$/i

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const colon = /^(-[A-Za-z]+):(.*)$/s.exec(arg)
    const flag = (colon ? colon[1]! : arg).toLowerCase()
    const attached = colon ? colon[2]! : undefined

    if (flag === '-uri') {
      const val = attached ?? args[++i]
      if (val !== undefined) checkUri(val)
      continue
    }
    if (flag === '-method') {
      const val = attached ?? args[++i]
      checkMethod(val)
      continue
    }
    if (flag === '-body' || flag === '-form') {
      if (attached === undefined) i++
      verdict = deps.worseVerdict(verdict, {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.remoteWrite', { command: head }),
        grantPrefix: null,
      })
      continue
    }
    if (flag === '-infile') {
      const val = attached ?? args[++i]
      checkInFile(val)
      continue
    }
    if (flag === '-outfile') {
      const val = attached ?? args[++i]
      checkOutFile(val)
      continue
    }
    if (skipValueFlags.test(flag)) {
      if (attached === undefined) i++
      continue
    }
    if (arg.startsWith('-')) continue
    checkUri(arg)
  }

  return verdict
}

/**
 * Evaluates PowerShell-specific cmdlets and splatting on a single clause. Returns null when the
 * cmdlet is not PowerShell-specific and should fall through to generic `evaluateClauseWords`.
 */
export function evaluatePowerShellCmdlet<Ctx extends PowerShellEvalContext>(
  words: readonly string[],
  ctx: Ctx,
  deps: PowerShellEvalDeps<Ctx>,
): PowerShellVerdict | null {
  if (words.length === 0) return null
  const first = words[0]!
  const args = words.slice(1)

  if (args.some((arg) => PS_SPLAT_ARG_RE.test(arg))) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    }
  }

  // `?` is PowerShell's built-in alias for `Where-Object`.
  if (first === '?') return SAFE_VERDICT

  const head = deps.commandBaseName(first)

  if (PS_DESTRUCTIVE_CMDLETS.has(head)) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.deleteFiles'),
      grantPrefix: null,
    }
  }

  if (PS_SYSTEM_MUTATION_CMDLETS.has(head)) {
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.systemMutation', { command: head }),
      grantPrefix: null,
    }
  }

  if (head === 'reg') {
    const sub = args[0]?.toLowerCase()
    if (sub === 'query') return SAFE_VERDICT
    return {
      safe: false,
      risk: 'destructive',
      reason: t('antigravity.auto.reason.systemMutation', { command: 'reg' }),
      grantPrefix: null,
    }
  }

  if (PS_OPAQUE_CMDLETS.has(head)) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.opaqueCommand', { command: head }),
      grantPrefix: null,
    }
  }

  if (PS_NETWORK_CMDLETS.has(head)) {
    return evaluatePsNetwork(head, args, ctx, deps)
  }

  if (PS_FILE_WRITE_CMDLETS.has(head)) {
    return evaluatePsFileWrite(head, args, ctx, deps)
  }

  if (PS_FILE_READ_CMDLETS.has(head)) {
    const platform = ctx.platform ?? (process.platform as Platform)
    const home = ctx.homeDir ?? os.homedir()
    const workspace = deps.workspaceOf(ctx)
    const paths = extractPsReadPaths(head, args)
    for (const raw of paths) {
      const expanded = expandPowerShellPath(raw, ctx)
      if (
        expanded === null ||
        deps.isSensitiveReadPath(expanded, ctx.cwd, platform, home, workspace)
      ) {
        return {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.sensitiveRead', { target: raw }),
          grantPrefix: null,
        }
      }
    }
    return SAFE_VERDICT
  }

  return null
}

/** Evaluates a PowerShell block body (`{ ... }` in script blocks, `if`, or `try`/`catch`/`finally`). */
function evaluatePowerShellBlock<Ctx extends PowerShellEvalContext>(
  rawBody: string,
  ctx: Ctx,
  depth: number,
  parentKnown: ReadonlyMap<string, string>,
  parentUnknown: ReadonlySet<string>,
  deps: PowerShellEvalDeps<Ctx>,
): PowerShellVerdict {
  const trimmed = rawBody.trim()
  if (trimmed === '') return SAFE_VERDICT
  if (depth > 6) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    }
  }
  if (isSafePowerShellExpression(trimmed)) return SAFE_VERDICT

  const parsed = parseShellCommand(trimmed, 'powershell', { powershellConstructs: true })
  if (parsed.unparseable || parsed.clauses.length === 0) {
    const hasDelete = /\b(?:rm|rmdir|remove-item|del|erase|unlink|shred|rimraf|sudo)\b/i.test(
      trimmed,
    )
    return {
      safe: false,
      risk: hasDelete ? 'destructive' : 'risky',
      reason: t(
        hasDelete
          ? 'antigravity.auto.reason.deleteFiles'
          : 'antigravity.auto.reason.complexCommand',
      ),
      grantPrefix: null,
    }
  }
  return evaluatePowerShellParsed(
    parsed,
    ctx,
    depth,
    deps,
    new Map(parentKnown),
    new Set(parentUnknown),
  ).verdict
}

/** Collects local variable names assigned anywhere inside a PowerShell block body. */
function collectAssignedVarsInBlock(body: string): Set<string> {
  const names = new Set<string>()
  const parsed = parseShellCommand(body, 'powershell', { powershellConstructs: true })
  if (parsed.unparseable) return names
  for (const clause of parsed.clauses) {
    if (clause.psAssignment) {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(clause.psAssignment.target)
      if (m) names.add(m[1]!.toLowerCase())
    }
    if (clause.psIf) {
      for (const b of clause.psIf) {
        for (const v of collectAssignedVarsInBlock(b.body)) names.add(v)
      }
    }
    if (clause.psTry) {
      for (const v of collectAssignedVarsInBlock(clause.psTry.tryBody)) names.add(v)
      for (const c of clause.psTry.catches) {
        for (const v of collectAssignedVarsInBlock(c.body)) names.add(v)
      }
      if (clause.psTry.finallyBody !== null) {
        for (const v of collectAssignedVarsInBlock(clause.psTry.finallyBody)) names.add(v)
      }
    }
  }
  return names
}

/** Whether a PowerShell block body contains a folder-changing command (`cd`, `Set-Location`, etc.). */
function blockChangesFolder<Ctx extends PowerShellEvalContext>(
  body: string,
  deps: PowerShellEvalDeps<Ctx>,
): boolean {
  const parsed = parseShellCommand(body, 'powershell', { powershellConstructs: true })
  if (parsed.unparseable) return true
  for (const clause of parsed.clauses) {
    if (deps.folderChangeOf(clause.words, 'powershell')) return true
    if (clause.psIf?.some((b) => blockChangesFolder(b.body, deps))) return true
    if (
      clause.psTry &&
      (blockChangesFolder(clause.psTry.tryBody, deps) ||
        clause.psTry.catches.some((c) => blockChangesFolder(c.body, deps)) ||
        (clause.psTry.finallyBody !== null && blockChangesFolder(clause.psTry.finallyBody, deps)))
    ) {
      return true
    }
  }
  return false
}

/** Evaluates a PowerShell `$var = ...` / `$env:NAME = ...` assignment clause. */
function evaluatePowerShellAssignment<Ctx extends PowerShellEvalContext>(
  assignment: PowerShellAssignment,
  conditional: boolean,
  ctx: Ctx,
  depth: number,
  known: Map<string, string>,
  unknown: Set<string>,
  deps: PowerShellEvalDeps<Ctx>,
): PowerShellVerdict {
  const { target, operator, value, hereString } = assignment
  const envMatch = /^\$env:([A-Za-z_][A-Za-z0-9_]*)$/i.exec(target)
  if (envMatch) {
    const envName = envMatch[1]!
    if (operator !== '=' || !SAFE_ENV_VAR.test(envName.toUpperCase())) {
      return {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.sensitiveEnv', { name: envName }),
        grantPrefix: null,
      }
    }
    if (hereString) return SAFE_VERDICT
    return evaluatePowerShellBlock(value, ctx, depth + 1, known, unknown, deps)
  }

  // Scoped/provider variables (`$global:x`, `$script:x`, `$function:foo`, `$alias:ls`) always prompt.
  if (target.includes(':')) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.sensitiveEnv', { name: target }),
      grantPrefix: null,
    }
  }

  const localMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(target)
  if (!localMatch) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    }
  }
  const lowerName = localMatch[1]!.toLowerCase()
  if (PS_PROTECTED_LOCAL_VARS.has(lowerName)) {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.sensitiveEnv', { name: localMatch[1]! }),
      grantPrefix: null,
    }
  }
  if (operator !== '=' && operator !== '+=') {
    return {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    }
  }

  // Always evaluate the RHS expression/command.
  let rhsVerdict: PowerShellVerdict = SAFE_VERDICT
  if (!hereString) {
    rhsVerdict = evaluatePowerShellBlock(value, ctx, depth + 1, known, unknown, deps)
  }

  if (conditional || operator !== '=') {
    known.delete(lowerName)
    unknown.add(lowerName)
    return rhsVerdict
  }

  const resolved = resolvePowerShellStaticValue(assignment, known, ctx)
  if (resolved !== null) {
    known.set(lowerName, resolved)
    unknown.delete(lowerName)
  } else {
    known.delete(lowerName)
    unknown.add(lowerName)
  }
  return rhsVerdict
}

/**
 * Evaluates a parsed PowerShell command with sequential `$var` tracking, here-string pipe
 * forwarding, `if`/`elseif`/`else`, `try`/`catch`/`finally`, and `{ ... }` script blocks.
 */
export function evaluatePowerShellParsed<Ctx extends PowerShellEvalContext>(
  parsed: ParsedCommand,
  ctx: Ctx,
  depth: number,
  deps: PowerShellEvalDeps<Ctx>,
  known = new Map<string, string>(),
  unknown = new Set<string>(),
): { verdict: PowerShellVerdict } {
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const workspace = deps.workspaceOf(ctx)
  let verdict: PowerShellVerdict = SAFE_VERDICT

  for (const sub of parsed.substitutions) {
    verdict = deps.worseVerdict(verdict, deps.evaluateCommand(sub, ctx, depth + 1))
  }
  if (parsed.hasHiddenExpansion) {
    verdict = deps.worseVerdict(verdict, {
      safe: false,
      risk: 'risky',
      reason: t('antigravity.auto.reason.complexCommand'),
      grantPrefix: null,
    })
  }

  // Detect high-risk remote-script pipes (`curl`/`wget`/`iwr`/`irm` | shell/script/iex).
  for (let i = 1; i < parsed.clauses.length; i++) {
    const prev = parsed.clauses[i - 1]!
    const curr = parsed.clauses[i]!
    if (!curr.pipedFromPrev) continue
    const prevHead = prev.words[0] ? deps.commandBaseName(prev.words[0]) : null
    const currHead = curr.words[0] ? deps.commandBaseName(curr.words[0]) : null
    if (
      prevHead !== null &&
      (prevHead === 'curl' || prevHead === 'wget' || PS_NETWORK_CMDLETS.has(prevHead)) &&
      currHead !== null &&
      isCodeExecHead(currHead)
    ) {
      verdict = deps.worseVerdict(verdict, {
        safe: false,
        risk: 'destructive',
        reason: t('antigravity.auto.reason.remoteScript'),
        grantPrefix: null,
      })
    }
  }

  let folderAmbiguous = false
  let pendingPipeHereString: PowerShellHereString | null = null

  for (let index = 0; index < parsed.clauses.length; index++) {
    const clause = parsed.clauses[index]!
    const pipedHereString = clause.pipedFromPrev ? pendingPipeHereString : null
    pendingPipeHereString = null

    if (folderAmbiguous) {
      verdict = deps.worseVerdict(verdict, {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.complexCommand'),
        grantPrefix: null,
      })
    }

    // Check read and write redirections (substituting known local variables first).
    for (const rawRead of clause.readRedirects) {
      const readTarget = substitutePsVars(rawRead, known)
      const expanded = expandPowerShellPath(readTarget, ctx)
      if (
        expanded === null ||
        deps.isSensitiveReadPath(expanded, ctx.cwd, platform, home, workspace)
      ) {
        verdict = deps.worseVerdict(verdict, {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.sensitiveRead', { target: rawRead }),
          grantPrefix: null,
        })
      }
    }
    for (const rawWrite of clause.writeRedirects) {
      const writeTarget = substitutePsVars(rawWrite, known)
      const expanded = expandPowerShellPath(writeTarget, ctx)
      const target = expanded ?? writeTarget
      const sensitive = deps.isSensitiveWritePath(
        target,
        ctx.cwd,
        platform,
        home,
        ctx.agentHome,
        workspace,
      )
      if (sensitive.sensitive) {
        verdict = deps.worseVerdict(verdict, {
          safe: false,
          risk: 'destructive',
          reason: t('antigravity.auto.reason.sensitiveWrite', { target: sensitive.label }),
          grantPrefix: null,
        })
      } else if (expanded === null || !deps.isInSafeWriteArea(expanded, ctx)) {
        verdict = deps.worseVerdict(verdict, {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.outsideWrite', { target: rawWrite }),
          grantPrefix: null,
        })
      }
    }

    // 1. Standalone PowerShell here-string clause (`@'...'@` / `@"..."@`).
    if (clause.psHereString) {
      pendingPipeHereString = clause.psHereString
      continue
    }

    // 2. PowerShell `$var = ...` / `$env:NAME = ...` assignment clause.
    if (clause.psAssignment) {
      const conditional = clause.operator === '&&' || clause.operator === '||'
      verdict = deps.worseVerdict(
        verdict,
        evaluatePowerShellAssignment(
          clause.psAssignment,
          conditional,
          ctx,
          depth,
          known,
          unknown,
          deps,
        ),
      )
      continue
    }

    // 3. PowerShell `if (...) { ... } [elseif ...] [else ...]` clause.
    if (clause.psIf) {
      verdict = deps.worseVerdict(
        verdict,
        evaluatePsIfBranches(clause.psIf, ctx, depth, known, unknown, deps),
      )
      for (const b of clause.psIf) {
        for (const name of collectAssignedVarsInBlock(b.body)) {
          known.delete(name)
          unknown.add(name)
        }
        if (blockChangesFolder(b.body, deps) && index + 1 < parsed.clauses.length) {
          folderAmbiguous = true
        }
      }
      continue
    }

    // 4. PowerShell `try { ... } [catch ...] [finally ...]` clause.
    if (clause.psTry) {
      verdict = deps.worseVerdict(
        verdict,
        evaluatePsTryBlock(clause.psTry, ctx, depth, known, unknown, deps),
      )
      const bodies = [
        clause.psTry.tryBody,
        ...clause.psTry.catches.map((c) => c.body),
        ...(clause.psTry.finallyBody !== null ? [clause.psTry.finallyBody] : []),
      ]
      for (const body of bodies) {
        for (const name of collectAssignedVarsInBlock(body)) {
          known.delete(name)
          unknown.add(name)
        }
        if (blockChangesFolder(body, deps) && index + 1 < parsed.clauses.length) {
          folderAmbiguous = true
        }
      }
      continue
    }

    // 5. Regular PowerShell clause (with optional attached `{ ... }` script blocks or piped here-string).
    if (clause.words.length === 0) continue

    // Single known `$var` piped into the next command (e.g. `$code = @'...'@; $code | node -`).
    const nextPiped = parsed.clauses[index + 1]?.pipedFromPrev === true
    if (
      nextPiped &&
      clause.words.length === 1 &&
      !clause.psScriptBlocks &&
      pipedHereString === null &&
      clause.writeRedirects.length === 0 &&
      clause.readRedirects.length === 0
    ) {
      const varMatch = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(
        clause.words[0]!,
      )
      const varKey = (varMatch?.[1] ?? varMatch?.[2])?.toLowerCase()
      if (varKey && known.has(varKey)) {
        pendingPipeHereString = {
          body: known.get(varKey)!,
          quoted: true,
          hasExpansion: false,
        }
        continue
      }
    }

    // Pure expression clause (e.g. `$files.Count`, `$_.Name -match 'json'`, `$out`).
    const rawClauseExpr = clause.words.join(' ')
    if (
      !nextPiped &&
      !clause.psScriptBlocks &&
      pipedHereString === null &&
      clause.writeRedirects.length === 0 &&
      clause.readRedirects.length === 0 &&
      (isSafePowerShellExpression(rawClauseExpr) || isSafePowerShellWords(clause.words))
    ) {
      continue
    }

    const substitutedWords = clause.words.map((w) => substitutePsVars(w, known))
    const head = substitutedWords[0] ? deps.commandBaseName(substitutedWords[0]) : ''

    // If an unknown local variable is referenced in this clause, allow only benign display/filter consumers
    // that are not piped into a code-executing or file-mutating command.
    if (clause.words.some((w) => mentionsUnknownPsVar(w, unknown))) {
      const nextClause = parsed.clauses[index + 1]
      const nextHead =
        nextClause?.pipedFromPrev && nextClause.words[0]
          ? deps.commandBaseName(nextClause.words[0])
          : null
      if (
        !PS_SAFE_UNKNOWN_VAR_CONSUMERS.has(head) ||
        (nextHead !== null && (isCodeExecHead(nextHead) || PS_FILE_WRITE_CMDLETS.has(nextHead)))
      ) {
        verdict = deps.worseVerdict(verdict, {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.complexCommand'),
          grantPrefix: null,
        })
      }
    }

    // Expandable here-string with `$var`/`$(...)` fed to a script/shell interpreter must prompt.
    if (
      (pipedHereString?.hasExpansion || clause.hasPsExpandedHereStringArg) &&
      isCodeExecHead(head)
    ) {
      verdict = deps.worseVerdict(verdict, {
        safe: false,
        risk: 'risky',
        reason: t('antigravity.auto.reason.complexCommand'),
        grantPrefix: null,
      })
    }

    // Check attached `{ ... }` script blocks.
    if (clause.psScriptBlocks && clause.psScriptBlocks.length > 0) {
      if (!SAFE_SCRIPT_BLOCK_HOSTS.has(head)) {
        verdict = deps.worseVerdict(verdict, {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.complexCommand'),
          grantPrefix: null,
        })
      }
      for (const body of clause.psScriptBlocks) {
        verdict = deps.worseVerdict(
          verdict,
          evaluatePowerShellBlock(body, ctx, depth + 1, known, unknown, deps),
        )
      }
    }

    const effectiveHeredoc =
      pipedHereString && !pipedHereString.hasExpansion ? pipedHereString.body : clause.heredocBody

    // If a PowerShell folder change happens mid-command (e.g. `Set-Location ...`), delegate
    // folder-sensitive evaluation conservatively when unresolved or outside workspace.
    if (deps.folderChangeOf(substitutedWords, 'powershell') && index + 1 < parsed.clauses.length) {
      const target = substitutedWords[1]
      if (!target || /[$`*?[\]{}]/.test(target)) {
        folderAmbiguous = true
      } else {
        const expanded = expandPowerShellPath(target, ctx)
        if (expanded === null || !deps.isInSafeWriteArea(expanded, ctx)) {
          folderAmbiguous = true
        }
      }
    }

    const cmdVerdict = evaluatePowerShellCmdlet(substitutedWords, ctx, deps)
    if (cmdVerdict !== null) {
      verdict = deps.worseVerdict(verdict, cmdVerdict)
    } else {
      verdict = deps.worseVerdict(
        verdict,
        deps.evaluateClauseWords(substitutedWords, effectiveHeredoc, ctx, depth),
      )
    }
  }

  if (!verdict.safe && (parsed.clauses.length > 1 || parsed.substitutions.length > 0)) {
    verdict = { ...verdict, grantPrefix: null }
  }

  return { verdict }
}

function evaluatePsIfBranches<Ctx extends PowerShellEvalContext>(
  branches: readonly PowerShellConditionalBranch[],
  ctx: Ctx,
  depth: number,
  known: ReadonlyMap<string, string>,
  unknown: ReadonlySet<string>,
  deps: PowerShellEvalDeps<Ctx>,
): PowerShellVerdict {
  let verdict: PowerShellVerdict = SAFE_VERDICT
  for (const branch of branches) {
    if (branch.condition !== null) {
      verdict = deps.worseVerdict(
        verdict,
        evaluatePowerShellCondition(branch.condition, ctx, depth + 1, known, unknown, deps),
      )
    }
    verdict = deps.worseVerdict(
      verdict,
      evaluatePowerShellBlock(branch.body, ctx, depth + 1, known, unknown, deps),
    )
  }
  return verdict
}

function evaluatePsTryBlock<Ctx extends PowerShellEvalContext>(
  tryBlock: PowerShellTryBlock,
  ctx: Ctx,
  depth: number,
  known: ReadonlyMap<string, string>,
  unknown: ReadonlySet<string>,
  deps: PowerShellEvalDeps<Ctx>,
): PowerShellVerdict {
  let verdict = evaluatePowerShellBlock(tryBlock.tryBody, ctx, depth + 1, known, unknown, deps)
  for (const catchBlock of tryBlock.catches) {
    verdict = deps.worseVerdict(
      verdict,
      evaluatePowerShellBlock(catchBlock.body, ctx, depth + 1, known, unknown, deps),
    )
  }
  if (tryBlock.finallyBody !== null) {
    verdict = deps.worseVerdict(
      verdict,
      evaluatePowerShellBlock(tryBlock.finallyBody, ctx, depth + 1, known, unknown, deps),
    )
  }
  return verdict
}

/** Whether a parsed PowerShell command contains any of the four PowerShell-specific constructs. */
export function hasPowerShellConstructs(parsed: ParsedCommand): boolean {
  return parsed.clauses.some(
    (clause) =>
      clause.psScriptBlocks !== undefined ||
      clause.psHereString !== undefined ||
      clause.psIf !== undefined ||
      clause.psTry !== undefined ||
      clause.psAssignment !== undefined ||
      clause.hasPsExpandedHereStringArg === true,
  )
}
