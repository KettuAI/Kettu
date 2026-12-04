import { AiBrain01Icon, Layers01Icon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { create } from 'zustand'
import { isDiffContentItem, isMemoryStep, toolContentItems, type ThreadEntry } from '@shared/thread'
import { turnDuration } from '@renderer/lib/format'
import { toolTime } from '../tool-times'
import { KIND_GLYPH, MEMORY_GLYPH } from './tool-call-model'

const MAX_TRACKED_TURNS = 512

export type TurnBreakdownKind =
  | 'thought'
  | 'read'
  | 'create'
  | 'edit'
  | 'delete'
  | 'move'
  | 'execute'
  | 'search'
  | 'fetch'
  | 'memory'
  | 'compaction'
  | 'other'

export interface TurnBreakdownPart {
  kind: TurnBreakdownKind
  count: number
  durationMs?: number
}

/**
 * Compact projection of a completed turn's auto-collapsed intermediate process.
 * Used to keep collapsed turn bars referentially stable during later streaming.
 */
export interface TurnStepsSnapshot {
  stepCount: number
  failedCount: number
  durationMs: number | null
  glyphs: readonly IconSvgElement[]
  parts: readonly TurnBreakdownPart[]
}

interface TurnStepsExpandedStore {
  overrides: Record<string, boolean>
}

export const useTurnStepsExpandedStore = create<TurnStepsExpandedStore>()(() => ({
  overrides: {},
}))

export function turnStepsOverrideKey(sessionId: string, itemKey: string): string {
  return `${sessionId}\0${itemKey}`
}

/** Persists a user's manual expand/collapse choice for a turn across re-renders and virtualization. */
export function setTurnStepsExpanded(sessionId: string, itemKey: string, expanded: boolean): void {
  const fullKey = turnStepsOverrideKey(sessionId, itemKey)
  useTurnStepsExpandedStore.setState((state) => {
    if (state.overrides[fullKey] === expanded) return state
    const next = { ...state.overrides, [fullKey]: expanded }
    const keys = Object.keys(next)
    if (keys.length > MAX_TRACKED_TURNS) {
      const overflow = keys.length - MAX_TRACKED_TURNS
      for (let i = 0; i < overflow; i++) {
        delete next[keys[i]!]
      }
    }
    return { overrides: next }
  })
}

/** Clears saved manual overrides for one session. */
export function clearSessionTurnStepsExpanded(sessionId: string): void {
  const prefix = `${sessionId}\0`
  useTurnStepsExpandedStore.setState((state) => {
    let changed = false
    const next: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(state.overrides)) {
      if (key.startsWith(prefix)) changed = true
      else next[key] = value
    }
    return changed ? { overrides: next } : state
  })
}

/** Clears all saved manual expand/collapse overrides across sessions. */
export function resetTurnStepsExpanded(): void {
  useTurnStepsExpandedStore.setState((state) =>
    Object.keys(state.overrides).length === 0 ? state : { overrides: {} },
  )
}

export function useTurnStepsManualOpen(sessionId: string, itemKey: string): boolean | undefined {
  const fullKey = turnStepsOverrideKey(sessionId, itemKey)
  return useTurnStepsExpandedStore((s) => s.overrides[fullKey])
}

/**
 * Resolves whether an auto-collapsed turn summary is currently expanded.
 * A new find/search reveal opens the turn immediately; otherwise any manual click takes precedence
 * over the default collapsed state.
 */
export function resolveTurnStepsOpen(
  manualOpen: boolean | undefined,
  revealNonce: number,
  dismissedRevealNonce: number,
): boolean {
  if (revealNonce > dismissedRevealNonce) return true
  return manualOpen ?? false
}

export function sameTurnStepsSnapshot(a: TurnStepsSnapshot, b: TurnStepsSnapshot): boolean {
  if (a === b) return true
  if (
    a.stepCount !== b.stepCount ||
    a.failedCount !== b.failedCount ||
    a.durationMs !== b.durationMs ||
    a.glyphs.length !== b.glyphs.length ||
    a.parts.length !== b.parts.length
  ) {
    return false
  }
  for (let i = 0; i < a.glyphs.length; i++) {
    if (a.glyphs[i] !== b.glyphs[i]) return false
  }
  for (let i = 0; i < a.parts.length; i++) {
    const pa = a.parts[i]!
    const pb = b.parts[i]!
    if (pa.kind !== pb.kind || pa.count !== pb.count || pa.durationMs !== pb.durationMs) {
      return false
    }
  }
  return true
}

