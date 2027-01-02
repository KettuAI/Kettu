import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import {
  FILE_ACCESS_TOOL,
  type FileAccessCopiedFile,
  type FileAccessOutcome,
} from '@shared/file-access'
import { singleLineCommandPreview } from '@shared/command-preview'
import { KETTU_SERVER, mcpCallsOf } from '@shared/mcp-call'
import {
  isMemoryStep,
  toolContentItems,
  type ThreadEntry,
  type ThreadState,
  type ToolEntry,
} from '@shared/thread'
import type { ToolCallCardProps, ToolCallLabels } from '@renderer/components/affect/tool-call-card'
import { BrandIcon } from '@renderer/components/brand'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { useFindRevealNonce } from '@renderer/stores/find'
import { useSessionsStore } from '@renderer/stores/sessions'
import { prefersReducedMotion } from '@renderer/stores/settings'
import {
  thoughtTranslationOf,
  useThoughtTranslationsStore,
} from '@renderer/stores/thought-translations'
import { isFresh, useThreadsStore } from '@renderer/stores/threads'
import { useToolCard } from '@renderer/features/slots/tool-card'
import { ToolCard } from '@renderer/features/slots/tool-slot'
import { sshExecOfCall } from '../thread-items'
import { DrawingDetails, DrawnGallery } from './generated-images'
import { thoughtTitle, toolLabel } from './helpers'
import { MemoryStep } from './memory-entry'
import { drawingOfEntry, drawnTiles, entryPictures, showsDrawn } from './row-pictures'
import { RowThumbs } from './row-thumbs'
import { sshNote, sshStepFacts } from './ssh-call'
import { ThoughtStep, ToolStep } from './themed-step'
import { ThoughtTranslationHeaderAction } from './thought-translation'
import { ThoughtBody, ToolBody, ToolSummary } from './tool-call-parts'
import { toolHasBody, type StepFacts } from './tool-call-model'
import {
  expandPrefsKey,
  shouldAutoExpandStep,
  useAutoExpand,
  useThreadExpandPrefs,
} from './use-opened'

// Kept with the SSH cards, which few threads need.
const SshExecDetails = lazyPart(() =>
  import('./ssh-exec-entry').then((m) => ({ default: m.SshExecDetails })),
)
const FileAccessDoneBadge = lazyPart(() =>
  import('./file-access-entry').then((m) => ({ default: m.FileAccessDoneBadge })),
)

/**
 * Stands in for a step's card while its group is folded. The group's line reads the icon, status
 * and times off its children's props, so it needs them even when nothing is drawn.
 */
export function StepStub(props: Omit<StepFacts, 'glyph'> & { icon: ReactNode }): null {
  void props
  return null
}

/** The Bot whose session `sessionId` is, with its name when known; null for any other session. */
function useSessionBot(sessionId: string, wanted: boolean): { name: string | null } | null {
  const botId = useSessionsStore((s) => (wanted ? (s.byId[sessionId]?.bot?.botId ?? null) : null))
  const known = useSessionsStore((s) => (wanted ? (s.byId[sessionId]?.bot?.botName ?? null) : null))
  const name = useBotsStore((s) => (botId ? (s.byId[botId]?.name ?? null) : null))
  return botId === null ? null : { name: name ?? known }
}

/** True when `entry` is a call to Kettu's `request_file_access` MCP tool. */
function isFileAccessTool(entry: ToolEntry): boolean {
  const calls = mcpCallsOf(entry.title)
  if (calls?.some((call) => call.server === KETTU_SERVER && call.tool === FILE_ACCESS_TOOL)) {
    return true
  }
  return entry.title.includes(FILE_ACCESS_TOOL)
}

function parseFileAccessResult(entry: ToolEntry): {
  outcome: FileAccessOutcome
  copied?: FileAccessCopiedFile[]
} | null {
  const tryParse = (
    raw: unknown,
  ): { outcome: FileAccessOutcome; copied?: FileAccessCopiedFile[] } | null => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const rec = raw as Record<string, unknown>
    const status = rec.status
    if (
      status !== 'granted' &&
      status !== 'copied' &&
      status !== 'declined' &&
      status !== 'not_applicable'
    ) {
      return null
    }
    const copied = Array.isArray(rec.copied)
      ? rec.copied.filter(
          (item): item is FileAccessCopiedFile =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as { path?: unknown }).path === 'string' &&
            typeof (item as { name?: unknown }).name === 'string' &&
            typeof (item as { originalPath?: unknown }).originalPath === 'string',
        )
      : undefined
    return { outcome: status, ...(copied && copied.length > 0 ? { copied } : {}) }
  }
  const fromStructured = tryParse(entry.structured)
  if (fromStructured) return fromStructured
  for (const item of toolContentItems(entry)) {
    if (item.type !== 'markdown') continue
    const trimmed = item.markdown.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = tryParse(JSON.parse(trimmed))
      if (parsed) return parsed
    } catch {
      // Ignore non-JSON output.
    }
  }
  return null
}

