// Encapsulates external browser tab protection tracking, direct Chrome foreground probing,
// fail-closed turn-end temporary tab cleanup, post-detach close re-verification, and shutdown
// cleanup across extension and direct-Chrome transports.

import { parseExtensionTabId } from './extension-cdp'
import type { ExtensionConnection, ExtensionServer } from './extension-server'
import type { ExternalCdpClient, RemoteTargetInfo } from './external-cdp'
import {
  collectShutdownTemporaryTabs,
  probeDirectTabVisibility,
  probeDirectTargetForeground,
  resolveEquivalentExtensionTabInfo,
  runTurnEndTabCleanup,
  shouldAbortTabClose,
  type CloseTabGuard,
  type DirectVisibilityProbe,
  type ExtensionKnownTab,
  type ExternalSession,
  type ExternalTabGroupProbe,
} from './external-tab-lifecycle'
import type { SurfaceControl } from '@shared/control'

/** Bounded timeout for probing a direct Chrome tab's `document.visibilityState`. */
export const DIRECT_VISIBILITY_PROBE_TIMEOUT_MS = 1_500
/** Freshness window for reusing a direct visibility probe captured right before detach. */
const DIRECT_VISIBILITY_PROBE_FRESH_MS = 2_000
/** Bounded timeout for best-effort foreground probing of attached tabs during app shutdown. */
const SHUTDOWN_PROBE_TIMEOUT_MS = 500

export interface ExternalTabProtectionDeps {
  getClient(): ExternalCdpClient | null
  getExtensionServer(): ExtensionServer
  getSessions(): ReadonlyMap<string, ExternalSession>
  getExtKnownTabs(): ReadonlyMap<string, ExtensionKnownTab>
  getPendingSharedTabs(): readonly string[]
  getPendingDetach(targetId: string): Promise<void> | undefined
  hasLiveTargetCleanup(targetId: string): boolean
  directTargetInfo(targetId: string): RemoteTargetInfo | null
  equivalentTabIds(tabId: string): readonly string[]
  isAutoCloseEnabled(): boolean
  control(sessionId: string): SurfaceControl
  isTabReferencedAnywhere(targetId: string, excludeSessionId?: string): boolean
  isTabActivelyReferenced(targetId: string): boolean
  refreshExtensionTabs(conn: ExtensionConnection): Promise<unknown>
  onRemovedOwnedTab(tabId: string): void
  setAgentTab(session: ExternalSession, next: string | null): void
  clearIdleTimer(sessionId: string): void
  detachTargetClean(targetId: string): Promise<void>
  detachAndCloseTab(targetId: string, guard?: CloseTabGuard): Promise<void>
  onTurnEndChanged(sessionId: string): void
  log(level: 'info' | 'warn' | 'error', message: string): void
  teardownTimeoutMs: number
}

export class ExternalTabProtectionTracker {
  /** Tabs explicitly protected by user interaction (focus, foreground selection, takeover). */
  private readonly userProtectedTabs = new Set<string>()
  /** Direct Chrome targets observed in the foreground (`document.visibilityState === 'visible'`). */
  private readonly directVisibleTabs = new Set<string>()
  /** Recent pre-detach visibility probes for direct Chrome tabs. */
  private readonly recentDirectVisibilityProbe = new Map<
    string,
    { state: DirectVisibilityProbe; at: number }
  >()

  constructor(private readonly deps: ExternalTabProtectionDeps) {}

  clearAll(): void {
    this.userProtectedTabs.clear()
    this.directVisibleTabs.clear()
    this.recentDirectVisibilityProbe.clear()
  }

  markUserProtected(targetId: string): void {
    for (const id of this.deps.equivalentTabIds(targetId)) {
      this.userProtectedTabs.add(id)
    }
  }

  unmarkUserProtected(targetId: string): void {
    this.userProtectedTabs.delete(targetId)
  }

  clearTab(targetId: string): void {
    for (const id of this.deps.equivalentTabIds(targetId)) {
      this.userProtectedTabs.delete(id)
      this.directVisibleTabs.delete(id)
      this.recentDirectVisibilityProbe.delete(id)
    }
  }

  markDirectBackgroundTabVisible(targetId: string): void {
    this.directVisibleTabs.add(targetId)
    for (const session of this.deps.getSessions().values()) {
      if (session.ownedTabs.includes(targetId) && session.backgroundCreatedTabs.has(targetId)) {
        session.keptTabs.add(targetId)
        this.markUserProtected(targetId)
      }
    }
  }

