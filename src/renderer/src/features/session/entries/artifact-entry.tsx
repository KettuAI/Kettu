import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react'
import { flushSync } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { fitChangedChips, type ChipFit, type ChipRowMetrics } from '@shared/artifact-change-chips'
import {
  artifactModifiedAt,
  THUMBNAIL_HEIGHT,
  THUMBNAIL_WIDTH,
  type ArtifactSummary,
  type VersionSummary,
} from '@shared/artifacts'
import type { ArtifactEntry as Entry } from '@shared/thread'
import { ArtifactCard, type CardForm } from '@renderer/features/artifacts/artifact-card'
import { cardPart } from '@renderer/features/artifacts/change-walk'
import { changesLabel } from '@renderer/features/artifacts/change-words'
import { artifactKind } from '@renderer/features/artifacts/model'
import { usePartThumbnails } from '@renderer/features/artifacts/artifact-host'
import {
  usePartThumbnail,
  useThumbnail,
  type PageBox,
} from '@renderer/features/artifacts/thumbnails'
import { useInView } from '@renderer/features/artifacts/use-in-view'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import {
  resolveSessionSidePanel,
  useSessionSidePanel,
} from '@renderer/features/shell/session-side-panel'
import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'
import { useDark } from '@renderer/hooks/use-dark'
import { artifactRefOf, hintArtifactHost, host, sessionHost } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import {
  artifactListShown,
  artifactStanding,
  useArtifactsStore,
  type ArtifactStanding,
} from '@renderer/stores/artifacts'
import { landArtifact, useArtifactWalk, type OpenSource } from '@renderer/stores/artifact-walk'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  artifactShown,
  MAIN_ARTIFACT_PANEL,
  openArtifact,
  openArtifactTab,
  useViewStore,
} from '@renderer/stores/view'
import { useEntry, useEntryAnimation } from '../use-thread'
import {
  rememberVersionRead,
  useChanges,
  versionReads,
  type Changes,
  type ChangedFrame,
} from './artifact-changes'
import { isLastArtifactEntry, restoredVersionOf } from './artifact-writes'

// A click on a card opens the preview tab, which the next card's click replaces.
const PREVIEW = { preview: true }

/**
 * A write to the artifacts service, as the artifact's card across the column: a creation with its
 * page large, an update or a restore half as tall with what changed, a deletion slimmest. A click
 * opens it beside the thread.
 */
export const ArtifactEntry = memo(function ArtifactEntry({
  sessionId,
  entryId,
}: {
  sessionId: string
  entryId: string
}) {
  const entry = useEntry(sessionId, entryId, 'artifact')
  const animation = useEntryAnimation(sessionId, entryId)
  const last = useThreadsStore((s) => {
    const state = s.replicas[sessionId]?.state
    return state ? isLastArtifactEntry(state, entryId) : false
  })
  // The version a restore brought back, from the call it follows.
  const restoredFrom = useThreadsStore((s) => {
    const call = entry?.after ? s.replicas[sessionId]?.state?.byId[entry.after] : undefined
    return entry?.action === 'restore' && call?.kind === 'tool' ? restoredVersionOf(call) : null
  })
  if (!entry) return null
  return (
    <EntryCard
      entry={entry}
      sessionId={sessionId}
      last={last}
      restoredFrom={restoredFrom}
      className={animation}
    />
  )
})

