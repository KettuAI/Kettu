// Kettu-managed permission policy evaluator for Pi tool calls.
//
// Evaluates each tool call intercepted by Kettu's Pi extension against the session's active
// permission mode (`default`, `accept-edits`, `auto`, `plan`, `full-access`), reusing Kettu's shared
// path/shell risk engine and session-scoped grants without restarting the Pi process.

import { lstatSync, realpathSync } from 'node:fs'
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
  /**
   * Installed skill root directories recognized by Kettu for this session (built-in, Marketplace,
   * plugin, and step skill roots passed via `--skill`). Read/search access inside these roots is
   * auto-allowed in `default` and `accept-edits` after `realpath` canonicalization, while writes
   * and sensitive paths remain guarded.
   */
  readonly skillRoots?: readonly string[]
  /** Local plugin directories whose `skills/` subdirectories hold installed plugin skills. */
  readonly localPlugins?: readonly string[]
  /**
   * Pi's active agent config directory (`PI_CODING_AGENT_DIR` or default `<home>/.pi/agent`).
   * Used both to derive the user-level `<piAgentDir>/skills` read-only root and to protect
   * `<piAgentDir>/{auth,models-store,settings}.json` via `isPiAuthPath`.
   */
  readonly piAgentDir?: string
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

function isAbsoluteOrHomePath(raw: string, platform: Platform): boolean {
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) return true
  return platform === 'win32' ? /^[A-Za-z]:[/\\]|^\\\\/.test(raw) : raw.startsWith('/')
}

function isFilesystemRoot(normalized: string, platform: Platform): boolean {
  if (normalized === '' || normalized === '/') return true
  return platform === 'win32' && /^[A-Za-z]:\/?$/.test(normalized)
}

/**
 * Resolves symlinks synchronously using `realpathSync`, falling back to the nearest existing
 * ancestor when the tail does not exist yet. Returns `null` on symlink loops, dangling symlinks,
 * or unresolvable filesystem errors so callers fail closed.
 *
 * When evaluating paths for a foreign OS family (for example `win32` paths tested on POSIX),
 * skips host filesystem calls and returns the lexically normalized path.
 */
function canonicalizePathSync(
  rawPath: string,
  cwd: string | null,
  platform: Platform,
  homeDir: string,
): string | null {
  const lexical = normalizePath(rawPath, cwd, platform, homeDir)
  const isWin = platform === 'win32'
  if (isWin !== (process.platform === 'win32')) {
    return lexical
  }
  const pathApi = isWin ? path.win32 : path.posix
  const nativeTarget = isWin ? lexical.replace(/\//g, '\\') : lexical
  const tail: string[] = []
  let current = pathApi.resolve(nativeTarget)
  for (let depth = 0; depth < 256; depth++) {
    try {
      const resolved = realpathSync(current)
      const joined = tail.length > 0 ? pathApi.join(resolved, ...tail.reverse()) : resolved
      return normalizePath(joined, null, platform, homeDir)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        try {
          if (lstatSync(current).isSymbolicLink()) return null
        } catch {
          // Path segment genuinely does not exist; walk up to the nearest existing ancestor.
        }
      } else if (code !== 'ENOTDIR') {
        return null
      }
      const parent = pathApi.dirname(current)
      if (parent === current) return null
      tail.push(pathApi.basename(current))
      current = parent
    }
  }
  return null
}

function isInsideWorkspace(
  target: string,
  cwd: string,
  additionalDirectories: readonly string[] | undefined,
  platform: Platform,
  homeDir: string,
): boolean {
  const roots = [cwd, ...(additionalDirectories ?? [])]
  for (const root of roots) {
    if (!root) continue
    const normRoot = normalizePath(root, null, platform, homeDir)
    if (isInsideRoot(target, normRoot, platform)) return true
    const canonicalRoot = canonicalizePathSync(root, null, platform, homeDir)
    if (canonicalRoot !== null && isInsideRoot(target, canonicalRoot, platform)) return true
  }
  return false
}

function piAuthDirs(ctx: PiPolicyContext, platform: Platform, homeDir: string): string[] {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const candidates = [
    pathApi.join(homeDir, '.pi', 'agent'),
    ...(ctx.piAgentDir?.trim() ? [ctx.piAgentDir.trim()] : []),
  ]
  const dirs = new Set<string>()
  for (const dir of candidates) {
    dirs.add(normalizePath(dir, null, platform, homeDir))
    const canonical = canonicalizePathSync(dir, null, platform, homeDir)
    if (canonical !== null) dirs.add(canonical)
  }
  return [...dirs]
}

function isPiAuthPath(
  normalized: string,
  authDirs: readonly string[],
  platform: Platform,
): boolean {
  const key = compareKey(normalized, platform)
  for (const dir of authDirs) {
    const piDir = compareKey(dir, platform)
    if (!key.startsWith(`${piDir}/`)) continue
    const rel = key.slice(piDir.length + 1)
    if (rel === 'auth.json' || rel === 'models-store.json' || rel === 'settings.json') {
      return true
    }
  }
  return false
}

/**
 * Returns the canonicalized (`realpath`) installed skill root directories recognized by Kettu for
 * this Pi session:
 * - Pi's user-level skill directory (`<piAgentDir>/skills`, default `<home>/.pi/agent/skills`)
 * - The shared user-level Agent Skills directory (`<home>/.agents/skills`)
 * - Session-scoped Kettu-managed, built-in, Marketplace, plugin, and step skill roots
 *   (`ctx.skillRoots`) plus `<pluginDir>/skills` for any `ctx.localPlugins`.
 */
