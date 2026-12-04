import { memo, startTransition, useCallback, useEffect, useId, useRef, useState } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { ThreadEntry } from '@shared/thread'
import type { ToolCallLabels } from '@renderer/components/affect/tool-call-card'
import { Icon } from '@renderer/components/affect/app-shell'
import { turnDuration } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useFindRevealGroupNonce } from '@renderer/stores/find'
import { useThreadsStore } from '@renderer/stores/threads'
import type { TurnStepChild } from '../thread-items'
import { useEntryAnimation } from '../use-thread'
import { Entry } from './entry'
import { RunGroup } from './run-group'
import { StepCard } from './tool-call'
import { stepFacts, useToolCallLabels } from './tool-call-model'
import {
  buildTurnStepsSnapshot,
  formatTurnStepsLabel,
  resolveTurnStepsOpen,
  sameTurnStepsSnapshot,
  setTurnStepsExpanded,
  useTurnStepsManualOpen,
  type TurnStepsSnapshot,
} from './turn-steps-model'

// Approximate row height per step for progressive first-open batching.
const STEP_PX = 30

interface TurnStepsGroupProps {
  sessionId: string
  itemKey: string
  entryIds: string[]
  childrenItems: TurnStepChild[]
  endId: string | null
  projectPath: string
  agentName: string
}

interface CachedTurnStepsSelection {
  sessionId: string
  entryIds: readonly string[]
  endId: string | null
  rawEntries: (ThreadEntry | undefined)[]
  rawEnd: ThreadEntry | undefined
  snapshot: TurnStepsSnapshot
}

function useTurnStepsSnapshot(
  sessionId: string,
  entryIds: readonly string[],
  endId: string | null,
): TurnStepsSnapshot {
  const cache = useRef<CachedTurnStepsSelection | undefined>(undefined)
  return useThreadsStore((s) => {
    const byId = s.replicas[sessionId]?.state?.byId
    const rawEnd = endId ? byId?.[endId] : undefined
    const prev = cache.current
    if (
      prev &&
      prev.sessionId === sessionId &&
      prev.endId === endId &&
      prev.rawEnd === rawEnd &&
      prev.entryIds.length === entryIds.length
    ) {
      let unchanged = true
      for (let i = 0; i < entryIds.length; i++) {
        const id = entryIds[i]!
        if (prev.entryIds[i] !== id || prev.rawEntries[i] !== byId?.[id]) {
          unchanged = false
          break
        }
      }
      if (unchanged) return prev.snapshot
    }

    const rawEntries = entryIds.map((id) => byId?.[id])
    const candidate = buildTurnStepsSnapshot(sessionId, rawEntries, rawEnd)
    if (prev && sameTurnStepsSnapshot(prev.snapshot, candidate)) {
      cache.current = {
        sessionId,
        entryIds,
        endId,
        rawEntries,
        rawEnd,
        snapshot: prev.snapshot,
      }
      return prev.snapshot
    }

    cache.current = {
      sessionId,
      entryIds,
      endId,
      rawEntries,
      rawEnd,
      snapshot: candidate,
    }
    return candidate
  })
}

const TurnStepRow = memo(function TurnStepRow({
  sessionId,
  entryId,
  projectPath,
  labels,
  late,
}: {
  sessionId: string
  entryId: string
  projectPath: string
  labels: Partial<ToolCallLabels>
  late: boolean
}) {
  const entry = useThreadsStore((s) => s.replicas[sessionId]?.state?.byId[entryId])
  if (!entry) return null
  const facts = stepFacts(sessionId, entry)
  if (!facts) return null
  const { glyph, ...rest } = facts
  return (
    <StepCard
      {...rest}
      icon={<Icon icon={glyph} size={14} />}
      sessionId={sessionId}
      entry={entry}
      projectPath={projectPath}
      labels={labels}
      rail={false}
      late={late}
    />
  )
})

/**
 * Compact auto-collapsed summary bar for a completed turn's intermediate thinking, tool calls,
 * and step groups, sitting directly above the turn's final reply. Clicking toggles in-place
 * expansion and remembers the user's manual choice across re-renders and virtualization.
 */
