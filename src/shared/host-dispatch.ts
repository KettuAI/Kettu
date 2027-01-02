// Cross-session and cross-host dispatch types: bridge calls between the agent host and main,
// remote targets and catalogs, remote session reads and manual delegation parameters.

import type {
  AgentStatus,
  Project,
  RunningWork,
  SessionAttention,
  SessionSummary,
  StillRunning,
} from './agent-host'
import { supportsModelProviders } from './agent-providers'
import { harnessOf, type AgentId, type HarnessId } from './agents'
import type { BotToolSet } from './bot-tools'
import type { BotGrantLevel, BotWorkVisibility } from './bots'
import type { PermissionScope } from './routines'
import type {
  ComputerScreenToolName,
  ComputerToolName,
  RemoteComputerCaller,
  RemoteComputerControlAction,
} from './computer-use'
import { WORKTREE_DEFAULT_REPO_LIMIT, type ProjectWorktreeSettings } from './git'
import type { Platform } from './platform'
import type { PortErrorCode } from './port-rpc'
import type { HostReach } from './host-reach'
import type { ModeRank, WorkflowPermissionMode } from './permission-modes'
import type { FromSession, SessionStatus, UserContent } from './thread'
import { MAX_OUTSIDE_LISTED } from './workflow'

/** The session on another host that started this one, so the target allows no further hop. */
export interface RemoteStarterRef {
  hostId: string
  hostName?: string
  sessionId: string
  /** The skills and servers of the Bot whose session it is; older computers ignore them. */
  tools?: BotToolSet
}

/**
 * Default worktree repository selection hint for a multi-repo target project:
 * - `'all'`: all discovered repositories are selected by default (`<= 8` repos or configured `'all'`).
 * - `'explicit_required'`: `> 8` repos without a configured default (or empty configured default);
 *   callers creating a worktree must pass `repositories` explicitly to `start_session`.
 * - `string[]`: project-configured default repositories (formatted relative to project root, or full
 *   when outside the project root).
 */
export type HostTargetDefaultWorktreeRepos = 'all' | 'explicit_required' | string[]

/** A project in the cross-host or Bot target list. */
export interface HostTargetProject {
  path: string
  name: string
  /** True when the project contains multiple Git repositories (omitted for single-repo/non-Git projects). */
  multiRepo?: true
  /** Relative (or full, if outside project root) Git repository paths discovered in a multi-repo project. */
  repositories?: string[]
  /** Default worktree repository hint for multi-repo projects. */
  defaultWorktreeRepositories?: HostTargetDefaultWorktreeRepos
  /** True when Bots may work on this Git project's current branch, without a worktree. */
  botsOnCurrentBranch?: true
}

function stripWinExtendedPrefix(value: string): string {
  const slashed = value.replace(/\//g, '\\')
  if (/^\\\\\?\\UNC\\/i.test(slashed)) return `\\\\${slashed.slice(8)}`
  if (slashed.startsWith('\\\\?\\')) return slashed.slice(4)
  return slashed
}

function normalizePathSegments(
  rawSegments: readonly string[],
  allowLeadingParent: boolean,
): string[] {
  const out: string[] = []
  for (const part of rawSegments) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') {
        out.pop()
      } else if (allowLeadingParent) {
        out.push('..')
      }
      continue
    }
    out.push(part)
  }
  return out
}

interface ParsedTargetPath {
  root: string
  segments: string[]
  absolute: boolean
  unc: boolean
}

