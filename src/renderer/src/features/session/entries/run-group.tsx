import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { IconSvgElement } from '@hugeicons/react'
import type { ThreadEntry } from '@shared/thread'
import type { ToolCallLabels } from '@renderer/components/affect/tool-call-card'
import { Icon } from '@renderer/components/affect/app-shell'
import { ToolCallGroup } from '@renderer/components/affect/tool-call-card'
import { cn } from '@renderer/lib/utils'
import { useFindRevealGroupNonce } from '@renderer/stores/find'
import { useThreadsStore } from '@renderer/stores/threads'
import { useEntryAnimation } from '../use-thread'
import { runLabels, runSummary, type RunStep, type SummaryPart } from './helpers'
import { RowThumbs } from './row-thumbs'
import {
  buildRunSnapshot,
  sameDiffs,
  samePictures,
  sameRunSnapshot,
  type RunItemSnapshot,
  type RunSnapshot,
} from './run-group-model'
import { StepCard, StepStub } from './tool-call'
import { useToolCallLabels, type StepFacts } from './tool-call-model'
import { cachedStats, useDiffStats } from './use-diff-stats'
import {
  expandPrefsKey,
  shouldAutoExpandRun,
  useAutoExpand,
  useThreadExpandPrefs,
} from './use-opened'

interface RunGroupProps {
  sessionId: string
  entryIds: string[]
  /** The run's part of the thread signature, which changes only when its shape does. */
  signature: string
  projectPath: string
  agentName: string
  /** The last thing in a thread whose turn still runs. */
  latest: boolean
}

// What an agent's own label for a run names, so the counts after it leave these out.
const LABELLED = new Set(['read', 'search', 'fetch'])

// A step's row is 30 px tall, so a window this tall shows at most its height over this many.
const STEP_PX = 30

interface CachedRunSelection {
  sessionId: string
  latest: boolean
  entryIds: readonly string[]
  rawEntries: (ThreadEntry | undefined)[]
  snapshot: RunSnapshot
}

