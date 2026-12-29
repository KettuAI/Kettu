// Pure open-target containment and built-in browser visibility rules for Bot chats (#4660, #4751).

import type { SessionSummary } from '@shared/agent-host'
import { isBotWorkSession, type BotRequest } from '@shared/bots'
import {
  activeBrowserControl,
  type BrowserState,
  type ExternalBrowserSessionState,
} from '@shared/browser'
import { mapWslPathToWindows } from '@shared/wsl-path'

const HOST_PREFIX = 'kettu-host:'
const HOST_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/
const ABSOLUTE_PATH = /^(?:[\\/]|[a-z]:[\\/])/i
const WINDOWS_DRIVE = /^[a-z]:/i

function hostOf(path: string): string | null {
  return path.startsWith(HOST_PREFIX) ? (HOST_QUALIFIED.exec(path)?.[1] ?? null) : null
}

function stripHost(path: string): string {
  return path.startsWith(HOST_PREFIX) ? (HOST_QUALIFIED.exec(path)?.[2] ?? path) : path
}

function qualifyHost(hostId: string | null, path: string): string {
  return hostId === null ? path : `${HOST_PREFIX}${hostId}:${path}`
}

function isAbsoluteHostPath(path: string): boolean {
  return ABSOLUTE_PATH.test(path)
}

function joinHostFilePath(projectPath: string, path: string): string {
  const root = stripHost(projectPath)
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  return path === '' ? root : `${root.replace(/[\\/]+$/, '')}${sep}${path.split('/').join(sep)}`
}

function normalizePathKey(value: string): string {
  const hostId = hostOf(value)
  const raw = stripHost(value)
  const windows = raw.includes('\\') || WINDOWS_DRIVE.test(raw)
  let slashed = raw.replace(/\\/g, '/')
  if (slashed.length > 1 && !/^[A-Za-z]:\/$/.test(slashed)) {
    slashed = slashed.replace(/\/+$/, '')
  }
  const normalized = windows ? slashed.toLowerCase() : slashed
  return `${hostId ?? ''}\0${normalized}`
}

function sameQualifiedPath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  return normalizePathKey(a) === normalizePathKey(b)
}

function isQualifiedPathWithin(target: string, root: string): boolean {
  const targetKey = normalizePathKey(target)
  const rootKey = normalizePathKey(root)
  if (targetKey === rootKey) return true
  if (hostOf(target) !== hostOf(root)) return false
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  return targetKey.startsWith(prefix)
}

function normalizeSlashedRoot(raw: string): string {
  const slashes = raw.replace(/\\/g, '/')
  return slashes.length > 1 && !/^[A-Za-z]:\/$/.test(slashes)
    ? slashes.replace(/\/+$/, '')
    : slashes
}

/** Normalizes a workspace-relative path and rejects empty or traversal (`..`) paths. */
export function normalizeBotWorkspaceRelPath(raw: string): string | null {
  const trimmed = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!trimmed) return null
  const parts = trimmed.split('/').filter(Boolean)
  if (parts.length === 0 || parts.some((segment) => segment === '.' || segment === '..')) {
    return null
  }
  return parts.join('/')
}

/** Returns a workspace-relative POSIX path if `candidateHostPath` lies strictly inside `workspaceHostPath`. */
function relativeWithinWorkspace(
  candidateHostPath: string,
  workspaceHostPath: string,
): string | null {
  const root = normalizeSlashedRoot(workspaceHostPath)
  const target = normalizeSlashedRoot(candidateHostPath)
  if (!root || !target) return null
  const windows = workspaceHostPath.includes('\\') || WINDOWS_DRIVE.test(root)
  const prefix = root.endsWith('/') ? root : `${root}/`
  const inside = windows
    ? target.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
    : target.startsWith(prefix)
  if (!inside) return null
  return normalizeBotWorkspaceRelPath(target.slice(prefix.length))
}

export type BotFileOpenResolution =
  | { kind: 'bot-space'; botId: string; path: string }
  | { kind: 'bot-granted'; botId: string; root: string; path: string }
  | { kind: 'default-app'; localPath: string }
  | { kind: 'unsupported-remote'; hostFile: string }

export interface BotFileOpenInput {
  botId: string
  workspacePath: string | null
  projectPath: string
  path: string
  root?: string
  /** True when `root` is an authorized Bot-granted directory on the Bot's home host. */
  grantedRoot?: boolean
  agent?: boolean
  web: boolean
  /**
   * Local WSL 2 distribution name when running on Windows desktop and the target host is a
   * same-machine WSL 2 host; omit or pass null for non-Windows clients and remote hosts.
   */
  wslDistro?: string | null
}

