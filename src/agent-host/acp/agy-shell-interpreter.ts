// Shell interpreter wrapper evaluation for Auto mode command safety (#13173).
// Recognizes inline execution flags across POSIX shells (`-c`, fish `--command`/`-C`),
// Windows `cmd` (`/c`, `/k`, `/r`), and PowerShell (`-Command`, `-EncodedCommand`, `-File`),
// recursively evaluating the inner command and failing closed on encoded or opaque invocations.

import os from 'node:os'
import type { Platform } from '@shared/platform'
import type { Shell } from '../command-safety'
import { t } from '../i18n'

export interface ShellInterpreterVerdict {
  safe: boolean
  risk: 'safe' | 'risky' | 'destructive'
  reason?: string
  grantPrefix?: readonly string[] | null
}

export interface ShellInterpreterContext {
  readonly cwd: string | null
  readonly workspace?: string | null
  readonly platform?: Platform
  readonly shell?: Shell
  readonly homeDir?: string
  readonly tempDirs?: readonly string[]
  readonly agentHome?: string
  readonly exportsAssignments?: boolean
}

export interface ShellInterpreterDeps<Ctx extends ShellInterpreterContext> {
  evaluateCommand: (command: string, ctx: Ctx, depth: number) => ShellInterpreterVerdict
  evaluateClauseWords: (
    words: readonly string[],
    heredocBody: string | null,
    ctx: Ctx,
    depth: number,
  ) => ShellInterpreterVerdict
  worseVerdict: (a: ShellInterpreterVerdict, b: ShellInterpreterVerdict) => ShellInterpreterVerdict
  isInSafeWriteArea: (rawPath: string, ctx: Ctx) => boolean
  isSensitiveReadPath: (
    rawPath: string,
    cwd: string | null,
    platform: Platform,
    home: string,
    workspace?: string | null,
  ) => boolean
  workspaceOf: (ctx: Ctx) => string | null
  commandBaseName: (word: string) => string
}

const SAFE_VERDICT: ShellInterpreterVerdict = { safe: true, risk: 'safe' }

/** Shell interpreters whose inline command flags must be unwrapped and recursively inspected. */
export const SHELL_INTERPRETERS = new Set([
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
])

const POSIX_SAFE_LONG_FLAGS = new Set([
  '--login',
  '--noprofile',
  '--norc',
  '--posix',
  '--restricted',
  '--noediting',
  '--verbose',
  '--interactive',
  '--no-rcs',
])

const FISH_SAFE_LONG_FLAGS = new Set([
  '--login',
  '--interactive',
  '--no-config',
  '--private',
  '--no-execute',
])

const POSIX_SAFE_SHORT_FLAGS = new Set([...'abefhiklmnprstuvxBCEHPT'])
const FISH_SAFE_SHORT_FLAGS = new Set([...'ilnp'])

const CMD_NO_ARG_SWITCHES = new Set(['/q', '/d', '/a', '/u', '/s', '/x', '/y'])
const CMD_VALUE_SWITCH_RE = /^\/(?:[vef]:(?:on|off)|t:[0-9a-f]{1,2})$/i
const CMD_OPAQUE_BUILTINS = new Set([
  'call',
  'mklink',
  'xcopy',
  'robocopy',
  'rename',
  'reg',
  'net',
  'mshta',
  'rundll32',
  'regsvr32',
  'cscript',
  'wscript',
  'certutil',
  'bitsadmin',
])

function opaqueVerdict(head: string): ShellInterpreterVerdict {
  return {
    safe: false,
    risk: 'risky',
    reason: t('antigravity.auto.reason.opaqueCommand', { command: head }),
    grantPrefix: null,
  }
}

function isPowerShellFlagPrefix(flag: string, full: string, minLen: number): boolean {
  return flag.length >= minLen && full.startsWith(flag)
}

