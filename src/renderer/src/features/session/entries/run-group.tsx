import { memo, startTransition, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { IconSvgElement } from '@hugeicons/react'
import type { ToolCallLabels } from '@renderer/components/affect/tool-call-card'
import { Icon } from '@renderer/components/affect/app-shell'
import { ToolCallGroup } from '@renderer/components/affect/tool-call-card'
import { countCache } from '@renderer/lib/cache-sizes'
import { cn } from '@renderer/lib/utils'
import { uiScale } from '@renderer/lib/ui-scale'
import { useFindMatches, useFindRevealGroupNonce, useFindRevealedId } from '@renderer/stores/find'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { isFresh, useThreadsStore } from '@renderer/stores/threads'
import { coveredMs } from '../tool-times'
import { useEntryAnimation } from '../use-thread'
import { NoticeEntry } from './basic'
import { DrawnGallery } from './generated-images'
import {
  labelText,
  runLabels,
  runSummary,
  toolLabel,
  type RunStep,
  type SummaryPart,
} from './helpers'
import { RowThumbs } from './row-thumbs'
import {
  runProgress,
  selectRunSnapshot,
  type RunSelection,
  type RunSnapshot,
} from './run-group-model'
import { StepBlock } from './step-block'
import { BLOCK_STEPS, holdsReader, WINDOWED_STEPS } from './step-window'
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
  /** A finished turn's work folded into this one line; see {@link RunFold}. */
  fold?: RunFold
}

/**
 * A finished turn folded into one run: its open state is the turn's, entries that keep their own
 * look stand among the steps, and the line counts what is not a step.
 */
export interface RunFold {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Rows that are not steps, such as the agent's words, each before the step with this id. */
  rows: readonly {
    key: string
    before: string | null
    /** The agent's words get a hollow dot on the rail; other rows none. */
    kind: 'message' | 'other'
    node: ReactNode
  }[]
  /** Steps drawn by a node of their own instead of a step card, such as answered requests. */
  own: ReadonlyMap<string, ReactNode>
  /** Words after the line's own, such as how many messages the fold holds. */
  extra: readonly string[]
}

/** Carries a step's status to the group's line, which reads it off its children. */
function OwnStep({ children }: { status: StepFacts['status']; children: ReactNode }) {
  return <div className="ks-fold-row">{children}</div>
}

// What an agent's own label for a run names, so the counts after it leave these out.
const LABELLED = new Set(['read', 'search', 'fetch'])

// More than the widest line shows, so a script passed as a command is not laid out whole.
const NAMED_CHARS = 500

// A step's row is 30 px tall, so a window this tall shows at most its height over this many.
const STEP_PX = 30

// Each run on screen holds its snapshot and the entries it was read from.
let runsOnScreen = 0
countCache('runs', () => runsOnScreen)

function useRunSnapshot(
  sessionId: string,
  projectPath: string,
  entryIds: readonly string[],
  latest: boolean,
): RunSnapshot {
  const kept = useRef<RunSelection | undefined>(undefined)
  // A hidden session's runs stay mounted, and would hold the thread as it was when it went.
  useEffect(() => {
    runsOnScreen++
    return () => {
      runsOnScreen--
      if (kept.current) kept.current = { snapshot: kept.current.snapshot, source: null }
    }
  }, [])
  return useThreadsStore((s) => {
    const byId = s.replicas[sessionId]?.state?.byId
    kept.current = selectRunSnapshot(
      { sessionId, projectPath, latest, entryIds, byId },
      kept.current,
    )
    return kept.current.snapshot
  })
}

/**
 * What opens and closes a run: tells `tell`, and has a first open mount as many steps as a window
 * shows. Made apart from the run's row, since the group keeps the one of its first render, which
 * would keep all that render had, the run's snapshot too.
 */
function opensRun(
  tell: readonly (((open: boolean) => void) | undefined)[],
  mount: readonly ((steps: number) => void)[],
): (open: boolean) => void {
  return (open) => {
    if (open && mount.length > 0) {
      const fit = Math.ceil(window.innerHeight / (STEP_PX * uiScale()))
      for (const set of mount) set(fit)
    }
    for (const change of tell) change?.(open)
  }
}