/** Where the artifact stands now: the card dims once it is deleted. */
function useStanding(id: string): ArtifactStanding {
  useEffect(() => {
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [])
  return useArtifactsStore((s) => artifactStanding(s, id))
}

/**
 * The artifact's versions, read once a card is in view that lacks its own. A version never changes
 * once written, so a card that has its own asks nothing more, and the artifact's cards share each
 * read.
 */
function useVersions(
  id: string,
  version: number | null,
  head: number | null,
  inView: boolean,
): VersionSummary[] | null {
  const [, setDone] = useState(0)
  const ref = artifactRefOf(id)
  const versions = versionReads.get(ref)?.versions ?? null
  const missing = version !== null && !versions?.some((v) => v.version === version)
  useEffect(() => {
    if (!inView || !missing) return
    let read = versionReads.get(ref)
    if (!read || read.head !== head) {
      const next = { head, versions: null as VersionSummary[] | null, done: Promise.resolve() }
      // A failed read leaves the card without its time, note and earlier version until the head
      // moves.
      next.done = host('artifacts.versions', { id }).then(
        (versions) => void (next.versions = versions),
        () => undefined,
      )
      rememberVersionRead(ref, next)
      read = next
    }
    let live = true
    void read.done.then(() => live && setDone((n) => n + 1))
    return () => {
      live = false
    }
  }, [id, ref, head, inView, missing])
  return versions
}

/**
 * The version before the turn's first write: past the session's own writes of the turn, skipping
 * any other's between them. Until the versions are read, as if each write made the next version.
 */
function versionBefore(
  entry: Entry,
  sessionId: string,
  versions: VersionSummary[] | null,
): number | null {
  if (entry.version === null) return null
  if (!versions) return entry.version - entry.writes >= 1 ? entry.version - entry.writes : null
  let left = entry.writes
  for (const v of versions
    .filter((v) => v.version <= entry.version!)
    .sort((a, b) => b.version - a.version)) {
    if (left === 0) return v.version
    if (v.author === sessionId) left--
  }
  return null
}

const DONE = {
  create: 'artifactEntry.created',
  update: 'artifactEntry.updated',
  restore: 'artifactEntry.restored',
} as const

// Where a card's open lands: a creation on its start, an update on what it changed.
const SOURCES: Record<Entry['action'], OpenSource> = {
  create: 'created',
  update: 'updated',
  restore: 'updated',
  delete: 'list',
}

const FORMS: Record<Entry['action'], Exclude<CardForm, 'tile'>> = {
  create: 'created',
  update: 'updated',
  restore: 'updated',
  delete: 'deleted',
}

function EntryCard({
  entry,
  sessionId,
  last,
  restoredFrom,
  className,
}: {
  entry: Entry
  sessionId: string
  last: boolean
  restoredFrom: number | null
  className: string | undefined
}) {
  const { t } = useTranslation(['session', 'artifacts'])
  const card = useRef<HTMLDivElement>(null)
  const agent = useSessionsStore((s) => s.byId[sessionId]?.agentId ?? null)
  const agentHost = useSessionsStore((s) => {
    const session = s.byId[sessionId]
    return session ? hostOfSession(session) : null
  })
  // Hint the session's remote host only when the artifact has no known owner yet.
  hintArtifactHost(entry.artifactId, sessionHost(sessionId) ?? agentHost)
  const standing = useStanding(entry.artifactId)
  const summary = useArtifactsStore(
    (s) =>
      s.list?.find((a) => a.id === entry.artifactId) ??
      s.deleted?.find((a) => a.id === entry.artifactId) ??
      null,
  )
  const targetPanel = useSessionSidePanel(sessionId)
  const pressed = useViewStore((s) =>
    targetPanel ? artifactShown(s, targetPanel, entry.artifactId) : false,
  )
  const inView = useInView(card)
  const accessible = standing === 'live' || standing === 'deleted'
  const versions = useVersions(
    entry.artifactId,
    entry.version,
    summary?.version ?? null,
    inView && accessible && entry.action !== 'delete',
  )
  const version = versions?.find((v) => v.version === entry.version) ?? null

  const form = FORMS[entry.action]
  const deletion = entry.action === 'delete'
  const update = form === 'updated'
  const kind = summary ? artifactKind(summary) : null
  const from = update ? versionBefore(entry, sessionId, versions) : null
  // Worked out once the versions say which one the turn started from.
  const changes = useChanges(
    entry.artifactId,
    from,
    entry.version,
    update && inView && versions !== null && standing === 'live',
  )
  const range = from !== null && entry.version !== null ? { from, to: entry.version } : null
  // The frame the open viewer's pill is at, which this card rings while it shows the artifact.
  const walkAt = useArtifactWalk((s) => (pressed ? (s.at[entry.artifactId] ?? null) : null))
  const dark = useDark()
  if (standing === 'hidden') return null
  const source = SOURCES[entry.action]
  // Every click lands again, on an artifact already open too; views without a mounted side panel
  // (such as Bot chats or folderless tasks) open full-page.
  const open = () => {
    if (!accessible) return
    const panel = resolveSessionSidePanel(sessionId)
    if (panel) {
      landArtifact(panel, entry.artifactId, source, { range })
      openArtifactTab(panel, entry.artifactId, PREVIEW)
    } else {
      landArtifact(MAIN_ARTIFACT_PANEL, entry.artifactId, source, { range })
      openArtifact(entry.artifactId)
    }
  }
  let what: string[] = []
  if (entry.action !== 'delete' && entry.version !== null) {
    what =
      entry.action === 'restore' && restoredFrom !== null && entry.writes === 1
        ? [
            kind && t(`artifacts:page.kinds.${kind}`),
            t('artifactEntry.restoredVersion', { version: restoredFrom }),
          ].filter((w): w is string => !!w)
        : [
            kind && t(`artifacts:page.kinds.${kind}`),
            t(DONE[entry.action]),
            from === null
              ? t('artifactEntry.version', { version: entry.version })
              : t('artifactEntry.versions', { from, to: entry.version }),
          ].filter((w): w is string => !!w)
  }

  return (
    <div
      ref={card}
      className={cn('k-art-room w-full', className)}
      data-opens="pane:artifact"
      // A double click keeps the tab the first click opened.
      onDoubleClick={() => {
        if (!accessible) return
        const panel = resolveSessionSidePanel(sessionId)
        if (panel) openArtifactTab(panel, entry.artifactId)
        else openArtifact(entry.artifactId)
      }}
    >
      <ArtifactCard
        id={entry.artifactId}
        title={entry.title}
        summary={summary}
        standing={standing}
        form={form}
        still={deletion ? null : entry.version}
        part={update && changes ? cardPart(changes, dark ? 'dark' : 'light') : null}
        stacked={update}
        agent={agent}
        agentHost={agentHost}
        what={what}
        at={
          version?.createdAt ??
          (summary && summary.version === entry.version ? artifactModifiedAt(summary) : null)
        }
        note={update ? version?.note : null}
        changes={
          changes && entry.version !== null ? (
            <ChangedLine
              changes={changes}
              artifactId={entry.artifactId}
              version={entry.version}
              summary={summary}
              inView={inView}
              ringed={walkAt}
              onFrame={(frame) => {
                const panel = resolveSessionSidePanel(sessionId)
                if (panel) {
                  landArtifact(panel, entry.artifactId, source, {
                    range,
                    place: { kind: 'frame', id: frame.id },
                    open: true,
                  })
                  openArtifactTab(panel, entry.artifactId, PREVIEW)
                } else {
                  landArtifact(MAIN_ARTIFACT_PANEL, entry.artifactId, source, {
                    range,
                    place: { kind: 'frame', id: frame.id },
                    open: true,
                  })
                  openArtifact(entry.artifactId)
                }
              }}
            />
          ) : null
        }
        current={last}
        pressed={pressed}
        onOpen={open}
        menu={{
          onOpen: () => {
            const panel = resolveSessionSidePanel(sessionId)
            if (panel) {
              landArtifact(panel, entry.artifactId, source, { range })
              openArtifactTab(panel, entry.artifactId)
            } else {
              landArtifact(MAIN_ARTIFACT_PANEL, entry.artifactId, source, { range })
              openArtifact(entry.artifactId)
            }
          },
          onVersionHistory: () => openArtifact(entry.artifactId, { history: true }),
          inSession: true,
        }}
      />
    </div>
  )
}

/** The most frames or chips the line shows before the rest go into a count. */
const SHOWN = 4

/** An update's line of what changed: its frames as pictures, else a label and chips. */
function ChangedLine({
  changes,
  artifactId,
  version,
  summary,
  inView,
  ringed,
  onFrame,
}: {
  changes: Changes
  artifactId: string
  version: number
  summary: ArtifactSummary | null
  inView: boolean
  ringed: string | null
  onFrame: (frame: ChangedFrame) => void
}) {
  const { t } = useTranslation('session')
  if (changes.kind === 'frames') {
    const { frames } = changes
    return (
      <span
        role="group"
        aria-label={t('artifactEntry.changes.frames', { count: frames.length })}
        className="contents"
      >
        {frames.slice(0, SHOWN).map((frame) => (
          <FrameTile
            key={frame.id}
            frame={frame}
            artifactId={artifactId}
            version={version}
            summary={summary}
            inView={inView}
            on={ringed === frame.id}
            onOpen={() => onFrame(frame)}
          />
        ))}
        {frames.length > SHOWN && (
          <span className="k-art__frame-more">
            {t('artifactEntry.changes.more', { count: frames.length - SHOWN })}
          </span>
        )}
      </span>
    )
  }
  let label: string
  let chips: { key: string; text: string; path?: string; mono?: boolean }[]
  if (changes.kind === 'files') {
    label = t('artifactEntry.changes.files', { count: changes.paths.length })
    chips = changes.paths.map((path) => ({ key: path, text: path, path }))
  } else if (changes.kind === 'sections') {
    // Counted as the viewer's pill and History count it, by passage.
    label = changesLabel(changes)
    chips = changes.headings.map((heading, i) => ({
      key: `${i}`,
      text: heading ?? t('artifactEntry.changes.start'),
    }))
  } else if (changes.kind === 'ranges') {
    label = changesLabel(changes)
    chips = changes.ranges.map((r) => ({
      key: `${r.sheet}!${r.range}`,
      text: `${r.sheet} · ${r.range}`,
      mono: true,
    }))
  } else if (changes.kind === 'nodes') {
    label = changesLabel(changes)
    chips = changes.nodes.map((node) => ({ key: `${node.page}/${node.id}`, text: node.name }))
  } else {
    label = t('artifactEntry.changes.slides', { count: changes.slides.length })
    chips = changes.slides.map((slide) => ({
      key: `${slide.number}`,
      text: t('artifactEntry.changes.slide', { number: slide.number }),
    }))
  }
  return <ChangedChips label={label} chips={chips} />
}

interface ChangeChip {
  key: string
  text: string
  path?: string
  mono?: boolean
}

interface ChipMeasureEntry {
  row: HTMLSpanElement
  labelRef: RefObject<HTMLSpanElement | null>
  chipRefs: RefObject<(HTMLSpanElement | null)[]>
  moreProbeRef: RefObject<HTMLSpanElement | null>
  metricsRef: RefObject<ChipRowMetrics | null>
  fitRef: RefObject<ChipFit>
  candidateCount: number
  totalCount: number
  setFit: (next: ChipFit) => void
}

const pendingChipMeasures = new Set<ChipMeasureEntry>()
let chipMeasureQueued = false

const chipResizeEntries = new Map<Element, ChipMeasureEntry>()
let sharedChipResizeObserver: ResizeObserver | null = null
const deferredChipResizes = new Map<ChipMeasureEntry, number>()
let stopChipShellResizeWatch: (() => void) | null = null

function flushChipMeasures(): void {
  chipMeasureQueued = false
  if (pendingChipMeasures.size === 0) return
  const live: ChipMeasureEntry[] = []
  for (const entry of pendingChipMeasures) {
    if (entry.row.isConnected) live.push(entry)
  }
  pendingChipMeasures.clear()
  if (live.length === 0) return

  // Phase 1: reveal all candidates and +N probes across every pending card before reading layout.
  for (const entry of live) {
    entry.row.dataset.measuring = ''
  }

  // Phase 2: read natural chip widths across all cards in one layout pass.
  const measured: { entry: ChipMeasureEntry; available: number; metrics: ChipRowMetrics }[] = []
  for (const entry of live) {
    const available = Math.floor(entry.row.getBoundingClientRect().width)
    if (available <= 0) continue
    const labelWidth = entry.labelRef.current
      ? Math.ceil(entry.labelRef.current.getBoundingClientRect().width)
      : 0
    const chipWidths: number[] = []
    for (let i = 0; i < entry.candidateCount; i++) {
      const chipEl = entry.chipRefs.current[i]
      chipWidths.push(chipEl ? Math.ceil(chipEl.getBoundingClientRect().width) : 0)
    }
    const moreWidth = entry.moreProbeRef.current
      ? Math.ceil(entry.moreProbeRef.current.getBoundingClientRect().width)
      : 0
    const gap = parseFloat(getComputedStyle(entry.row).columnGap) || 8
    measured.push({ entry, available, metrics: { labelWidth, chipWidths, moreWidth, gap } })
  }

  // Phase 3: clear data-measuring across all cards together.
  for (const entry of live) {
    delete entry.row.dataset.measuring
  }

  // Phase 4: commit only cards whose fit changed in one synchronous pre-paint batch.
  const updates: [ChipMeasureEntry, ChipFit][] = []
  for (const { entry, available, metrics } of measured) {
    entry.metricsRef.current = metrics
    const next = fitChangedChips(available, metrics, entry.totalCount)
    if (next.count !== entry.fitRef.current.count || next.shrink !== entry.fitRef.current.shrink) {
      entry.fitRef.current = next
      updates.push([entry, next])
    }
  }
  if (updates.length === 0) return
  flushSync(() => {
    for (const [entry, next] of updates) {
      entry.setFit(next)
    }
  })
}

function scheduleChipMeasure(entry: ChipMeasureEntry): void {
  pendingChipMeasures.add(entry)
  if (chipMeasureQueued) return
  chipMeasureQueued = true
  queueMicrotask(flushChipMeasures)
}

function applyChipWidth(entry: ChipMeasureEntry, width: number): void {
  if (width <= 0) return
  const metrics = entry.metricsRef.current
  if (!metrics) {
    scheduleChipMeasure(entry)
    return
  }
  const next = fitChangedChips(width, metrics, entry.totalCount)
  if (next.count === entry.fitRef.current.count && next.shrink === entry.fitRef.current.shrink) {
    return
  }
  entry.fitRef.current = next
  entry.setFit(next)
}

function observeChipRow(entry: ChipMeasureEntry): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {}
  sharedChipResizeObserver ??= new ResizeObserver((entries) => {
    const ready: [ChipMeasureEntry, number][] = []
    for (const item of entries) {
      const target = chipResizeEntries.get(item.target)
      if (!target) continue
      const inlineSize = item.contentBoxSize?.[0]?.inlineSize
      const width = Math.floor(
        typeof inlineSize === 'number' && inlineSize > 0 ? inlineSize : item.contentRect.width,
      )
      if (width <= 0) continue
      ready.push([target, width])
    }
    if (ready.length === 0) return
    if (isShellResizing()) {
      for (const [target, width] of ready) deferredChipResizes.set(target, width)
      stopChipShellResizeWatch ??= observeShellResize(null, (resizing) => {
        if (resizing) return
        stopChipShellResizeWatch?.()
        stopChipShellResizeWatch = null
        if (deferredChipResizes.size === 0) return
        const batch = [...deferredChipResizes]
        deferredChipResizes.clear()
        for (const [target, width] of batch) applyChipWidth(target, width)
      })
      return
    }
    for (const [target, width] of ready) applyChipWidth(target, width)
  })
  chipResizeEntries.set(entry.row, entry)
  sharedChipResizeObserver.observe(entry.row)
  return () => {
    deferredChipResizes.delete(entry)
    sharedChipResizeObserver?.unobserve(entry.row)
    chipResizeEntries.delete(entry.row)
    if (chipResizeEntries.size === 0 && sharedChipResizeObserver) {
      sharedChipResizeObserver.disconnect()
      sharedChipResizeObserver = null
      stopChipShellResizeWatch?.()
      stopChipShellResizeWatch = null
    }
  }
}

