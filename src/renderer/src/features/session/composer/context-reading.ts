// What the context's button on the composer's tray reads, shared with a theme's own drawing of it.

import { useState } from 'react'
import type { ContextReport } from '@shared/context'
import type { LastRequest } from '@shared/model-requests'
import { shownCacheHitShare } from '@shared/prompt-cache'
import type { SessionUsage } from '@shared/thread'
import { usageTone, type UsageTone } from '@renderer/features/sidebar/plan-usage'
import { useUsageStore } from '@renderer/stores/usage'
import { shownUsage } from './context-bar'

/** The context's usage level, which colors its ring: see usageTone for the four. */
export const contextTone = (share: number): UsageTone =>
  usageTone({ usedPercent: share * 100, state: 'ok' })

/** A usage level's place among the four colors the context ring and the plan bars share. */
export const METER = { low: 'ok', medium: 'mid', high: 'high', critical: 'full' } as const

/** What the context's button and a theme's own drawing of it both show. */
export function useContextReading(
  sessionId: string,
  closed: boolean,
  usage: SessionUsage | null,
  context: ContextReport | undefined,
) {
  const cached = useUsageStore((s) => s.context[sessionId])
  // A closed session's own report is the one stored with it: only the host pushes newer ones.
  const pushed = closed ? undefined : context
  const read = pushed ?? (closed ? closedReport(context, cached) : cached)
  const shown = shownUsage(usage, read?.breakdown ?? null)
  return { pushed, read, shown, pending: Boolean(shown?.pending) }
}

/** The share `shownCacheHitShare` gives for the session, remembering the one it gave before. */
export function useShownCacheHit(sessionId: string, lastRequest: LastRequest | null | undefined) {
  const [shown, setShown] = useState<{ sessionId: string; share: number | null }>({
    sessionId,
    share: null,
  })
  const share = shownCacheHitShare(lastRequest, shown.sessionId === sessionId ? shown.share : null)
  if (shown.sessionId !== sessionId || shown.share !== share) setShown({ sessionId, share })
  return share
}

/**
 * A closed session's report: the one stored with it, until a read from the popover brings a newer
 * breakdown; a read that runs or failed shows on the stored rows.
 */
function closedReport(
  stored: ContextReport | undefined,
  read: ContextReport | undefined,
): ContextReport | undefined {
  if (!read || !stored?.breakdown) return read ?? stored
  if (read.breakdown && read.breakdown.observedAt >= stored.breakdown.observedAt) return read
  return { ...stored, loading: read.loading, error: read.error }
}