function resolveInstalledSkillRoots(
  ctx: PiPolicyContext,
  platform: Platform,
  homeDir: string,
): string[] {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const effectivePiAgentDir = ctx.piAgentDir?.trim()
    ? ctx.piAgentDir.trim()
    : pathApi.join(homeDir, '.pi', 'agent')

  const rawRoots: string[] = [
    pathApi.join(effectivePiAgentDir, 'skills'),
    pathApi.join(homeDir, '.agents', 'skills'),
    ...(ctx.skillRoots ?? []),
    ...(ctx.localPlugins ?? [])
      .map((pluginDir) => pluginDir.trim())
      .filter((pluginDir) => pluginDir !== '')
      .map((pluginDir) => pathApi.join(pluginDir, 'skills')),
  ]

  const normHome = normalizePath(homeDir, null, platform, homeDir)
  const canonicalHome = canonicalizePathSync(homeDir, null, platform, homeDir)
  const homeKeys = new Set<string>([compareKey(normHome, platform)])
  if (canonicalHome !== null) homeKeys.add(compareKey(canonicalHome, platform))

  const seen = new Set<string>()
  const resolved: string[] = []
  for (const raw of rawRoots) {
    const trimmed = raw.trim()
    if (!trimmed || !isAbsoluteOrHomePath(trimmed, platform)) continue
    const canonical = canonicalizePathSync(trimmed, null, platform, homeDir)
    if (canonical === null || isFilesystemRoot(canonical, platform)) continue
    const key = compareKey(canonical, platform)
    if (homeKeys.has(key) || seen.has(key)) continue
    seen.add(key)
    resolved.push(canonical)
  }
  return resolved
}

function isInsideInstalledSkillRoots(
  canonicalTarget: string,
  skillRoots: readonly string[],
  platform: Platform,
): boolean {
  return skillRoots.some((root) => isInsideRoot(canonicalTarget, root, platform))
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
  toolName?: string,
): AgyEvalContext {
  const effectiveShell = details.shell ?? (toolName === 'bash' ? 'posix' : undefined)
  return {
    cwd: ctx.cwd,
    autoMode: ctx.mode === 'auto',
    allowed: undefined,
    ...(ctx.grants ? { sessionGrants: ctx.grants } : {}),
    ...(ctx.platform ? { platform: ctx.platform } : {}),
    ...(effectiveShell ? { shell: effectiveShell } : {}),
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    ...(ctx.tempDirs ? { tempDirs: ctx.tempDirs } : {}),
  }
}

/**
 * Evaluates a Pi tool call against Kettu's permission mode policy:
 * - `full-access`: allows immediately with zero prompts.
 * - Enforced sessions (`routine` / `task` / `bot_work`) in `default`: never auto-allows here so
 *   the outer `withinScope` / `STEP_SCOPE` / `autoFix` rules remain authoritative.
 * - `default` (interactive): allows non-sensitive workspace and installed-skill reads/searches
 *   (after `realpath` canonicalization); asks for all edits, commands, other external accesses,
 *   and other tools.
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
  const authDirs = piAuthDirs(ctx, platform, home)
  if (details.toolKind === 'read' || details.toolKind === 'search') {
    if (details.locations.length === 0) {
      return { action: 'ask', risk: 'risky', sessionGrant: null }
    }
    const canonicalCwd = canonicalizePathSync(ctx.cwd, null, platform, home) ?? ctx.cwd
    const canonicalHome = canonicalizePathSync(home, null, platform, home) ?? home
    const resolvedLocations: { canonical: string }[] = []
    for (const loc of details.locations) {
      const normalized = normalizePath(loc.path, ctx.cwd, platform, home)
      const canonical = canonicalizePathSync(loc.path, ctx.cwd, platform, home)
      if (canonical === null) {
        return { action: 'ask', risk: 'risky', sessionGrant: null }
      }
      if (
        isSensitiveReadPath(loc.path, ctx.cwd, platform, home) ||
        isSensitiveReadPath(canonical, canonicalCwd, platform, canonicalHome) ||
        isPiAuthPath(normalized, authDirs, platform) ||
        isPiAuthPath(canonical, authDirs, platform)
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
      resolvedLocations.push({ canonical })
    }
    if (ctx.mode === 'auto' || ctx.mode === 'plan') {
      return { action: 'allow', source: 'auto' }
    }
    const skillRoots = resolveInstalledSkillRoots(ctx, platform, home)
    const allInside = resolvedLocations.every(
      ({ canonical }) =>
        isInsideWorkspace(canonical, ctx.cwd, ctx.additionalDirectories, platform, home) ||
        isInTempDir(canonical, ctx.cwd, platform, home, ctx.tempDirs) ||
        isInsideInstalledSkillRoots(canonical, skillRoots, platform),
    )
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
        isPiAuthPath(target.normalized, authDirs, platform)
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
    const evalCtx = makeEvalContext(ctx, details, payload.toolName)
    const verdict = evaluateAgyCommand(command, evalCtx)
    const shell =
      details.shell ??
      (payload.toolName === 'bash' ? 'posix' : platform === 'win32' ? 'powershell' : 'posix')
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
