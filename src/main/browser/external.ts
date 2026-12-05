// Manages external desktop Chrome 144+ sessions over native DevToolsActivePort CDP.
// Enforces automatic takeover on trusted user input, strict per-session tab isolation,
// origin approval, natural desktop sizing and configurable idle CDP detachment.

import {
  idleDetachMs,
  MAX_SESSION_TABS,
  type BrowserCallResult,
  type ExternalBrowserSessionState,
  type ExternalBrowserStatus,
  type ExternalBrowserTabInfo,
  type ExternalChromeTabChoice,
  type PageSize,
  type SessionBrowserEngine,
} from '@shared/browser'
import type { ControlOutcome, SurfaceControl } from '@shared/control'
import type { SettingsFile } from '@shared/settings'
import {
  detectDesktopBrowsers,
  findActivePort,
  type AutoConnectEnv,
  type DiscoveredActivePort,
} from './autoconnect-port'
import { ToolFailure, type LoadOutcome } from './cdp'
import { ExternalCdpClient, type ExternalCdpTarget, type RemoteTargetInfo } from './external-cdp'
import {
  buildExternalOverlayScript,
  EXTERNAL_CONTROL_BINDING,
  EXTERNAL_ISOLATED_WORLD,
} from './external-overlay'
import { isAllowedNavigation, isNeverOpened } from './policy'
import { listTabs, tabsText, type ListedTab } from './tabs'
import type { CdpTarget } from './transport'

const NAV_WAIT_MS = 25_000
const MOBILE_PHONE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36'
const MOBILE_TABLET_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

const EXTERNAL_UNAVAILABLE =
  'External Chrome is not connected. Open Chrome 144+, enable remote debugging at ' +
  'chrome://inspect/#remote-debugging, or switch this session back to Kettu built-in browser.'

interface ExternalSession {
  readonly sessionId: string
  ownedTabs: string[]
  sharedTabs: string[]
  allowedTabs: Set<string>
  agentTab: string | null
  idleTimer: ReturnType<typeof setTimeout> | null
}

export interface ExternalBrowserDeps {
  env: AutoConnectEnv
  settings(): SettingsFile
  control(sessionId: string): SurfaceControl
  isInjecting(tabId: string): boolean
  checkOrigin(sessionId: string, url: string): Promise<'allow' | 'deny' | 'timeout'>
  watchTarget(tabId: string, target: CdpTarget): void
  reattachedTarget(tabId: string, target: CdpTarget): void
  forgetTarget(tabId: string): void
  dialogOpened(tabId: string, type: string, accepted: boolean): void
  userTakeOver(sessionId: string): void
  userHandBack(sessionId: string): void
  userAnswerAsk(sessionId: string, outcome: ControlOutcome): void
  agentTabClosed(sessionId: string): void
  onSessionState(state: ExternalBrowserSessionState): void
  agentLabel?(sessionId: string): string
  log(level: 'info' | 'warn' | 'error', message: string): void
  /** Test seam: overrides how `ExternalCdpClient` is instantiated. */
  createClient?(options: ConstructorParameters<typeof ExternalCdpClient>[0]): ExternalCdpClient
  /** Test seam: overrides `findActivePort`. */
  discoverPort?: () => Promise<DiscoveredActivePort | null>
}

function isControllablePageUrl(url: string): boolean {
  if (!url || url === 'about:blank') return true
  try {
    const parsed = new URL(url)
    return !isNeverOpened(parsed) && isAllowedNavigation(url)
  } catch {
    return false
  }
}

export class ExternalBrowserManager {
  private client: ExternalCdpClient | null = null
  private connecting: Promise<ExternalCdpClient> | null = null
  private activePort: DiscoveredActivePort | null = null
  private browserName: string | null = null
  private browserVersion: string | null = null
  private lastError: string | null = null
  private readonly sessions = new Map<string, ExternalSession>()
  private readonly sessionModes = new Map<string, SessionBrowserEngine>()
  private readonly targetCleanups = new Map<string, () => void>()

  constructor(private readonly deps: ExternalBrowserDeps) {}

  /** Resolves the active browser engine for `sessionId` (session override or global default). */
  engineOf(sessionId: string): SessionBrowserEngine {
    const explicit = this.sessionModes.get(sessionId)
    if (explicit) return explicit
    const configured = this.deps.settings().browser.defaultEngine
    return configured === 'autoconnect' ? 'autoconnect' : 'builtin'
  }

