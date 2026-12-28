// Pure lifecycle helpers for external desktop browser tabs: target label formatting, debugger
// detach classification, turn-end temporary tab cleanup, ungrouped-tab promotion, and shutdown
// tab collection.

import type {
  BrowserCurrentTarget,
  ExternalBrowserNotice,
  ExternalBrowserSessionState,
  ExternalBrowserTargetInfo,
  SessionBrowserEngine,
} from '@shared/browser'
import type { ControlOutcome, SurfaceControl } from '@shared/control'
import type { SettingsFile } from '@shared/settings'
import type { AutoConnectEnv, DiscoveredActivePort } from './autoconnect-port'
import { parseExtensionTabId } from './extension-cdp'
import type {
  ExtensionConnection,
  ExtensionDebuggerDetachMeta,
  ExtensionServer,
  ExtensionTabRecord,
} from './extension-server'
import type { ExternalCdpClient } from './external-cdp'
import type { NativeHostRegistrationResult } from './native-messaging'
import { isNeverOpened } from './policy'
import type { CdpTarget } from './transport'

export type ExtensionDebuggerDetachDecision =
  'ignore' | 'takeover_confirmed' | 'takeover_foreground_cancel' | 'verify_legacy_active'

/** Minimal session slice needed for owned/shared/kept tab bookkeeping. */
export interface ExternalTabLifecycleSession {
  readonly sessionId: string
  ownedTabs: string[]
  sharedTabs: string[]
  allowedTabs: Set<string>
  keptTabs: Set<string>
  backgroundCreatedTabs: Set<string>
  agentTab: string | null
}

export interface ExternalSession extends ExternalTabLifecycleSession {
  /** 本会话已获准切换使用的外部浏览器目标 ID（扩展 instanceId 或 'autoconnect'）。 */
  allowedTargets: Set<string>
  /** Session-approved http(s) origins tracked as fallback when `needsOriginApproval` is omitted. */
  approvedOrigins: Set<string>
  idleTimer: ReturnType<typeof setTimeout> | null
  /** Extension profile pinned to this session once it starts using one. */
  extensionInstanceId: string | null
  /** Monotonic generation incremented on every engine/target transition or teardown. */
  generation: number
  /** Monotonic counter incremented when a new browser action begins, cancelling in-flight turn-end cleanup. */
  activitySeq: number
  /** In-flight transition teardown promise awaited before attaching a new target for this session. */
  pendingTeardown: Promise<void> | null
}

export interface DirectOverlayWorld {
  contextId: number
  generation: number
}

export interface OverlaySyncGuard {
  sessionGeneration?: number
  targetGeneration?: number
  /** Allow syncing an extension overlay even when chrome.debugger is currently detached. */
  allowDetachedExtension?: boolean
  /** Allow resolving the direct isolated world even when forcing an explicit idle resync. */
  forceDirectWorld?: boolean
}

export interface SessionTargetTransition {
  engine: SessionBrowserEngine
  /** Explicit extension instance to pin when transitioning to extension mode; omit to keep existing. */
  extensionInstanceId?: string | null
  /** Persist `engine` in `sessionModes` (false for `settingsChanged()` migrating default-inheriting sessions). */
  persistMode: boolean
  /** Emit updated session state and sync extension states at the end of the transition. */
  emit: boolean
  /** Explicit prior engine when `defaultEngine()` already changed before `settingsChanged()` ran. */
  previousEngine?: SessionBrowserEngine
}

export interface ExtensionKnownTab extends ExtensionTabRecord {
  instanceId: string
}

export interface PhysicalTabOwner {
  sessionId: string
  tabId: string
  engine: 'autoconnect' | 'extension'
  generation: number
}

export interface AmbiguousDetachTakeover {
  sessionId: string
  instanceId: string
  tabId: number
  windowId: number | null
  sessionGeneration: number
  takeOverSince: number
  wasKeptBefore: boolean
  at: number
}