export function buildTurnStepsSnapshot(
  sessionId: string,
  entries: readonly (ThreadEntry | undefined)[],
  endEntry?: ThreadEntry,
): TurnStepsSnapshot {
  const created = new Set<string>()
  for (const entry of entries) {
    if (entry?.kind !== 'tool') continue
    for (const item of toolContentItems(entry)) {
      if (item.type === 'diff' && item.oldText === null) {
        created.add(item.path)
      }
    }
  }

  let thoughtCount = 0
  let thoughtDurationMs = 0
  let actionCount = 0
  let failedCount = 0
  let stepDurationSum = 0
  let allStepDurationsKnown = true
  let hasTimedSteps = false

  const readPaths = new Set<string>()
  let readUnnamed = 0
  const createPaths = new Set<string>()
  let editCount = 0
  const deletePaths = new Set<string>()
  let deleteUnnamed = 0
  const movePaths = new Set<string>()
  let moveUnnamed = 0
  let executeCount = 0
  let searchCount = 0
  let fetchCount = 0
  let memoryCount = 0
  let compactionCount = 0
  let otherCount = 0

  const kindOrder: TurnBreakdownKind[] = []
  const seenKinds = new Set<TurnBreakdownKind>()
  const noteKind = (kind: TurnBreakdownKind): void => {
    if (!seenKinds.has(kind)) {
      seenKinds.add(kind)
      kindOrder.push(kind)
    }
  }

  const glyphs: IconSvgElement[] = []
  const noteGlyph = (glyph: IconSvgElement): void => {
    if (glyphs.length < 3 && !glyphs.includes(glyph)) {
      glyphs.push(glyph)
    }
  }

  for (const entry of entries) {
    if (!entry) continue
    if (entry.kind === 'thought') {
      thoughtCount++
      noteGlyph(AiBrain01Icon)
      if (
        typeof entry.durationMs === 'number' &&
        Number.isFinite(entry.durationMs) &&
        entry.durationMs > 0
      ) {
        thoughtDurationMs += entry.durationMs
        stepDurationSum += entry.durationMs
        hasTimedSteps = true
      } else {
        allStepDurationsKnown = false
      }
      continue
    }
    if (entry.kind === 'tool') {
      actionCount++
      if (entry.status === 'failed') failedCount++
      noteGlyph(KIND_GLYPH[entry.toolKind])
      const observed = toolTime(sessionId, entry.id).durationMs
      if (observed !== undefined) {
        stepDurationSum += observed
        hasTimedSteps = true
      } else {
        allStepDurationsKnown = false
      }
      switch (entry.toolKind) {
        case 'read': {
          const path = entry.locations[0]?.path
          if (path !== undefined) readPaths.add(path)
          else readUnnamed++
          noteKind('read')
          break
        }
        case 'edit': {
          const diffs = toolContentItems(entry).filter(isDiffContentItem)
          const paths =
            diffs.length > 0
              ? [...new Set(diffs.map((d) => d.path))]
              : [...new Set(entry.locations.map((l) => l.path))]
          if (paths.length === 0) {
            editCount++
            noteKind('edit')
          } else {
            for (const path of paths) {
              if (created.has(path)) {
                createPaths.add(path)
                noteKind('create')
              } else {
                editCount++
                noteKind('edit')
              }
            }
          }
          break
        }
        case 'delete': {
          const path = entry.locations[0]?.path
          if (path !== undefined) deletePaths.add(path)
          else deleteUnnamed++
          noteKind('delete')
          break
        }
        case 'move': {
          const path = entry.locations[0]?.path
          if (path !== undefined) movePaths.add(path)
          else moveUnnamed++
          noteKind('move')
          break
        }
        case 'execute':
          executeCount++
          noteKind('execute')
          break
        case 'search':
          searchCount++
          noteKind('search')
          break
        case 'fetch':
          fetchCount++
          noteKind('fetch')
          break
        default:
          otherCount++
          noteKind('other')
          break
      }
      continue
    }
    if (entry.kind === 'memory' && isMemoryStep(entry)) {
      actionCount++
      memoryCount++
      noteKind('memory')
      noteGlyph(MEMORY_GLYPH)
      continue
    }
    if (entry.kind === 'compaction') {
      actionCount++
      compactionCount++
      noteKind('compaction')
      noteGlyph(Layers01Icon)
    }
  }

  const parts: TurnBreakdownPart[] = []
  if (thoughtCount > 0) {
    parts.push({
      kind: 'thought',
      count: thoughtCount,
      ...(thoughtDurationMs >= 1000 ? { durationMs: thoughtDurationMs } : {}),
    })
  }
  for (const kind of kindOrder) {
    const count =
      kind === 'read'
        ? readPaths.size + readUnnamed
        : kind === 'create'
          ? createPaths.size
          : kind === 'edit'
            ? editCount
            : kind === 'delete'
              ? deletePaths.size + deleteUnnamed
              : kind === 'move'
                ? movePaths.size + moveUnnamed
                : kind === 'execute'
                  ? executeCount
                  : kind === 'search'
                    ? searchCount
                    : kind === 'fetch'
                      ? fetchCount
                      : kind === 'memory'
                        ? memoryCount
                        : kind === 'compaction'
                          ? compactionCount
                          : otherCount
    if (count > 0) parts.push({ kind, count })
  }

  let durationMs: number | null = null
  if (
    endEntry?.kind === 'turn_end' &&
    typeof endEntry.durationMs === 'number' &&
    Number.isFinite(endEntry.durationMs) &&
    endEntry.durationMs > 0
  ) {
    durationMs = endEntry.durationMs
  } else if (allStepDurationsKnown && hasTimedSteps && stepDurationSum > 0) {
    durationMs = stepDurationSum
  }

  return {
    stepCount: actionCount > 0 ? actionCount : thoughtCount,
    failedCount,
    durationMs,
    glyphs,
    parts,
  }
}

type TranslateFn = (key: string, options?: Record<string, unknown>) => string

export function formatTurnBreakdownPart(part: TurnBreakdownPart, t: TranslateFn): string {
  switch (part.kind) {
    case 'thought': {
      const formatted = part.durationMs !== undefined ? turnDuration(part.durationMs) : null
      return formatted
        ? t('turnCollapse.thoughtFor', { duration: formatted })
        : t('turnCollapse.thought')
    }
    case 'compaction':
      return t('turnCollapse.compaction')
    default:
      return t(`turnCollapse.${part.kind}`, { count: part.count })
  }
}

export function formatTurnStepsLabel(snapshot: TurnStepsSnapshot, t: TranslateFn): string {
  const details = snapshot.parts.map((part) => formatTurnBreakdownPart(part, t))
  const separator = t('summary.separator')
  if (details.length === 0) {
    return t('turnCollapse.completed', { count: snapshot.stepCount })
  }
  return t('turnCollapse.completedWithDetails', {
    count: snapshot.stepCount,
    details: details.join(separator),
  })
}