  /** Switches a session between Kettu built-in browser and external Chrome AutoConnect. */
  setSessionEngine(sessionId: string, engine: SessionBrowserEngine): ExternalBrowserSessionState {
    this.sessionModes.set(sessionId, engine)
    if (engine === 'builtin') {
      this.clearIdleTimer(sessionId)
    }
    const state = this.sessionState(sessionId)
    this.deps.onSessionState(state)
    return state
  }

  /** Probes installed Chromium browsers and current connection state without forcing a popup. */
  async status(): Promise<ExternalBrowserStatus> {
    const [detectedBrowsers, discovered] = await Promise.all([
      detectDesktopBrowsers(this.deps.env),
      this.discoverPort(),
    ])
    const connected = this.client?.isConnected() ?? false
    return {
      connected,
      browserName: connected ? this.browserName : (discovered?.browserName ?? null),
      browserVersion: connected ? this.browserVersion : null,
      port: connected ? (this.activePort?.port ?? null) : (discovered?.port ?? null),
      portPath: connected ? (this.activePort?.portPath ?? null) : (discovered?.portPath ?? null),
      error: connected ? null : this.lastError,
      detectedBrowsers,
    }
  }

  /** Actively connects to Chrome 144+ DevToolsActivePort (triggers Chrome's Allow dialog if new). */
  async testConnection(): Promise<ExternalBrowserStatus> {
    try {
      await this.ensureConnected()
      this.lastError = null
      this.emitAllSessions()
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.emitAllSessions()
    }
    return this.status()
  }

  /** Cleanly disconnects the active CDP WebSocket and releases all attached external targets. */
  disconnect(): void {
    for (const session of this.sessions.values()) {
      this.clearIdleTimer(session.sessionId)
    }
    for (const cleanup of this.targetCleanups.values()) cleanup()
    this.targetCleanups.clear()
    this.client?.close()
    this.client = null
    this.activePort = null
    this.browserVersion = null
    this.lastError = null
    this.emitAllSessions()
  }

  isConnected(): boolean {
    return this.client?.isConnected() ?? false
  }

  /** Current agent tab id in external Chrome for `sessionId`, or null. */
  agentTab(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.agentTab ?? null
  }

  /** Returns the attached `CdpTarget` for an external Chrome tab, or null if detached. */
  tabTarget(tabId: string): CdpTarget | null {
    return this.client?.attachedTarget(tabId) ?? null
  }

  /** Ensures the session's agent tab is attached before a CDP tool call runs. */
  async readyAgentTab(sessionId: string): Promise<void> {
    this.clearIdleTimer(sessionId)
    const tabId = this.agentTab(sessionId)
    if (!tabId) return
    await this.ensureAttached(sessionId, tabId)
  }

  /**
   * Lists open desktop Chrome page tabs strictly for the user's own "share tab" picker UI.
   * Never exposed to agents.
   */
  async listUserChromeTabs(sessionId: string): Promise<ExternalChromeTabChoice[]> {
    const client = await this.ensureConnected()
    const pages = await client.listPageTargets()
    const session = this.sessions.get(sessionId)
    const owned = new Set(session?.ownedTabs ?? [])
    const shared = new Set(session?.sharedTabs ?? [])
    return pages
      .filter((info) => isControllablePageUrl(info.url))
      .map((info) => ({
        targetId: info.targetId,
        title: info.title || info.url || 'New Tab',
        url: info.url || 'about:blank',
        alreadyShared: shared.has(info.targetId),
        ownedByKettu: owned.has(info.targetId),
      }))
  }

  /** Explicitly shares a user-opened Chrome tab into `sessionId`. */
  async shareTab(sessionId: string, targetId: string): Promise<ExternalBrowserSessionState> {
    const client = await this.ensureConnected()
    const pages = await client.listPageTargets()
    const info = pages.find((page) => page.targetId === targetId)
    if (!info) {
      throw new ToolFailure('no_page', 'That Chrome tab is no longer open.')
    }
    if (!isControllablePageUrl(info.url)) {
      throw new ToolFailure('not_allowed', 'Internal browser pages cannot be shared with agents.')
    }
    const session = this.ensureSession(sessionId)
    if (!session.ownedTabs.includes(targetId) && !session.sharedTabs.includes(targetId)) {
      session.sharedTabs.push(targetId)
    }
    session.allowedTabs.add(targetId)
    if (!session.agentTab) session.agentTab = targetId
    await this.ensureAttached(sessionId, targetId)
    const state = this.sessionState(sessionId)
    this.deps.onSessionState(state)
    return state
  }