/**
 * Single-row list of change chips that adapts to available card width: measures candidate chip
 * widths once per content change (batched across cards) and rolls overflowing chips into `+N`.
 */
function ChangedChips({ label, chips }: { label: string; chips: readonly ChangeChip[] }) {
  const { t } = useTranslation('session')
  const candidates = chips.slice(0, SHOWN)
  const candidateCount = candidates.length
  const totalCount = chips.length
  const contentKey = `${label}\0${totalCount}\0${candidates.map((chip) => `${chip.key}\0${chip.text}\0${chip.path ?? ''}\0${chip.mono ? '1' : '0'}`).join('\0')}`

  const rowRef = useRef<HTMLSpanElement>(null)
  const labelRef = useRef<HTMLSpanElement>(null)
  const chipRefs = useRef<(HTMLSpanElement | null)[]>([])
  const moreProbeRef = useRef<HTMLSpanElement>(null)
  const metricsRef = useRef<ChipRowMetrics | null>(null)

  const [fit, setFit] = useState<ChipFit>(() => ({ count: candidateCount, shrink: false }))
  const fitRef = useRef<ChipFit>(fit)

  useLayoutEffect(() => {
    fitRef.current = fit
  }, [fit])

  useLayoutEffect(() => {
    const row = rowRef.current
    if (!row) return

    metricsRef.current = null
    const entry: ChipMeasureEntry = {
      row,
      labelRef,
      chipRefs,
      moreProbeRef,
      metricsRef,
      fitRef,
      candidateCount,
      totalCount,
      setFit,
    }

    scheduleChipMeasure(entry)

    let active = true
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined
    if (fonts && fonts.status !== 'loaded') {
      void fonts.ready.then(() => {
        if (active) scheduleChipMeasure(entry)
      })
    }

    const stopObserving = observeChipRow(entry)
    return () => {
      active = false
      pendingChipMeasures.delete(entry)
      stopObserving()
    }
  }, [contentKey, candidateCount, totalCount])

  const shownCount = Math.min(fit.count, candidateCount)
  const hiddenCount = totalCount - shownCount

  return (
    <span ref={rowRef} className="k-art__chips">
      <span ref={labelRef} className="k-art__changed-label">
        {label}
      </span>
      {candidates.map((chip, index) => {
        const hidden = index >= shownCount
        return (
          <span
            key={chip.key}
            ref={(el) => {
              chipRefs.current[index] = el
            }}
            className="k-art__chip"
            data-words={chip.path || chip.mono ? undefined : ''}
            data-shrink={fit.shrink && index === 0 ? '' : undefined}
            data-chip-hidden={hidden ? '' : undefined}
            aria-hidden={hidden || undefined}
          >
            {chip.path && <FileTypeIcon path={chip.path} className="size-3.5" />}
            <span>{chip.text}</span>
          </span>
        )
      })}
      {shownCount > 0 && hiddenCount > 0 && (
        <span className="k-art__chip" data-words="">
          {t('artifactEntry.changes.more', { count: hiddenCount })}
        </span>
      )}
      {totalCount > 1 && (
        <span
          ref={moreProbeRef}
          className="k-art__chip"
          data-words=""
          data-measure-only=""
          aria-hidden
        >
          {t('artifactEntry.changes.more', { count: totalCount - 1 })}
        </span>
      )}
    </span>
  )
}