/**
 * Pure routing decision when opening a file from a Bot page:
 * - Files strictly inside the Bot's workspace route to the Bot Files column inline preview.
 * - Files strictly inside a Bot-granted project or folder on the matching host also route to the
 *   Bot inline preview (working consistently across Desktop local, remote, and Web).
 * - Other local external files on desktop open in the system default app.
 * - Other remote or web external files report an explicit non-dead fallback with their path.
 */
export function resolveBotFileOpenTarget(input: BotFileOpenInput): BotFileOpenResolution {
  const targetRoot = input.root ?? input.projectPath
  if (!input.agent && input.workspacePath) {
    if (sameQualifiedPath(targetRoot, input.workspacePath)) {
      const rel = isAbsoluteHostPath(input.path)
        ? relativeWithinWorkspace(input.path, stripHost(input.workspacePath))
        : normalizeBotWorkspaceRelPath(input.path)
      if (rel) return { kind: 'bot-space', botId: input.botId, path: rel }
    } else if (hostOf(targetRoot) === hostOf(input.workspacePath)) {
      const fullHostPath = isAbsoluteHostPath(input.path)
        ? stripHost(input.path)
        : joinHostFilePath(targetRoot, input.path)
      const rel = relativeWithinWorkspace(fullHostPath, stripHost(input.workspacePath))
      if (rel) return { kind: 'bot-space', botId: input.botId, path: rel }
    }
  }
  if (
    !input.agent &&
    input.grantedRoot &&
    input.root &&
    (!input.workspacePath || hostOf(input.root) === hostOf(input.workspacePath))
  ) {
    const rel = isAbsoluteHostPath(input.path)
      ? relativeWithinWorkspace(input.path, stripHost(input.root))
      : normalizeBotWorkspaceRelPath(input.path)
    if (rel) return { kind: 'bot-granted', botId: input.botId, root: input.root, path: rel }
  }
  const hostFile = input.agent
    ? input.path
    : isAbsoluteHostPath(input.path)
      ? stripHost(input.path)
      : joinHostFilePath(targetRoot, input.path)
  if (!input.web) {
    const targetHostId = hostOf(targetRoot)
    if (targetHostId === null && isAbsoluteHostPath(hostFile)) {
      return { kind: 'default-app', localPath: hostFile }
    }
    if (targetHostId !== null && input.wslDistro) {
      const mapped = mapWslPathToWindows(hostFile, input.wslDistro)
      if (mapped !== null) return { kind: 'default-app', localPath: mapped }
    }
  }
  return { kind: 'unsupported-remote', hostFile }
}

export type BotFolderRevealResolution =
  | { kind: 'bot-space-folder'; botId: string; path: string }
  | { kind: 'file-manager'; localPath: string }
  | { kind: 'unsupported-remote'; hostFile: string }

/** Pure routing decision when revealing a folder from a Bot page. */
export function resolveBotFolderRevealTarget(
  input: Omit<BotFileOpenInput, 'agent'>,
): BotFolderRevealResolution {
  const targetRoot = input.root ?? input.projectPath
  if (input.workspacePath) {
    if (sameQualifiedPath(targetRoot, input.workspacePath)) {
      const rel = isAbsoluteHostPath(input.path)
        ? relativeWithinWorkspace(input.path, stripHost(input.workspacePath))
        : normalizeBotWorkspaceRelPath(input.path)
      if (rel) return { kind: 'bot-space-folder', botId: input.botId, path: rel }
    } else if (hostOf(targetRoot) === hostOf(input.workspacePath)) {
      const fullHostPath = isAbsoluteHostPath(input.path)
        ? stripHost(input.path)
        : joinHostFilePath(targetRoot, input.path)
      const rel = relativeWithinWorkspace(fullHostPath, stripHost(input.workspacePath))
      if (rel) return { kind: 'bot-space-folder', botId: input.botId, path: rel }
    }
  }
  const hostFile = isAbsoluteHostPath(input.path)
    ? stripHost(input.path)
    : joinHostFilePath(targetRoot, input.path)
  if (!input.web) {
    const targetHostId = hostOf(targetRoot)
    if (targetHostId === null && isAbsoluteHostPath(hostFile)) {
      return { kind: 'file-manager', localPath: hostFile }
    }
    if (targetHostId !== null && input.wslDistro) {
      const mapped = mapWslPathToWindows(hostFile, input.wslDistro)
      if (mapped !== null) return { kind: 'file-manager', localPath: mapped }
    }
  }
  return { kind: 'unsupported-remote', hostFile }
}

export interface MatchedBotWorkSession {
  sessionId: string
  projectPath: string
}

function workSessionMatchesPath(
  summary: SessionSummary,
  targetPath: string,
  requestProjectPath?: string | null,
): boolean {
  const candidates: string[] = [summary.projectPath]
  if (summary.worktree?.path) candidates.push(summary.worktree.path)
  if (summary.worktree?.cwd) candidates.push(summary.worktree.cwd)
  for (const repo of summary.worktree?.repositories ?? []) {
    if (repo.path) candidates.push(repo.path)
  }
  if (requestProjectPath) candidates.push(requestProjectPath)
  return candidates.some(
    (candidate) =>
      sameQualifiedPath(candidate, targetPath) || isQualifiedPathWithin(targetPath, candidate),
  )
}