export const TurnStepsGroup = memo(function TurnStepsGroup({
  sessionId,
  itemKey,
  entryIds,
  childrenItems,
  endId,
  projectPath,
  agentName,
}: TurnStepsGroupProps) {
  const { t } = useTranslation('session')
  const panelId = useId()
  const labels = useToolCallLabels()
  const animation = useEntryAnimation(sessionId, entryIds[0]!)
  const snapshot = useTurnStepsSnapshot(sessionId, entryIds, endId)
  const manualOpen = useTurnStepsManualOpen(sessionId, itemKey)
  const revealNonce = useFindRevealGroupNonce(sessionId, entryIds)

  const [dismissedRevealNonce, setDismissedRevealNonce] = useState(0)
  const open = resolveTurnStepsOpen(manualOpen, revealNonce, dismissedRevealNonce)
  const [opened, setOpened] = useState(open)
  if (open && !opened) setOpened(true)

  const [shownSteps, setShownSteps] = useState(Number.POSITIVE_INFINITY)
  const [lateFrom, setLateFrom] = useState(Number.POSITIVE_INFINITY)
  const [seenReveal, setSeenReveal] = useState(revealNonce)
  if (revealNonce !== seenReveal) {
    setSeenReveal(revealNonce)
    if (revealNonce > 0 && shownSteps !== Number.POSITIVE_INFINITY) {
      setShownSteps(Number.POSITIVE_INFINITY)
    }
  }

  useEffect(() => {
    if (shownSteps !== Number.POSITIVE_INFINITY) {
      startTransition(() => setShownSteps(Number.POSITIVE_INFINITY))
    }
  }, [shownSteps])

  const singleRun =
    childrenItems.length === 1 && childrenItems[0]!.type === 'run' ? childrenItems[0]! : null

  const handleToggle = useCallback(() => {
    const next = !open
    if (next && !opened && singleRun && typeof window !== 'undefined') {
      const fit = Math.ceil(window.innerHeight / STEP_PX)
      if (singleRun.ids.length > fit) {
        setShownSteps(fit)
        setLateFrom(fit)
      }
    }
    if (next) setOpened(true)
    if (revealNonce > dismissedRevealNonce) setDismissedRevealNonce(revealNonce)
    setTurnStepsExpanded(sessionId, itemKey, next)
  }, [open, opened, singleRun, revealNonce, dismissedRevealNonce, sessionId, itemKey])

  if (snapshot.stepCount === 0) return null

  const summaryLabel = formatTurnStepsLabel(snapshot, (key, options) =>
    String(t(key as never, options as never)),
  )
  const timeText = snapshot.durationMs !== null ? turnDuration(snapshot.durationMs) : null

  return (
    <div
      className={cn('ks-turn-collapse-wrap min-w-0', animation)}
      data-open={open || undefined}
      data-turn-steps=""
    >
      <button
        type="button"
        className="ks-turn-collapse"
        aria-expanded={open}
        aria-controls={panelId}
        title={summaryLabel}
        onClick={handleToggle}
      >
        <span className="ks-turn-collapse__chevron" aria-hidden="true">
          <HugeiconsIcon icon={ArrowRight01Icon} size={13} strokeWidth={1.9} />
        </span>
        {snapshot.glyphs.length > 0 && (
          <span className="ks-turn-collapse__icons" aria-hidden="true">
            {snapshot.glyphs.map((glyph, index) => (
              <span className="ks-turn-collapse__dot" key={index}>
                <HugeiconsIcon icon={glyph} size={11} strokeWidth={1.9} />
              </span>
            ))}
          </span>
        )}
        <span className="ks-turn-collapse__label">{summaryLabel}</span>
        {snapshot.failedCount > 0 && (
          <span className="ks-turn-collapse__failed">
            · {t('summary.failed', { failed: snapshot.failedCount })}
          </span>
        )}
        {timeText && <span className="ks-turn-collapse__time">{timeText}</span>}
        {!open && <span className="ks-turn-collapse__badge">{t('turnCollapse.badge')}</span>}
      </button>

      <div className="ks-turn-collapse__body" id={panelId} inert={!open}>
        <div className="ks-turn-collapse__clip">
          {opened && (
            <div
              className={cn(
                'ks-turn-collapse__content',
                singleRun && 'ks-turn-collapse__content--steps',
              )}
            >
              {singleRun
                ? singleRun.ids
                    .slice(0, shownSteps)
                    .map((id, index) => (
                      <TurnStepRow
                        key={id}
                        sessionId={sessionId}
                        entryId={id}
                        projectPath={projectPath}
                        labels={labels}
                        late={index >= lateFrom}
                      />
                    ))
                : childrenItems.map((child) =>
                    child.type === 'run' ? (
                      <RunGroup
                        key={child.key}
                        sessionId={sessionId}
                        entryIds={child.ids}
                        signature={child.signature}
                        projectPath={projectPath}
                        agentName={agentName}
                        latest={false}
                      />
                    ) : (
                      <Entry
                        key={child.key}
                        sessionId={sessionId}
                        entryId={child.id}
                        projectPath={projectPath}
                        agentName={agentName}
                      />
                    ),
                  )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}, sameTurnStepsGroup)

function sameChildren(a: readonly TurnStepChild[], b: readonly TurnStepChild[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const ca = a[i]!
    const cb = b[i]!
    if (ca.type !== cb.type || ca.key !== cb.key) return false
    if (ca.type === 'run' && cb.type === 'run') {
      if (
        ca.signature !== cb.signature ||
        ca.ids.length !== cb.ids.length ||
        !ca.ids.every((id, j) => id === cb.ids[j])
      ) {
        return false
      }
    } else if (ca.type === 'entry' && cb.type === 'entry') {
      if (ca.id !== cb.id || ca.char !== cb.char) return false
    }
  }
  return true
}

function sameTurnStepsGroup(a: TurnStepsGroupProps, b: TurnStepsGroupProps): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.itemKey === b.itemKey &&
    a.endId === b.endId &&
    a.projectPath === b.projectPath &&
    a.agentName === b.agentName &&
    a.entryIds.length === b.entryIds.length &&
    a.entryIds.every((id, i) => id === b.entryIds[i]) &&
    sameChildren(a.childrenItems, b.childrenItems)
  )
}