const TILE_WIDTH = 84
const TILE_HEIGHT = 52

/**
 * A changed frame as the part of the new version's picture it fills, cut to the tile from its top;
 * a plain tile when the picture does not hold it, as a frame on another canvas.
 */
function FrameTile({
  frame,
  artifactId,
  version,
  summary,
  inView,
  on,
  onOpen,
}: {
  frame: ChangedFrame
  artifactId: string
  version: number
  summary: ArtifactSummary | null
  inView: boolean
  on: boolean
  onOpen: () => void
}) {
  const { t } = useTranslation('session')
  const thumbnail = useThumbnail(
    {
      id: artifactId,
      version,
      pages: summary?.pages ?? 0,
      canvas: summary?.canvas ?? false,
    },
    inView && summary !== null,
  )
  const box =
    thumbnail.state === 'ready' ? thumbnail.pages?.find((page) => page.file === frame.file) : null
  // The version's picture holds only its first canvas page; a frame elsewhere is drawn on its own.
  const parts = usePartThumbnails(artifactId)
  const own = usePartThumbnail(
    artifactId,
    version,
    { frame: frame.id },
    inView && parts && thumbnail.state !== 'loading' && !box,
  )
  return (
    <button
      type="button"
      className="k-art__frame"
      data-on={on ? '' : undefined}
      aria-pressed={on}
      aria-label={t('artifactEntry.changes.showFrame', { name: frame.name })}
      onClick={onOpen}
    >
      <span className="k-art__frame-pic" data-blank={box || own.state === 'ready' ? undefined : ''}>
        {box && thumbnail.state === 'ready' ? (
          <img src={thumbnail.src} alt="" draggable={false} style={cropOf(box)} />
        ) : (
          own.state === 'ready' && (
            <img src={own.src} alt="" draggable={false} className="k-art__frame-own" />
          )
        )}
      </span>
      <span className="k-art__frame-name">{frame.name}</span>
    </button>
  )
}

/** Where the picture lies so the box covers the tile, centred across and from its top. */
function cropOf(box: PageBox): CSSProperties {
  const width = box.width * THUMBNAIL_WIDTH
  const height = box.height * THUMBNAIL_HEIGHT
  const scale = Math.max(TILE_WIDTH / width, TILE_HEIGHT / height)
  return {
    width: THUMBNAIL_WIDTH * scale,
    height: THUMBNAIL_HEIGHT * scale,
    left: (TILE_WIDTH - width * scale) / 2 - box.left * THUMBNAIL_WIDTH * scale,
    top: -box.top * THUMBNAIL_HEIGHT * scale,
  }
}