function parseTargetPath(rawPath: string, platform: Platform): ParsedTargetPath {
  const trimmed = rawPath.trim()
  if (platform === 'win32') {
    const cleaned = stripWinExtendedPrefix(trimmed).replace(/\//g, '\\')
    const uncMatch = cleaned.match(/^\\\\([^\\]+)\\([^\\]+)(?:\\(.*))?$/)
    if (uncMatch) {
      return {
        root: `\\\\${uncMatch[1]!}\\${uncMatch[2]!}`,
        segments: uncMatch[3] ? normalizePathSegments(uncMatch[3].split('\\'), false) : [],
        absolute: true,
        unc: true,
      }
    }
    const driveMatch = cleaned.match(/^([A-Za-z]:)(?:\\(.*))?$/)
    if (driveMatch) {
      return {
        root: `${driveMatch[1]!}\\`,
        segments:
          driveMatch[2] !== undefined
            ? normalizePathSegments(driveMatch[2].split('\\'), false)
            : [],
        absolute: true,
        unc: false,
      }
    }
    if (cleaned.startsWith('\\')) {
      return {
        root: '\\',
        segments: normalizePathSegments(cleaned.slice(1).split('\\'), false),
        absolute: true,
        unc: false,
      }
    }
    return {
      root: '',
      segments: normalizePathSegments(cleaned.split('\\'), true),
      absolute: false,
      unc: false,
    }
  }
  if (trimmed.startsWith('/')) {
    return {
      root: '/',
      segments: normalizePathSegments(trimmed.slice(1).split('/'), false),
      absolute: true,
      unc: false,
    }
  }
  return {
    root: '',
    segments: normalizePathSegments(trimmed.split('/'), true),
    absolute: false,
    unc: false,
  }
}

function targetPathKey(rawPath: string, platform: Platform): string {
  const parsed = parseTargetPath(rawPath, platform)
  if (platform === 'win32') {
    const joined = parsed.unc
      ? parsed.segments.length > 0
        ? `${parsed.root}\\${parsed.segments.join('\\')}`
        : parsed.root
      : `${parsed.root}${parsed.segments.join('\\')}`
    return joined.toLowerCase()
  }
  return `${parsed.root}${parsed.segments.join('/')}`
}

function joinRelativeTargetPath(projectRoot: string, rawEntry: string, platform: Platform): string {
  const parsed = parseTargetPath(rawEntry, platform)
  if (parsed.absolute) return rawEntry.trim()
  const sep = platform === 'win32' ? '\\' : '/'
  const cleanRoot = projectRoot.trim().replace(/[\\/]+$/, '')
  const rel = parsed.segments.join(sep)
  if (!rel) return cleanRoot || projectRoot.trim()
  return `${cleanRoot}${sep}${rel}`
}

/**
 * Formats a Git repository path relative to `projectRoot` for `list_targets` output and
 * `start_session(repositories: ...)` arguments: `.` for the root itself, forward-slash relative
 * paths for nested repositories, or the original full path for repositories outside `projectRoot`.
 */
export function formatTargetRepoLabel(
  repoPath: string,
  projectRoot: string,
  platform: Platform,
): string {
  const trimmedRepo = repoPath.trim()
  const repo = parseTargetPath(trimmedRepo, platform)
  if (!repo.absolute) {
    return repo.segments.length === 0 ? '.' : repo.segments.join('/')
  }
  const root = parseTargetPath(projectRoot, platform)
  if (!root.absolute) return trimmedRepo
  const fold = (value: string): string => (platform === 'win32' ? value.toLowerCase() : value)
  if (fold(repo.root) !== fold(root.root)) return trimmedRepo
  if (repo.segments.length < root.segments.length) return trimmedRepo
  for (let i = 0; i < root.segments.length; i++) {
    if (fold(repo.segments[i]!) !== fold(root.segments[i]!)) return trimmedRepo
  }
  const rel = repo.segments.slice(root.segments.length)
  return rel.length === 0 ? '.' : rel.join('/')
}

function uniqueGitRepositories(
  project: Pick<Project, 'repositories'>,
  platform: Platform,
): { path: string; key: string }[] {
  const out: { path: string; key: string }[] = []
  const seen = new Set<string>()
  for (const repo of project.repositories ?? []) {
    if (!repo.git || repo.missing) continue
    const key = targetPathKey(repo.path, platform)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push({ path: repo.path, key })
  }
  return out
}

/**
 * Builds a `HostTargetProject` from a host `Project`, attaching multi-repo metadata and default
 * worktree repository hints only when the project contains more than one non-missing Git repo.
 */
export function toHostTargetProject(
  project: Pick<
    Project,
    'path' | 'name' | 'repositories' | 'worktreeRepositories' | 'botsOnCurrentBranch'
  >,
  platform: Platform,
  worktreeRepositoriesOverride?: 'all' | readonly string[],
  botsOnCurrentBranchOverride?: boolean,
): HostTargetProject {
  const gitRepos = uniqueGitRepositories(project, platform)
  // Always propagate an explicit project-level setting regardless of shallow repo-scan state;
  // session launch decides whether a worktree applies to the folder.
  const currentBranch =
    (botsOnCurrentBranchOverride ?? project.botsOnCurrentBranch) === true
      ? { botsOnCurrentBranch: true as const }
      : {}
  if (gitRepos.length <= 1) {
    return { path: project.path, name: project.name, ...currentBranch }
  }
  const labelByKey = new Map<string, string>()
  const labelSet = new Set<string>()
  for (const repo of gitRepos) {
    const label = formatTargetRepoLabel(repo.path, project.path, platform)
    labelByKey.set(repo.key, label)
    labelSet.add(label)
  }
  const repositories = [...labelSet].sort((a, b) => a.localeCompare(b))
  const setting =
    worktreeRepositoriesOverride !== undefined
      ? worktreeRepositoriesOverride
      : project.worktreeRepositories

  let defaultWorktreeRepositories: HostTargetDefaultWorktreeRepos
  if (setting === 'all') {
    defaultWorktreeRepositories = 'all'
  } else if (Array.isArray(setting)) {
    const matched = new Set<string>()
    for (const raw of setting) {
      if (typeof raw !== 'string' || raw.trim() === '') continue
      const resolved = joinRelativeTargetPath(project.path, raw, platform)
      const label = labelByKey.get(targetPathKey(resolved, platform))
      if (label !== undefined) matched.add(label)
    }
    const configured = [...matched].sort((a, b) => a.localeCompare(b))
    defaultWorktreeRepositories = configured.length > 0 ? configured : 'explicit_required'
  } else {
    defaultWorktreeRepositories =
      repositories.length <= WORKTREE_DEFAULT_REPO_LIMIT ? 'all' : 'explicit_required'
  }

  return {
    path: project.path,
    name: project.name,
    multiRepo: true,
    repositories,
    defaultWorktreeRepositories,
    ...currentBranch,
  }
}

/**
 * Whether a remote project needs a fallback `projects.worktreeSettings` probe to distinguish an
 * older host's configured default worktree repositories from an unconfigured `> 8` repo project.
 */
export function needsRemoteWorktreeSettingsProbe(
  project: Pick<Project, 'repositories' | 'worktreeRepositories'>,
  platform: Platform,
): boolean {
  if (project.worktreeRepositories !== undefined) return false
  return uniqueGitRepositories(project, platform).length > WORKTREE_DEFAULT_REPO_LIMIT
}

/**
 * Maps remote `Project[]` into `HostTargetProject[]`, probing `projects.worktreeSettings` only for
 * projects with `> 8` Git repos whose `worktreeRepositories` field was not returned by `projects.list`
 * (e.g. older remote hosts). Strictly bounded by `timeoutMs` and never throws.
 */
export async function resolveRemoteHostTargetProjects(params: {
  hostId: string
  platform: Platform
  projects: readonly Project[]
  callHost(hostId: string, method: string, payload: unknown): Promise<unknown>
  timeoutMs: number
}): Promise<HostTargetProject[]> {
  const { hostId, platform, projects, callHost, timeoutMs } = params
  const probeTargets = projects.filter((project) =>
    needsRemoteWorktreeSettingsProbe(project, platform),
  )
  if (probeTargets.length === 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return projects.map((project) => toHostTargetProject(project, platform))
  }

  const overrides = new Map<string, 'all' | readonly string[]>()
  const currentBranchOverrides = new Map<string, boolean>()
  await new Promise<void>((resolve) => {
    let remaining = probeTargets.length
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      ;(timer as { unref: () => void }).unref()
    }

    for (const project of probeTargets) {
      const key = targetPathKey(project.path, platform)
      let req: Promise<unknown>
      try {
        req = Promise.resolve(callHost(hostId, 'projects.worktreeSettings', { path: project.path }))
      } catch {
        req = Promise.reject(new Error('probe_failed'))
      }
      req.then(
        (value) => {
          if (!done && value && typeof value === 'object') {
            const parsed = value as Partial<ProjectWorktreeSettings>
            const repos = parsed.repositories
            if (repos === 'all' || Array.isArray(repos)) {
              overrides.set(key, repos)
            }
            if (typeof parsed.botsOnCurrentBranch === 'boolean') {
              currentBranchOverrides.set(key, parsed.botsOnCurrentBranch)
            }
          }
          remaining -= 1
          if (remaining === 0) finish()
        },
        () => {
          remaining -= 1
          if (remaining === 0) finish()
        },
      )
    }
  })

  return projects.map((project) => {
    const key = targetPathKey(project.path, platform)
    return toHostTargetProject(
      project,
      platform,
      overrides.get(key),
      currentBranchOverrides.get(key),
    )
  })
}