/**
 * Finds the most recent unarchived work session owned by `botId` whose project or worktree matches
 * `targetPath`, so diffs and Git actions can open in that work session's full side-panel view.
 */
export function findBotWorkSessionForRepo(
  botId: string,
  targetPath: string,
  requestsById: Readonly<Record<string, BotRequest>>,
  sessionsById: Readonly<Record<string, SessionSummary>>,
): MatchedBotWorkSession | null {
  if (!targetPath) return null
  let best: { sessionId: string; projectPath: string; updatedAt: number } | null = null

  const consider = (
    current: { sessionId: string; projectPath: string; updatedAt: number } | null,
    summary: SessionSummary | undefined,
    requestProjectPath?: string | null,
  ): { sessionId: string; projectPath: string; updatedAt: number } | null => {
    if (!summary || summary.archivedAt !== null || !isBotWorkSession(summary)) return current
    if (summary.bot?.botId !== botId) return current
    if (!workSessionMatchesPath(summary, targetPath, requestProjectPath)) return current
    if (!current || summary.updatedAt > current.updatedAt) {
      return {
        sessionId: summary.id,
        projectPath: summary.projectPath,
        updatedAt: summary.updatedAt,
      }
    }
    return current
  }

  for (const request of Object.values(requestsById)) {
    if (request.botId !== botId || request.archivedAt !== null || !request.sessionId) continue
    const reqPath = request.projectPath
      ? qualifyHost(request.targetHostId, request.projectPath)
      : null
    best = consider(best, sessionsById[request.sessionId], reqPath)
  }
  for (const summary of Object.values(sessionsById)) {
    best = consider(best, summary)
  }
  return best ? { sessionId: best.sessionId, projectPath: best.projectPath } : null
}

/** Default Bot built-in browser drawer width in px when docked beside the chat. */
export const DEFAULT_BOT_BROWSER_WIDTH = 520

/** Minimum Bot built-in browser drawer width in px. */
export const MIN_BOT_BROWSER_WIDTH = 400

/** Maximum Bot built-in browser drawer width in px. */
export const MAX_BOT_BROWSER_WIDTH = 720

/** Minimum chat width in px before the Bot browser drawer overlays the chat sheet. */
export const MIN_BOT_BROWSER_CHAT_WIDTH = 440

/** Minimum floating overlay width in px for narrow windows. */
const MIN_BOT_OVERLAY_WIDTH = 320

/** Derived docked/overlay geometry for the Bot built-in browser drawer. */
export interface BotBrowserLayout {
  overlay: boolean
  width: number
}

/** Computes docked vs overlay mode and clamped pixel width for the Bot built-in browser drawer. */
export function resolveBotBrowserLayout(
  sheetWidth: number,
  preferredWidth = DEFAULT_BOT_BROWSER_WIDTH,
): BotBrowserLayout {
  const wanted = Math.min(
    MAX_BOT_BROWSER_WIDTH,
    Math.max(
      MIN_BOT_BROWSER_WIDTH,
      Number.isFinite(preferredWidth) && preferredWidth > 0
        ? Math.round(preferredWidth)
        : DEFAULT_BOT_BROWSER_WIDTH,
    ),
  )
  if (!Number.isFinite(sheetWidth) || sheetWidth <= 0) {
    return { overlay: false, width: wanted }
  }
  const room = Math.floor(sheetWidth - MIN_BOT_BROWSER_CHAT_WIDTH)
  if (room < MIN_BOT_BROWSER_WIDTH) {
    return {
      overlay: true,
      width: Math.min(wanted, Math.max(MIN_BOT_OVERLAY_WIDTH, sheetWidth - 16)),
    }
  }
  return {
    overlay: false,
    width: Math.min(wanted, Math.min(MAX_BOT_BROWSER_WIDTH, room)),
  }
}

/** Visibility and status state for the Bot top-bar built-in browser button. */
export interface BotBrowserButtonState {
  visible: boolean
  open: boolean
  tabCount: number
  needsUser: boolean
  agentActive: boolean
  unseen: boolean
}

