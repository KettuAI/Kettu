// Session-level auto-compact context window enrichment and live reconciliation for harnesses whose
// connections do not resolve their own per-session threshold (all file-based harnesses plus
// Antigravity's Kettu-managed threshold).

import { harnessOf } from '@shared/agents'
import type { ContextBreakdown } from '@shared/context'
import { antigravityAutoCompactThreshold, type HostSettings } from '@shared/settings'
import type { ConfigOption, Patch, SessionUsage, SessionView } from '@shared/thread'
import {
  applyAutoCompactToBreakdown,
  resolveEffectiveAutoCompact,
  type AutoCompactPolicy,
} from '../auto-compact/effective-window'
import { atLimitSettingsChanged } from './at-limit'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { modelOf } from './usage-values'

/** Returns the active auto-compact policy for a session, or null when handled natively or unset. */
export function sessionAutoCompactPolicy(
  live: Live,
  settings: HostSettings,
): AutoCompactPolicy | null {
  if (harnessOf(live.record.agentId) === 'antigravity') {
    const threshold = antigravityAutoCompactThreshold(settings)
    return threshold !== null ? { unit: 'percent', all: threshold } : null
  }
  return live.autoCompactPolicy ?? null
}

/** Enriches any `session.update` usage patches with the session's active auto-compact cap. */
export function enrichAutoCompactPatches(
  live: Live,
  patches: readonly Patch[],
  settings: HostSettings,
): readonly Patch[] {
  if (sessionAutoCompactPolicy(live, settings) === null) return patches
  let changed = false
  const next = patches.map((patch): Patch => {
    if (patch.op !== 'session.update' || !patch.changes.usage) return patch
    const usage = enrichUsageAutoCompact(
      live,
      patch.changes.usage,
      settings,
      patch.changes.config ?? live.thread.session.config,
    )
    if (usage === patch.changes.usage) return patch
    changed = true
    return { ...patch, changes: { ...patch.changes, usage } }
  })
  return changed ? next : patches
}

/** Attaches `autoCompactWindow` onto a `SessionUsage` snapshot when the session has a narrower cap. */
export function enrichUsageAutoCompact(
  live: Live,
  usage: SessionUsage,
  settings: HostSettings,
  config: readonly ConfigOption[] = live.thread.session.config,
): SessionUsage {
  if (usage.size <= 0 || usage.autoCompactWindow !== undefined) return usage
  const policy = sessionAutoCompactPolicy(live, settings)
  if (!policy) return usage
  const resolved = resolveEffectiveAutoCompact(policy, usage.size, modelOf(config))
  if (resolved === null) return usage
  return { ...usage, autoCompactWindow: resolved }
}

/** Aligns a `ContextBreakdown` with the session's active auto-compact cap, resizing `Free space`. */
export function enrichBreakdownAutoCompact(
  live: Live,
  breakdown: ContextBreakdown,
  settings: HostSettings,
): ContextBreakdown {
  if (breakdown.size <= 0 || breakdown.autoCompactWindow !== undefined) return breakdown
  const policy = sessionAutoCompactPolicy(live, settings)
  if (!policy) return breakdown
  const model = breakdown.model ?? modelOf(live.thread.session.config)
  const resolved = resolveEffectiveAutoCompact(policy, breakdown.size, model)
  return applyAutoCompactToBreakdown(breakdown, resolved)
}

/**
 * Computes any `SessionView` changes needed to align a live session's usage and breakdown with
 * `policy`, updating `live.lastBreakdown` when the breakdown changes. Returns null when unchanged.
 */
export function reconcileAutoCompactChanges(
  live: Live,
  policy: AutoCompactPolicy | null,
): Partial<SessionView> | null {
  const changes: Partial<SessionView> = {}
  const model = modelOf(live.thread.session.config)
  const usage = live.thread.session.usage
  if (usage && usage.size > 0) {
    const nextCompact = policy
      ? (resolveEffectiveAutoCompact(policy, usage.size, model) ?? undefined)
      : undefined
    if (usage.autoCompactWindow !== nextCompact) {
      const nextUsage: SessionUsage = { ...usage }
      if (nextCompact !== undefined) nextUsage.autoCompactWindow = nextCompact
      else delete nextUsage.autoCompactWindow
      changes.usage = nextUsage
    }
  }
  const report = live.thread.session.context
  if (report?.breakdown && report.breakdown.size > 0) {
    const nextCompact = policy
      ? (resolveEffectiveAutoCompact(
          policy,
          report.breakdown.size,
          report.breakdown.model ?? model,
        ) ?? undefined)
      : undefined
    const nextBreakdown = applyAutoCompactToBreakdown(report.breakdown, nextCompact)
    if (nextBreakdown !== report.breakdown) {
      live.lastBreakdown = nextBreakdown
      changes.context = { ...report, breakdown: nextBreakdown }
    }
  }
  return Object.keys(changes).length > 0 ? changes : null
}

/**
 * Loads the file-based auto-compact policy for a newly attached session (or reconciles an
 * Antigravity session synchronously) and invokes `apply` if usage/breakdown changed.
 */
export async function syncAttachedAutoCompact(
  deps: Pick<SessionManagerDeps, 'agents' | 'settings'>,
  live: Live,
  isCurrent: () => boolean,
  apply: (changes: Partial<SessionView>) => void,
): Promise<void> {
  const agentId = live.record.agentId
  const harness = harnessOf(agentId)
  if (harness === 'antigravity') {
    const changes = reconcileAutoCompactChanges(
      live,
      sessionAutoCompactPolicy(live, deps.settings()),
    )
    if (changes) apply(changes)
    return
  }
  if (harness === 'claude-code' || harness === 'codex' || harness === 'pi') return
  const read = deps.agents.autoCompactPolicy
  if (!read) return
  const policy = await read.call(deps.agents, agentId).catch(() => null)
  if (!isCurrent()) return
  live.autoCompactPolicy = policy
  const changes = reconcileAutoCompactChanges(live, policy)
  if (changes) apply(changes)
}

/** Reconciles live session state affected by host settings changes (atLimit and Antigravity auto-compact). */
export function applySessionSettingsChanged(
  previous: HostSettings,
  next: HostSettings,
  liveSessions: Iterable<Live>,
  onAtLimitChanged: () => void,
  onUpdate: (live: Live, changes: Partial<SessionView>) => void,
): void {
  if (atLimitSettingsChanged(previous, next)) onAtLimitChanged()
  if (antigravityAutoCompactThreshold(previous) !== antigravityAutoCompactThreshold(next)) {
    const threshold = antigravityAutoCompactThreshold(next)
    const policy: AutoCompactPolicy | null =
      threshold !== null ? { unit: 'percent', all: threshold } : null
    for (const live of liveSessions) {
      if (harnessOf(live.record.agentId) !== 'antigravity') continue
      const changes = reconcileAutoCompactChanges(live, policy)
      if (changes) onUpdate(live, changes)
    }
  }
}