/** Optional Model API provider state overriding `AgentStatus` flags when resolving readiness. */
export interface AgentToolProviderReadiness {
  officialDisabled?: boolean
  hasUsableProvider?: boolean
}

/**
 * Resolves whether an agent can be started by session tools, Bots, or cross-host dispatch.
 * Returns null for unregistered, disabled, or hidden agents; aligns Model API readiness with
 * normal new sessions so agents with a usable bound custom provider are ready without official
 * sign-in while agents with no usable source stay `needs_sign_in`.
 */
export function resolveToolAgentStatus(
  status: Pick<
    AgentStatus,
    | 'id'
    | 'registered'
    | 'disabled'
    | 'hidden'
    | 'state'
    | 'uninstalled'
    | 'package'
    | 'cli'
    | 'signIn'
    | 'officialDisabled'
    | 'hasUsableProvider'
  > & { harnessId?: HarnessId },
  providerState?: AgentToolProviderReadiness,
): HostTargetAgent['status'] | null {
  if (status.registered === false || status.disabled || status.hidden) return null
  switch (status.state) {
    case 'not-installed':
    case 'node-missing':
    case 'node-outdated':
      return 'not_installed'
    case 'installing':
      return 'installing'
    case 'failed':
      return 'failed'
  }
  if (status.uninstalled || (status.package && !status.package.installed && !status.cli)) {
    return 'not_installed'
  }
  const harnessId = status.harnessId ?? harnessOf(status.id)
  const providerCapable = supportsModelProviders(harnessId)
  const officialDisabled =
    providerCapable && (providerState?.officialDisabled ?? status.officialDisabled === true)
  const hasUsableProvider =
    providerCapable && (providerState?.hasUsableProvider ?? status.hasUsableProvider === true)
  if (hasUsableProvider) return 'ready'
  if (officialDisabled) return 'needs_sign_in'
  return status.signIn === 'required' ? 'needs_sign_in' : 'ready'
}