  /** Revokes a previously shared user Chrome tab from `sessionId`. */
  async revokeTab(sessionId: string, targetId: string): Promise<ExternalBrowserSessionState> {
    const session = this.sessions.get(sessionId)
    if (session) {
      session.sharedTabs = session.sharedTabs.filter((id) => id !== targetId)
      session.allowedTabs.delete(targetId)
      if (session.agentTab === targetId) {
        session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
      }
      if (!this.isTabReferencedAnywhere(targetId)) {
        await this.detachTargetClean(targetId)
      }
    }
    const state = this.sessionState(sessionId)
    this.deps.onSessionState(state)
    return state
  }

  /** Brings a Chrome tab to focus inside the desktop Chrome window. */
  async focusTab(targetId: string): Promise<void> {
    const client = await this.ensureConnected()
    await client.activateTarget(targetId)
  }

  /** Closes a tab that belongs to `sessionId` (or unshares it if it is a user-shared tab). */
  async closeSessionTab(sessionId: string, targetId: string): Promise<ExternalBrowserSessionState> {
    const session = this.sessions.get(sessionId)
    if (!session) return this.sessionState(sessionId)
    if (session.sharedTabs.includes(targetId) && !session.ownedTabs.includes(targetId)) {
      return this.revokeTab(sessionId, targetId)
    }
    session.ownedTabs = session.ownedTabs.filter((id) => id !== targetId)
    session.allowedTabs.delete(targetId)
    if (session.agentTab === targetId) {
      session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
    }
    await this.detachTargetClean(targetId)
    if (this.client?.isConnected()) {
      await this.client.closeTarget(targetId).catch(() => {})
    }
    const state = this.sessionState(sessionId)
    this.deps.onSessionState(state)
    return state
  }

  /** Grants or revokes agent permission for a user-opened tab when tab isolation is relaxed. */
  allowTab(sessionId: string, targetId: string, allowed: boolean): void {
    const session = this.ensureSession(sessionId)
    if (allowed) {
      session.allowedTabs.add(targetId)
      if (!session.ownedTabs.includes(targetId) && !session.sharedTabs.includes(targetId)) {
        session.sharedTabs.push(targetId)
      }
    } else {
      session.allowedTabs.delete(targetId)
    }
  }

  /**
   * Checks whether an agent call targets a user-opened Chrome tab that has not been allowed yet.
   * Under default tab isolation (`isolateTabs: true`), unshared user tabs are never visible at all.
   */
  userTabFor(
    sessionId: string,
    tool: string,
    args: Record<string, unknown>,
  ): { id: string; title: string } | null {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    let targetId: string | null = null
    if (tool === 'browser_tabs') {
      if (args.action !== 'select' && args.action !== 'close') return null
      if (typeof args.index === 'number') {
        const listed = this.visibleTabs(sessionId)
        targetId = listed[args.index]?.id ?? null
      } else if (args.action === 'close') {
        targetId = session.agentTab
      }
    } else if (tool !== 'browser_navigate') {
      targetId = session.agentTab
    }
    if (!targetId) return null
    if (session.ownedTabs.includes(targetId) || session.allowedTabs.has(targetId)) return null
    const info = this.client?.knownTarget(targetId)
    return { id: targetId, title: info?.title || info?.url || 'Chrome tab' }
  }

  /** Navigates the session's agent tab (creating a new Chrome tab when the session has none). */
  async load(sessionId: string, url: string): Promise<LoadOutcome> {
    this.clearIdleTimer(sessionId)
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new ToolFailure('invalid', `Invalid URL: ${url}`)
    }
    if (isNeverOpened(parsed) || !isAllowedNavigation(url)) {
      throw new ToolFailure('not_allowed', `The browser cannot open ${parsed.protocol} URLs.`)
    }
    const decision = await this.deps.checkOrigin(sessionId, url)
    if (decision !== 'allow') {
      throw new ToolFailure(
        'not_allowed',
        decision === 'timeout'
          ? `No answer was given in time to open ${parsed.origin}.`
          : `The user did not allow opening ${parsed.origin}.`,
      )
    }