interface FileAccessToolIndex {
  byAfter: Map<string, string>
  fallbackByTool: Map<string, string>
}

// Links each tool call to its tool-sourced `file_access` entry once per `order` reference.
const fileAccessToolIndexes = new WeakMap<readonly string[], FileAccessToolIndex>()

function fileAccessToolIndex(state: ThreadState): FileAccessToolIndex {
  let index = fileAccessToolIndexes.get(state.order)
  if (!index) {
    const byAfter = new Map<string, string>()
    const fallbackByTool = new Map<string, string>()
    for (let i = 0; i < state.order.length; i++) {
      const id = state.order[i]!
      const item = state.byId[id]
      if (item?.kind !== 'file_access' || item.source !== 'tool') continue
      if (item.after && !byAfter.has(item.after)) {
        byAfter.set(item.after, id)
      }
      for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
        const prevId = state.order[j]!
        const prev = state.byId[prevId]
        if (!prev) continue
        if (prev.kind === 'user') break
        if (!fallbackByTool.has(prevId)) fallbackByTool.set(prevId, id)
      }
    }
    index = { byAfter, fallbackByTool }
    fileAccessToolIndexes.set(state.order, index)
  }
  return index
}

/** Resolves the settled outcome pill for a `request_file_access` tool row, if settled. */
function useFileAccessRowResult(
  sessionId: string,
  entry: ThreadEntry,
  enabled: boolean,
): {
  outcome: FileAccessOutcome
  reopened?: boolean
  copied?: readonly FileAccessCopiedFile[]
} | null {
  const linked = useThreadsStore((s) => {
    if (!enabled) return null
    const state = s.replicas[sessionId]?.state
    if (!state) return null
    const index = fileAccessToolIndex(state)
    const matchedId = index.byAfter.get(entry.id) ?? index.fallbackByTool.get(entry.id)
    if (!matchedId) return null
    const item = state.byId[matchedId]
    return item?.kind === 'file_access' && item.outcome !== null ? item : null
  })
  if (!enabled || entry.kind !== 'tool') return null
  if (linked && linked.outcome !== null) {
    return {
      outcome: linked.outcome,
      reopened: linked.reopened,
      copied: linked.copied,
    }
  }
  if (entry.status === 'completed') {
    return parseFileAccessResult(entry)
  }
  return null
}

// A step is as high as it gets by then, so what scrolls to it lands where it stays.
const OPENED_MS = 400

/** Brings what it is put on into view each time `asked` counts up, once its step has opened. */
function useShownWhenAsked(asked: number): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (asked === 0) return
    const timer = window.setTimeout(() => {
      const behavior = prefersReducedMotion() ? 'auto' : 'smooth'
      ref.current?.scrollIntoView({ block: 'nearest', behavior })
    }, OPENED_MS)
    return () => window.clearTimeout(timer)
  }, [asked])
  return ref
}

/**
 * A step of the thread's work on affectUI's Tool Call Card: a tool call, a thought or a project
 * memory write. Its facts come as props of their own (tool-call-model.ts), which a group reads.
 * `note` follows a tool call's target; a call allowed within a Routine's or a Bot's scope says so
 * by default. Its content renders once the card first opens; until then the body is null, since
 * false would leave the card without one. A step on its own leads with its chevron, as the runs
 * around it do, so a call always opens, if only to say it printed nothing yet; on a run's `rail`
 * the chevron closes the row and shows only when there are details.
 */