/** An agent in the cross-host target list. */
export interface HostTargetAgent {
  id: AgentId
  name: string
  harnessId: HarnessId
  harnessName: string
  ready: boolean
  status: 'ready' | 'needs_sign_in' | 'installing' | 'not_installed' | 'failed'
  mcp: boolean
}

/** The local host or a paired host as a dispatch target; paired hosts are open to each other. */
export interface HostBridgeTarget extends HostReach {
  /** Null for the local host. */
  hostId: string | null
  name: string
  platform: Platform
  self: boolean
  projects: HostTargetProject[]
  agents: HostTargetAgent[]
  load: {
    cpuPct: number | null
    memPct: number | null
    workingSessions: number
  } | null
}

/** Which computer a call goes to, without what runs there, so none has to be asked to name one. */
export type HostBridgeRef = Pick<
  HostBridgeTarget,
  'hostId' | 'name' | 'platform' | 'online' | 'stale' | 'paused' | 'self'
>

/** A remote host's agent with its cached options, for cross-host list_agents and start_session. */
export interface RemoteAgentCatalogEntry {
  id: AgentId
  name: string
  harnessId: HarnessId
  harnessName: string
  status: 'ready' | 'needs_sign_in' | 'installing' | 'not_installed' | 'failed'
  offersFullAccess: boolean
  /** Whether optional Kettu-managed permission modes are turned on for this agent (Pi). */
  permissionModes?: boolean
  startMode?: string
  defaultMode?: string | null
  /** Optional native mode choices for unranked harnesses that expose a select mode option. */
  modes?: { id: string; name: string; description: string }[]
  models:
    | {
        id: string
        name: string
        efforts: string[] | null
        serviceTiers?: { id: string; name: string; description?: string }[]
      }[]
    | null
  efforts: string[] | null
  /** Underlying config option id for `thought_level` (e.g. `effort` or `reasoning_effort`). */
  effortOptionId?: string
  /** Optional speed tiers offered by this agent (e.g. Codex fast-mode or proxy service_tier). */
  serviceTiers?: { id: string; name: string; description?: string }[] | null
  /** Underlying config option id for `serviceTiers` (`service_tier` or `fast-mode`). */
  serviceTierOptionId?: string
  /** Underlying config option type for `serviceTiers`. */
  serviceTierOptionType?: 'select' | 'boolean'
}