  shouldProbeDirectVisibilityOnDetach(targetId: string): boolean {
    if (parseExtensionTabId(targetId) !== null || this.directVisibleTabs.has(targetId)) return false
    for (const session of this.deps.getSessions().values()) {
      if (
        session.ownedTabs.includes(targetId) &&
        session.backgroundCreatedTabs.has(targetId) &&
        !session.keptTabs.has(targetId)
      ) {
        return true
      }
    }
    return false
  }

  recordDirectVisibilityProbe(targetId: string, state: DirectVisibilityProbe): void {
    this.recentDirectVisibilityProbe.set(targetId, { state, at: Date.now() })
    if (state === 'visible') this.markDirectBackgroundTabVisible(targetId)
  }

  equivalentExtensionTabInfo(tabId: string): ExternalTabGroupProbe | undefined {
    const extKnown = this.deps.getExtKnownTabs()
    return resolveEquivalentExtensionTabInfo(this.deps.equivalentTabIds(tabId), (id) =>
      extKnown.get(id),
    )
  }

  isTabKnownForeground(tabId: string): boolean {
    const extKnown = this.deps.getExtKnownTabs()
    for (const id of this.deps.equivalentTabIds(tabId)) {
      if (this.directVisibleTabs.has(id)) return true
      if (extKnown.get(id)?.active === true) return true
      if (parseExtensionTabId(id) === null && this.deps.directTargetInfo(id)?.active === true) {
        return true
      }
    }
    return false
  }

  isTabProtectedAnywhere(tabId: string): boolean {
    const eqIds = this.deps.equivalentTabIds(tabId)
    if (eqIds.some((id) => this.userProtectedTabs.has(id))) return true
    for (const session of this.deps.getSessions().values()) {
      if (eqIds.some((id) => session.sharedTabs.includes(id) || session.keptTabs.has(id))) {
        return true
      }
    }
    return false
  }

  shouldAbortCloseAfterDetach(targetId: string, guard?: CloseTabGuard): boolean {
    const eqIds = this.deps.equivalentTabIds(targetId)
    const extInfo = this.equivalentExtensionTabInfo(targetId)
    const turnEnd = guard?.turnEnd
    const turnEndSession = turnEnd ? this.deps.getSessions().get(turnEnd.sessionId) : undefined
    return shouldAbortTabClose(
      {
        referencedAnywhere: this.deps.isTabReferencedAnywhere(targetId),
        ungroupedInExtension: extInfo !== undefined && !extInfo.inKettuGroup,
        autoCloseEnabled: this.deps.isAutoCloseEnabled(),
        userProtected: eqIds.some((id) => this.userProtectedTabs.has(id)),
        activeOrVisible: this.isTabKnownForeground(targetId),
        turnEndStillValid:
          turnEnd === undefined ||
          (turnEndSession !== undefined &&
            turnEndSession.generation === turnEnd.expectedGeneration &&
            turnEndSession.activitySeq === turnEnd.expectedActivitySeq &&
            this.deps.control(turnEnd.sessionId).kind === 'idle'),
      },
      guard,
    )
  }

  async probeDirectTabForeground(targetId: string): Promise<DirectVisibilityProbe> {
    const inflight = this.deps.getPendingDetach(targetId)
    if (inflight) await inflight.catch(() => {})
    if (this.isTabKnownForeground(targetId)) {
      this.markDirectBackgroundTabVisible(targetId)
      return 'visible'
    }
    const client = this.deps.getClient()
    const recent = this.recentDirectVisibilityProbe.get(targetId)
    if (
      recent &&
      !client?.attachedTarget(targetId) &&
      Date.now() - recent.at <= DIRECT_VISIBILITY_PROBE_FRESH_MS
    ) {
      return recent.state
    }
    const state = await probeDirectTargetForeground(client, targetId, {
      timeoutMs: DIRECT_VISIBILITY_PROBE_TIMEOUT_MS,
      hasLiveTargetCleanup: () => this.deps.hasLiveTargetCleanup(targetId),
      isKnownPageTarget: () => this.deps.directTargetInfo(targetId) !== null,
    })
    this.recordDirectVisibilityProbe(targetId, state)
    return state
  }