function useRunSnapshot(
  sessionId: string,
  entryIds: readonly string[],
  latest: boolean,
): RunSnapshot {
  const cache = useRef<CachedRunSelection | undefined>(undefined)
  return useThreadsStore((s) => {
    const byId = s.replicas[sessionId]?.state?.byId
    const prev = cache.current
    if (
      prev &&
      prev.sessionId === sessionId &&
      prev.latest === latest &&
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
    const candidate = buildRunSnapshot(sessionId, rawEntries, latest)
    if (prev && sameRunSnapshot(prev.snapshot, candidate)) {
      cache.current = { sessionId, latest, entryIds, rawEntries, snapshot: prev.snapshot }
      return prev.snapshot
    }

    const next: RunSnapshot = prev
      ? {
          items: candidate.items,
          diffs: sameDiffs(prev.snapshot.diffs, candidate.diffs)
            ? prev.snapshot.diffs
            : candidate.diffs,
          pictures: samePictures(prev.snapshot.pictures, candidate.pictures)
            ? prev.snapshot.pictures
            : candidate.pictures,
          lastThoughtTitle: candidate.lastThoughtTitle,
        }
      : candidate
    cache.current = { sessionId, latest, entryIds, rawEntries, snapshot: next }
    return next
  })
}

/**
 * A step of an opened run, which reads its own entry: a change to one step re-renders that step's
 * card alone. Its facts come as props too, since the run's line reads them off its children.
 */
const OpenedStep = memo(function OpenedStep({
  sessionId,
  entryId,
  glyph,
  late,
  ...rest
}: Omit<StepFacts, 'glyph'> & {
  sessionId: string
  entryId: string
  glyph: IconSvgElement
  projectPath: string
  labels: Partial<ToolCallLabels>
  rail: boolean
  /** Mounted after the run's first open, below the window, so it takes no entrance. */
  late: boolean
}) {
  const entry = useThreadsStore((s) => s.replicas[sessionId]?.state?.byId[entryId])
  if (!entry) return null
  return (
    <StepCard
      {...rest}
      icon={<Icon icon={glyph} size={14} />}
      sessionId={sessionId}
      entry={entry}
      late={late}
    />
  )
})

/**
 * The work between messages on affectUI's Tool Call Group: one line that says what it did ("Read
 * plan.md · Edited ui.md +3 −0 · Ran 3 commands") over the stacked icons of its last steps, how
 * many failed and how long it took, opening to a card per step. An agent's own label for the work
 * comes first. While the work runs, or is the last thing in a turn that still runs, the line ends
 * with the latest thought's heading. A lone step shows as its card alone.
 */
export const RunGroup = memo(function RunGroup({
  sessionId,
  entryIds,
  projectPath,
  latest,
}: RunGroupProps) {
  const { t } = useTranslation('session')
  const labels = useToolCallLabels()
  const animation = useEntryAnimation(sessionId, entryIds[0]!)
  const snapshot = useRunSnapshot(sessionId, entryIds, latest)
  // Loads the counts of every edit's diffs, which the line then reads from the cache.
  useDiffStats(snapshot.diffs)
  const prefs = useThreadExpandPrefs()
  const revealNonce = useFindRevealGroupNonce(sessionId, entryIds)
  const autoOpen = snapshot.items.length > 1 && shouldAutoExpandRun(snapshot.items, prefs)
  const {
    open: groupOpen,
    opened,
    onOpenChange,
    opening,
  } = useAutoExpand(autoOpen, expandPrefsKey(prefs), revealNonce)
  // A first open mounts the steps a window can show, with their entrance; the rest follow in a
  // transition, without one. Search reveals mount all steps immediately so the target renders now.
  const [shownSteps, setShownSteps] = useState(Number.POSITIVE_INFINITY)
  const [lateFrom, setLateFrom] = useState(Number.POSITIVE_INFINITY)
  const [seenReveal, setSeenReveal] = useState(revealNonce)
  if (revealNonce !== seenReveal) {
    setSeenReveal(revealNonce)
    if (revealNonce > 0 && shownSteps !== Number.POSITIVE_INFINITY) {
      setShownSteps(Number.POSITIVE_INFINITY)
    }
  }
  const open = useCallback(
    (next: boolean) => {
      if (next && !opened) {
        const fit = Math.ceil(window.innerHeight / STEP_PX)
        setShownSteps(fit)
        setLateFrom(fit)
      }
      onOpenChange(next)
    },
    [opened, onOpenChange],
  )
  useEffect(() => {
    if (shownSteps !== Number.POSITIVE_INFINITY) {
      startTransition(() => setShownSteps(Number.POSITIVE_INFINITY))
    }
  }, [shownSteps])

  const computed = useMemo(() => {
    if (snapshot.items.length <= 1) return null
    const steps: RunStep[] = []
    for (const item of snapshot.items) {
      if (item.step) steps.push(item.step)
    }
    const summary = runSummary(steps)
    const own = runLabels(steps)
    const parts: SummaryPart[] =
      own.length > 0
        ? [
            ...own.map((text) => ({ text })),
            ...summary.parts.filter((part) => !part.kind || !LABELLED.has(part.kind)),
          ]
        : summary.parts

    // The time the run took, when this window saw each of its steps start and end.
    let total = 0
    let known = true
    for (const item of snapshot.items) {
      if (
        item.kind === 'thought' &&
        item.step?.kind === 'thought' &&
        item.step.durationMs !== undefined
      ) {
        total += item.step.durationMs
      } else if (item.kind === 'tool') {
        const duration = item.facts?.duration
        const startedAt = item.facts?.startedAt
        if (duration !== undefined) total += duration
        else if (!summary.running || startedAt === undefined) known = false
      } else if (item.kind !== 'memory') {
        known = false
      }
    }

    const icons: { key: string; icon: ReactNode }[] = []
    const seenGlyphs: IconSvgElement[] = []
    for (let i = snapshot.items.length - 1; i >= 0 && icons.length < 3; i--) {
      const item = snapshot.items[i]!
      const glyph = item.facts?.glyph
      if (glyph && !seenGlyphs.includes(glyph)) {
        seenGlyphs.push(glyph)
        icons.unshift({ key: item.id, icon: <Icon icon={glyph} size={14} /> })
      }
    }

    return { summary, parts, total, known, icons }
  }, [snapshot])

  const trail = useMemo(
    () =>
      snapshot.pictures.length > 0 ? (
        <RowThumbs sessionId={sessionId} pictures={[...snapshot.pictures]} />
      ) : undefined,
    [sessionId, snapshot.pictures],
  )

  const card = (item: RunItemSnapshot, index: number, folded: boolean) => {
    const { facts } = item
    if (!facts) return null
    const { glyph, ...rest } = facts
    if (folded) return <StepStub key={item.id} {...rest} icon={<Icon icon={glyph} size={14} />} />
    return (
      <OpenedStep
        key={item.id}
        {...rest}
        glyph={glyph}
        sessionId={sessionId}
        entryId={item.id}
        projectPath={projectPath}
        labels={labels}
        rail={snapshot.items.length > 1}
        late={index >= lateFrom}
      />
    )
  }

  if (snapshot.items.length === 1) {
    return <div className={cn('min-w-0', animation)}>{card(snapshot.items[0]!, 0, false)}</div>
  }

  if (!computed) return null

  const texts = computed.parts.map((part) => {
    const stats = part.diffs ? cachedStats(part.diffs) : null
    return stats && (stats.insertions > 0 || stats.deletions > 0)
      ? `${part.text} +${stats.insertions} −${stats.deletions}`
      : part.text
  })
  if (snapshot.lastThoughtTitle) texts.push(snapshot.lastThoughtTitle)
  const label = texts.join(t('summary.separator'))

  return (
    <ToolCallGroup
      className={cn('min-w-0', animation, opening && 'ks-run-opening')}
      label={label}
      runningLabel={label}
      chevron="before"
      labels={labels}
      time={computed.known}
      duration={computed.summary.running ? undefined : computed.total}
      icons={computed.icons}
      trail={trail}
      open={groupOpen}
      onOpenChange={open}
    >
      {snapshot.items.map((item, index) => card(item, index, !opened || index >= shownSteps))}
    </ToolCallGroup>
  )
}, sameRun)

// The thread rebuilds its items on every change of shape, so the ids arrive as a new array.
function sameRun(a: RunGroupProps, b: RunGroupProps): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.signature === b.signature &&
    a.projectPath === b.projectPath &&
    a.agentName === b.agentName &&
    a.latest === b.latest &&
    a.entryIds.length === b.entryIds.length &&
    a.entryIds.every((id, i) => id === b.entryIds[i])
  )
}
