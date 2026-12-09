// Kettu-managed permission policy evaluator for Pi tool calls.
//
// Evaluates each tool call intercepted by Kettu's Pi extension against the session's active
// permission mode (`default`, `accept-edits`, `auto`, `plan`, `full-access`), reusing Kettu's shared
// path/shell risk engine and session-scoped grants without restarting the Pi process.

import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { PermissionOption } from '@shared/thread'
import {
  AgySessionGrants,
  buildSessionGrantOption,
  evaluateAgyCommand,
  isInTempDir,
  isSensitiveReadPath,
  isSensitiveWritePath,
  normalizePath,
  parseShellCommand,
  SESSION_ALLOW_OPTION_ID,
  type AgyEvalContext,
  type AgyRiskLevel,
  type AgySessionGrantScope,
} from '../acp/agy-auto-policy'
import { t } from '../i18n'
import { SERVICE_NAME } from '../service-name'
import type { PiMode } from './options'
import type { PiPermissionGatePayload, PiPermissionRequestDetails } from './permissions'

export {
  AgySessionGrants as PiSessionGrants,
  buildSessionGrantOption as buildPiSessionGrantOption,
  SESSION_ALLOW_OPTION_ID as PI_SESSION_ALLOW_OPTION_ID,
}
export type { AgyRiskLevel as PiRiskLevel, AgySessionGrantScope as PiSessionGrantScope }

/** Outcome of evaluating one Pi tool call against Kettu's managed permission policy. */
export type PiPolicyDecision =
  | { action: 'allow'; source: 'full_access' | 'auto' | 'session_grant' }
  | { action: 'deny'; reason: string }
  | {
      action: 'ask'
      risk: AgyRiskLevel
      reason?: string
      sessionGrant: AgySessionGrantScope | null
    }

/** Context required to evaluate a Pi tool call. */
export interface PiPolicyContext {
  readonly mode: PiMode
  readonly cwd: string
  /** True for Routines, workflow steps, and Bot work sessions governed by an outer scope. */
  readonly enforced: boolean
  readonly grants?: AgySessionGrants
  readonly additionalDirectories?: readonly string[]
  readonly platform?: Platform
  readonly homeDir?: string
  readonly tempDirs?: readonly string[]
}

const KETTU_MCP_PREFIX = `mcp__${SERVICE_NAME.replace(/[^A-Za-z0-9_]/g, '_')}__`
const KETTU_DELETE_ARTIFACT = `${KETTU_MCP_PREFIX}delete_artifact`
const KETTU_TERMINAL_RUN = `${KETTU_MCP_PREFIX}terminal_run`
const KETTU_TERMINAL_INPUT = `${KETTU_MCP_PREFIX}terminal_input`
const KETTU_COMPUTER_PREFIX = `${KETTU_MCP_PREFIX}computer_`

function compareKey(normalized: string, platform: Platform): string {
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized
}

function isInsideRoot(target: string, root: string, platform: Platform): boolean {
  const tKey = compareKey(target, platform)
  const rKey = compareKey(root, platform)
  return tKey === rKey || tKey.startsWith(rKey.endsWith('/') ? rKey : `${rKey}/`)
}

function isGitMetadataPath(normalized: string, platform: Platform): boolean {
  const key = compareKey(normalized, platform)
  return key.endsWith('/.git') || key.includes('/.git/')
}

function isInsideWorkspace(
  normalized: string,
  cwd: string,
  additionalDirectories: readonly string[] | undefined,
  platform: Platform,
  homeDir: string,
): boolean {
  const roots = [cwd, ...(additionalDirectories ?? [])]
  for (const root of roots) {
    if (!root) continue
    const normRoot = normalizePath(root, null, platform, homeDir)
    if (isInsideRoot(normalized, normRoot, platform)) return true
  }
  return false
}

function isPiAuthPath(normalized: string, homeDir: string, platform: Platform): boolean {
  const normHome = normalizePath(homeDir, null, platform, homeDir)
  const key = compareKey(normalized, platform)
  const piDir = compareKey(`${normHome}/.pi/agent`, platform)
  if (!key.startsWith(`${piDir}/`)) return false
  const rel = key.slice(piDir.length + 1)
  return rel === 'auth.json' || rel === 'models-store.json' || rel === 'settings.json'
}