/** A role in a remote host's catalog. */
export interface RemoteRoleEntry {
  id: string
  name: string
  description: string
  agent?: string
  model?: string
  effort?: string
}

/** One window of an agent's plan as last read, without anything that names the account or plan. */
export interface AgentLimitWindow {
  window: string
  /** Null when only the window's reset is known. */
  remainingPercent: number | null
  resetsAt: number | null
  readAt: number | null
}

/** The cached windows of each agent that has any. */
export type AgentLimitWindows = Partial<Record<AgentId, AgentLimitWindow[]>>

/** A remote host's agents and roles, from `sessions.toolCatalog`. */
export interface RemoteAgentCatalog {
  agents: RemoteAgentCatalogEntry[]
  roles: RemoteRoleEntry[]
  /** Only when asked for; still absent then from a host too old to share them. */
  limits?: AgentLimitWindows
}

/** A mode or option with its display name. */
export interface RemoteToolOption {
  id: string
  name: string
}

/** Effective Bot work permission ceiling enforced on a session alongside its native harness mode. */
export interface RemoteSessionPermission {
  level: BotGrantLevel
  scopeLevel: PermissionScope['level']
  requestedMode?: string | null
}

/** A paired computer's session; `pinnedAt` is absent when its older version does not say. */
export type RemoteSessionSummary = Omit<SessionSummary, 'pinnedAt'> &
  Partial<Pick<SessionSummary, 'pinnedAt'>>

/** One session's details and full latest reply, from `sessions.toolInspect`. */
export interface RemoteSessionInspect {
  summary: RemoteSessionSummary
  lastReply: string | null
  /** Latest own-user message text in the session when present; absent on older hosts. */
  lastUserText?: string | null
  mode: RemoteToolOption | null
  /** Effective Bot work permission ceiling when enforced by Kettu; omitted/null otherwise. */
  permission?: RemoteSessionPermission | null
  choices: {
    model: RemoteToolOption | null
    effort: RemoteToolOption | null
  }
  held: boolean
  /** Whether someone else's text set off the session's last turn; absent before 0.1.97. */
  outside?: boolean
  /** Remote coordinator that created this session, when present; absent on older hosts. */
  remoteStartedBy?: RemoteStarterRef | null
  /** Live pending user requests and active background work for this session and its descendants. */
  runningWork?: RunningWork[]
}

/**
 * Count-only summary of pending user requests and active background work attached to a child
 * session when its turn ends. Carries no untrusted titles, commands, or agent prose so it can be
 * included safely in parent completion reports.
 */
export interface ReportPendingWork {
  waitingRequests: number
  descendantTurns?: number
  commands?: number
  tasks?: number
  subagents?: number
  monitors?: number
  scheduled?: number
  unnamed?: boolean
}

/**
 * Aggregates live `RunningWork` entries (or fallback `SessionSummary` metadata) into a count-only
 * `ReportPendingWork` snapshot for parent turn-end reports. Returns null when nothing remains.
 */