export interface ExternalBrowserDeps {
  env: AutoConnectEnv
  appVersion?: string
  helperBinaryPath?: string
  settings(): SettingsFile
  control(sessionId: string): SurfaceControl
  isInjecting(tabId: string): boolean
  /** 在异步导航/标签操作的关键步骤前二次核验控制权，用户接管后立即挂起等待。 */
  gateControl?(sessionId: string): Promise<void>
  checkOrigin(sessionId: string, url: string): Promise<'allow' | 'deny' | 'timeout'>
  /** Synchronous check for whether `url` currently requires origin approval for `sessionId`. */
  needsOriginApproval?(sessionId: string, url: string): boolean
  watchTarget(tabId: string, target: CdpTarget): void
  reattachedTarget(tabId: string, target: CdpTarget): void
  forgetTarget(tabId: string): void
  dialogOpened(tabId: string, type: string, accepted: boolean): void
  userTakeOver(sessionId: string, tabId?: string): boolean | void
  revertUserTakeOver?(sessionId: string, tabId?: string): boolean | void
  userHandBack(sessionId: string, tabId?: string): boolean | void
  userAnswerAsk(sessionId: string, outcome: ControlOutcome, tabId?: string): boolean | void
  agentTabClosed(sessionId: string): void
  onSessionState(state: ExternalBrowserSessionState): void
  /** 扩展端触发共享、暂存、收回或被拒绝时回调，供桌面端展示轻提示。 */
  onExternalNotice?(notice: ExternalBrowserNotice): void
  agentLabel?(sessionId: string): string
  sessionLabel?(sessionId: string): string
  focusKettu?(): void
  /** Returns optional update hint for an outdated unpacked extension, or null otherwise. */
  extensionUpdateFor?(conn: Pick<ExtensionConnection, 'extensionId' | 'extensionVersion'>): {
    latestVersion: string
    releaseUrl: string
  } | null
  /** Notifies listeners whenever a browser extension connects or disconnects. */
  onExtensionConnectionsChanged?(reason: 'connect' | 'disconnect'): void
  /** Invoked when the extension popup requests opening Kettu's in-app extension update guide. */
  onOpenExtensionUpdate?(conn: ExtensionConnection): void
  log(level: 'info' | 'warn' | 'error', message: string): void
  /** Optional predicate identifying isolated Bot work sessions restricted to built-in browser. */
  isIsolated?(sessionId: string): boolean
  /** Test seam: overrides how `ExternalCdpClient` is instantiated. */
  createClient?(options: ConstructorParameters<typeof ExternalCdpClient>[0]): ExternalCdpClient
  /** Test seam: overrides `findActivePort`. */
  discoverPort?: () => Promise<DiscoveredActivePort | null>
  /** Test seam: custom Native Messaging host registrar. */
  registerHost?: () => Promise<NativeHostRegistrationResult>
  /** Test seam: custom ExtensionServer configuration (e.g. temp socket or loopback TCP). */
  extensionServerOptions?: Partial<ConstructorParameters<typeof ExtensionServer>[0]>
  /** Test seam: overrides direct-CDP overlay heartbeat interval in milliseconds. */
  directOverlayHeartbeatMs?: number
  /** Test seam: overrides extension overlay.update retry delay in milliseconds. */
  extensionOverlayRetryMs?: number
  /** Test seam: overrides the tab-switch detach reconciliation grace window in milliseconds. */
  tabSwitchDetachReconcileMs?: number
  /** Test seam: overrides extension `tabs.list` request timeout in milliseconds. */
  extensionTabsListTimeoutMs?: number
  /** Test seam: overrides the fast ping timeout after an extension request times out. */
  extensionTimeoutProbeMs?: number
  /** Test seam: overrides manual `pingExtensionInstance` timeout in milliseconds. */
  extensionPingTimeoutMs?: number
  /** Test seam: overrides the bounded reconnect wait window after a mid-flight extension drop. */
  extensionReconnectWaitMs?: number
}

export interface ExternalTabGroupProbe {
  inKettuGroup: boolean
  active: boolean
}

/**
 * Classifies an extension `debuggerDetached` event so only explicit DevTools takeover or
 * foreground user-initiated cancel on the controlled tab pauses the agent.
 */
export function classifyExtensionDebuggerDetach(
  tabId: number,
  reason: string,
  meta?: ExtensionDebuggerDetachMeta,
): ExtensionDebuggerDetachDecision {
  if (meta?.selfInitiated === true) return 'ignore'
  if (reason === 'replaced_with_devtools') return 'takeover_confirmed'
  if (reason !== 'canceled_by_user') return 'ignore'
  if (meta?.devtoolsAttached === true) return 'takeover_confirmed'
  if (meta?.tabActive === false || meta?.windowFocused === false) return 'ignore'
  if (typeof meta?.activeTabId === 'number' && meta.activeTabId !== tabId) return 'ignore'
  if (meta?.tabActive === true) return 'takeover_foreground_cancel'
  return 'verify_legacy_active'
}

export function isAllowedExternalUrl(url: string): boolean {
  if (url === 'about:blank') return true
  try {
    const parsed = new URL(url)
    return !isNeverOpened(parsed) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
  } catch {
    return false
  }
}

export function isControllablePageUrl(url: string): boolean {
  return !url || isAllowedExternalUrl(url)
}