/** A call in words as its card's row has them, alone in changing with the call. */
function useCallText(sessionId: string, entryId: string | null, projectPath: string): string {
  return useThreadsStore((s) => {
    const entry = entryId === null ? undefined : s.replicas[sessionId]?.state?.byId[entryId]
    if (entry?.kind !== 'tool') return ''
    return labelText(toolLabel(entry, projectPath, entry.status === 'completed')).slice(
      0,
      NAMED_CHARS,
    )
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
  leads,
  ...rest
}: Omit<StepFacts, 'glyph'> & {
  sessionId: string
  entryId: string
  glyph: IconSvgElement
  projectPath: string
  labels: Partial<ToolCallLabels>
  note?: string
  rail: boolean
  /** Mounted after the run's first open, below the window, so it takes no entrance. */
  late: boolean
  /** A step just arrived after it, which its rail draws down to. */
  leads: boolean
  asked: number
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
      leads={leads}
    />
  )
})

/**
 * The work between messages on affectUI's Tool Call Group: one line that says what it did ("Read
 * plan.md · Edited ui.md +3 −0 · Ran 3 commands") over the stacked icons of its last steps, how
 * many failed and how long it took, opening to a card per step. An agent's own label for the work
 * comes first. While the work runs, or is the last thing in a turn that still runs, the line names
 * the call that runs, or ran last, and how many are done; the latest thought's heading follows
 * between two calls. A lone step shows as its card alone.
 */