    const client = await this.ensureConnected()
    const session = this.ensureSession(sessionId)
    let tabId = session.agentTab
    if (!tabId) {
      if (session.ownedTabs.length + session.sharedTabs.length >= MAX_SESSION_TABS) {
        throw new ToolFailure(
          'invalid',
          `The browser holds at most ${MAX_SESSION_TABS} tabs. Close one first.`,
        )
      }
      tabId = await client.createTarget('about:blank')
      session.ownedTabs.push(tabId)
      session.agentTab = tabId
    }
    const target = await this.ensureAttached(sessionId, tabId)
    await this.navigateAndWait(target, url)
    await this.syncOverlayForTab(sessionId, target)
    this.emitSession(sessionId)
    return {
      url: target.getURL() || url,
      title: target.getTitle() || null,
    }
  }

  async back(sessionId: string): Promise<LoadOutcome> {
    const target = await this.requireAttachedAgentTab(sessionId)
    const history = await target.sendCommand<{
      currentIndex?: number
      entries?: { id: number; url?: string }[]
    }>('Page.getNavigationHistory')
    const idx = history.currentIndex ?? 0
    const prev = idx > 0 ? history.entries?.[idx - 1] : undefined
    if (!prev) {
      throw new ToolFailure('navigation_failed', 'There is no previous page in this tab.')
    }
    if (prev.url) {
      const decision = await this.deps.checkOrigin(sessionId, prev.url)
      if (decision !== 'allow') {
        throw new ToolFailure('not_allowed', `The user did not allow going back to ${prev.url}.`)
      }
    }
    await target.sendCommand('Page.navigateToHistoryEntry', { entryId: prev.id })
    await this.waitForLoadEvent(target)
    await this.syncOverlayForTab(sessionId, target)
    this.emitSession(sessionId)
    return { url: target.getURL(), title: target.getTitle() || null }
  }

  async reload(sessionId: string): Promise<LoadOutcome> {
    const target = await this.requireAttachedAgentTab(sessionId)
    await target.sendCommand('Page.reload', {})
    await this.waitForLoadEvent(target)
    await this.syncOverlayForTab(sessionId, target)
    this.emitSession(sessionId)
    return { url: target.getURL(), title: target.getTitle() || null }
  }

  /**
   * Sets viewport emulation on a real Chrome tab: desktop clears overrides to preserve the user's
   * natural Chrome window size; tablet/phone/custom applies CDP device metrics emulation.
   */
  async resize(tabId: string, size: PageSize): Promise<PageSize> {
    const target = this.client?.attachedTarget(tabId)
    if (!target || target.isDestroyed()) {
      throw new ToolFailure('no_page', 'This session has no active Chrome tab to resize.')
    }
    if (size.name === 'desktop') {
      await target.sendCommand('Emulation.clearDeviceMetricsOverride', {}).catch(() => {})
      await target
        .sendCommand('Emulation.setTouchEmulationEnabled', { enabled: false })
        .catch(() => {})
      await target.sendCommand('Emulation.setUserAgentOverride', { userAgent: '' }).catch(() => {})
      return size
    }
    const scale = size.name === 'phone' ? 3 : size.name === 'tablet' ? 2 : 1
    await target.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: size.width,
      height: size.height,
      deviceScaleFactor: scale,
      mobile: size.mobile,
      screenWidth: size.width,
      screenHeight: size.height,
    })
    await target.sendCommand('Emulation.setTouchEmulationEnabled', {
      enabled: size.mobile,
      maxTouchPoints: size.mobile ? 5 : 1,
    })
    await target.sendCommand('Emulation.setUserAgentOverride', {
      userAgent: size.mobile ? (size.name === 'phone' ? MOBILE_PHONE_UA : MOBILE_TABLET_UA) : '',
    })
    return size
  }

  /** Runs `browser_tabs` on external Chrome while honoring per-session tab isolation. */
  async tabs(sessionId: string, args: Record<string, unknown>): Promise<BrowserCallResult> {
    this.clearIdleTimer(sessionId)
    const client = await this.ensureConnected()
    await client.listPageTargets()
    const session = this.ensureSession(sessionId)
    this.pruneDeadTabs(session)

    const action = args.action
    const at = (index: unknown): string => {
      const visible = this.visibleTabs(sessionId)
      const tab = typeof index === 'number' ? visible[index] : undefined
      if (!tab) {
        throw new ToolFailure(
          'invalid',
          `There is no tab ${String(index)}. List the tabs with browser_tabs to see their indexes.`,
        )
      }
      return tab.id
    }

    let done: string
    switch (action) {
      case 'list':
        done = 'The browser’s tabs:'
        break
      case 'new': {
        if (session.ownedTabs.length + session.sharedTabs.length >= MAX_SESSION_TABS) {
          throw new ToolFailure(
            'invalid',
            `The browser holds at most ${MAX_SESSION_TABS} tabs. Close one first.`,
          )
        }
        const targetId = await client.createTarget('about:blank')
        session.ownedTabs.push(targetId)
        session.agentTab = targetId
        await this.ensureAttached(sessionId, targetId)
        done = 'Opened a blank tab, now your current tab. Open a page in it with browser_navigate.'
        break
      }
      case 'select': {
        const id = at(args.index)
        session.agentTab = id
        await this.ensureAttached(sessionId, id)
        await client.activateTarget(id).catch(() => {})
        done = `Switched to tab ${String(args.index)}, now your current tab.`
        break
      }
      case 'close': {
        const id = args.index === undefined ? session.agentTab : at(args.index)
        if (!id) throw new ToolFailure('no_page', 'The browser has no tab to close.')
        if (session.sharedTabs.includes(id) && !session.ownedTabs.includes(id)) {
          await this.revokeTab(sessionId, id)
          done = 'Disconnected the shared tab from this session.'
        } else {
          await this.closeSessionTab(sessionId, id)
          done = 'Closed the tab.'
        }
        break
      }
      default:
        throw new ToolFailure('invalid', 'action must be list, new, select or close.')
    }

    const visible = this.visibleTabs(sessionId)
    const listed: ListedTab[] = listTabs(visible, session.agentTab)
    this.emitSession(sessionId)
    return {
      text: `${done}\n${tabsText(listed)}`,
      value: { tabs: listed },
    }
  }

  /** Syncs the isolated-world overlay and notifies renderer when control state changes. */
  controlChanged(sessionId: string, state: SurfaceControl): void {
    const session = this.sessions.get(sessionId)
    if (session?.agentTab) {
      const target = this.client?.attachedTarget(session.agentTab)
      if (target && !target.isDestroyed()) {
        void this.syncOverlayForTab(sessionId, target, state)
      }
    }
    if (state.kind === 'idle') {
      this.scheduleIdleDetach(sessionId)
    } else {
      this.clearIdleTimer(sessionId)
    }
    this.emitSession(sessionId)
  }

  /** Releases all tracking for a closed/archived session. */
  forget(sessionId: string): void {
    this.clearIdleTimer(sessionId)
    const session = this.sessions.get(sessionId)
    this.sessions.delete(sessionId)
    this.sessionModes.delete(sessionId)
    if (!session) return
    for (const tabId of [...session.ownedTabs, ...session.sharedTabs]) {
      if (!this.isTabReferencedAnywhere(tabId)) {
        void this.detachTargetClean(tabId)
      }
    }
  }

  /** Builds the renderer state snapshot for `sessionId`. */
  sessionState(sessionId: string): ExternalBrowserSessionState {
    const session = this.sessions.get(sessionId)
    const connected = this.client?.isConnected() ?? false
    const tabs: ExternalBrowserTabInfo[] = []
    const visibleIds = new Set<string>()
    if (session) {
      for (const id of session.ownedTabs) {
        const info = this.client?.knownTarget(id)
        const target = this.client?.attachedTarget(id)
        visibleIds.add(id)
        tabs.push({
          id,
          title: target?.getTitle() || info?.title || info?.url || 'New Tab',
          url: target?.getURL() || info?.url || 'about:blank',
          owner: 'agent',
          shared: false,
          attached: target !== null,
        })
      }
      for (const id of session.sharedTabs) {
        if (visibleIds.has(id)) continue
        const info = this.client?.knownTarget(id)
        const target = this.client?.attachedTarget(id)
        visibleIds.add(id)
        tabs.push({
          id,
          title: target?.getTitle() || info?.title || info?.url || 'Chrome tab',
          url: target?.getURL() || info?.url || 'about:blank',
          owner: 'user',
          shared: true,
          attached: target !== null,
        })
      }
    }
    let privateTabCount = 0
    if (connected && this.client) {
      // Count known page targets outside this session's visible set for the privacy footer.
      for (const id of this.knownPageIds()) {
        if (!visibleIds.has(id)) privateTabCount += 1
      }
    }
    return {
      sessionId,
      engine: this.engineOf(sessionId),
      connected,
      browserName: this.browserName,
      browserVersion: this.browserVersion,
      control: this.deps.control(sessionId),
      agentTab: session?.agentTab ?? null,
      tabs,
      privateTabCount,
      error: connected ? null : this.lastError,
    }
  }

  private knownPageIds(): string[] {
    if (!this.client) return []
    const ids: string[] = []
    for (const session of this.sessions.values()) {
      for (const id of [...session.ownedTabs, ...session.sharedTabs]) {
        if (this.client.knownTarget(id)?.type === 'page') ids.push(id)
      }
    }
    return [...new Set([...ids, ...this.allKnownPageTargets.keys()])]
  }

  private readonly allKnownPageTargets = new Map<string, RemoteTargetInfo>()

  private visibleTabs(sessionId: string): {
    id: string
    url: string
    title: string
    released: boolean
    by: 'agent' | 'user'
    usable: boolean
  }[] {
    const session = this.ensureSession(sessionId)
    const isolate = this.deps.settings().browser.isolateTabs
    const result: {
      id: string
      url: string
      title: string
      released: boolean
      by: 'agent' | 'user'
      usable: boolean
    }[] = []
    const seen = new Set<string>()
    for (const id of session.ownedTabs) {
      const info = this.client?.knownTarget(id) ?? this.allKnownPageTargets.get(id)
      const target = this.client?.attachedTarget(id)
      if (!info && !target) continue
      seen.add(id)
      result.push({
        id,
        url: target?.getURL() || info?.url || 'about:blank',
        title: target?.getTitle() || info?.title || '',
        released: false,
        by: 'agent',
        usable: true,
      })
    }
    for (const id of session.sharedTabs) {
      if (seen.has(id)) continue
      const info = this.client?.knownTarget(id) ?? this.allKnownPageTargets.get(id)
      const target = this.client?.attachedTarget(id)
      if (!info && !target) continue
      seen.add(id)
      result.push({
        id,
        url: target?.getURL() || info?.url || 'about:blank',
        title: target?.getTitle() || info?.title || '',
        released: false,
        by: 'user',
        usable: session.allowedTabs.has(id),
      })
    }
    if (!isolate) {
      for (const [id, info] of this.allKnownPageTargets) {
        if (seen.has(id) || !isControllablePageUrl(info.url)) continue
        seen.add(id)
        result.push({
          id,
          url: info.url || 'about:blank',
          title: info.title || '',
          released: false,
          by: 'user',
          usable: session.allowedTabs.has(id),
        })
      }
    }
    return result
  }

  private async ensureConnected(): Promise<ExternalCdpClient> {
    if (this.client?.isConnected()) return this.client
    if (this.connecting) return this.connecting
    this.connecting = (async () => {
      const discovered = await this.discoverPort()
      if (!discovered) {
        this.lastError = EXTERNAL_UNAVAILABLE
        throw new ToolFailure('unavailable', EXTERNAL_UNAVAILABLE)
      }
      const create =
        this.deps.createClient ??
        ((opts: ConstructorParameters<typeof ExternalCdpClient>[0]) => new ExternalCdpClient(opts))
      const client = create({
        wsUrl: discovered.wsUrl,
        onTargetCreated: (info) => this.handleTargetCreated(info),
        onTargetInfoChanged: (info) => this.handleTargetInfoChanged(info),
        onTargetDestroyed: (targetId) => this.handleTargetDestroyed(targetId),
        onSessionDetached: (_sessionId, targetId) => {
          if (targetId) this.handleTargetDetached(targetId)
        },
        onClose: (reason) => {
          if (this.client !== client) return
          this.client = null
          this.allKnownPageTargets.clear()
          for (const cleanup of this.targetCleanups.values()) cleanup()
          this.targetCleanups.clear()
          this.deps.log('info', `External Chrome disconnected: ${reason}`)
          this.emitAllSessions()
        },
      })
      const version = await client.connect()
      this.client = client
      this.activePort = discovered
      this.browserName = discovered.browserName
      this.browserVersion = version.product
      this.lastError = null
      this.allKnownPageTargets.clear()
      for (const info of await client.listPageTargets()) {
        this.allKnownPageTargets.set(info.targetId, info)
      }
      return client
    })()
    try {
      return await this.connecting
    } catch (error) {
      if (error instanceof ToolFailure) throw error
      const msg = error instanceof Error ? error.message : String(error)
      this.lastError = msg
      throw new ToolFailure('unavailable', msg)
    } finally {
      this.connecting = null
    }
  }

  private discoverPort(): Promise<DiscoveredActivePort | null> {
    return this.deps.discoverPort ? this.deps.discoverPort() : findActivePort(this.deps.env)
  }

  private async ensureAttached(sessionId: string, targetId: string): Promise<ExternalCdpTarget> {
    const client = await this.ensureConnected()
    const existing = client.attachedTarget(targetId)
    if (existing && !existing.isDestroyed()) return existing
    const target = await client.attachTarget(targetId)
    await target.sendCommand('Page.enable', {}).catch(() => {})
    await target.sendCommand('Runtime.enable', {}).catch(() => {})
    await target
      .sendCommand('Runtime.addBinding', {
        name: EXTERNAL_CONTROL_BINDING,
        executionContextName: EXTERNAL_ISOLATED_WORLD,
      })
      .catch(() => {})

    const off = target.onMessage((method, params) => {
      if (method === 'Page.javascriptDialogOpening') {
        const type = typeof params.type === 'string' ? params.type : 'alert'
        const accept = type === 'alert' || type === 'beforeunload'
        void target.sendCommand('Page.handleJavaScriptDialog', { accept }).catch(() => {})
        this.deps.dialogOpened(targetId, type, accept)
        return
      }
      if (method === 'Runtime.bindingCalled' && params.name === EXTERNAL_CONTROL_BINDING) {
        const raw = typeof params.payload === 'string' ? params.payload : ''
        this.handleOverlayMessage(sessionId, targetId, raw)
        return
      }
      if (method === 'Page.frameNavigated') {
        const frame = params.frame as { parentId?: string } | undefined
        if (frame && !frame.parentId) {
          void this.syncOverlayForTab(sessionId, target)
          this.emitSession(sessionId)
        }
      }
    })
    this.targetCleanups.get(targetId)?.()
    this.targetCleanups.set(targetId, off)
    this.deps.watchTarget(targetId, target)
    this.deps.reattachedTarget(targetId, target)
    await this.syncOverlayForTab(sessionId, target)
    return target
  }

  private handleOverlayMessage(sessionId: string, targetId: string, raw: string): void {
    let parsed: { type?: string }
    try {
      parsed = JSON.parse(raw) as { type?: string }
    } catch {
      return
    }
    if (parsed.type === 'user-input') {
      if (this.deps.isInjecting(targetId)) return
      if (!this.deps.settings().browser.autoTakeOverOnInteract) return
      if (this.deps.control(sessionId).kind === 'agent') {
        this.deps.userTakeOver(sessionId)
      }
      return
    }
    if (parsed.type === 'take-over') {
      this.deps.userTakeOver(sessionId)
    } else if (parsed.type === 'hand-back') {
      this.deps.userHandBack(sessionId)
    } else if (parsed.type === 'done') {
      this.deps.userAnswerAsk(sessionId, 'done')
    }
  }

  private async syncOverlayForTab(
    sessionId: string,
    target: ExternalCdpTarget,
    override?: SurfaceControl,
  ): Promise<void> {
    if (target.isDestroyed()) return
    const control = override ?? this.deps.control(sessionId)
    const script = buildExternalOverlayScript({
      kind: control.kind,
      agentName: this.deps.agentLabel?.(sessionId) || 'Kettu Agent',
      autoTakeOver: this.deps.settings().browser.autoTakeOverOnInteract,
    })
    try {
      const tree = await target.sendCommand<{ frameTree?: { frame?: { id?: string } } }>(
        'Page.getFrameTree',
      )
      const frameId = tree.frameTree?.frame?.id
      if (!frameId) return
      const world = await target.sendCommand<{ executionContextId?: number }>(
        'Page.createIsolatedWorld',
        { frameId, worldName: EXTERNAL_ISOLATED_WORLD, grantUniveralAccess: false },
      )
      if (typeof world.executionContextId !== 'number') return
      await target.sendCommand('Runtime.evaluate', {
        contextId: world.executionContextId,
        expression: script,
        silent: true,
      })
    } catch {
      // Page may be mid-navigation or on about:blank; overlay sync is best-effort.
    }
  }

  private async navigateAndWait(target: ExternalCdpTarget, url: string): Promise<void> {
    const loadDone = this.waitForLoadEvent(target)
    const nav = await target.sendCommand<{ errorText?: string }>('Page.navigate', { url })
    if (nav.errorText) {
      throw new ToolFailure('navigation_failed', `Failed to load ${url}: ${nav.errorText}`)
    }
    await loadDone
  }

  private waitForLoadEvent(target: ExternalCdpTarget): Promise<void> {
    return new Promise((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        off()
        resolve()
      }
      const timer = setTimeout(finish, NAV_WAIT_MS)
      const off = target.onMessage((method) => {
        if (method === 'Page.loadEventFired' || method === 'Page.frameStoppedLoading') {
          finish()
        }
      })
    })
  }

  private async requireAttachedAgentTab(sessionId: string): Promise<ExternalCdpTarget> {
    const tabId = this.agentTab(sessionId)
    if (!tabId) {
      throw new ToolFailure(
        'no_page',
        'This session has no Chrome tab yet. Use browser_navigate to open one.',
      )
    }
    return this.ensureAttached(sessionId, tabId)
  }

  private handleTargetCreated(info: RemoteTargetInfo): void {
    if (info.type !== 'page') return
    this.allKnownPageTargets.set(info.targetId, info)
    // Popups opened from a session's tab join that session automatically.
    if (info.openerId) {
      for (const session of this.sessions.values()) {
        if (
          session.ownedTabs.includes(info.openerId) ||
          session.sharedTabs.includes(info.openerId)
        ) {
          if (!session.ownedTabs.includes(info.targetId)) {
            session.ownedTabs.push(info.targetId)
            session.agentTab = info.targetId
            void this.ensureAttached(session.sessionId, info.targetId).catch(() => {})
          }
          break
        }
      }
    }
    this.emitAllSessions()
  }

  private handleTargetInfoChanged(info: RemoteTargetInfo): void {
    if (info.type !== 'page') return
    this.allKnownPageTargets.set(info.targetId, info)
    this.emitAllSessions()
  }

  private handleTargetDestroyed(targetId: string): void {
    this.allKnownPageTargets.delete(targetId)
    this.targetCleanups.get(targetId)?.()
    this.targetCleanups.delete(targetId)
    this.deps.forgetTarget(targetId)
    for (const session of this.sessions.values()) {
      const wasAgent = session.agentTab === targetId
      const had = session.ownedTabs.includes(targetId) || session.sharedTabs.includes(targetId)
      if (!had) continue
      session.ownedTabs = session.ownedTabs.filter((id) => id !== targetId)
      session.sharedTabs = session.sharedTabs.filter((id) => id !== targetId)
      session.allowedTabs.delete(targetId)
      if (wasAgent) {
        session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
        this.deps.agentTabClosed(session.sessionId)
      }
      this.emitSession(session.sessionId)
    }
  }

  private handleTargetDetached(targetId: string): void {
    this.targetCleanups.get(targetId)?.()
    this.targetCleanups.delete(targetId)
    this.deps.forgetTarget(targetId)
    this.emitAllSessions()
  }

  private scheduleIdleDetach(sessionId: string): void {
    this.clearIdleTimer(sessionId)
    const delay = idleDetachMs(this.deps.settings().browser.idleDetach)
    if (delay === null) return
    const session = this.sessions.get(sessionId)
    if (!session) return
    const run = (): void => {
      session.idleTimer = null
      if (this.deps.control(sessionId).kind !== 'idle') return
      for (const tabId of [...session.ownedTabs, ...session.sharedTabs]) {
        void this.detachTargetClean(tabId)
      }
      this.emitSession(sessionId)
    }
    if (delay === 0) {
      run()
      return
    }
    session.idleTimer = setTimeout(run, delay)
    session.idleTimer.unref?.()
  }

  private clearIdleTimer(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session?.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
  }

  private async detachTargetClean(targetId: string): Promise<void> {
    this.targetCleanups.get(targetId)?.()
    this.targetCleanups.delete(targetId)
    this.deps.forgetTarget(targetId)
    if (this.client?.isConnected()) {
      await this.client.detachTarget(targetId).catch(() => {})
    }
  }

  private isTabReferencedAnywhere(targetId: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.ownedTabs.includes(targetId) || session.sharedTabs.includes(targetId)) {
        return true
      }
    }
    return false
  }

  private pruneDeadTabs(session: ExternalSession): void {
    if (!this.client?.isConnected()) return
    const live = new Set(this.allKnownPageTargets.keys())
    session.ownedTabs = session.ownedTabs.filter((id) => live.has(id))
    session.sharedTabs = session.sharedTabs.filter((id) => live.has(id))
    if (session.agentTab && !live.has(session.agentTab)) {
      session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
    }
  }

  private ensureSession(sessionId: string): ExternalSession {
    let session = this.sessions.get(sessionId)
    if (!session) {
      session = {
        sessionId,
        ownedTabs: [],
        sharedTabs: [],
        allowedTabs: new Set(),
        agentTab: null,
        idleTimer: null,
      }
      this.sessions.set(sessionId, session)
    }
    return session
  }

  private emitSession(sessionId: string): void {
    if (this.sessions.has(sessionId) || this.sessionModes.has(sessionId)) {
      this.deps.onSessionState(this.sessionState(sessionId))
    }
  }

  private emitAllSessions(): void {
    const ids = new Set<string>([...this.sessions.keys(), ...this.sessionModes.keys()])
    for (const sessionId of ids) {
      this.deps.onSessionState(this.sessionState(sessionId))
    }
  }
}