/** Derives whether the Bot top-bar browser button renders and which live state cue it shows. */
export function resolveBotBrowserButtonState(input: {
  isWeb: boolean
  sessionId: string | null
  open: boolean
  tabCount: number
  externalConnected?: boolean
  controlKind?: 'idle' | 'agent' | 'you' | 'asks' | null
  hasOriginRequest?: boolean
  unseen?: boolean
}): BotBrowserButtonState {
  if (input.isWeb || !input.sessionId) {
    return {
      visible: false,
      open: false,
      tabCount: 0,
      needsUser: false,
      agentActive: false,
      unseen: false,
    }
  }
  const tabCount = Math.max(0, input.tabCount)
  const visible = input.open || tabCount > 0 || input.externalConnected === true
  return {
    visible,
    open: input.open,
    tabCount,
    needsUser: input.controlKind === 'asks' || input.hasOriginRequest === true,
    agentActive: input.controlKind === 'agent',
    unseen: !input.open && input.unseen === true,
  }
}

/** Visibility and status state for the Bot top-bar terminal button. */
export interface BotTerminalButtonState {
  visible: boolean
  open: boolean
  tabCount: number
  needsPassword: boolean
  agentActive: boolean
  unseen: boolean
}

/** Derives whether the Bot top-bar terminal button renders and which live state cue it shows. */
export function resolveBotTerminalButtonState(input: {
  allowed: boolean
  sessionId: string | null
  open: boolean
  terminals: ReadonlyArray<{
    stale: boolean
    busy: boolean
    exitCode: number | null
    activity: boolean
    waiting: 'password' | null
    controlKind: 'idle' | 'agent' | 'you' | 'asks'
  }>
}): BotTerminalButtonState {
  if (!input.allowed || !input.sessionId) {
    return {
      visible: false,
      open: false,
      tabCount: 0,
      needsPassword: false,
      agentActive: false,
      unseen: false,
    }
  }
  const tabCount = input.terminals.length
  const visible = input.open || tabCount > 0
  let needsPassword = false
  let agentActive = false
  let hasActivity = false
  for (const terminal of input.terminals) {
    if (terminal.stale) continue
    if (terminal.waiting === 'password') needsPassword = true
    if (terminal.controlKind === 'agent' || (terminal.busy && terminal.exitCode === null)) {
      agentActive = true
    }
    if (terminal.activity) hasActivity = true
  }
  return {
    visible,
    open: input.open,
    tabCount,
    needsPassword,
    agentActive,
    unseen: !input.open && hasActivity,
  }
}

/**
 * Whether a `BrowserState` update for a Bot chat should automatically reveal the Bot browser
 * drawer (#4751): triggers when the first tab opens, when the agent transitions into asking the
 * user to take over (e.g. login handoff), or when a new origin permission request appears.
 */
export function shouldAutoOpenBotBrowserOnState(
  prev: BrowserState | undefined,
  next: BrowserState,
  origin: SessionSummary['origin'] | undefined,
): boolean {
  if (origin !== 'bot_main') return false
  const prevControl = activeBrowserControl(prev)
  const nextControl = activeBrowserControl(next)
  if (nextControl?.kind === 'asks' && prevControl?.kind !== 'asks') return true
  const nextOrigin = next.originRequest
  if (nextOrigin && nextOrigin.decision === null && prev?.originRequest?.id !== nextOrigin.id) {
    return true
  }
  const prevTabs = prev?.tabs.length ?? 0
  if (prevTabs === 0 && next.tabs.length > 0 && next.tabs.some((tab) => tab.by === 'agent')) {
    return true
  }
  return false
}

/**
 * Whether closing the last built-in browser tab in a Bot chat should fold the Bot browser drawer
 * closed and return to the Bot profile column.
 */
export function shouldAutoCloseBotBrowserOnState(
  prev: BrowserState | undefined,
  next: BrowserState,
  origin: SessionSummary['origin'] | undefined,
  externalEngine: ExternalBrowserSessionState['engine'] | undefined,
): boolean {
  if (origin !== 'bot_main') return false
  if (externalEngine !== undefined && externalEngine !== 'builtin') return false
  return (prev?.tabs.length ?? 0) > 0 && next.tabs.length === 0
}

/**
 * Whether Bot workbench toasts should anchor to the left chat column rather than the full main
 * area: enabled once the chat column node is mounted and either a right drawer (browser/swarm) or
 * the docked profile/tasks column occupies the right side.
 */
export function shouldAnchorBotToastToChatColumn(input: {
  hasChatCol: boolean
  rightDrawerOpen: boolean
  showProfileArea: boolean
  floating: boolean
  dockedOpen: boolean
}): boolean {
  return (
    input.hasChatCol &&
    (input.rightDrawerOpen || (input.showProfileArea && !input.floating && input.dockedOpen))
  )
}

export type BotMemoryDocViewMode = 'edit' | 'preview'

/**
 * Default body view mode for the Bot memory document page: new memories open in `'edit'` mode for
 * direct input, while existing entries open in rendered Markdown `'preview'` mode.
 */
export function defaultBotMemoryDocMode(targetMode: 'create' | 'edit'): BotMemoryDocViewMode {
  return targetMode === 'create' ? 'edit' : 'preview'
}