export const RunGroup = memo(function RunGroup({
  sessionId,
  entryIds,
  projectPath,
  agentName,
  latest,
  fold,
}: RunGroupProps) {
  const { t } = useTranslation('session')
  const labels = useToolCallLabels()
  const animation = useEntryAnimation(sessionId, entryIds[0]!)
  const snapshot = useRunSnapshot(sessionId, projectPath, entryIds, latest)
  // Loads the counts of every edit's diffs, which the line then reads from the cache.
  useDiffStats(snapshot.diffs)
  const prefs = useThreadExpandPrefs()
  const revealNonce = useFindRevealGroupNonce(sessionId, entryIds)
  const hasRows = (fold?.rows.length ?? 0) > 0
  const grouped = snapshot.items.length > 1 || (hasRows && snapshot.items.length > 0)
  const autoOpen = !fold && grouped && shouldAutoExpandRun(snapshot.items, prefs)
  const auto = useAutoExpand(autoOpen, expandPrefsKey(prefs), revealNonce)
  const { opening } = auto
  const groupOpen = fold ? fold.open : auto.open
  // Steps stay mounted once shown, so a fold restored open still animates when it closes.
  const [shown, setShown] = useState(groupOpen)
  if (groupOpen && !shown) setShown(true)
  const opened = auto.opened || shown
  // A long run draws only the steps near the view, which leave a space of a row each when they are
  // away from it: not when steps open by themselves or a theme draws them, at heights of their own.
  const themedTool = useThemeComponent('thread.tool')
  const themedThought = useThemeComponent('thread.thought')
  const long =
    snapshot.items.length > WINDOWED_STEPS &&
    prefs.autoExpandTools === 'none' &&
    prefs.thoughtExpand !== 'expanded' &&
    themedTool === null &&
    themedThought === null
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
  const open = opensRun(
    [auto.onOpenChange, fold?.onOpenChange],
    opened || long ? [] : [setShownSteps, setLateFrom],
  )
  useEffect(() => {
    if (shownSteps !== Number.POSITIVE_INFINITY) {
      startTransition(() => setShownSteps(Number.POSITIVE_INFINITY))
    }
  }, [shownSteps])

  // The step whose error was asked for from its picture's place, and how often one was.
  const [asked, setAsked] = useState<{ id: string | null; times: number }>({ id: null, times: 0 })
  const showError = (id: string): void => {
    const hide = groupOpen && asked.id === id
    open(!hide)
    setAsked({ id: hide ? null : id, times: asked.times + 1 })
  }

  const [windowed, setWindowed] = useState(false)
  const [wasOpened, setWasOpened] = useState(false)
  if (opened && !wasOpened) {
    setWasOpened(true)
    setWindowed(long)
  }
  // One that grew long while open changes over once that takes nothing of the reader's away.
  const firstId = snapshot.items[0]?.id
  const outgrown = opened && long && !windowed
  useEffect(() => {
    if (!outgrown || firstId === undefined) return
    const frame = requestAnimationFrame(() => {
      const step = document.querySelector(`[data-entry-id="${CSS.escape(firstId)}"]`)
      const steps = step?.closest('.ui-tcc-group__list')
      if (steps && !holdsReader(steps)) setWindowed(true)
    })
    return () => cancelAnimationFrame(frame)
  }, [outgrown, firstId, snapshot])
  const inBlocks = opened && long && windowed
  const revealedId = useFindRevealedId(sessionId, inBlocks)
  // The find bar counts and marks its words in what is drawn, so the steps with a match all are.
  const matches = useFindMatches(sessionId, inBlocks)
  const matched = useMemo(() => new Set(matches?.map((match) => match.entryId)), [matches])

  const computed = useMemo(() => {
    if (!grouped) return null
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
    // Pictures are mostly made side by side.
    const drawn: { startedAt: number; durationMs: number }[] = []
    const draws = new Set(snapshot.drawn.map((tile) => tile.entryId))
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
        if (duration !== undefined && draws.size > 1 && draws.has(item.id)) {
          if (startedAt === undefined) known = false
          else drawn.push({ startedAt, durationMs: duration })
        } else if (duration !== undefined) total += duration
        else if (!summary.running || startedAt === undefined) known = false
      } else if (item.kind !== 'memory' && item.kind !== 'notice') {
        known = false
      }
    }

    total += coveredMs(drawn)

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
  }, [snapshot, grouped])

  // A folded turn is over, whatever a call of it still says.
  const progress = useMemo(
    () => (grouped && !fold ? runProgress(snapshot.items, latest) : null),
    [grouped, fold, snapshot, latest],
  )
  const callText = useCallText(sessionId, progress?.entryId ?? null, projectPath)

  const trail = useMemo(
    () =>
      snapshot.pictures.length > 0 ? (
        <RowThumbs sessionId={sessionId} pictures={snapshot.pictures} />
      ) : undefined,
    [sessionId, snapshot.pictures],
  )

  // Where one run draws with several tools, each row says which it used.
  const servers = useMemo(
    () => new Map(snapshot.drawn.map((tile) => [tile.entryId, tile.server])),
    [snapshot.drawn],
  )
  const mixed = new Set(servers.values()).size > 1
  const toolNote = (id: string): string | undefined =>
    mixed && servers.has(id)
      ? (servers.get(id) ?? t('drawing.own', { agent: agentName }))
      : undefined
  const failedSteps = snapshot.items.filter((item) => item.facts?.status === 'error')
  const onlyDrawingsFailed =
    failedSteps.length > 0 &&
    failedSteps.every(({ step }) => step?.kind === 'tool' && step.drawn !== undefined)

  const card = (index: number, folded: boolean, late = false) => {
    const item = snapshot.items[index]!
    if (item.kind === 'notice') {
      if (folded) return null
      return (
        <div key={item.id} data-entry-id={item.id} className="ks-fold-note" data-kind="other">
          <NoticeEntry sessionId={sessionId} entryId={item.id} projectPath={projectPath} />
        </div>
      )
    }
    const { facts } = item
    if (!facts) return null
    const { glyph, ...rest } = facts
    const own = fold?.own.get(item.id)
    if (own !== undefined) {
      if (folded) return <StepStub key={item.id} {...rest} icon={<Icon icon={glyph} size={14} />} />
      return (
        <OwnStep key={item.id} status={rest.status}>
          {own}
        </OwnStep>
      )
    }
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
        note={toolNote(item.id)}
        rail={grouped}
        late={late}
        asked={asked.id === item.id ? asked.times : 0}
        leads={
          index + 1 < snapshot.items.length && isFresh(sessionId, snapshot.items[index + 1]!.id)
        }
      />
    )
  }

  if (!grouped && snapshot.items.length === 1) {
    return <div className={cn('min-w-0', animation)}>{card(0, false)}</div>
  }

  if (!computed) return null

  const texts = computed.parts.map((part) => {
    const stats = part.diffs ? cachedStats(part.diffs) : null
    return stats && (stats.insertions > 0 || stats.deletions > 0)
      ? `${part.text} +${stats.insertions} −${stats.deletions}`
      : part.text
  })
  if (snapshot.lastThoughtTitle) texts.push(snapshot.lastThoughtTitle)
  if (fold) texts.push(...fold.extra)
  const label = texts.join(t('summary.separator'))
  const ongoing = progress !== null && callText !== ''
  const thinking =
    ongoing && !progress.running && snapshot.items.at(-1)?.kind === 'thought'
      ? snapshot.lastThoughtTitle
      : null
  const pending = snapshot.drawn.filter((tile) => tile.state === 'drawing').length
  const drawing =
    pending > 0 && snapshot.drawn.some((tile) => tile.entryId === progress?.entryId)
      ? { count: snapshot.drawn.length, ready: snapshot.drawn.length - pending }
      : null
  const runningNote = drawing
    ? drawing.ready > 0 && t('drawing.ready', { count: drawing.ready })
    : ongoing && progress.done > 0 && t('summary.done', { done: progress.done })
  const runningLabel = !ongoing
    ? label
    : drawing && drawing.count > 1
      ? t('drawing.makingMany', { count: drawing.count })
      : thinking
        ? `${callText}${t('summary.separator')}${thinking}`
        : callText

  // The fold's rows go before the step they came before; one whose step is gone goes last.
  const rowsBefore = new Map<string | null, ReactNode[]>()
  if (fold && opened) {
    const ids = new Set(snapshot.items.map((item) => item.id))
    for (const row of fold.rows) {
      const at = row.before !== null && ids.has(row.before) ? row.before : null
      const list = rowsBefore.get(at) ?? []
      list.push(
        <div key={`row:${row.key}`} className="ks-fold-note" data-kind={row.kind}>
          {row.node}
        </div>,
      )
      rowsBefore.set(at, list)
    }
  }
  const children: ReactNode[] = []
  // The steps from here on that go into the next block, by their place among the run's items.
  let block: number[] = []
  const endBlock = (): void => {
    const steps = block
    if (steps.length === 0) return
    block = []
    children.push(
      <StepBlock
        key={`block:${snapshot.items[steps[0]!]!.id}`}
        steps={steps.length}
        open={groupOpen}
        pinned={
          steps[0] === 0 ||
          steps.at(-1) === snapshot.items.length - 1 ||
          steps.some((index) => {
            const { id } = snapshot.items[index]!
            return id === revealedId || id === asked.id || matched.has(id)
          })
        }
      >
        {() => steps.map((index) => card(index, false, true))}
      </StepBlock>,
    )
  }
  snapshot.items.forEach((item, index) => {
    const rows = rowsBefore.get(item.id)
    if (rows) {
      endBlock()
      children.push(...rows)
    }
    if (inBlocks && item.kind !== 'notice' && item.facts && !fold?.own.has(item.id)) {
      // The run's line reads each step's facts off its children, drawn or not.
      children.push(card(index, true))
      block.push(index)
      if (block.length === BLOCK_STEPS) endBlock()
      return
    }
    endBlock()
    children.push(card(index, !opened || index >= shownSteps, index >= lateFrom))
  })
  endBlock()
  children.push(...(rowsBefore.get(null) ?? []))

  return (
    <>
      <ToolCallGroup
        className={cn(
          'min-w-0',
          animation,
          opening && 'ks-run-opening',
          drawing !== null && 'ks-drawn-run',
        )}
        label={label}
        runningLabel={runningLabel}
        runningNote={runningNote || undefined}
        runningAnnouncement={labels.usingTools}
        ongoing={ongoing}
        chevron="before"
        labels={
          onlyDrawingsFailed
            ? { ...labels, failedCount: (count) => t('drawing.failedCount', { count }) }
            : labels
        }
        time={computed.known}
        duration={computed.summary.running ? undefined : computed.total}
        icons={computed.icons}
        trail={trail}
        open={groupOpen}
        onOpenChange={open}
      >
        {children}
      </ToolCallGroup>
      {snapshot.drawn.length > 0 && (
        <DrawnGallery
          sessionId={sessionId}
          tiles={snapshot.drawn}
          className={animation}
          onShowError={showError}
        />
      )}
    </>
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
    a.fold === b.fold &&
    a.entryIds.length === b.entryIds.length &&
    a.entryIds.every((id, i) => id === b.entryIds[i])
  )
}