export function summarizeReportPendingWork(
  targetId: string,
  work?: readonly RunningWork[],
  fallback?: { waitingRequests?: number; stillRunning?: StillRunning | null },
): ReportPendingWork | null {
  let waitingRequests = 0
  let descendantTurns = 0
  let commands = 0
  let tasks = 0
  let subagents = 0
  let monitors = 0
  let scheduled = 0
  let unnamed = false

  if (work !== undefined) {
    let ownWaiting = 0
    for (const item of work) {
      const own = item.sessionId === targetId
      if (!own && item.turn) descendantTurns++
      if (item.waiting > 0) {
        waitingRequests += item.waiting
        if (own) ownWaiting += item.waiting
      }
      commands += item.commands.length
      tasks += item.tasks.length
      subagents += item.subagents.length
      scheduled += item.scheduled
      if (item.unnamed) unnamed = true
    }
    const extraOwnWaiting = Math.max(0, (fallback?.waitingRequests ?? 0) - ownWaiting)
    waitingRequests += extraOwnWaiting
  } else {
    waitingRequests = Math.max(0, fallback?.waitingRequests ?? 0)
    const still = fallback?.stillRunning
    if (still) {
      commands += still.commands
      subagents += still.subagents
      monitors += still.monitors ?? 0
      tasks += still.workflows ?? 0
      scheduled += still.scheduled ?? 0
      if (still.unnamed) unnamed = true
    }
  }

  if (
    waitingRequests === 0 &&
    descendantTurns === 0 &&
    commands === 0 &&
    tasks === 0 &&
    subagents === 0 &&
    monitors === 0 &&
    scheduled === 0 &&
    !unnamed
  ) {
    return null
  }
  return {
    waitingRequests,
    ...(descendantTurns > 0 ? { descendantTurns } : {}),
    ...(commands > 0 ? { commands } : {}),
    ...(tasks > 0 ? { tasks } : {}),
    ...(subagents > 0 ? { subagents } : {}),
    ...(monitors > 0 ? { monitors } : {}),
    ...(scheduled > 0 ? { scheduled } : {}),
    ...(unnamed ? { unnamed: true } : {}),
  }
}

/** How long a computer takes at most to record or compare the files of a paired one's step. */
export const STEP_PATHS_TIMEOUT_MS = 60_000

/** The files a step's session changed outside its `allowed_paths`, from `sessions.checkStepPaths`. */
export interface RemoteStepPaths {
  /** False when the files were not recorded before the step, as outside Git. */
  recorded: boolean
  /** Relative to the session's folder, with `/`; at most `MAX_OUTSIDE_LISTED`. */
  files: string[]
  /** How many more there are. */
  more: number
  /** Why the files could not be compared. */
  error: string | null
}

const STEP_PATH_CHARS = 1024
const STEP_PATHS_ERROR_CHARS = 2000

/**
 * Reads a paired computer's answer, whose text is shown and goes into a prompt: bounded, one line a
 * file. Null when it is no such answer.
 */
export function parseRemoteStepPaths(value: unknown): RemoteStepPaths | null {
  if (typeof value !== 'object' || value === null) return null
  const { recorded, files, more, error } = value as Record<string, unknown>
  if (typeof recorded !== 'boolean' || !Array.isArray(files)) return null
  if (error !== null && typeof error !== 'string') return null
  if (typeof more !== 'number' || !Number.isSafeInteger(more) || more < 0) return null
  const listed: string[] = []
  for (const file of files.slice(0, MAX_OUTSIDE_LISTED)) {
    if (typeof file !== 'string' || !file) return null
    listed.push(oneLine(file, STEP_PATH_CHARS))
  }
  if (more > 0 && listed.length === 0) return null
  return {
    recorded,
    files: listed,
    more: more + files.length - listed.length,
    error: error === null ? null : oneLine(error, STEP_PATHS_ERROR_CHARS),
  }
}

function oneLine(text: string, chars: number): string {
  const line = text.slice(0, chars).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '\uFFFD')
  return text.length > chars ? `${line}...` : line
}

/** One formatted turn of history, from `sessions.toolHistory`. */
export interface RemoteHistoryTurn {
  number: number
  agentId: AgentId
  agentName: string
  text: string
}

/** A message to a session from another one's tool. */
export interface ToolSendParams {
  sessionId: string
  text: ToolMessage
  from?: FromSession
  now?: boolean
  /** The same for a call repeated because its answer was lost, which runs once. */
  requestId?: string
}

// Older receivers require a string and must reject a message they cannot deliver in full.
export type ToolMessage = string | UserContent[]

export function messageContent(message: ToolMessage): UserContent[] {
  return typeof message === 'string' ? [{ type: 'text', text: message }] : message
}

