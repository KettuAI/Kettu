import type { SidebarMarketplaceSignal } from './marketplace-updates'
import type { SidebarPage } from './settings'

/**
 * Visual corner badge rendered on an Activity bar icon button.
 * At most one badge is shown per button, chosen by priority: waiting > error > running > update.
 */
export type ActivityBarBadge =
  | { kind: 'count'; count: number; label: string }
  | { kind: 'dot'; tone: 'blue' | 'fox' | 'green' | 'danger' | 'quiet' | 'ring' }
  | { kind: 'running' }

/** Numeric priority rank (higher wins): waiting > error > running > update > passive. */
const SIGNAL_PRIORITY = {
  waiting: 5,
  error: 4,
  running: 3,
  live: 2.5,
  held: 2.2,
  update: 2,
  quiet: 1,
} as const

export interface RankedActivitySignal {
  priority: number
  badge: ActivityBarBadge
  /** Count contributed when aggregating waiting/attention items across hidden pages. */
  waitingCount?: number
}

/** Formats an Activity bar badge pill count: digits 1..9, then `9+` over 9. */
export function formatActivityBadgeCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return ''
  return count > 9 ? '9+' : String(Math.floor(count))
}

export interface ActivityPageSignalsInput {
  overviewWaiting: number
  routineSignal:
    | { kind: 'waiting'; count: number }
    | { kind: 'failed' }
    | { kind: 'running' }
    | { kind: 'unread' }
    | null
  routineRunningCount: number
  marketplaceSignal: SidebarMarketplaceSignal
  remoteDesktop: {
    liveCount: number
    pausedCount: number
    agentCount: number
  }
}

/** Resolves the strongest single ranked signal for one Activity bar page button. */
export function resolveActivityPageSignal(
  page: SidebarPage,
  input: ActivityPageSignalsInput,
): RankedActivitySignal | null {
  switch (page) {
    case 'overview':
      if (input.overviewWaiting > 0) {
        return {
          priority: SIGNAL_PRIORITY.waiting,
          waitingCount: input.overviewWaiting,
          badge: {
            kind: 'count',
            count: input.overviewWaiting,
            label: formatActivityBadgeCount(input.overviewWaiting),
          },
        }
      }
      return null

    case 'routines': {
      const sig = input.routineSignal
      if (sig?.kind === 'waiting' && sig.count > 0) {
        return {
          priority: SIGNAL_PRIORITY.waiting,
          waitingCount: sig.count,
          badge: {
            kind: 'count',
            count: sig.count,
            label: formatActivityBadgeCount(sig.count),
          },
        }
      }
      if (sig?.kind === 'failed') {
        return {
          priority: SIGNAL_PRIORITY.error,
          badge: { kind: 'dot', tone: 'danger' },
        }
      }
      if (sig?.kind === 'running' || input.routineRunningCount > 0) {
        return {
          priority: SIGNAL_PRIORITY.running,
          badge: { kind: 'running' },
        }
      }
      if (sig?.kind === 'unread') {
        return {
          priority: SIGNAL_PRIORITY.quiet,
          badge: { kind: 'dot', tone: 'quiet' },
        }
      }
      return null
    }

    case 'marketplace': {
      const sig = input.marketplaceSignal
      if (!sig) return null
      if (sig.kind === 'attention' && sig.count > 0) {
        return {
          priority: SIGNAL_PRIORITY.waiting,
          waitingCount: sig.count,
          badge: {
            kind: 'count',
            count: sig.count,
            label: formatActivityBadgeCount(sig.count),
          },
        }
      }
      if (sig.kind === 'updates' && sig.count > 0) {
        return {
          priority: SIGNAL_PRIORITY.update,
          badge: { kind: 'dot', tone: 'blue' },
        }
      }
      return null
    }

    case 'remoteDesktop': {
      const { agentCount, liveCount, pausedCount } = input.remoteDesktop
      if (agentCount > 0) {
        return {
          priority: SIGNAL_PRIORITY.running,
          badge: { kind: 'running' },
        }
      }
      if (liveCount > 0) {
        return {
          priority: SIGNAL_PRIORITY.live,
          badge: { kind: 'dot', tone: 'green' },
        }
      }
      if (pausedCount > 0) {
        return {
          priority: SIGNAL_PRIORITY.held,
          badge: { kind: 'dot', tone: 'ring' },
        }
      }
      return null
    }

    case 'artifacts':
    case 'usage':
      // Usage never renders a corner badge; its figure is shown in the hover tooltip instead.
      return null
  }
}

/**
 * Aggregates signals across all hidden pages for the Activity bar's "More" button.
 * Waiting/attention counts sum into one orange pill; otherwise the highest-priority signal wins.
 */
export function resolveHiddenPagesBadge(
  hiddenPages: readonly SidebarPage[],
  input: ActivityPageSignalsInput,
): ActivityBarBadge | null {
  let totalWaiting = 0
  let best: RankedActivitySignal | null = null
  for (const page of hiddenPages) {
    const ranked = resolveActivityPageSignal(page, input)
    if (!ranked) continue
    if (ranked.waitingCount && ranked.waitingCount > 0) {
      totalWaiting += ranked.waitingCount
    }
    if (!best || ranked.priority > best.priority) {
      best = ranked
    }
  }
  if (totalWaiting > 0) {
    return {
      kind: 'count',
      count: totalWaiting,
      label: formatActivityBadgeCount(totalWaiting),
    }
  }
  return best?.badge ?? null
}

/** Resolves the corner badge for the New session Activity bar button (quiet muted dot for drafts). */
export function resolveNewSessionBadge(hasDraft: boolean): ActivityBarBadge | null {
  return hasDraft ? { kind: 'dot', tone: 'quiet' } : null
}

/** Resolves the corner badge for the Settings Activity bar button (blue dot when pending update/attention). */
export function resolveSettingsBadge(hasAttention: boolean): ActivityBarBadge | null {
  return hasAttention ? { kind: 'dot', tone: 'blue' } : null
}