export function StepCard({
  sessionId,
  entry,
  projectPath,
  labels,
  note,
  rail = false,
  status: ownStatus,
  startedAt,
  duration: ownDuration,
  time: ownTime,
  icon,
  late = false,
  leads = false,
  asked = 0,
}: Omit<StepFacts, 'glyph'> & {
  sessionId: string
  entry: ThreadEntry
  projectPath: string
  labels: Partial<ToolCallLabels>
  note?: string
  rail?: boolean
  icon: ReactNode
  /** Mounted after its run first opened, out of view, so it takes no part in the entrance. */
  late?: boolean
  /** A step just arrived after it, which its rail draws down to. */
  leads?: boolean
  /** Counts the times it was asked to open from elsewhere, as from its picture's place. */
  asked?: number
}) {
  const { t } = useTranslation('session')
  const ssh = useThreadsStore((s) => sshExecOfCall(s.replicas[sessionId]?.state, entry.id))
  const own = { status: ownStatus, startedAt, duration: ownDuration, time: ownTime }
  const { status, duration, time } = ssh ? sshStepFacts(own, ssh) : own
  // A step that arrived while shown draws its part of a run's timeline in (session.css).
  const [fresh] = useState(() => isFresh(sessionId, entry.id))
  const prefs = useThreadExpandPrefs()
  const revealNonce = useFindRevealNonce(sessionId, entry.id)
  const card = useToolCard(sessionId, entry)
  const autoOpen =
    shouldAutoExpandStep(entry, status, prefs) || (!!card && prefs.autoExpandTools !== 'none')
  const { open, opened, onOpenChange, opening } = useAutoExpand(
    autoOpen,
    expandPrefsKey(prefs),
    revealNonce + asked,
  )
  const [askedHere, setAskedHere] = useState(0)
  const error = useShownWhenAsked(asked + askedHere)
  const openOnError = prefs.autoExpandTools !== 'none' && prefs.autoExpandDepth !== 'groups'
  const result = entry.kind === 'tool' ? entry.permissionResult : null
  const answeredBy = typeof result === 'object' && result !== null ? result.by : undefined
  const deniedOnItsOwn =
    answeredBy !== undefined &&
    typeof result === 'object' &&
    result !== null &&
    (result.kind === 'reject_once' || result.kind === 'reject_always')
  const scopeBot = useSessionBot(sessionId, answeredBy === 'bot' || answeredBy === 'routine')
  // A Bot's session answered within its level before results said 'bot'.
  const scopedBy = answeredBy === 'routine' && scopeBot ? 'bot' : answeredBy
  const fileAccessTool = entry.kind === 'tool' && isFileAccessTool(entry)
  const fileAccessResult = useFileAccessRowResult(sessionId, entry, fileAccessTool)
  const facts = {
    'data-entry-id': entry.id,
    status,
    startedAt,
    duration,
    time,
    icon: fileAccessTool ? <BrandIcon size={14} /> : icon,
    labels,
    chevron: rail ? ('after' as const) : ('before' as const),
    className:
      cn(
        fresh && 'ks-step-new',
        leads && 'ks-step-leads',
        opening && 'ks-step-opening',
        // Tells older-steps.ts that the step's text is in use.
        opened && 'ks-step-opened',
        late && 'ks-step-late',
      ) || undefined,
    shine: true,
    onOpenChange,
  }
  if (entry.kind === 'tool' && ssh) {
    const ended = sshNote(t, ssh, entry)
    const ran = ssh.outcome !== null && 'nodes' in ssh.outcome
    return (
      <ToolStep
        {...facts}
        kind="execute"
        target={singleLineCommandPreview(ssh.command)}
        note={ended ?? undefined}
        open={open}
        openOnError={openOnError}
        name={t('kettuTool.ssh_exec')}
        summary={
          <span className="flex min-w-0 items-baseline" title={ssh.command}>
            <span className="ks-tool-target min-w-0 truncate" data-search-body="">
              {singleLineCommandPreview(ssh.command)}
            </span>
            {ended && <span className="ks-tool-note shrink-0 whitespace-pre"> · {ended}</span>}
          </span>
        }
      >
        {opened ? (
          <>
            <PartBoundary>
              <SshExecDetails entry={ssh} />
            </PartBoundary>
            {!ran && toolHasBody(entry, projectPath) && (
              <ToolBody sessionId={sessionId} entryId={entry.id} projectPath={projectPath} />
            )}
          </>
        ) : null}
      </ToolStep>
    )
  }
  if (entry.kind === 'tool') {
    const label = toolLabel(entry, projectPath, entry.status === 'completed')
    const pictures = entryPictures(entry, projectPath)
    const hasBody = toolHasBody(entry, projectPath)
    const draws = showsDrawn(entry)
    // On its own, a step has its pictures right below it, open or not.
    const tiles = draws && !rail ? drawnTiles([entry], projectPath) : null
    const output = <ToolBody sessionId={sessionId} entryId={entry.id} projectPath={projectPath} />
    const failed = drawingOfEntry(entry)?.state === 'failed'
    const body = (
      <>
        {draws && failed && (
          <div ref={error} className="ks-drawing__error">
            {output}
          </div>
        )}
        {draws && (
          <DrawingDetails
            sessionId={sessionId}
            entry={entry}
            projectPath={projectPath}
            pictures={rail}
          />
        )}
        {!draws && output}
      </>
    )
    if (note === undefined && scopedBy === 'side') {
      note = t('side.heldBack')
    } else if (note === undefined && deniedOnItsOwn) {
      note = t('permission.answer.deniedOutsideScope')
    } else if (note === undefined && scopedBy === 'bot') {
      note = scopeBot?.name
        ? t('permission.answer.allowedWithinBot', { name: scopeBot.name })
        : t('permission.answer.allowedWithinBotUnnamed')
    } else if (note === undefined && scopedBy === 'routine') {
      note = t('permission.answer.allowedByRoutine')
    } else if (note === undefined && entry.autoReview?.decision === 'approved' && !result) {
      note = t('permission.autoReview.approvedNote')
    }
    const summaryNode = fileAccessResult ? (
      <PartBoundary>
        <FileAccessDoneBadge
          outcome={fileAccessResult.outcome}
          reopened={fileAccessResult.reopened}
          copied={fileAccessResult.copied}
        />
      </PartBoundary>
    ) : label.verb && label.target ? (
      <ToolSummary
        entry={entry}
        target={label.target}
        files={label.files ?? (drawingOfEntry(entry) ? label.target : undefined)}
        note={note}
      />
    ) : (
      note
    )
    return (
      <>
        <ToolStep
          {...facts}
          className={cn(facts.className, draws && !rail && status === 'running' && 'ks-drawn-step')}
          kind={entry.toolKind}
          target={(label.verb && label.target) || undefined}
          note={note}
          open={open}
          openOnError={openOnError}
          name={label.verb ?? label.target ?? entry.title}
          summary={summaryNode}
          trail={
            pictures.length > 0 && !tiles ? (
              <RowThumbs sessionId={sessionId} pictures={pictures} />
            ) : undefined
          }
        >
          {card || hasBody || !rail ? (
            opened ? (
              card ? (
                <ToolCard
                  sessionId={sessionId}
                  entry={card}
                  call={entry}
                  body={hasBody ? body : null}
                />
              ) : (
                body
              )
            ) : null
          ) : (
            false
          )}
        </ToolStep>
        {tiles && (
          <DrawnGallery
            sessionId={sessionId}
            tiles={tiles}
            onShowError={() => {
              if (!open) setAskedHere((times) => times + 1)
              onOpenChange(!open)
            }}
          />
        )}
      </>
    )
  }
  if (entry.kind === 'memory' && isMemoryStep(entry)) {
    return <MemoryStep sessionId={sessionId} entry={entry} card={facts} />
  }
  if (entry.kind === 'thought') {
    return (
      <ThoughtStepCard
        sessionId={sessionId}
        entry={entry}
        facts={facts}
        open={open}
        opened={opened}
      />
    )
  }
  return null
}