function displayLabelForTool(toolName: string): string {
  const mcpMatch = /^mcp__([^_](?:.*[^_])?)__(.+)$/.exec(toolName)
  if (mcpMatch) return `${mcpMatch[1]}/${mcpMatch[2]}`
  return toolName
}

function displayTarget(target: string, cwd: string, platform: Platform): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const rel = pathApi.relative(cwd, target)
  if (rel && !rel.startsWith('..') && !pathApi.isAbsolute(rel)) return rel
  return target
}

function writeGrantScope(
  normalizedPath: string,
  cwd: string,
  platform: Platform,
  homeDir: string,
): AgySessionGrantScope {
  const dir = path.posix.dirname(normalizedPath)
  const displayDir = displayTarget(dir, normalizePath(cwd, null, platform, homeDir), platform)
  return { kind: 'write_dir', dir, displayDir }
}

function matchesCommandGrant(
  command: string,
  shell: 'posix' | 'powershell',
  grants: AgySessionGrants,
): boolean {
  const parsed = parseShellCommand(command, shell)
  if (parsed.unparseable || parsed.clauses.length === 0 || parsed.substitutions.length > 0) {
    return false
  }
  return parsed.clauses.every(
    (clause) =>
      clause.words.length > 0 &&
      clause.writeRedirects.length === 0 &&
      clause.heredocBody === null &&
      grants.allowsCommandWords(clause.words),
  )
}

function makeEvalContext(
  ctx: PiPolicyContext,
  details: Pick<PiPermissionRequestDetails, 'shell'>,
): AgyEvalContext {
  return {
    cwd: ctx.cwd,
    autoMode: ctx.mode === 'auto',
    allowed: undefined,
    ...(ctx.grants ? { sessionGrants: ctx.grants } : {}),
    ...(ctx.platform ? { platform: ctx.platform } : {}),
    ...(details.shell ? { shell: details.shell } : {}),
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    ...(ctx.tempDirs ? { tempDirs: ctx.tempDirs } : {}),
  }
}

/**
 * Evaluates a Pi tool call against Kettu's permission mode policy:
 * - `full-access`: allows immediately with zero prompts.
 * - Enforced sessions (`routine` / `task` / `bot_work`) in `default`: never auto-allows here so
 *   the outer `withinScope` / `STEP_SCOPE` / `autoFix` rules remain authoritative.
 * - `default` (interactive): allows non-sensitive workspace reads/searches; asks for all edits,
 *   commands, out-of-workspace accesses, and other tools.
 * - `accept-edits`: also allows non-sensitive, non-`.git` file writes/edits inside the workspace.
 * - `auto`: also allows safe shell commands (via Kettu's deterministic shell risk analyzer) and
 *   non-sensitive external reads, while prompting on deletions, sensitive paths, destructive
 *   commands, out-of-workspace writes, and unknown/third-party MCP tools.
 */