/** Short display name matching the desktop browser switcher (e.g. "Edge", "Chrome", "Brave"). */
export function shortExternalBrowserName(name: string): string {
  return name
    .replace(/^Google\s+/i, '')
    .replace(/^Microsoft\s+/i, '')
    .replace(/\s+Browser$/i, '')
    .trim()
}

/** Normalized display-name aliases accepted by `browser_select_target` for an extension profile. */
export function extensionDisplayAliases(
  conn: Pick<ExtensionConnection, 'browserName' | 'profileName'>,
): Set<string> {
  const names = new Set<string>([conn.browserName])
  const shortName = shortExternalBrowserName(conn.browserName)
  if (shortName) names.add(shortName)
  const aliases = new Set<string>()
  for (const browser of names) {
    aliases.add(normalizeTargetLabel(`${browser} · ${conn.profileName}`))
    aliases.add(normalizeTargetLabel(`${browser} ${conn.profileName}`))
  }
  return aliases
}

/** 生成与设置页一致的外部扩展 Profile 显示名（如 `Google Chrome · test2`）。 */
export function extensionDisplayName(
  conn: Pick<ExtensionConnection, 'browserName' | 'profileName'>,
): string {
  return `${conn.browserName} · ${conn.profileName}`
}

/** 归一化目标名称以便匹配（去除首尾空白、折叠多余空格并统一分隔符与大小写）。 */
export function normalizeTargetLabel(text: string): string {
  return text
    .trim()
    .replace(/\s*·\s*/g, ' · ')
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

/** 构造 Kettu 内置浏览器的当前目标描述对象。 */
export function builtinBrowserTarget(online: boolean): BrowserCurrentTarget {
  return {
    id: 'builtin',
    engine: 'builtin',
    name: 'Kettu built-in browser',
    profileName: null,
    browserId: null,
    browserName: null,
    mode: 'builtin',
    online,
  }
}

/** 将 `browser_targets` 的运行态数据格式化为完整易读的文本摘要。 */
export function formatBrowserTargetsText(data: {
  engine: SessionBrowserEngine
  defaultEngine: SessionBrowserEngine
  isolated: boolean
  currentTarget: BrowserCurrentTarget
  targets: readonly ExternalBrowserTargetInfo[]
}): string {
  const lines: string[] = [
    `Active engine: ${data.engine} (global default: ${data.defaultEngine})`,
    `Current target: ${data.currentTarget.name}` +
      (data.currentTarget.id ? ` [id: ${data.currentTarget.id}]` : '') +
      ` (${data.currentTarget.online ? 'online' : 'offline'})`,
  ]
  if (data.isolated) {
    lines.push(
      'Session policy: isolated Bot work session — locked to Kettu built-in browser; external desktop browser targets are unavailable.',
    )
    return lines.join('\n')
  }
  if (data.targets.length === 0) {
    lines.push('Connected external browser targets: none.')
    return lines.join('\n')
  }
  lines.push(`Connected external browser targets (${data.targets.length}):`)
  for (const t of data.targets) {
    const flags = [
      t.current ? 'current' : null,
      t.isDefault ? 'default external' : null,
      t.mode === 'extension' ? 'extension · Native Messaging' : 'autoconnect · Chrome direct',
      t.extensionVersion ? `ext v${t.extensionVersion}` : null,
      t.online ? 'online' : 'offline',
      `${t.activeTabs} active ${t.activeTabs === 1 ? 'tab' : 'tabs'}`,
    ].filter((part): part is string => part !== null)
    lines.push(`- ${t.name} [id: ${t.id}] (${flags.join(', ')})`)
  }
  return lines.join('\n')
}

/**
 * Moves an owned extension tab that the user dragged out of the orange Kettu tab group into
 * `sharedTabs` so Kettu never auto-closes a tab the user moved into their personal tabs.
 */
export function promoteUngroupedTabToUser(
  session: ExternalTabLifecycleSession,
  tabId: string,
): boolean {
  if (!session.ownedTabs.includes(tabId)) return false
  session.ownedTabs = session.ownedTabs.filter((id) => id !== tabId)
  session.keptTabs.delete(tabId)
  session.backgroundCreatedTabs.delete(tabId)
  if (!session.sharedTabs.includes(tabId)) {
    session.sharedTabs.push(tabId)
  }
  session.allowedTabs.add(tabId)
  return true
}

/** Removes `tabId` from all session tab lists and metadata sets. */
export function removeTabFromSession(session: ExternalTabLifecycleSession, tabId: string): void {
  session.ownedTabs = session.ownedTabs.filter((id) => id !== tabId)
  session.sharedTabs = session.sharedTabs.filter((id) => id !== tabId)
  session.allowedTabs.delete(tabId)
  session.keptTabs.delete(tabId)
  session.backgroundCreatedTabs.delete(tabId)
}

/** Removes all tabs belonging to `instanceId` from a session's tab lists and metadata sets. */
export function removeExtensionInstanceTabs(
  session: ExternalTabLifecycleSession,
  instanceId: string,
): void {
  session.ownedTabs = session.ownedTabs.filter(
    (id) => parseExtensionTabId(id)?.instanceId !== instanceId,
  )
  session.sharedTabs = session.sharedTabs.filter(
    (id) => parseExtensionTabId(id)?.instanceId !== instanceId,
  )
  for (const id of [...session.keptTabs]) {
    if (parseExtensionTabId(id)?.instanceId === instanceId) session.keptTabs.delete(id)
  }
  for (const id of [...session.backgroundCreatedTabs]) {
    if (parseExtensionTabId(id)?.instanceId === instanceId) {
      session.backgroundCreatedTabs.delete(id)
    }
  }
}

/** Prunes tabs no longer in `live` from the session's owned, shared, and metadata sets. */
export function pruneSessionTabsByLiveSet(
  session: ExternalTabLifecycleSession,
  isExt: boolean,
  live: ReadonlySet<string>,
): void {
  const keep = (id: string): boolean =>
    (isExt ? !parseExtensionTabId(id) : Boolean(parseExtensionTabId(id))) || live.has(id)
  session.ownedTabs = session.ownedTabs.filter(keep)
  session.sharedTabs = session.sharedTabs.filter(keep)
  for (const id of [...session.keptTabs]) {
    if (!keep(id)) session.keptTabs.delete(id)
  }
  for (const id of [...session.backgroundCreatedTabs]) {
    if (!keep(id)) session.backgroundCreatedTabs.delete(id)
  }
  if (session.agentTab && !keep(session.agentTab)) {
    session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
  }
}

export type DirectVisibilityProbe = 'visible' | 'hidden' | 'unknown' | 'error'

export interface CloseTabGuard {
  /** True for automatic temporary-tab cleanup (turn-end / shutdown), false for explicit closes. */
  automatic?: boolean
  /** True when the tab was created in the background, so user activation protects it from auto-close. */
  wasBackgroundCreated?: boolean
  /** Re-verified after detach during turn-end cleanup so a new turn or mode change cancels closing. */
  turnEnd?: {
    sessionId: string
    expectedGeneration: number
    expectedActivitySeq: number
  }
}

export interface PostDetachCloseCheck {
  referencedAnywhere: boolean
  ungroupedInExtension: boolean
  autoCloseEnabled: boolean
  userProtected: boolean
  activeOrVisible: boolean
  turnEndStillValid: boolean
}

/**
 * Re-verifies right after detaching a target whether closing the physical tab must be aborted.
 */
export function shouldAbortTabClose(check: PostDetachCloseCheck, guard?: CloseTabGuard): boolean {
  if (check.referencedAnywhere || check.ungroupedInExtension) return true
  if (!guard?.automatic) return false
  if (!check.autoCloseEnabled || check.userProtected) return true
  if (guard.wasBackgroundCreated && check.activeOrVisible) return true
  if (guard.turnEnd && !check.turnEndStillValid) return true
  return false
}

/**
 * Probes an attached direct-Chrome page's real tab visibility (`document.visibilityState`).
 * Unlike `document.hasFocus()`, Chromium keeps `visibilityState` as `'hidden'` for background tabs
 * even while `Emulation.setFocusEmulationEnabled` is active, flipping to `'visible'` when the user
 * selects the tab on Chrome's tab strip.
 */
export async function probeDirectTabVisibility(
  target: CdpTarget,
  timeoutMs: number,
): Promise<DirectVisibilityProbe> {
  if (target.isDestroyed()) return 'unknown'
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const result = await Promise.race([
      target.sendCommand<{ result?: { value?: unknown } }>('Runtime.evaluate', {
        expression:
          "typeof document !== 'undefined' && typeof document.visibilityState === 'string' ? document.visibilityState : ''",
        returnByValue: true,
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('visibility probe timed out')), timeoutMs)
        timer.unref?.()
      }),
    ])
    const value = result?.result?.value
    if (value === 'visible') return 'visible'
    if (value === 'hidden' || value === 'prerender') return 'hidden'
    return 'unknown'
  } catch (caught) {
    if (target.isDestroyed()) return 'unknown'
    const msg = caught instanceof Error ? caught.message : String(caught)
    if (/no longer attached|target closed|no target with given id|session closed/i.test(msg)) {
      return 'unknown'
    }
    return 'error'
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Adopts a newly created direct-Chrome popup/tab whose opener belongs to `session`, inheriting
 * `sharedTabs` or `keptTabs` protection so popups from user-shared or kept tabs are never
 * auto-closed as temporary tabs.
 */
export function adoptDirectPopupTab(
  session: ExternalTabLifecycleSession,
  targetId: string,
  openerId: string,
  options?: { openerProtectedExternally?: boolean },
): boolean {
  const openerOwned = session.ownedTabs.includes(openerId)
  const openerShared = session.sharedTabs.includes(openerId)
  if (!openerOwned && !openerShared) return false
  if (session.ownedTabs.includes(targetId) || session.sharedTabs.includes(targetId)) {
    return false
  }
  if (openerShared && !openerOwned) {
    session.sharedTabs.push(targetId)
    if (session.allowedTabs.has(openerId)) {
      session.allowedTabs.add(targetId)
    }
    return true
  }
  session.ownedTabs.push(targetId)
  if (session.keptTabs.has(openerId) || openerShared || options?.openerProtectedExternally) {
    session.keptTabs.add(targetId)
  }
  return true
}

export interface TabCleanupOutcome {
  toClose: string[]
  toDetach: string[]
  changed: boolean
  replacedAgentTab: boolean
}

/**
 * Resolves turn-end cleanup for `candidates` on `session`: promotes tabs dragged out of the Kettu
 * group, marks user-activated background tabs (both extension and direct Chrome) as kept, and
 * separates remaining temporary tabs into `toClose` (unreferenced elsewhere) vs `toDetach` (still
 * referenced by another session).
 */
export function applyTurnEndTabCleanup(
  session: ExternalTabLifecycleSession,
  candidates: readonly string[],
  deps: {
    getExtensionTabInfo(tabId: string): ExternalTabGroupProbe | undefined
    isTabActive?(tabId: string): boolean
    isReferencedElsewhere(tabId: string): boolean
    isActivelyReferenced(tabId: string): boolean
    onRemovedOwnedTab(tabId: string): void
    setAgentTab(next: string | null): void
  },
): TabCleanupOutcome {
  const toClose: string[] = []
  const toDetach: string[] = []
  let changed = false
  let replacedAgentTab = false

  for (const tabId of candidates) {
    if (!session.ownedTabs.includes(tabId) || session.keptTabs.has(tabId)) continue
    const extInfo = deps.getExtensionTabInfo(tabId)

    if (extInfo && !extInfo.inKettuGroup) {
      if (promoteUngroupedTabToUser(session, tabId)) changed = true
      continue
    }
    const active = extInfo?.active === true || deps.isTabActive?.(tabId) === true
    if (active && session.backgroundCreatedTabs.has(tabId)) {
      session.keptTabs.add(tabId)
      continue
    }

    session.ownedTabs = session.ownedTabs.filter((id) => id !== tabId)
    session.allowedTabs.delete(tabId)
    session.keptTabs.delete(tabId)
    session.backgroundCreatedTabs.delete(tabId)
    deps.onRemovedOwnedTab(tabId)
    if (session.agentTab === tabId) {
      deps.setAgentTab(session.ownedTabs[0] ?? session.sharedTabs[0] ?? null)
      replacedAgentTab = true
    }
    changed = true

    if (!deps.isReferencedElsewhere(tabId)) {
      toClose.push(tabId)
    } else if (!deps.isActivelyReferenced(tabId)) {
      toDetach.push(tabId)
    }
  }

  return { toClose, toDetach, changed, replacedAgentTab }
}

/**
 * Removes all agent-owned tabs from `session` (promoting any tab the user dragged out of the Kettu
 * group to `sharedTabs`), returning tabs to close vs detach.
 */
export function applyCloseAllOwnedTabs(
  session: ExternalTabLifecycleSession,
  deps: {
    getExtensionTabInfo(tabId: string): ExternalTabGroupProbe | undefined
    isReferencedElsewhere(tabId: string): boolean
    isActivelyReferenced(tabId: string): boolean
    onRemovedOwnedTab(tabId: string): void
    setAgentTab(next: string | null): void
  },
): TabCleanupOutcome {
  const owned = [...session.ownedTabs]
  const toClose: string[] = []
  const toDetach: string[] = []
  let changed = false

  for (const targetId of owned) {
    deps.onRemovedOwnedTab(targetId)
    const extInfo = deps.getExtensionTabInfo(targetId)
    if (extInfo && !extInfo.inKettuGroup) {
      if (promoteUngroupedTabToUser(session, targetId)) changed = true
      continue
    }
    session.ownedTabs = session.ownedTabs.filter((id) => id !== targetId)
    session.allowedTabs.delete(targetId)
    session.keptTabs.delete(targetId)
    session.backgroundCreatedTabs.delete(targetId)
    changed = true
    if (!deps.isReferencedElsewhere(targetId)) {
      toClose.push(targetId)
    } else if (!deps.isActivelyReferenced(targetId)) {
      toDetach.push(targetId)
    }
  }

  let replacedAgentTab = false
  if (
    session.agentTab !== null &&
    !session.ownedTabs.includes(session.agentTab) &&
    !session.sharedTabs.includes(session.agentTab)
  ) {
    deps.setAgentTab(session.ownedTabs[0] ?? session.sharedTabs[0] ?? null)
    replacedAgentTab = true
  }

  return { toClose, toDetach, changed, replacedAgentTab }
}

export interface ShutdownTabCollectionOptions {
  getExtensionTabInfo(tabId: string): ExternalTabGroupProbe | undefined
  /** Expands `tabId` to all equivalent physical tab IDs across transports (`ext:...` <-> CDP ID). */
  getEquivalentTabIds?(tabId: string): readonly string[]
  /** Returns whether `tabId` (direct or extension) is currently active/visible in the foreground. */
  isTabActive?(tabId: string): boolean
  /** Additional protected tab IDs outside session lists (e.g. pending shared or user-focused tabs). */
  extraProtectedTabIds?: Iterable<string>
}

/**
 * Collects unkept temporary agent-owned tabs across all sessions for shutdown cleanup and removes
 * them from session state, preserving kept, shared, ungrouped, and user-activated tabs across
 * equivalent physical tab IDs on both extension and direct-Chrome transports.
 */
export function collectShutdownTemporaryTabs(
  sessions: Iterable<ExternalTabLifecycleSession>,
  optionsOrProbe:
    ShutdownTabCollectionOptions | ((tabId: string) => ExternalTabGroupProbe | undefined),
): string[] {
  const options: ShutdownTabCollectionOptions =
    typeof optionsOrProbe === 'function' ? { getExtensionTabInfo: optionsOrProbe } : optionsOrProbe
  const expand = (tabId: string): readonly string[] =>
    options.getEquivalentTabIds ? options.getEquivalentTabIds(tabId) : [tabId]
  const list = [...sessions]
  const protectedIds = new Set<string>()
  const markProtected = (tabId: string): void => {
    for (const eqId of expand(tabId)) protectedIds.add(eqId)
  }

  if (options.extraProtectedTabIds) {
    for (const tabId of options.extraProtectedTabIds) markProtected(tabId)
  }
  for (const session of list) {
    for (const tabId of session.sharedTabs) markProtected(tabId)
    for (const tabId of session.keptTabs) markProtected(tabId)
  }
  for (const session of list) {
    for (const tabId of session.ownedTabs) {
      const eqIds = expand(tabId)
      if (eqIds.some((id) => protectedIds.has(id))) continue
      const extInfo = options.getExtensionTabInfo(tabId)
      if (extInfo && !extInfo.inKettuGroup) {
        markProtected(tabId)
        continue
      }
      const active = extInfo?.active === true || options.isTabActive?.(tabId) === true
      if (active && session.backgroundCreatedTabs.has(tabId)) {
        markProtected(tabId)
      }
    }
  }

  const candidates: string[] = []
  const seenPhysical = new Set<string>()
  const removedIds = new Set<string>()
  for (const session of list) {
    for (const tabId of session.ownedTabs) {
      const eqIds = expand(tabId)
      if (eqIds.some((id) => protectedIds.has(id))) continue
      for (const eqId of eqIds) removedIds.add(eqId)
      if (!eqIds.some((id) => seenPhysical.has(id))) {
        candidates.push(tabId)
        for (const eqId of eqIds) seenPhysical.add(eqId)
      }
    }
  }
  if (removedIds.size === 0) return []
  for (const session of list) {
    session.ownedTabs = session.ownedTabs.filter((id) => !removedIds.has(id))
    for (const tabId of removedIds) {
      session.allowedTabs.delete(tabId)
      session.keptTabs.delete(tabId)
      session.backgroundCreatedTabs.delete(tabId)
    }
    if (session.agentTab && removedIds.has(session.agentTab)) {
      session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
    }
  }
  return candidates
}

export interface TurnEndCleanupRunnerDeps {
  sessionId: string
  expectedGeneration: number
  expectedActivitySeq: number
  candidates: readonly string[]
  getSession(): ExternalSession | undefined
  isEligible(): boolean
  getEquivalentTabIds(tabId: string): readonly string[]
  refreshExtensionInstance(instanceId: string): Promise<boolean>
  probeDirectTabForeground(tabId: string): Promise<DirectVisibilityProbe>
  getExtensionTabInfo(tabId: string): ExternalTabGroupProbe | undefined
  isTabActive(tabId: string): boolean
  isReferencedElsewhere(tabId: string): boolean
  isActivelyReferenced(tabId: string): boolean
  onRemovedOwnedTab(tabId: string): void
  setAgentTab(session: ExternalSession, next: string | null): void
  clearIdleTimer(): void
  detachTargetClean(tabId: string): Promise<void>
  detachAndCloseTab(tabId: string, guard: CloseTabGuard): Promise<void>
  onChanged(): void
}

/**
 * Coordinates turn-end temporary tab cleanup with fail-closed extension refresh, direct Chrome
 * foreground probing, pre-mutation detach, and post-detach re-verification.
 */
export async function runTurnEndTabCleanup(deps: TurnEndCleanupRunnerDeps): Promise<void> {
  const extensionInstances = new Set<string>()
  for (const tabId of deps.candidates) {
    for (const eqId of deps.getEquivalentTabIds(tabId)) {
      const extRef = parseExtensionTabId(eqId)
      if (extRef) extensionInstances.add(extRef.instanceId)
    }
  }

  const failedExtensionInstances = new Set<string>()
  for (const instanceId of extensionInstances) {
    const ok = await deps.refreshExtensionInstance(instanceId)
    if (!ok) failedExtensionInstances.add(instanceId)
  }

  const unverifiedTabs = new Set<string>()
  const sessionBeforeProbe = deps.getSession()
  if (sessionBeforeProbe && deps.isEligible()) {
    for (const tabId of deps.candidates) {
      if (!sessionBeforeProbe.ownedTabs.includes(tabId) || sessionBeforeProbe.keptTabs.has(tabId)) {
        continue
      }
      const eqIds = deps.getEquivalentTabIds(tabId)
      if (
        eqIds.some((eqId) => {
          const extRef = parseExtensionTabId(eqId)
          return extRef !== null && failedExtensionInstances.has(extRef.instanceId)
        })
      ) {
        unverifiedTabs.add(tabId)
        continue
      }
      if (
        parseExtensionTabId(tabId) === null &&
        sessionBeforeProbe.backgroundCreatedTabs.has(tabId)
      ) {
        const probe = await deps.probeDirectTabForeground(tabId)
        if (probe === 'error') {
          unverifiedTabs.add(tabId)
        }
      }
    }
  }

  if (!deps.isEligible()) return
  const session = deps.getSession()
  if (!session) return

  const verifiableCandidates = deps.candidates.filter((tabId) => {
    if (unverifiedTabs.has(tabId)) return false
    return !deps.getEquivalentTabIds(tabId).some((eqId) => {
      const extRef = parseExtensionTabId(eqId)
      return extRef !== null && failedExtensionInstances.has(extRef.instanceId)
    })
  })
  if (verifiableCandidates.length === 0) return

  // Detach closeable temporary tabs while they remain in `session.ownedTabs` so concurrent user
  // actions (focus, drag out of Kettu group, share to another session, or a new turn) observe
  // intact session ownership and can cancel closing safely.
  const preDetachTargets: string[] = []
  for (const tabId of verifiableCandidates) {
    if (!session.ownedTabs.includes(tabId) || session.keptTabs.has(tabId)) continue
    const extInfo = deps.getExtensionTabInfo(tabId)
    if (extInfo && !extInfo.inKettuGroup) continue
    const active = extInfo?.active === true || deps.isTabActive(tabId)
    if (active && session.backgroundCreatedTabs.has(tabId)) continue
    if (deps.isReferencedElsewhere(tabId)) continue
    preDetachTargets.push(tabId)
  }
  if (preDetachTargets.length > 0) {
    await Promise.allSettled(preDetachTargets.map((tabId) => deps.detachTargetClean(tabId)))
  }

  if (!deps.isEligible()) return
  const currentSession = deps.getSession()
  if (!currentSession || currentSession !== session) return

  const backgroundCreatedSnapshot = new Set(currentSession.backgroundCreatedTabs)
  const outcome = applyTurnEndTabCleanup(currentSession, verifiableCandidates, {
    getExtensionTabInfo: (id) => deps.getExtensionTabInfo(id),
    isTabActive: (id) => deps.isTabActive(id),
    isReferencedElsewhere: (id) => deps.isReferencedElsewhere(id),
    isActivelyReferenced: (id) => deps.isActivelyReferenced(id),
    onRemovedOwnedTab: (id) => deps.onRemovedOwnedTab(id),
    setAgentTab: (next) => deps.setAgentTab(currentSession, next),
  })

  if (currentSession.ownedTabs.length === 0 && currentSession.sharedTabs.length === 0) {
    deps.clearIdleTimer()
  }

  await Promise.allSettled([
    ...outcome.toClose.map((tabId) =>
      deps.detachAndCloseTab(tabId, {
        automatic: true,
        wasBackgroundCreated: backgroundCreatedSnapshot.has(tabId),
        turnEnd: {
          sessionId: deps.sessionId,
          expectedGeneration: deps.expectedGeneration,
          expectedActivitySeq: deps.expectedActivitySeq,
        },
      }),
    ),
    ...outcome.toDetach.map((tabId) => deps.detachTargetClean(tabId)),
  ])

  if (outcome.changed) {
    deps.onChanged()
  }
}

/** Merges extension group/active metadata across all equivalent physical tab IDs (fail-safe). */
export function resolveEquivalentExtensionTabInfo(
  equivalentIds: readonly string[],
  getKnown: (id: string) => ExternalTabGroupProbe | undefined,
): ExternalTabGroupProbe | undefined {
  let found = false
  let inKettuGroup = true
  let active = false
  for (const id of equivalentIds) {
    const info = getKnown(id)
    if (!info) continue
    found = true
    if (!info.inKettuGroup) inKettuGroup = false
    if (info.active) active = true
  }
  return found ? { inKettuGroup, active } : undefined
}

/** Probes a direct-Chrome tab's foreground visibility, briefly attaching if currently detached. */
export async function probeDirectTargetForeground(
  client: ExternalCdpClient | null,
  targetId: string,
  opts: {
    timeoutMs: number
    hasLiveTargetCleanup: () => boolean
    isKnownPageTarget: () => boolean
  },
): Promise<DirectVisibilityProbe> {
  if (!client?.isConnected()) return 'unknown'
  const attached = client.attachedTarget(targetId)
  if (attached && !attached.isDestroyed()) {
    return probeDirectTabVisibility(attached, opts.timeoutMs)
  }
  if (!opts.isKnownPageTarget()) return 'unknown'
  try {
    const temp = await client.attachTarget(targetId)
    try {
      return await probeDirectTabVisibility(temp, opts.timeoutMs)
    } finally {
      if (!opts.hasLiveTargetCleanup()) {
        await client.detachTarget(targetId).catch(() => {})
      }
    }
  } catch (caught) {
    const msg = caught instanceof Error ? caught.message : String(caught)
    if (/no target with given id|target closed|not connected/i.test(msg)) return 'unknown'
    return 'error'
  }
}

/** Plans close, detach, and overlay-reconcile actions when ending one or more sessions. */
export function planEndSessionsTabs(
  ownedTabs: ReadonlySet<string>,
  sharedTabs: ReadonlySet<string>,
  controlledTabs: ReadonlySet<string>,
  deps: {
    getEquivalentTabIds(tabId: string): readonly string[]
    getExtensionTabInfo(tabId: string): ExternalTabGroupProbe | undefined
    isReferencedAnywhere(tabId: string): boolean
    isActivelyReferenced(tabId: string): boolean
  },
): { toClose: string[]; toDetach: string[]; toReconcile: string[] } {
  const sharedPhysical = new Set<string>()
  for (const tabId of sharedTabs) {
    for (const eqId of deps.getEquivalentTabIds(tabId)) sharedPhysical.add(eqId)
  }
  const toClose: string[] = []
  const toDetach: string[] = []
  const toReconcile: string[] = []
  const scheduledClosePhysical = new Set<string>()

  for (const tabId of ownedTabs) {
    const eqIds = deps.getEquivalentTabIds(tabId)
    const extInfo = deps.getExtensionTabInfo(tabId)
    const protectedAsSharedOrUngrouped =
      eqIds.some((id) => sharedPhysical.has(id)) || (extInfo !== undefined && !extInfo.inKettuGroup)
    if (protectedAsSharedOrUngrouped) {
      if (!deps.isActivelyReferenced(tabId)) toDetach.push(tabId)
      else if (controlledTabs.has(tabId)) toReconcile.push(tabId)
      continue
    }
    if (!deps.isReferencedAnywhere(tabId)) {
      if (!eqIds.some((id) => scheduledClosePhysical.has(id))) {
        toClose.push(tabId)
        for (const eqId of eqIds) scheduledClosePhysical.add(eqId)
      }
    } else if (!deps.isActivelyReferenced(tabId)) {
      toDetach.push(tabId)
    } else if (controlledTabs.has(tabId)) {
      toReconcile.push(tabId)
    }
  }
  for (const tabId of sharedTabs) {
    if (ownedTabs.has(tabId)) continue
    if (!deps.isActivelyReferenced(tabId)) toDetach.push(tabId)
    else if (controlledTabs.has(tabId)) toReconcile.push(tabId)
  }
  return { toClose, toDetach, toReconcile }
}