function decodePowerShellBase64(encoded: string): string | null {
  const cleaned = encoded.replace(/\s+/g, '')
  if (cleaned === '' || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null
  try {
    const buf = Buffer.from(cleaned, 'base64')
    if (buf.length === 0) return null
    const decoded = buf.toString('utf16le').replace(/\0/g, '').trim()
    return decoded.length > 0 ? decoded : null
  } catch {
    return null
  }
}

function evaluateCmdInterpreter<Ctx extends ShellInterpreterContext>(
  head: string,
  args: readonly string[],
  heredocBody: string | null,
  ctx: Ctx,
  depth: number,
  deps: ShellInterpreterDeps<Ctx>,
): ShellInterpreterVerdict {
  const innerCtx = { ...ctx, shell: 'powershell' as const }
  if (heredocBody === null && args.length === 1 && args[0] === '/?') {
    return SAFE_VERDICT
  }

  let delayedExpansion = false
  let innerArgs: string[] | null = null
  let hasOpaqueFlag = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const lower = arg.toLowerCase()
    if (lower === '/c' || lower === '/k' || lower === '/r') {
      innerArgs = args.slice(i + 1)
      break
    }
    if (/^\/[ckr].+/i.test(arg)) {
      innerArgs = [arg.slice(2), ...args.slice(i + 1)]
      break
    }
    if (CMD_NO_ARG_SWITCHES.has(lower)) continue
    if (CMD_VALUE_SWITCH_RE.test(lower)) {
      if (lower === '/v:on') delayedExpansion = true
      continue
    }
    hasOpaqueFlag = true
  }

  if (innerArgs === null) {
    if (heredocBody !== null) {
      const base = hasOpaqueFlag ? opaqueVerdict(head) : SAFE_VERDICT
      return deps.worseVerdict(base, deps.evaluateCommand(heredocBody, innerCtx, depth + 1))
    }
    return opaqueVerdict(head)
  }

  if (innerArgs.length === 0) return opaqueVerdict(head)

  let verdict: ShellInterpreterVerdict = hasOpaqueFlag ? opaqueVerdict(head) : SAFE_VERDICT
  const joined = innerArgs.length === 1 ? innerArgs[0]! : innerArgs.join(' ')
  const hasCmdObfuscation =
    /\^/.test(joined) || /%[^%\s]+%/.test(joined) || (delayedExpansion && /![^!\s]+!/.test(joined))
  if (hasCmdObfuscation) {
    verdict = deps.worseVerdict(verdict, opaqueVerdict(head))
  }

  const commandHead = deps.commandBaseName(innerArgs[0]!.trim().split(/\s+/)[0] ?? '')
  if (CMD_OPAQUE_BUILTINS.has(commandHead)) {
    verdict = deps.worseVerdict(verdict, opaqueVerdict(commandHead))
  }

  verdict = deps.worseVerdict(verdict, deps.evaluateCommand(joined, innerCtx, depth + 1))
  if (innerArgs.length > 1) {
    verdict = deps.worseVerdict(
      verdict,
      deps.evaluateClauseWords(innerArgs, null, innerCtx, depth + 1),
    )
  }
  return verdict
}