export function evaluatePiPermission(
  payload: Pick<PiPermissionGatePayload, 'toolName' | 'input' | 'parentToolCallId'>,
  details: PiPermissionRequestDetails,
  ctx: PiPolicyContext,
): PiPolicyDecision {
  const platform = ctx.platform ?? (process.platform as Platform)
  const home = ctx.homeDir ?? os.homedir()
  const allowSessionGrants = !ctx.enforced

  // 1. Full access mode always allows without prompting.
  if (ctx.mode === 'full-access') {
    return { action: 'allow', source: 'full_access' }
  }

  // 2. Enforced sessions pinned to `default` (e.g. scope-gated routines or Bot work sessions)
  // always defer to Kettu's outer `routineScope` / `STEP_SCOPE` / `autoFix` pipeline.
  if (ctx.enforced && ctx.mode === 'default') {
    const risk = computeBaseRisk(payload, details, ctx)
    return {
      action: 'ask',
      risk: risk.risk,
      ...(risk.reason ? { reason: risk.reason } : {}),
      sessionGrant: null,
    }
  }

  // 3. Read and search tools (`read`, `grep`, `find`, `ls`).
  if (details.toolKind === 'read' || details.toolKind === 'search') {
    if (details.locations.length === 0) {
      return { action: 'ask', risk: 'risky', sessionGrant: null }
    }
    for (const loc of details.locations) {
      const normalized = normalizePath(loc.path, ctx.cwd, platform, home)
      if (
        isSensitiveReadPath(loc.path, ctx.cwd, platform, home) ||
        isPiAuthPath(normalized, home, platform)
      ) {
        return {
          action: 'ask',
          risk: 'risky',
          reason: t('antigravity.auto.reason.sensitiveRead', {
            target: displayTarget(loc.path, ctx.cwd, platform),
          }),
          sessionGrant: null,
        }
      }
    }
    if (ctx.mode === 'auto' || ctx.mode === 'plan') {
      return { action: 'allow', source: 'auto' }
    }
    const allInside = details.locations.every((loc) => {
      const normalized = normalizePath(loc.path, ctx.cwd, platform, home)
      return (
        isInsideWorkspace(normalized, ctx.cwd, ctx.additionalDirectories, platform, home) ||
        isInTempDir(loc.path, ctx.cwd, platform, home, ctx.tempDirs)
      )
    })
    if (allInside) {
      return { action: 'allow', source: 'auto' }
    }
    return { action: 'ask', risk: 'safe', sessionGrant: null }
  }

  // 3b. Plan mode is strictly read-only: hard-block all edits, shell commands, and other tools.
  if (ctx.mode === 'plan') {
    return {
      action: 'deny',
      reason:
        'Plan mode is read-only. Use read-only tools and call exit_plan_mode with your Markdown plan when ready for approval.',
    }
  }

  // 4. File edit and write tools (`write`, `edit`).
  if (details.toolKind === 'edit') {
    if (details.locations.length === 0) {
      return { action: 'ask', risk: 'risky', sessionGrant: null }
    }
    const normalizedTargets = details.locations.map((loc) => ({
      raw: loc.path,
      normalized: normalizePath(loc.path, ctx.cwd, platform, home),
    }))
    for (const target of normalizedTargets) {
      const sensitiveWrite = isSensitiveWritePath(target.raw, ctx.cwd, platform, home)
      if (
        isGitMetadataPath(target.normalized, platform) ||
        sensitiveWrite.sensitive ||
        isPiAuthPath(target.normalized, home, platform)
      ) {
        return {
          action: 'ask',
          risk: 'risky',
          reason: t('antigravity.auto.reason.sensitiveWrite', {
            target: sensitiveWrite.sensitive
              ? sensitiveWrite.label
              : displayTarget(target.raw, ctx.cwd, platform),
          }),
          sessionGrant: null,
        }
      }
    }
    const allInWorkspaceOrTemp = normalizedTargets.every(
      (target) =>
        isInsideWorkspace(target.normalized, ctx.cwd, ctx.additionalDirectories, platform, home) ||
        isInTempDir(target.raw, ctx.cwd, platform, home, ctx.tempDirs),
    )
    if (allInWorkspaceOrTemp) {
      if (ctx.mode === 'accept-edits' || ctx.mode === 'auto') {
        return { action: 'allow', source: 'auto' }
      }
      return { action: 'ask', risk: 'safe', sessionGrant: null }
    }
    if (
      allowSessionGrants &&
      ctx.grants &&
      normalizedTargets.every((target) => ctx.grants!.allowsWrite(target.normalized))
    ) {
      return { action: 'allow', source: 'session_grant' }
    }
    const firstOutside = normalizedTargets.find(
      (target) =>
        !isInsideWorkspace(target.normalized, ctx.cwd, ctx.additionalDirectories, platform, home) &&
        !isInTempDir(target.raw, ctx.cwd, platform, home, ctx.tempDirs),
    )!
    return {
      action: 'ask',
      risk: 'risky',
      reason: t('antigravity.auto.reason.outsideWrite', {
        target: displayTarget(firstOutside.raw, ctx.cwd, platform),
      }),
      sessionGrant:
        allowSessionGrants && (ctx.mode === 'accept-edits' || ctx.mode === 'auto')
          ? writeGrantScope(firstOutside.normalized, ctx.cwd, platform, home)
          : null,
    }
  }

  // 5. Shell execution tools (`bash`, `powershell`).
  if (details.toolKind === 'execute') {
    const command = details.rawInput?.trim() ?? ''
    const evalCtx = makeEvalContext(ctx, details)
    const verdict = evaluateAgyCommand(command, evalCtx)
    const shell = details.shell ?? (platform === 'win32' ? 'powershell' : 'posix')
    if (ctx.mode === 'auto' && verdict.safe) {
      return { action: 'allow', source: 'auto' }
    }
    if (
      allowSessionGrants &&
      ctx.grants &&
      verdict.risk !== 'destructive' &&
      matchesCommandGrant(command, shell, ctx.grants)
    ) {
      return { action: 'allow', source: 'session_grant' }
    }
    if (!verdict.safe) {
      return {
        action: 'ask',
        risk: verdict.risk,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
        sessionGrant:
          allowSessionGrants &&
          ctx.mode === 'auto' &&
          verdict.risk !== 'destructive' &&
          verdict.grantPrefix
            ? {
                kind: 'command_prefix',
                prefix: verdict.grantPrefix,
                display: verdict.grantPrefix.join(' '),
              }
            : null,
      }
    }
    // Safe command in `default` or `accept-edits`: ask once (leaving mode upgrade options to
    // SessionsManager's ranked Always Allow helper).
    return { action: 'ask', risk: 'safe', sessionGrant: null }
  }

  // 6. Other tools: codemode, Kettu non-auto-allowed MCP tools, third-party MCP, custom extensions.
  if (payload.toolName === 'codemode') {
    return { action: 'ask', risk: 'risky', sessionGrant: null }
  }
  if (payload.toolName === KETTU_DELETE_ARTIFACT) {
    return {
      action: 'ask',
      risk: 'destructive',
      reason: t('antigravity.auto.reason.deleteArtifact'),
      sessionGrant: null,
    }
  }
  if (payload.toolName === KETTU_TERMINAL_RUN) {
    const command = typeof payload.input.command === 'string' ? payload.input.command.trim() : ''
    const evalCtx = makeEvalContext(ctx, {})
    const verdict = evaluateAgyCommand(command, evalCtx)
    if (ctx.mode === 'auto' && verdict.safe) {
      return { action: 'allow', source: 'auto' }
    }
    return {
      action: 'ask',
      risk: verdict.safe ? 'safe' : verdict.risk,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      sessionGrant:
        allowSessionGrants &&
        ctx.mode === 'auto' &&
        verdict.risk !== 'destructive' &&
        verdict.grantPrefix
          ? {
              kind: 'command_prefix',
              prefix: verdict.grantPrefix,
              display: verdict.grantPrefix.join(' '),
            }
          : null,
    }
  }
  if (payload.toolName === KETTU_TERMINAL_INPUT) {
    return {
      action: 'ask',
      risk: 'risky',
      reason: t('antigravity.auto.reason.terminalInput'),
      sessionGrant: null,
    }
  }
  if (payload.toolName.startsWith(KETTU_COMPUTER_PREFIX)) {
    return {
      action: 'ask',
      risk: 'risky',
      reason: t('antigravity.auto.reason.computerControl'),
      sessionGrant: null,
    }
  }
  if (allowSessionGrants && ctx.grants?.allowsMcp(payload.toolName)) {
    return { action: 'allow', source: 'session_grant' }
  }
  return {
    action: 'ask',
    risk: 'risky',
    sessionGrant: allowSessionGrants
      ? {
          kind: 'mcp_tool',
          tool: payload.toolName,
          label: displayLabelForTool(payload.toolName),
        }
      : null,
  }
}