  async cleanupTemporaryTabsOnTurnEnd(
    sessionId: string,
    expectedGeneration: number,
    expectedActivitySeq: number,
    candidates: readonly string[],
  ): Promise<void> {
    const isEligible = (): boolean => {
      const session = this.deps.getSessions().get(sessionId)
      return (
        session !== undefined &&
        session.generation === expectedGeneration &&
        session.activitySeq === expectedActivitySeq &&
        this.deps.control(sessionId).kind === 'idle' &&
        this.deps.isAutoCloseEnabled()
      )
    }
    await runTurnEndTabCleanup({
      sessionId,
      expectedGeneration,
      expectedActivitySeq,
      candidates,
      getSession: () => this.deps.getSessions().get(sessionId),
      isEligible,
      getEquivalentTabIds: (id) => this.deps.equivalentTabIds(id),
      refreshExtensionInstance: async (instanceId) => {
        const conn = this.deps.getExtensionServer().getConnection(instanceId)
        if (!conn?.alive) return false
        try {
          await this.deps.refreshExtensionTabs(conn)
          return true
        } catch (err) {
          this.deps.log(
            'warn',
            `Skipping turn-end auto-close for extension ${instanceId}: ${err instanceof Error ? err.message : String(err)}`,
          )
          return false
        }
      },
      probeDirectTabForeground: (tabId) => this.probeDirectTabForeground(tabId),
      getExtensionTabInfo: (id) => this.equivalentExtensionTabInfo(id),
      isTabActive: (id) => this.isTabKnownForeground(id),
      isReferencedElsewhere: (id) => this.deps.isTabReferencedAnywhere(id, sessionId),
      isActivelyReferenced: (id) => this.deps.isTabActivelyReferenced(id),
      onRemovedOwnedTab: (id) => this.deps.onRemovedOwnedTab(id),
      setAgentTab: (session, next) => this.deps.setAgentTab(session, next),
      clearIdleTimer: () => this.deps.clearIdleTimer(sessionId),
      detachTargetClean: (tabId) => this.deps.detachTargetClean(tabId),
      detachAndCloseTab: (tabId, guard) => this.deps.detachAndCloseTab(tabId, guard),
      onChanged: () => this.deps.onTurnEndChanged(sessionId),
    })
  }

  async closeTemporaryTabsOnShutdown(): Promise<void> {
    if (!this.deps.isAutoCloseEnabled()) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.deps.teardownTimeoutMs)
      timer.unref?.()
    })
    const run = async (): Promise<void> => {
      const client = this.deps.getClient()
      const attachedDirect = new Set<string>()
      const backgroundCreated = new Set<string>()
      for (const session of this.deps.getSessions().values()) {
        for (const tabId of session.backgroundCreatedTabs) backgroundCreated.add(tabId)
        for (const tabId of session.ownedTabs) {
          if (
            parseExtensionTabId(tabId) === null &&
            session.backgroundCreatedTabs.has(tabId) &&
            !session.keptTabs.has(tabId) &&
            client?.attachedTarget(tabId)
          ) {
            attachedDirect.add(tabId)
          }
        }
      }
      if (attachedDirect.size > 0) {
        await Promise.allSettled(
          [...attachedDirect].map(async (tabId) => {
            const target = this.deps.getClient()?.attachedTarget(tabId)
            if (target) {
              this.recordDirectVisibilityProbe(
                tabId,
                await probeDirectTabVisibility(target, SHUTDOWN_PROBE_TIMEOUT_MS),
              )
            }
          }),
        )
      }
      const candidates = collectShutdownTemporaryTabs(this.deps.getSessions().values(), {
        getExtensionTabInfo: (id) => this.equivalentExtensionTabInfo(id),
        getEquivalentTabIds: (id) => this.deps.equivalentTabIds(id),
        isTabActive: (id) => this.isTabKnownForeground(id),
        extraProtectedTabIds: [...this.deps.getPendingSharedTabs(), ...this.userProtectedTabs],
      })
      if (candidates.length === 0) return
      await Promise.allSettled(
        candidates.map((tabId) =>
          this.deps.detachAndCloseTab(tabId, {
            automatic: true,
            wasBackgroundCreated: backgroundCreated.has(tabId),
          }),
        ),
      )
    }
    try {
      await Promise.race([run(), timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