function evaluatePowerShellInterpreter<Ctx extends ShellInterpreterContext>(
  head: string,
  args: readonly string[],
  heredocBody: string | null,
  ctx: Ctx,
  depth: number,
  deps: ShellInterpreterDeps<Ctx>,
): ShellInterpreterVerdict {
  const innerCtx = { ...ctx, shell: 'powershell' as const }
  if (
    heredocBody === null &&
    args.length === 1 &&
    /^(?:--?version|-v|-\?|--?help|-h)$/i.test(args[0]!)
  ) {
    return SAFE_VERDICT
  }

  let hasOpaqueFlag = false
  let encodedPayload: string | null = null
  let commandArgs: string[] | null = null
  let fileArg: string | null = null
  let readsStdin = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-') {
      readsStdin = true
      break
    }
    if (arg === '--') {
      const rest = args.slice(i + 1)
      if (rest.length > 0) commandArgs = rest
      break
    }
    if (!arg.startsWith('-') && !arg.startsWith('/')) {
      const rest = args.slice(i)
      // A single clean .ps1 path without explicit -Command may run as a script file in workspace;
      // anything else is evaluated as a PowerShell command (matching Windows powershell.exe).
      if (
        rest.length === 1 &&
        /\.ps1$/i.test(arg) &&
        !/[\s;&|<>`$(){}]/.test(arg) &&
        !hasOpaqueFlag
      ) {
        fileArg = arg
      } else {
        commandArgs = rest
      }
      break
    }

    const sepIdx = arg.search(/[:=]/)
    const rawFlag = (sepIdx >= 0 ? arg.slice(0, sepIdx) : arg).replace(/^[-/]+/, '').toLowerCase()
    const attachedValue = sepIdx >= 0 ? arg.slice(sepIdx + 1) : undefined

    if (
      rawFlag === 'ec' ||
      (rawFlag.startsWith('e') &&
        rawFlag !== 'ep' &&
        rawFlag !== 'ea' &&
        !rawFlag.startsWith('ex') &&
        !rawFlag.startsWith('encodeda') &&
        'encodedcommand'.startsWith(rawFlag))
    ) {
      hasOpaqueFlag = true
      encodedPayload = attachedValue ?? args[++i] ?? ''
      continue
    }

    if (rawFlag === 'ea' || isPowerShellFlagPrefix(rawFlag, 'encodedarguments', 8)) {
      hasOpaqueFlag = true
      if (attachedValue === undefined && i + 1 < args.length) i++
      continue
    }

    if (
      rawFlag === 'c' ||
      rawFlag === 'cwa' ||
      isPowerShellFlagPrefix(rawFlag, 'command', 2) ||
      isPowerShellFlagPrefix(rawFlag, 'commandwithargs', 8)
    ) {
      commandArgs =
        attachedValue !== undefined ? [attachedValue, ...args.slice(i + 1)] : args.slice(i + 1)
      break
    }

    if (rawFlag === 'f' || isPowerShellFlagPrefix(rawFlag, 'file', 2)) {
      fileArg = attachedValue ?? args[i + 1] ?? ''
      break
    }

    if (
      isPowerShellFlagPrefix(rawFlag, 'noprofile', 3) ||
      isPowerShellFlagPrefix(rawFlag, 'noninteractive', 4) ||
      isPowerShellFlagPrefix(rawFlag, 'nologo', 3) ||
      isPowerShellFlagPrefix(rawFlag, 'noexit', 3) ||
      rawFlag === 'sta' ||
      rawFlag === 'mta' ||
      rawFlag === 'l' ||
      rawFlag === 'login' ||
      rawFlag === 'i' ||
      rawFlag === 'interactive'
    ) {
      if (attachedValue !== undefined) hasOpaqueFlag = true
      continue
    }

    if (
      rawFlag === 'ep' ||
      isPowerShellFlagPrefix(rawFlag, 'executionpolicy', 2) ||
      isPowerShellFlagPrefix(rawFlag, 'windowstyle', 2) ||
      rawFlag === 'if' ||
      isPowerShellFlagPrefix(rawFlag, 'inputformat', 2) ||
      rawFlag === 'of' ||
      isPowerShellFlagPrefix(rawFlag, 'outputformat', 2) ||
      rawFlag === 'v' ||
      isPowerShellFlagPrefix(rawFlag, 'version', 2)
    ) {
      if (attachedValue === undefined) {
        if (i + 1 >= args.length) {
          hasOpaqueFlag = true
          break
        }
        i++
      }
      continue
    }

    // Unknown or context-mutating flags (e.g. -WorkingDirectory, -SettingsFile, -ConfigurationName)
    // fail closed, consuming a non-flag value so a later -Command is still inspected for severity.
    hasOpaqueFlag = true
    if (
      attachedValue === undefined &&
      i + 1 < args.length &&
      !args[i + 1]!.startsWith('-') &&
      !args[i + 1]!.startsWith('/')
    ) {
      i++
    }
  }

  let verdict: ShellInterpreterVerdict = hasOpaqueFlag ? opaqueVerdict(head) : SAFE_VERDICT

  if (encodedPayload !== null) {
    verdict = deps.worseVerdict(verdict, opaqueVerdict(head))
    const decoded = decodePowerShellBase64(encodedPayload)
    if (decoded !== null) {
      const decodedVerdict = deps.evaluateCommand(decoded, innerCtx, depth + 1)
      if (!decodedVerdict.safe) {
        verdict = deps.worseVerdict(verdict, decodedVerdict)
      }
    }
  }

  if (commandArgs !== null) {
    if (commandArgs.length === 0) return deps.worseVerdict(verdict, opaqueVerdict(head))
    if (commandArgs.length === 1 && commandArgs[0] === '-') {
      if (heredocBody !== null) {
        return deps.worseVerdict(verdict, deps.evaluateCommand(heredocBody, innerCtx, depth + 1))
      }
      return deps.worseVerdict(verdict, opaqueVerdict(head))
    }
    const joined = commandArgs.length === 1 ? commandArgs[0]! : commandArgs.join(' ')
    verdict = deps.worseVerdict(verdict, deps.evaluateCommand(joined, innerCtx, depth + 1))
    if (commandArgs.length > 1) {
      verdict = deps.worseVerdict(
        verdict,
        deps.evaluateClauseWords(commandArgs, null, innerCtx, depth + 1),
      )
    }
    return verdict
  }

  if (fileArg !== null) {
    if (fileArg === '-') {
      if (heredocBody !== null) {
        return deps.worseVerdict(verdict, deps.evaluateCommand(heredocBody, innerCtx, depth + 1))
      }
      return deps.worseVerdict(verdict, opaqueVerdict(head))
    }
    if (fileArg !== '' && !hasOpaqueFlag && deps.isInSafeWriteArea(fileArg, ctx)) {
      return SAFE_VERDICT
    }
    return deps.worseVerdict(verdict, opaqueVerdict(head))
  }

  if (readsStdin || heredocBody !== null) {
    if (heredocBody !== null) {
      return deps.worseVerdict(verdict, deps.evaluateCommand(heredocBody, innerCtx, depth + 1))
    }
    return deps.worseVerdict(verdict, opaqueVerdict(head))
  }

  return deps.worseVerdict(verdict, opaqueVerdict(head))
}

function evaluatePosixShellInterpreter<Ctx extends ShellInterpreterContext>(
  head: string,
  args: readonly string[],
  heredocBody: string | null,
  ctx: Ctx,
  depth: number,
  deps: ShellInterpreterDeps<Ctx>,
): ShellInterpreterVerdict {
  const isFish = head === 'fish'
  if (
    heredocBody === null &&
    args.length === 1 &&
    (args[0] === '--version' || args[0] === '-v' || args[0] === '--help')
  ) {
    return SAFE_VERDICT
  }

  let hasCommandFlag = false
  let hasStdinFlag = false
  let exportsAssignments = Boolean(ctx.exportsAssignments)
  let hasOpaqueFlag = false
  const inlineCommands: string[] = []
  let positionalStart = -1

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      positionalStart = i + 1
      break
    }
    if (arg === '-') {
      positionalStart = i + 1
      if (positionalStart >= args.length) hasStdinFlag = true
      break
    }
    if (!arg.startsWith('-') && !arg.startsWith('+')) {
      positionalStart = i
      break
    }
    if (arg === '+') {
      hasOpaqueFlag = true
      continue
    }

    if (arg.startsWith('--')) {
      if (isFish) {
        if (arg.startsWith('--command=')) {
          inlineCommands.push(arg.slice('--command='.length))
          continue
        }
        if (arg === '--command') {
          const val = args[++i]
          if (val === undefined) hasOpaqueFlag = true
          else inlineCommands.push(val)
          continue
        }
        if (arg.startsWith('--init-command=')) {
          inlineCommands.push(arg.slice('--init-command='.length))
          continue
        }
        if (arg === '--init-command') {
          const val = args[++i]
          if (val === undefined) hasOpaqueFlag = true
          else inlineCommands.push(val)
          continue
        }
        if (FISH_SAFE_LONG_FLAGS.has(arg)) continue
        hasOpaqueFlag = true
        continue
      }

      if (POSIX_SAFE_LONG_FLAGS.has(arg)) continue
      hasOpaqueFlag = true
      if (
        (arg === '--rcfile' || arg === '--init-file') &&
        i + 1 < args.length &&
        !args[i + 1]!.startsWith('-')
      ) {
        i++
      }
      continue
    }

    // Short option cluster (`-l`, `-lc`, `-euo`, `-euoc`, `+o`, `-O`, etc.)
    const enable = arg[0] === '-'
    if (isFish) {
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!
        if (enable && (flag === 'c' || flag === 'C')) {
          const inline = j < arg.length - 1 ? arg.slice(j + 1) : args[++i]
          if (inline === undefined) hasOpaqueFlag = true
          else inlineCommands.push(inline)
          break
        }
        if (enable && FISH_SAFE_SHORT_FLAGS.has(flag)) continue
        hasOpaqueFlag = true
      }
      continue
    }

    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j]!
      if (flag === 'o' || flag === 'O') {
        const next = args[i + 1]
        if (next !== undefined && !next.startsWith('-') && !next.startsWith('+')) {
          i++
          if (enable && flag === 'o' && (next === 'allexport' || next === 'keyword')) {
            exportsAssignments = true
          }
          continue
        }
        if (j < arg.length - 1) {
          const attachedOpt = arg.slice(j + 1)
          if (
            enable &&
            flag === 'o' &&
            (attachedOpt === 'allexport' || attachedOpt === 'keyword')
          ) {
            exportsAssignments = true
          }
          break
        }
        hasOpaqueFlag = true
        continue
      }
      if (enable && flag === 'c') {
        hasCommandFlag = true
        continue
      }
      if (enable && (flag === 'a' || flag === 'k')) {
        exportsAssignments = true
        continue
      }
      if (enable && flag === 's') {
        hasStdinFlag = true
        continue
      }
      if (POSIX_SAFE_SHORT_FLAGS.has(flag)) continue
      hasOpaqueFlag = true
    }
  }

  const innerCtx = { ...ctx, shell: 'posix' as const, exportsAssignments }
  let verdict: ShellInterpreterVerdict = hasOpaqueFlag ? opaqueVerdict(head) : SAFE_VERDICT

  for (const cmd of inlineCommands) {
    verdict = deps.worseVerdict(verdict, deps.evaluateCommand(cmd, innerCtx, depth + 1))
  }

  if (hasCommandFlag) {
    const commandStr =
      positionalStart >= 0 && positionalStart < args.length ? args[positionalStart] : undefined
    if (commandStr === undefined) {
      return deps.worseVerdict(verdict, opaqueVerdict(head))
    }
    verdict = deps.worseVerdict(verdict, deps.evaluateCommand(commandStr, innerCtx, depth + 1))
    const platform = ctx.platform ?? (process.platform as Platform)
    const home = ctx.homeDir ?? os.homedir()
    for (const extra of args.slice(positionalStart + 1)) {
      if (deps.isSensitiveReadPath(extra, ctx.cwd, platform, home, deps.workspaceOf(ctx))) {
        verdict = deps.worseVerdict(verdict, {
          safe: false,
          risk: 'risky',
          reason: t('antigravity.auto.reason.sensitiveRead', { target: extra }),
          grantPrefix: null,
        })
      }
    }
    return verdict
  }

  if (inlineCommands.length > 0) {
    if (heredocBody !== null) {
      verdict = deps.worseVerdict(verdict, deps.evaluateCommand(heredocBody, innerCtx, depth + 1))
    }
    if (positionalStart >= 0 && positionalStart < args.length) {
      const script = args[positionalStart]!
      if (script === '-' || !deps.isInSafeWriteArea(script, ctx)) {
        verdict = deps.worseVerdict(verdict, opaqueVerdict(head))
      }
    }
    return verdict
  }

  if (hasStdinFlag || heredocBody !== null) {
    if (heredocBody !== null) {
      return deps.worseVerdict(verdict, deps.evaluateCommand(heredocBody, innerCtx, depth + 1))
    }
    return deps.worseVerdict(verdict, opaqueVerdict(head))
  }

  if (positionalStart >= 0 && positionalStart < args.length) {
    const script = args[positionalStart]!
    if (!hasOpaqueFlag && script !== '-' && deps.isInSafeWriteArea(script, ctx)) {
      return SAFE_VERDICT
    }
    return deps.worseVerdict(verdict, opaqueVerdict(head))
  }

  return deps.worseVerdict(verdict, opaqueVerdict(head))
}

/** Evaluates a shell interpreter invocation (`bash`, `sh`, `zsh`, `fish`, `cmd`, `powershell`, `pwsh`). */
export function evaluateShellInterpreter<Ctx extends ShellInterpreterContext>(
  head: string,
  args: readonly string[],
  heredocBody: string | null,
  ctx: Ctx,
  depth: number,
  deps: ShellInterpreterDeps<Ctx>,
): ShellInterpreterVerdict {
  if (head === 'cmd') {
    return evaluateCmdInterpreter(head, args, heredocBody, ctx, depth, deps)
  }
  if (head === 'pwsh' || head === 'powershell') {
    return evaluatePowerShellInterpreter(head, args, heredocBody, ctx, depth, deps)
  }
  return evaluatePosixShellInterpreter(head, args, heredocBody, ctx, depth, deps)
}