/** Inserts the fine-grained session grant option right after `allow_once` when available. */
export function optionsWithPiSessionGrant(
  baseOptions: readonly PermissionOption[],
  sessionGrant: AgySessionGrantScope | null,
): PermissionOption[] {
  if (!sessionGrant) return [...baseOptions]
  const grantOption = buildSessionGrantOption(sessionGrant)
  const next = [...baseOptions]
  const allowIdx = next.findIndex((option) => option.kind === 'allow_once')
  if (allowIdx >= 0) next.splice(allowIdx + 1, 0, grantOption)
  else next.unshift(grantOption)
  return next
}

function computeBaseRisk(
  payload: Pick<PiPermissionGatePayload, 'toolName' | 'input'>,
  details: PiPermissionRequestDetails,
  ctx: PiPolicyContext,
): { risk: AgyRiskLevel; reason?: string } {
  if (details.toolKind === 'execute') {
    const verdict = evaluateAgyCommand(
      details.rawInput?.trim() ?? '',
      makeEvalContext(ctx, details),
    )
    return verdict.safe
      ? { risk: 'safe' }
      : { risk: verdict.risk, ...(verdict.reason ? { reason: verdict.reason } : {}) }
  }
  if (payload.toolName === KETTU_DELETE_ARTIFACT) {
    return { risk: 'destructive', reason: t('antigravity.auto.reason.deleteArtifact') }
  }
  return { risk: 'safe' }
}