/** How a cross-session message was delivered, from `sessions.toolSend`. */
export interface RemoteToolDelivery {
  delivered: 'sent' | 'queued' | 'steered' | 'interrupted'
  reason?: string
}

/** A session a stop reached on another computer than the one it stopped. */
export interface RemoteStoppedSession {
  id: string
  title: string
  hostId: string
  hostName: string
}

/** One it could not stop there, which may still run. */
export interface RemoteStopFailure extends RemoteStoppedSession {
  reason: string
}

/** What `sessions.toolStop` stopped, cascade included. */
export interface RemoteToolStopResult {
  stoppedTurn: boolean
  clearedQueue: number
  stoppedSubagents: { id: string; title: string }[]
  stoppedSessions: { id: string; title: string }[]
  stoppedTasks: string[]
  /** What the stopped sessions had started on further computers; absent before 0.1.100. */
  remoteStopped?: RemoteStoppedSession[]
  remoteFailed?: RemoteStopFailure[]
  alreadyIdle: boolean
}

/** 跨机或本机会话安全标记已读的返回结果（对应 `sessions.toolMarkRead`）。 */
export interface RemoteToolMarkReadResult {
  cleared: boolean
  attention: SessionAttention
  when: 'now' | 'after_turn'
}

/** 跨机取消归档会话的返回结果（对应 `sessions.unarchive`）。 */
export interface RemoteToolUnarchiveResult {
  unarchived: boolean
}

/** Result of `sessions.toolSwitchAgent`: updated session state after an in-place agent/model switch. */
export interface RemoteToolSwitchAgentResult {
  summary: SessionSummary
  previousAgentId: AgentId
  switched: boolean
  mode: RemoteToolOption | null
  choices: {
    model: RemoteToolOption | null
    effort: RemoteToolOption | null
  }
  delivery?: RemoteToolDelivery
}

/** Parameters of `sessions.dispatchRemote`, manual cross-host delegation run on the host. */
export interface RemoteDispatchParams {
  originSessionId: string
  /** Null for this host itself (another local project); remote callers targeting another computer must pass its paired host id. */
  targetHostId: string | null
  targetHostName?: string
  targetHostPlatform?: Platform
  /** Absolute project path on the target host, or null for a scratch folder. */
  targetProjectPath: string | null
  targetProjectName?: string | null
  targetAgentId: AgentId
  targetAgentName?: string
  /** Short task text previewed on the origin session's card. */
  taskText: string
  /** The full first prompt sent to the target session. */
  promptText: string
  /** Any of the four permission modes, Full access included. */
  mode?: string
  /** Start the target session in a worktree of its own. */
  worktree?: boolean
  /** The client's interface language tag. */
  language?: string
  /** The client's id of this delegation: a retry with it goes on with the session it started. */
  requestId?: string
}

/** Result of `sessions.dispatchRemote`. */
export interface RemoteDispatchResult {
  delegationId: string
  summary: SessionSummary
}

/** The session create parameters passed through to a remote host. */
export interface HostBridgeCreateSessionParams {
  agentId: AgentId
  projectPath: string | null
  options?: Record<string, string | boolean>
  prompt?: UserContent[]
  worktree?: { base: string; branch?: string; repositories?: string[] }
  role?: string
  title?: string
  language?: string
  from?: FromSession
  remoteStartedBy?: RemoteStarterRef
  /** Optional cross-harness permission mode propagated to the remote session. */
  permissionMode?: WorkflowPermissionMode | null
  /** Optional relative file/folder allowlist constraining auto-approved edits on the remote session. */
  allowedPaths?: string[]
  /** Optional authorized grant roots that must contain the resolved `projectPath` via realpath. */
  authorizedRoots?: string[]
}