function ThoughtStepCard({
  sessionId,
  entry,
  facts,
  open,
  opened,
}: {
  sessionId: string
  entry: Extract<ThreadEntry, { kind: 'thought' }>
  facts: Omit<ToolCallCardProps, 'name' | 'summary' | 'children'>
  open: boolean
  opened: boolean
}) {
  const { t, i18n } = useTranslation('session')
  const language = i18n.language || 'en'
  const record = useThoughtTranslationsStore((s) =>
    thoughtTranslationOf(s.records, sessionId, entry.id, entry.markdown, language),
  )
  const hasText = useMemo(() => /\S/.test(entry.markdown), [entry.markdown])
  const canTranslate = hasText && !entry.streaming
  const showingTranslation =
    canTranslate &&
    record.status === 'translated' &&
    record.view === 'translation' &&
    record.translation !== null
  const summarySource = showingTranslation ? record.translation! : entry.markdown
  const summary = useMemo(() => thoughtTitle(summarySource) ?? undefined, [summarySource])
  return (
    <ThoughtStep
      {...facts}
      title={summary}
      className={cn(facts.className, 'ks-thought-card')}
      open={open}
      openOnError={false}
      name={t('summary.thought')}
      summary={summary}
      // 传入 null 而非 undefined 保持头部三段结构稳定，展开后在耗时左侧显示翻译控件
      headerActions={
        open && canTranslate ? (
          <ThoughtTranslationHeaderAction
            sessionId={sessionId}
            entryId={entry.id}
            markdown={entry.markdown}
            streaming={entry.streaming}
          />
        ) : null
      }
    >
      {hasText ? opened ? <ThoughtBody sessionId={sessionId} entryId={entry.id} /> : null : false}
    </ThoughtStep>
  )
}
