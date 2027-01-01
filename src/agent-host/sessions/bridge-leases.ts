// The protocol bridge a session's agent talks through.

import { ProtocolConversionError } from '../bridge'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { t } from '../i18n'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { BRIDGE_ORIGIN_CHANGED_REASON } from './constants'

/** What it needs of the session manager. */
export interface BridgeLeasesHost {
  readonly live: Map<string, Live>
  readonly deps: SessionManagerDeps
  canReopen(live: Live): boolean
  waitingCountOf(live: Live, now?: number): number
  workingSubagents(live: Live): { child: Live; waiting: boolean }[]
  detachStale(live: Live): Promise<void>
}

/** Holds and releases the bridge of a session, and explains its failures. */
export class BridgeLeases {
  constructor(private readonly host: BridgeLeasesHost) {}

  /** Binds a per-process bridge token lease to a live session, releasing any prior lease first. */
  adoptBridgeLease(live: Live, launch?: SessionProviderLaunchSpec): void {
    const nextLease = launch?.bridgeLease ?? null
    if (live.bridgeLease && live.bridgeLease.token !== nextLease?.token) {
      live.bridgeOriginUnsub?.()
      live.bridgeOriginUnsub = null
      live.bridgeLease.release()
    }
    live.bridgeLease = nextLease
    live.lastBridgeToken = nextLease?.token ?? null
    if (!nextLease) {
      live.bridgeOriginUnsub?.()
      live.bridgeOriginUnsub = null
      return
    }
    live.bridgeOriginUnsub?.()
    live.bridgeOriginUnsub =
      nextLease.onOriginChange?.((nextOrigin, previousOrigin) => {
        this.handleBridgeOriginChanged(live, nextOrigin, previousOrigin)
      }) ?? null
    if (nextLease.launchOrigin && nextLease.origin && nextLease.origin !== nextLease.launchOrigin) {
      this.handleBridgeOriginChanged(live, nextLease.origin, nextLease.launchOrigin)
    }
  }

  /** Refreshes a live session whose active bridge lease moved to a new loopback origin. */
  private handleBridgeOriginChanged(live: Live, nextOrigin: string, previousOrigin: string): void {
    if (live.closing || live.removing || this.host.live.get(live.id) !== live) return
    if (!live.connection && !live.opening && !live.attaching && !live.bridgeLease) return
    if (!this.host.canReopen(live)) return
    this.host.deps.diagnostics.log(
      'info',
      `Session ${live.id} (${live.record.agentId}): protocol bridge origin changed from ${previousOrigin} to ${nextOrigin}; refreshing session connection`,
    )
    const canDetachNow =
      !live.turn &&
      !live.agentTurn &&
      !live.opening &&
      !live.attaching &&
      !live.rewinding &&
      !live.handoff &&
      !live.background &&
      live.scheduled === 0 &&
      live.promptSubmitHolds === 0 &&
      this.host.waitingCountOf(live) === 0 &&
      this.host.workingSubagents(live).length === 0 &&
      !live.prepared?.adopting
    if (canDetachNow && live.connection) {
      void this.host.detachStale(live)
      return
    }
    live.releaseAfterIdle = BRIDGE_ORIGIN_CHANGED_REASON
  }

  /** Releases the live session's active bridge token lease while keeping lastBridgeToken for error lookup. */
  releaseLiveBridgeLease(live: Live): void {
    live.bridgeOriginUnsub?.()
    live.bridgeOriginUnsub = null
    if (!live.bridgeLease) return
    live.bridgeLease.release()
    live.bridgeLease = null
  }

  /** Resolves a protocol conversion failure from either a thrown error or a recorded sidecar event. */
  resolveConversionFailure(
    live: Live,
    error: unknown,
  ): { statusCode: number | null; detail: string; stage: string | null } | null {
    if (error instanceof ProtocolConversionError) {
      return { statusCode: error.statusCode, detail: error.message, stage: error.stage }
    }
    if (live.lastBridgeToken) {
      const recorded = this.host.deps.protocolBridge?.consumeConversionError(live.lastBridgeToken)
      if (recorded) {
        return { statusCode: recorded.statusCode, detail: recorded.detail, stage: recorded.stage }
      }
    }
    return null
  }

  conversionFailureTitle(failure: { stage: string | null }): string {
    if (failure.stage === 'download') return t('notice.protocolBridgeDownloadFailed')
    if (failure.stage === 'upstream') return t('notice.protocolBridgeUpstreamFailed')
    return t('notice.protocolConversionFailed')
  }

  formatConversionFailureDescription(failure: {
    statusCode: number | null
    detail: string
    stage?: string | null
  }): string {
    const detail = failure.detail.trim()
    const fallback =
      failure.stage === 'upstream'
        ? t('notice.protocolBridgeUpstreamFallback')
        : t('notice.protocolConversionFallback')
    if (failure.statusCode !== null) {
      return t('notice.protocolConversionDetailWithStatus', {
        status: failure.statusCode,
        detail: detail || fallback,
      })
    }
    return detail || fallback
  }
}