/** A cross-host bridge call from the agent host to main or the daemon. */
export type HostBridgeCall =
  /** `hostsOnly` names the paired hosts at once, without asking each for what runs there. */
  | { kind: 'list_targets'; hostsOnly?: true }
  /** Wakes an on-demand standby host and returns its refreshed target snapshot. */
  | { kind: 'wake_host'; hostId: string }
  | { kind: 'list_agents'; hostId: string; agentId?: AgentId; limits?: true }
  /** Answers with its `KettuRole[]`, or null from a host too old to list them. */
  | { kind: 'list_roles'; hostId: string }
  | { kind: 'list_sessions'; hostId: string; projectPath?: string }
  | { kind: 'inspect_session'; hostId: string; sessionId: string }
  | { kind: 'record_step_paths'; hostId: string; sessionId: string }
  | { kind: 'check_step_paths'; hostId: string; sessionId: string; allowedPaths: string[] }
  | { kind: 'read_history'; hostId: string; sessionId: string }
  | { kind: 'remove_attachments'; hostId: string; ids: string[] }
  | {
      kind: 'upload_attachment'
      hostId: string
      // The daemon forwards bridge calls over JSON IPC.
      source: { name: string; dataBase64: string; mimeType: string }
    }
  | {
      kind: 'create_session'
      hostId: string
      params: HostBridgeCreateSessionParams
      /** The same for a call repeated because its answer was lost, which runs once. */
      requestId?: string
    }
  | {
      kind: 'send_session'
      hostId: string
      sessionId: string
      text: ToolMessage
      from?: FromSession
      now?: boolean
      /** True when attributing a Bot's follow-up to its own `bot_work` session via `sessions.toolSend`. */
      ownBotWork?: boolean
      /** The same for a call repeated because its answer was lost, which runs once. */
      requestId?: string
    }
  | { kind: 'stop_session'; hostId: string; sessionId: string; cascade: boolean }
  | { kind: 'archive_session'; hostId: string; sessionId: string; byAgent?: string }
  | { kind: 'unarchive_session'; hostId: string; sessionId: string }
  | { kind: 'rename_session'; hostId: string; sessionId: string; title: string }
  | {
      kind: 'set_session_visibility'
      hostId: string
      sessionId: string
      visibility: BotWorkVisibility
    }
  | { kind: 'mark_session_read'; hostId: string; sessionId: string }
  | {
      kind: 'switch_session_agent'
      hostId: string
      sessionId: string
      agentId: AgentId
      options?: Record<string, string | boolean>
      mode?: string
      maxRank?: ModeRank
      summarize?: boolean
      text?: string
      from?: FromSession
      /** True when a Bot writes a follow-up into one of the user's own sessions (enforces Bot clamping). */
      botUserSession?: boolean
    }
  | {
      kind: 'computer_call'
      hostId: string
      caller: RemoteComputerCaller
      tool: ComputerToolName
      input: Record<string, unknown>
    }
  | {
      kind: 'computer_control'
      hostId: string
      sourceSessionId: string
      action: RemoteComputerControlAction
    }
  | {
      kind: 'remote_desktop_agent_call'
      /** `'local'` for this computer's own sessions, or the paired calling device id. */
      deviceId: string
      caller: RemoteComputerCaller
      tool: ComputerScreenToolName
      input: Record<string, unknown>
    }
  | {
      kind: 'remote_desktop_agent_control'
      /** `'local'` for this computer's own sessions, or the paired calling device id. */
      deviceId: string
      sourceSessionId: string
      action: RemoteComputerControlAction
    }

/** The answer to a cross-host bridge call. */
export type HostBridgeAnswer =
  | { ok: true; data: unknown }
  | {
      ok: false
      code: 'offline' | 'not_found' | 'conflict' | 'invalid' | 'failed'
      message: string
      /** No answer came because macOS paused the app that holds the connections. */
      paused?: true
      /** Original remote RPC / PortError code when the failure came from a peer host. */
      remoteCode?: PortErrorCode
      /** Optional structured error metadata forwarded from the remote RPC error. */
      data?: unknown
    }

/** Remote host lifecycle and session events pushed to the agent host. */
export type HostBridgeEvent =
  | { kind: 'host_online'; hostId: string; hostName: string }
  | { kind: 'host_offline'; hostId: string }
  | {
      kind: 'session_update'
      hostId: string
      summary: SessionSummary
    }
  | { kind: 'session_removed'; hostId: string; sessionId: string }

/** Statuses in which a dispatched session still counts as running. */
export const ACTIVE_DISPATCH_STATUSES: ReadonlySet<SessionStatus> = new Set([
  'starting',
  'running',
  'awaiting_permission',
])
