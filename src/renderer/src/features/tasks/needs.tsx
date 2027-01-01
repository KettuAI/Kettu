import {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
  type Ref,
} from 'react'
import {
  Alert02Icon,
  Attachment01Icon,
  Cancel01Icon,
  Comment01Icon,
  File01Icon,
  FileEditIcon,
  GitMergeIcon,
  HelpCircleIcon,
  Image01Icon,
  MoreHorizontalIcon,
  Shield01Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { DOCUMENT_ENTRY } from '@shared/artifact-document-anchors'
import { formatCjkBoundaries } from '@shared/overview-flow'
import {
  createImeCompositionGuard,
  resolveReviewNoteKey,
  shouldBlurFieldOnEscape,
} from '@shared/ime-guard'
import {
  EMPTY_TASK_NEED_DRAFT,
  getTaskNeedDraft,
  taskNeedDraftKey,
  taskNeedKey,
} from '@shared/task-workbench'
import {
  DEFAULT_EXTEND_DURATION_MINUTES,
  DEFAULT_EXTEND_ROUNDS,
  MAX_STEP_INPUT_ATTACHMENTS,
  MAX_WORKFLOW_DURATION_MINUTES,
  MAX_WORKFLOW_ROUNDS,
  type AutoModelCandidate,
  type TaskNeed,
  type TaskView,
} from '@shared/workflow'
import { sendStepInput } from '@shared/workflow-step-answer'
import { ApprovalCard } from '@renderer/components/affect/approval-card'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { useComments } from '@renderer/features/artifacts/use-comments'
import { Clamp } from '@renderer/features/session/clamp'
import { Markdown } from '@renderer/features/session/markdown'
import { AutoModelPoolPicker } from '@renderer/features/session/new-session/workflow-auto-pool-picker'
import { Glyph } from '@renderer/features/shell/glyph'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { AnswerPause, movedElsewhere, pauseHandlers } from '@renderer/lib/answer-pause'
import { runningFor } from '@renderer/lib/format'
import { errorMessage, host, hostAt, taskHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isOwnAnswer, noteOwnAnswer } from '@renderer/lib/own-answers'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useCardRoom } from './card-room'
import {
  blockedText,
  heldRound,
  needKey,
  nextAfter,
  openStepSession,
  outcomeTitle,
  stepTitle,
  stuckText,
} from './model'
import { PinEditor } from './pin-editor'
import {
  ensureStepAttachmentsUploaded,
  readStepAttachments,
  removeStepAttachment,
  type StepAttachmentDraft,
} from './step-attachments'
import { CancelTaskDialog } from './task-menu'
import { DocumentChip } from './timeline'

/** Secondary exit button on the left of a workflow need card; confirms once before stopping. */
export function StopWorkflowButton({
  view,
  disabled = false,
  className,
}: {
  view: TaskView
  disabled?: boolean
  className?: string
}) {
  const { t } = useTranslation('tasks')
  const [stopping, setStopping] = useState(false)
  if (view.status !== 'running') return null
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={disabled}
        className={className}
        onClick={() => setStopping(true)}
      >
        {t('stepTray.stopWorkflow')}
      </Button>
      <CancelTaskDialog task={view} open={stopping} onOpenChange={setStopping} />
    </>
  )
}

/** What an answer from the card around is noted under. */
const AnswerKeyContext = createContext('')

/** A request to the task's host that returns its view, with its state for the card that sent it. */
function useTaskRequest(taskId: string) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const answerKey = use(AnswerKeyContext)
  const run = async (request: () => Promise<TaskView>): Promise<boolean> => {
    setBusy(true)
    setError(null)
    try {
      await noteOwnAnswer(answerKey, useTasksStore.getState().request(taskHost(taskId), request))
      return true
    } catch (reason) {
      setError(errorMessage(reason))
      return false
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, clearError: () => setError(null), run }
}

/** What waits for you on the task, a card each, in the order it came. */
export function NeedCards({
  view,
  inlineDocumentPreview = false,
  compactReviewHeader = false,
  onOpenArtifact,
}: {
  view: TaskView
  inlineDocumentPreview?: boolean
  compactReviewHeader?: boolean
  onOpenArtifact?: (artifactId: string) => void
}) {
  return (
    <Needs
      key={view.id}
      view={view}
      needs={view.needs}
      className="mt-2 flex flex-col gap-3"
      inlineDocumentPreview={inlineDocumentPreview}
      compactReviewHeader={compactReviewHeader}
      onOpenArtifact={onOpenArtifact}
    />
  )
}

/** The cards pause when one handled elsewhere leaves and the ones below move to where it was. */
function Needs({
  view,
  needs,
  className,
  inlineDocumentPreview = false,
  compactReviewHeader = false,
  onOpenArtifact,
}: {
  view: TaskView
  needs: TaskNeed[]
  className: string
  inlineDocumentPreview?: boolean
  compactReviewHeader?: boolean
  onOpenArtifact?: (artifactId: string) => void
}) {
  const root = useRef<HTMLDivElement>(null)
  const [pause] = useState(() => new AnswerPause())
  const handlers = useMemo(() => pauseHandlers(() => true, pause), [pause])
  const shown = view.status === 'running' ? needs : []
  const keys = shown.map((need) => `need:${view.id}:${needKey(need)}`)
  const before = useRef(keys)
  useLayoutEffect(() => {
    const moved = movedElsewhere(before.current, keys, isOwnAnswer)
    before.current = keys
    if (moved.clicks) pause.start(root.current)
  })
  useLayoutEffect(() => () => pause.end(), [pause])
  if (shown.length === 0) return null
  return (
    <div ref={root} className={className} {...handlers}>
      {shown.map((need, i) => (
        <div key={keys[i]} data-need-key={needKey(need)}>
          <AnswerKeyContext value={keys[i]!}>
            <NeedCard
              view={view}
              need={need}
              inlineDocumentPreview={inlineDocumentPreview}
              compactReviewHeader={compactReviewHeader}
              onOpenArtifact={onOpenArtifact}
            />
          </AnswerKeyContext>
        </div>
      ))}
    </div>
  )
}

/** Need cards belonging specifically to `stepId` (plus global circuit-breaker pauses). */
export function StepNeedCards({
  view,
  stepId,
  inlineDocumentPreview = false,
  onOpenArtifact,
}: {
  view: TaskView
  stepId: string
  inlineDocumentPreview?: boolean
  onOpenArtifact?: (artifactId: string) => void
}) {
  const matching = view.needs.filter(
    (need) => need.kind === 'circuit_breaker' || need.stepId === stepId,
  )
  return (
    <Needs
      key={`${view.id}:${stepId}`}
      view={view}
      needs={matching}
      className="flex flex-col gap-2.5"
      inlineDocumentPreview={inlineDocumentPreview}
      onOpenArtifact={onOpenArtifact}
    />
  )
}

function NeedCard({
  view,
  need,
  inlineDocumentPreview = false,
  compactReviewHeader = false,
  onOpenArtifact,
}: {
  view: TaskView
  need: TaskNeed
  inlineDocumentPreview?: boolean
  compactReviewHeader?: boolean
  onOpenArtifact?: (artifactId: string) => void
}) {
  switch (need.kind) {
    case 'review':
      return (
        <ReviewCard
          view={view}
          roundId={need.roundId}
          inlineDocumentPreview={inlineDocumentPreview}
          compactReviewHeader={compactReviewHeader}
          onOpenArtifact={onOpenArtifact}
        />
      )
    case 'person':
      return <PersonCard view={view} roundId={need.roundId} />
    case 'asking':
      return <AskingCard view={view} need={need} />
    case 'blocked':
      return <BlockedCard view={view} need={need} />
    case 'stuck':
      return <StuckCard view={view} need={need} />
    case 'end_merge':
      return <MergeCard view={view} need={need} />
    case 'circuit_breaker':
      return <CircuitBreakerCard view={view} need={need} />
  }
}

function extractDocumentOpeningExcerpt(markdown: string, title: string): string {
  const cleaned = markdown.replace(/\r\n/g, '\n').trim()
  if (!cleaned) return ''
  const lines = cleaned.split('\n')
  let start = 0
  // Skip a leading `# Title` line when it repeats the document title.
  const first = lines[0]?.trim() ?? ''
  if (/^#\s+/.test(first)) {
    const headingText = first.replace(/^#\s+/, '').trim()
    if (!title || headingText === title.trim() || lines.length > 1) {
      start = 1
      while (start < lines.length && lines[start]!.trim() === '') start += 1
    }
  }
  const picked: string[] = []
  let chars = 0
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!
    if (picked.length > 0 && line.trim() === '' && chars >= 80) break
    if (picked.length >= 6 || chars >= 320) break
    picked.push(line)
    chars += line.length + 1
  }
  const excerpt = picked.join('\n').trim()
  if (!excerpt) return ''
  return excerpt.length > 340 ? `${excerpt.slice(0, 340).trimEnd()}…` : excerpt
}

function normalizeComparisonText(text: string): string {
  return text
    .replace(/^#+\s*/gm, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[。！？.!?]+$/, '')
}

function isNoteRedundantWithExcerpt(note: string, excerpt: string): boolean {
  const n = normalizeComparisonText(note)
  const e = normalizeComparisonText(excerpt)
  if (!n || !e) return false
  return e.startsWith(n) || n.startsWith(e) || e.includes(n)
}

/**
 * Shows the opening excerpt directly for document artifacts alongside a "View full document"
 * button; falls back to the compact DocumentChip for non-document artifact types.
 */
function ReviewDocumentPreview({
  taskId,
  artifactId,
  version,
  title,
  onOpenArtifact,
  onExcerptLoaded,
}: {
  taskId: string
  artifactId: string
  version: number
  title: string
  onOpenArtifact?: (artifactId: string) => void
  onExcerptLoaded?: (excerpt: string | null) => void
}) {
  const { t } = useTranslation('tasks')
  const [preview, setPreview] = useState<
    { kind: 'loading' } | { kind: 'document'; excerpt: string; version: number } | { kind: 'other' }
  >({ kind: 'loading' })

  useEffect(() => {
    let live = true
    void host('artifacts.read', { id: artifactId, version })
      .then(async (read) => {
        if (!live) return
        const isDoc =
          read.type?.name === 'document' || read.files.some((f) => f.path === DOCUMENT_ENTRY)
        if (!isDoc) {
          setPreview({ kind: 'other' })
          onExcerptLoaded?.(null)
          return
        }
        const file = await host('artifacts.file', {
          id: artifactId,
          version: read.version,
          path: DOCUMENT_ENTRY,
        })
        if (!live) return
        const raw = new TextDecoder().decode(file.bytes)
        const excerpt = extractDocumentOpeningExcerpt(raw, title)
        if (!excerpt) {
          setPreview({ kind: 'other' })
          onExcerptLoaded?.(null)
          return
        }
        setPreview({ kind: 'document', excerpt, version: read.version })
        onExcerptLoaded?.(excerpt)
      })
      .catch(() => {
        if (live) {
          setPreview({ kind: 'other' })
          onExcerptLoaded?.(null)
        }
      })
    return () => {
      live = false
    }
  }, [artifactId, version, title, onExcerptLoaded])

  if (preview.kind === 'document') {
    return (
      <div
        data-testid="review-document-preview"
        className="flex min-w-0 flex-col gap-2 rounded-[10px] border border-(--border-subtle) bg-(--bg-hover) px-3 py-2.5"
      >
        <div className="flex items-center justify-between gap-2 text-hint text-(--thread-muted)">
          <span className="flex min-w-0 items-center gap-1.5">
            <Glyph icon={File01Icon} size={13} className="shrink-0" />
            <span className="truncate font-medium text-(--thread-ink)">{title}</span>
            <span className="shrink-0">
              {t('review.versionOnly', { version: preview.version })}
            </span>
          </span>
          <button
            type="button"
            onClick={() => onOpenArtifact?.(artifactId)}
            className="shrink-0 rounded-md px-1.5 py-0.5 text-hint font-medium text-(--control-on) hover:bg-(--bg-selected)"
          >
            {t('review.viewFull')}
          </button>
        </div>
        <div className="min-w-0 text-small text-(--thread-text)" data-selectable="">
          <MarkdownNote text={preview.excerpt} maxHeight={180} />
        </div>
      </div>
    )
  }

  if (onOpenArtifact) {
    return (
      <button
        type="button"
        onClick={() => onOpenArtifact(artifactId)}
        className="flex w-full max-w-full items-center gap-2 rounded-[10px] bg-(--thread-chip) px-3 py-2 text-hint text-(--thread-ink) hover:bg-(--shell-chip-hover) focus-visible:outline-[1.5px] focus-visible:outline-(--focus)"
      >
        <Glyph icon={File01Icon} size={13} className="shrink-0" />
        <span className="flex min-w-0 flex-col text-left">
          <span className="truncate text-small font-medium">{title}</span>
          <span className="truncate text-hint text-(--thread-muted)">
            {t('review.versionOnly', { version })}
          </span>
        </span>
        <span className="ml-auto shrink-0 font-medium text-(--control-on)">
          {t('review.viewFull')}
        </span>
      </button>
    )
  }

  return (
    <DocumentChip
      taskId={taskId}
      artifactId={artifactId}
      label={title}
      className="w-full rounded-[10px] px-3 py-2"
    >
      <span className="flex min-w-0 flex-col text-left">
        <span className="truncate text-small font-medium">{title}</span>
        <span className="truncate text-hint text-(--thread-muted)">
          {t('review.version', { version })}
        </span>
      </span>
    </DocumentChip>
  )
}

/**
 * A document waiting for your review, on affectUI's Approval Card: the document, which opens
 * beside the page, how many of your comments on it go back with a send back, and a note.
 */
function ReviewCard({
  view,
  roundId,
  inlineDocumentPreview = false,
  compactReviewHeader = false,
  onOpenArtifact,
}: {
  view: TaskView
  roundId: string
  inlineDocumentPreview?: boolean
  compactReviewHeader?: boolean
  onOpenArtifact?: (artifactId: string) => void
}) {
  const { t } = useTranslation('tasks')
  const round = view.rounds.find((r) => r.id === roundId)
  const draftKey = `review:${roundId}`
  const note = useTasksStore((s) => getTaskNeedDraft(s.needDrafts, view.id, draftKey).text)
  const [empty, setEmpty] = useState(false)
  const [docExcerpt, setDocExcerpt] = useState<string | null>(null)
  const handleExcerptLoaded = useCallback((excerpt: string | null) => setDocExcerpt(excerpt), [])
  const noteRef = useRef<HTMLTextAreaElement>(null)
  const { busy, error, run } = useTaskRequest(view.id)
  const { threads } = useComments(round?.document?.artifactId ?? null)
  const room = useCardRoom()
  if (!round) return null
  const hostId = hostOfPath(view.projectPath)
  const step = stepTitle(view.workflow, round.stepId)
  const agent = round.by ? agentName(round.by.agentId, hostId) : t('picked.person')
  const comments = threads?.filter((thread) => thread.resolvedAt === null).length ?? 0
  const next = nextAfter(view, round)
  const outcome =
    round.outcome === null
      ? t('state.done')
      : outcomeTitle(view.workflow, round.stepId, round.outcome)
  const reportedNote = round.note?.trim() ? round.note : null
  const showReportedNote =
    Boolean(reportedNote) &&
    !(docExcerpt && reportedNote && isNoteRedundantWithExcerpt(reportedNote, docExcerpt))
  const answer = async (approve: boolean) => {
    const ok = await run(() =>
      host('tasks.review', {
        taskId: view.id,
        roundId,
        approve,
        ...(!approve && note.trim() ? { note: note.trim() } : {}),
      }),
    )
    if (ok) useTasksStore.getState().clearNeedDraft(view.id, draftKey)
    return ok
  }
  return (
    <ProtectedSurface surface="permission" elevated>
      <div
        className={cn('ks-need-review min-w-0', room !== null && 'ks-need-pinned')}
        style={{ maxHeight: room ?? undefined }}
      >
        {!compactReviewHeader && (
          <p className="mb-1.5 truncate px-1 text-hint text-(--thread-muted)">
            {[t('timeline.round', { step, n: round.n }), agent].join(t('separator'))}
          </p>
        )}
        <ApprovalCard
          title={formatCjkBoundaries((slot) => t('review.title', { step: slot(step) }))}
          description={formatCjkBoundaries((slot) =>
            t('review.reported', { agent: slot(agent), outcome: slot(outcome) }),
          )}
          icon={<Glyph icon={FileEditIcon} size={15} />}
          approveLabel={
            next
              ? formatCjkBoundaries((slot) => t('review.approveNext', { next: slot(next) }))
              : t('review.approve')
          }
          denyLabel={t('review.sendBack')}
          allowAlways={false}
          hideHeader={compactReviewHeader}
          shortcuts
          status="pending"
          note={<StopWorkflowButton view={view} disabled={busy} />}
          onApprove={async () => {
            if (busy || !(await answer(true))) throw new Error('not sent')
          }}
          onDeny={() => {
            if (busy) return
            // A send back must give the next round something to fix.
            if (!note.trim() && comments === 0) {
              setEmpty(true)
              noteRef.current?.focus()
              return
            }
            void answer(false)
          }}
          preview={
            <div className="flex flex-col gap-2.5">
              {showReportedNote && reportedNote && (
                <div className="flex min-w-0 flex-col" data-selectable="">
                  <MarkdownNote text={reportedNote} maxHeight={200} />
                </div>
              )}
              {round.document &&
                (inlineDocumentPreview ? (
                  <ReviewDocumentPreview
                    key={`${round.document.artifactId}:${round.document.version}`}
                    taskId={view.id}
                    artifactId={round.document.artifactId}
                    version={round.document.version}
                    title={round.document.title}
                    onOpenArtifact={onOpenArtifact}
                    onExcerptLoaded={handleExcerptLoaded}
                  />
                ) : (
                  <DocumentChip
                    taskId={view.id}
                    artifactId={round.document.artifactId}
                    label={round.document.title}
                    className="w-full rounded-[10px] px-3 py-2"
                  >
                    <span className="flex min-w-0 flex-col text-left">
                      <span className="truncate text-small font-medium">
                        {round.document.title}
                      </span>
                      <span className="truncate text-hint text-(--thread-muted)">
                        {t('review.version', { version: round.document.version })}
                      </span>
                    </span>
                  </DocumentChip>
                ))}
              {comments > 0 && (
                <span className="flex items-center gap-1.5 text-hint text-(--thread-muted)">
                  <Glyph icon={Comment01Icon} size={13} />
                  {comments === 1
                    ? t('review.commentsSingle', { agent })
                    : t('review.comments', { count: comments, agent })}
                </span>
              )}
              <NoteField
                ref={noteRef}
                value={note}
                consumeModEnter
                onChange={(value) => {
                  useTasksStore.getState().setNeedDraftText(view.id, draftKey, value)
                  setEmpty(false)
                }}
                placeholder={t('review.notePlaceholder', { agent })}
              />
            </div>
          }
        />
        {empty && <CardError text={t('review.sendBackEmpty')} />}
        {error && <CardError text={error} />}
      </div>
    </ProtectedSurface>
  )
}

/**
 * An `input` (human) step: shows guidance prompt, optional quick choices, text field + file/image
 * attachments, and submits immediately via `tasks.triggerInput` on Enter or button click.
 */
function PersonCard({ view, roundId }: { view: TaskView; roundId: string }) {
  const { t } = useTranslation('tasks')
  const round = view.rounds.find((r) => r.id === roundId)
  const step = view.workflow.steps.find((s) => s.id === round?.stepId)
  const draftKey = `person:${roundId}`
  const targetHostId =
    taskHost(view.id) ??
    useTasksStore.getState().hosts[view.id] ??
    hostOfPath(view.projectPath) ??
    null
  const pendingInput = round?.userInput ?? null
  const initialRetryDraft = useMemo(() => {
    if (!pendingInput) return null
    const pendingText = pendingInput.text ?? ''
    const pendingChoice = pendingInput.choice ?? null
    const pendingAttachments: StepAttachmentDraft[] = (pendingInput.attachments ?? []).map(
      (attachment, index) => ({
        id: `retry:${roundId}:${index}:${attachment.attachmentId ?? attachment.path ?? attachment.name}`,
        attachment,
        uploadedHostId: targetHostId,
        preserved: true,
      }),
    )
    if (!pendingText && !pendingChoice && pendingAttachments.length === 0) return null
    return {
      text: pendingText,
      choice: pendingChoice,
      attachments: pendingAttachments,
    }
  }, [pendingInput, roundId, targetHostId])
  const storedDraft = useTasksStore((s) => {
    const key = taskNeedDraftKey(view.id, draftKey)
    return key ? s.needDrafts[key] : undefined
  })
  const draft =
    storedDraft ??
    (initialRetryDraft
      ? { ...initialRetryDraft, error: null, seeded: true }
      : EMPTY_TASK_NEED_DRAFT)
  const text = draft.text
  const choice = draft.choice
  const attachments = draft.attachments
  const uploadError = draft.error
  const [uploadingCount, setUploadingCount] = useState(0)
  const [chosenOutcome, setChosenOutcome] = useState<string | null>(null)
  const [missingInput, setMissingInput] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const mountedRef = useRef(true)
  const { busy, error, clearError, run } = useTaskRequest(view.id)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!initialRetryDraft) return
    useTasksStore.getState().seedNeedDraft(view.id, draftKey, initialRetryDraft)
  }, [view.id, draftKey, initialRetryDraft])

  if (!round || !step) return null

  const ensureSeeded = () => {
    if (initialRetryDraft) {
      useTasksStore.getState().seedNeedDraft(view.id, draftKey, initialRetryDraft)
    }
  }
  const allowAttachments = step.input?.allowAttachments !== false
  const required = step.input?.required !== false
  const choices = step.input?.choices ?? []
  const multiOutcome = step.outcomes.length > 1
  const uploading = uploadingCount > 0
  const busyOrUploading = busy || uploading

  const submit = (outcome?: string, overrideChoice?: string | null) => {
    if (busyOrUploading) return
    const storeKey = taskNeedDraftKey(view.id, draftKey)
    const liveStored = storeKey ? useTasksStore.getState().needDrafts[storeKey] : undefined
    const liveDraft =
      liveStored ??
      (initialRetryDraft
        ? { ...initialRetryDraft, error: null, seeded: true }
        : EMPTY_TASK_NEED_DRAFT)
    const activeChoice = overrideChoice !== undefined ? overrideChoice : liveDraft.choice
    const trimmed = liveDraft.text.trim()
    if (
      !multiOutcome &&
      required &&
      !trimmed &&
      !activeChoice &&
      liveDraft.attachments.length === 0
    ) {
      setMissingInput(true)
      return
    }
    setMissingInput(false)
    ensureSeeded()
    useTasksStore.getState().setNeedDraftError(view.id, draftKey, null)
    setChosenOutcome(outcome ?? step.outcomes[0]?.name ?? null)
    const hadPendingText = Boolean(pendingInput?.text)
    const hadPendingChoice = Boolean(pendingInput?.choice)
    const hadPendingAttachments = (pendingInput?.attachments?.length ?? 0) > 0
    void run(async () => {
      const currentDrafts = getTaskNeedDraft(
        useTasksStore.getState().needDrafts,
        view.id,
        draftKey,
      ).attachments
      let readyAttachments: StepAttachmentDraft['attachment'][] = []
      if (currentDrafts.length > 0) {
        const prepared = await ensureStepAttachmentsUploaded(currentDrafts, {
          hostId: targetHostId,
        })
        if (useTasksStore.getState().summaries[view.id]) {
          useTasksStore.getState().mergeNeedDraftAttachments(view.id, draftKey, prepared.drafts)
        }
        if (!prepared.ok) {
          throw new Error(prepared.error)
        }
        readyAttachments = prepared.attachments
      }
      const input = {
        taskId: view.id,
        stepId: step.id,
        roundId,
        ...(trimmed || hadPendingText ? { text: trimmed } : {}),
        ...(activeChoice ? { choice: activeChoice } : hadPendingChoice ? { choice: '' } : {}),
        ...(outcome ? { outcome } : {}),
        ...(readyAttachments.length > 0 || hadPendingAttachments
          ? { attachments: readyAttachments }
          : {}),
      }
      return sendStepInput(step, input, {
        triggerInput: (params) => hostAt(targetHostId, 'tasks.triggerInput', params),
        answer: (params) => hostAt(targetHostId, 'tasks.answer', params),
      })
    }).then((ok) => {
      if (ok) useTasksStore.getState().clearNeedDraft(view.id, draftKey)
    })
  }

  const handleFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (picked.length === 0) return
    const targetTaskId = view.id
    ensureSeeded()
    setUploadingCount((count) => count + 1)
    useTasksStore.getState().setNeedDraftError(targetTaskId, draftKey, null)
    try {
      const existingCount = getTaskNeedDraft(
        useTasksStore.getState().needDrafts,
        targetTaskId,
        draftKey,
      ).attachments.length
      const result = await readStepAttachments(picked, existingCount, {
        hostId: targetHostId,
      })
      const liveView = useTasksStore.getState().views[targetTaskId]
      const stillWaiting =
        liveView?.status === 'running' &&
        liveView.needs.some((n) => n.kind === 'person' && n.roundId === roundId)
      if (!stillWaiting) {
        for (const item of result.drafts) {
          void removeStepAttachment(item, { hostId: targetHostId })
        }
        return
      }
      if (result.drafts.length > 0) {
        const overflow = useTasksStore
          .getState()
          .appendNeedDraftAttachments(
            targetTaskId,
            draftKey,
            result.drafts,
            MAX_STEP_INPUT_ATTACHMENTS,
          )
        for (const item of overflow) {
          void removeStepAttachment(item, { hostId: targetHostId })
        }
        if (mountedRef.current) setMissingInput(false)
      }
      if (result.errors.length > 0) {
        useTasksStore
          .getState()
          .setNeedDraftError(targetTaskId, draftKey, result.errors.join(' · '))
      }
    } finally {
      if (mountedRef.current) setUploadingCount((count) => Math.max(0, count - 1))
    }
  }

  const handleRemoveAttachment = (item: StepAttachmentDraft) => {
    ensureSeeded()
    void removeStepAttachment(item, { hostId: targetHostId })
    useTasksStore.getState().removeNeedDraftAttachment(view.id, draftKey, item.id)
    const remaining = getTaskNeedDraft(useTasksStore.getState().needDrafts, view.id, draftKey)
    if (remaining.error === null) clearError()
  }

  return (
    <Card
      icon={UserIcon}
      title={t('person.title', { step: stepTitle(view.workflow, step.id) })}
      body={<MarkdownNote text={step.prompt} />}
      error={error ?? uploadError}
      footer={
        <>
          {missingInput && <CardError text={t('workbench.inputRequiredHint')} />}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <StopWorkflowButton view={view} disabled={busyOrUploading} />
              {allowAttachments && (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(event) => void handleFiles(event)}
                  />
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busyOrUploading || attachments.length >= MAX_STEP_INPUT_ATTACHMENTS}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Glyph icon={Attachment01Icon} size={13} />
                    <span>{t('workbench.inputAttach')}</span>
                  </Button>
                </>
              )}
            </div>

            <div className="flex flex-wrap justify-end gap-2">
              {multiOutcome ? (
                step.outcomes.map((outcome, idx) => (
                  <Button
                    key={outcome.name}
                    size="sm"
                    variant={idx === 0 ? 'default' : 'outline'}
                    disabled={busyOrUploading}
                    aria-busy={busy && chosenOutcome === outcome.name}
                    onClick={() => submit(outcome.name)}
                  >
                    {outcomeTitle(view.workflow, step.id, outcome.name)}
                  </Button>
                ))
              ) : (
                <Button
                  size="sm"
                  disabled={busyOrUploading}
                  aria-busy={busy}
                  onClick={() => submit(step.outcomes[0]?.name)}
                >
                  {t('workbench.inputSubmit')}
                </Button>
              )}
            </div>
          </div>
        </>
      }
    >
      {choices.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {choices.map((item) => {
            const active = choice === item
            return (
              <button
                key={item}
                type="button"
                disabled={busy}
                onClick={() => {
                  const next = active ? null : item
                  ensureSeeded()
                  useTasksStore.getState().setNeedDraftChoice(view.id, draftKey, next)
                  setMissingInput(false)
                }}
                className={cn(
                  'inline-flex h-7 items-center rounded-full px-2.5 text-small font-medium transition-colors',
                  active
                    ? 'bg-(--control-on-tint) text-(--control-on) ring-1 ring-(--control-on)'
                    : 'bg-subtle text-secondary hover:bg-hover hover:text-primary',
                )}
              >
                {item}
              </button>
            )
          })}
        </div>
      )}

      <textarea
        rows={2}
        value={text}
        disabled={busy}
        placeholder={step.input?.placeholder || t('workbench.inputPlaceholder')}
        aria-label={step.input?.placeholder || t('workbench.inputPlaceholder')}
        onChange={(event) => {
          ensureSeeded()
          useTasksStore.getState().setNeedDraftText(view.id, draftKey, event.target.value)
          setMissingInput(false)
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Escape') {
            event.stopPropagation()
            event.currentTarget.blur()
            return
          }
          if (event.key === 'Enter' && !event.shiftKey && !multiOutcome) {
            event.preventDefault()
            submit(step.outcomes[0]?.name)
          }
        }}
        className="field-sizing-content max-h-40 min-h-14 w-full resize-none rounded-[9px] bg-(--bg-surface) px-2.5 py-2 text-small text-(--thread-ink) shadow-[inset_0_0_0_0.5px_var(--border-strong)] outline-none placeholder:text-(--thread-faint) focus-visible:shadow-[inset_0_0_0_1px_var(--focus)]"
      />

      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {attachments.map((draft) => (
            <span
              key={draft.id}
              title={draft.error}
              className={cn(
                'inline-flex max-w-full items-center gap-1 rounded-md px-2 py-0.5 text-[calc(11px*var(--ui-scale))]',
                draft.error
                  ? 'border border-danger/40 bg-(--danger-tint) text-danger'
                  : 'bg-subtle text-primary',
              )}
            >
              <Glyph
                icon={
                  draft.error
                    ? Alert02Icon
                    : draft.attachment.kind === 'image'
                      ? Image01Icon
                      : File01Icon
                }
                size={11}
                className={cn('shrink-0', draft.error ? 'text-danger' : 'text-secondary')}
              />
              <span className="max-w-36 truncate">{draft.attachment.name}</span>
              <button
                type="button"
                aria-label="Remove attachment"
                onClick={() => handleRemoveAttachment(draft)}
                className="text-tertiary hover:text-danger"
              >
                <Glyph icon={Cancel01Icon} size={10} />
              </button>
            </span>
          ))}
        </div>
      )}
    </Card>
  )
}

/** A step's agent asks you something in its session, which opens there; also offers KR-P4SZS2 stale-prompt escape hatch. */
function AskingCard({
  view,
  need,
}: {
  view: TaskView
  need: Extract<TaskNeed, { kind: 'asking' }>
}) {
  const { t } = useTranslation('tasks')
  const round = view.rounds.find((r) => r.id === need.roundId)
  const session = useSessionsStore((s) => s.byId[need.sessionId])
  const stepHostId = need.hostId ?? round?.hostId ?? null
  const stepProjectPath = need.projectPath ?? round?.projectPath ?? null
  const hostId = stepHostId ?? hostOfPath(view.projectPath)
  const agent = round?.by ? agentName(round.by.agentId, hostId) : ''
  const canOpen = Boolean(session || stepHostId)
  const { busy, error, run } = useTaskRequest(view.id)
  return (
    <Card
      icon={HelpCircleIcon}
      title={
        need.question
          ? t('asking.waiting', { step: stepTitle(view.workflow, need.stepId) })
          : t('asking.title', { agent, step: stepTitle(view.workflow, need.stepId) })
      }
      body={need.question ? <MarkdownNote text={need.question} /> : t('asking.body')}
      error={error}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <StopWorkflowButton view={view} disabled={busy} className="mr-auto" />
          {!need.question && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  host('tasks.clearAsking', { taskId: view.id, roundId: need.roundId }),
                )
              }
            >
              {t('asking.clearAndResume')}
            </Button>
          )}
          <Button
            size="sm"
            disabled={!canOpen}
            onClick={() =>
              canOpen &&
              openStepSession(need.sessionId, view.projectPath, stepHostId, stepProjectPath)
            }
          >
            {t(need.question ? 'asking.reply' : 'asking.open')}
          </Button>
        </div>
      }
    />
  )
}

/**
 * A step that cannot start, or whose work a used-up plan limit stopped, in words; Retry, pin
 * another/custom model, or fall back to running locally when a remote host is offline.
 */
function BlockedCard({
  view,
  need,
}: {
  view: TaskView
  need: Extract<TaskNeed, { kind: 'blocked' }>
}) {
  const { t } = useTranslation(['tasks', 'common'])
  const now = useNow()
  const tokenUnit = useTokenUnit()
  const [pinning, setPinning] = useState(false)
  const [editingPool, setEditingPool] = useState(false)
  const currentTaskPool =
    view.stepModel?.mode === 'auto' && view.stepModel.pool !== undefined
      ? view.stepModel.pool
      : (view.autoPool ?? null)
  const [draftPool, setDraftPool] = useState<AutoModelCandidate[] | null>(currentTaskPool)
  const { busy, error, run } = useTaskRequest(view.id)
  const retry = useRetry(view, need.stepId, taskNeedKey(need), busy)
  const hostId = hostOfPath(view.projectPath)
  const step = stepTitle(view.workflow, need.stepId)
  const held = heldRound(view, need.stepId)
  const isRemoteBlocked = need.reason.kind === 'host_offline' || need.reason.kind === 'host_unknown'
  const isPoolBlocked =
    need.reason.kind === 'pool_unavailable' || need.reason.kind === 'pool_conflict'
  const isPinConflict = need.reason.kind === 'pool_conflict' && need.reason.conflict === 'pin'
  const isReviewConflict = need.reason.kind === 'pool_conflict' && need.reason.conflict === 'review'
  const isLimitBlocked =
    need.reason.kind === 'limit' ||
    (need.reason.kind === 'pool_unavailable' &&
      need.reason.issues.some((issue) => issue.why === 'limit'))
  // A step that reported and only picks who goes next is not taken over.
  const canPin =
    view.workflow.steps.find((s) => s.id === need.stepId)?.by === 'agent' &&
    held?.state !== 'picking'
  const options: { id: string; label: string; onSelect: () => void }[] = []
  if (isRemoteBlocked) {
    options.push({
      id: 'runLocal',
      label: t('blocked.runLocal'),
      onSelect: () =>
        void run(() => host('tasks.runLocal', { taskId: view.id, stepId: need.stepId })),
    })
  }
  if (isPoolBlocked) {
    options.push({
      id: 'adjustPool',
      label: t('blocked.adjustPool'),
      onSelect: () => {
        setDraftPool(currentTaskPool ? currentTaskPool.map((c) => ({ ...c })) : null)
        setEditingPool(true)
      },
    })
  }
  if (isPinConflict) {
    options.push({
      id: 'useAutoPool',
      label: t('blocked.useAutoPool'),
      onSelect: () =>
        void run(() => host('tasks.pin', { taskId: view.id, stepId: need.stepId, pick: null })),
    })
  }
  if (isReviewConflict) {
    options.push({
      id: 'allowSharedReview',
      label: t('blocked.allowSharedReview'),
      onSelect: () =>
        void run(() => host('tasks.allowSharedReview', { taskId: view.id, stepId: need.stepId })),
    })
  }
  if (isLimitBlocked) {
    options.push({
      id: 'ignoreLimit',
      label: t('blocked.ignoreLimit'),
      onSelect: () =>
        void run(() =>
          host('tasks.ignorePlanLimits', {
            taskId: view.id,
            stepId: need.stepId,
            ...(retry.note.trim() ? { note: retry.note.trim() } : {}),
          }),
        ),
    })
  }
  if (canPin) {
    options.push({
      id: 'pin',
      label: t('blocked.pin'),
      onSelect: () => setPinning(true),
    })
  }
  const [primaryAlt, ...moreAlts] = options
  return (
    <Card
      icon={Alert02Icon}
      tone="warning"
      title={t(held ? 'blocked.heldTitle' : 'blocked.title', { step })}
      body={blockedText(need.reason, hostId, now, held !== undefined, tokenUnit)}
      error={error ?? retry.error}
      footer={
        pinning ? null : editingPool ? (
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditingPool(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  host('tasks.setAutoPool', { taskId: view.id, pool: draftPool }),
                ).then((ok) => {
                  if (ok) setEditingPool(false)
                })
              }
            >
              {t('blocked.applyPool')}
            </Button>
          </div>
        ) : (
          <div className={BUTTONS}>
            <StopWorkflowButton view={view} disabled={retry.disabled} className="mr-auto" />
            {moreAlts.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={retry.disabled}
                      aria-label={t('workbench.moreRecovery')}
                      title={t('workbench.moreRecovery')}
                    />
                  }
                >
                  <Glyph icon={MoreHorizontalIcon} size={14} />
                  <span>{t('workbench.moreRecovery')}</span>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {moreAlts.map((item) => (
                    <DropdownMenuItem key={item.id} onClick={item.onSelect}>
                      {item.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {primaryAlt && (
              <Button
                size="sm"
                variant="outline"
                disabled={retry.disabled}
                onClick={primaryAlt.onSelect}
              >
                {primaryAlt.label}
              </Button>
            )}
            {retry.button}
          </div>
        )
      }
    >
      {pinning ? (
        <PinEditor view={view} stepId={need.stepId} onDone={() => setPinning(false)} />
      ) : editingPool ? (
        <div className="flex flex-col gap-2.5">
          <AutoModelPoolPicker
            hostId={hostId}
            value={draftPool}
            onChange={setDraftPool}
            workflow={view.workflow}
            workflowPins={view.pins}
            disabled={busy}
            compact
          />
        </div>
      ) : (
        retry.field
      )}
    </Card>
  )
}

/** A step that stopped and waits for you: 6-class standardized escape hatches (reopen, switch model, extend limit). */
function StuckCard({ view, need }: { view: TaskView; need: Extract<TaskNeed, { kind: 'stuck' }> }) {
  const { t } = useTranslation('tasks')
  const [pinning, setPinning] = useState(false)
  const { busy, error, run } = useTaskRequest(view.id)
  const retry = useRetry(view, need.stepId, taskNeedKey(need))
  const round = view.rounds.find((r) => r.id === need.roundId)
  const session = useSessionsStore((s) => (round?.sessionId ? s.byId[round.sessionId] : undefined))
  const canOpen = Boolean(session || (round?.sessionId && round.hostId))
  const canPin = view.workflow.steps.find((s) => s.id === need.stepId)?.by === 'agent'
  const step = stepTitle(view.workflow, need.stepId)
  const actions: { id: string; label: string; onSelect: () => void }[] = []
  if (need.reason === 'send_back_limit') {
    actions.push({
      id: 'extendLimit',
      label: t('stuck.extendLimit'),
      onSelect: () =>
        void run(() => host('tasks.extendSendBackLimit', { taskId: view.id, stepId: need.stepId })),
    })
  } else {
    actions.push({
      id: 'reopenRound',
      label: t('stuck.reopenRound'),
      onSelect: () =>
        void run(() => host('tasks.reopenRound', { taskId: view.id, roundId: need.roundId })),
    })
  }
  if (canPin) {
    actions.push({
      id: 'switchModel',
      label: t('stuck.switchModel'),
      onSelect: () => setPinning(true),
    })
  }
  if (canOpen && round?.sessionId) {
    actions.push({
      id: 'openSession',
      label: t('asking.open'),
      onSelect: () =>
        openStepSession(round.sessionId!, view.projectPath, round.hostId, round.projectPath),
    })
  }
  const [primaryAlt, ...moreAlts] = actions
  return (
    <Card
      icon={Alert02Icon}
      tone="danger"
      title={t('stuckTitle', { step })}
      error={error ?? retry.error}
      footer={
        pinning ? null : (
          <div className={BUTTONS}>
            <StopWorkflowButton view={view} disabled={busy || retry.disabled} className="mr-auto" />
            {moreAlts.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      aria-label={t('workbench.moreRecovery')}
                      title={t('workbench.moreRecovery')}
                    />
                  }
                >
                  <Glyph icon={MoreHorizontalIcon} size={14} />
                  <span>{t('workbench.moreRecovery')}</span>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {moreAlts.map((item) => (
                    <DropdownMenuItem key={item.id} onClick={item.onSelect}>
                      {item.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {primaryAlt && (
              <Button size="sm" variant="outline" disabled={busy} onClick={primaryAlt.onSelect}>
                {primaryAlt.label}
              </Button>
            )}
            {retry.button}
          </div>
        )
      }
      body={
        <>
          <span>{stuckText(need.reason, step)}</span>
          {need.detail && (
            <span className="mt-1 block font-mono text-code whitespace-pre-wrap text-(--thread-muted)">
              {need.detail}
            </span>
          )}
        </>
      }
    >
      {pinning ? (
        <PinEditor view={view} stepId={need.stepId} onDone={() => setPinning(false)} />
      ) : (
        retry.field
      )}
    </Card>
  )
}

/** The task's branch would not merge at its end: the files in conflict, then Retry. */
function MergeCard({
  view,
  need,
}: {
  view: TaskView
  need: Extract<TaskNeed, { kind: 'end_merge' }>
}) {
  const { t } = useTranslation('tasks')
  const retry = useRetry(view, need.stepId, taskNeedKey(need))
  return (
    <Card
      icon={GitMergeIcon}
      tone="danger"
      title={t('merge.title')}
      body={
        <>
          <span>{need.error ?? t('merge.body', { count: need.conflicts.length })}</span>
          {need.conflicts.length > 0 && (
            <span className="mt-1 flex flex-col font-mono text-code text-(--thread-muted)">
              {need.conflicts.map((file) => (
                <span key={file} className="truncate">
                  {file}
                </span>
              ))}
            </span>
          )}
        </>
      }
      error={retry.error}
      footer={
        <div className={BUTTONS}>
          <StopWorkflowButton view={view} disabled={retry.disabled} className="mr-auto" />
          {retry.button}
        </div>
      }
    >
      {retry.field}
    </Card>
  )
}

/**
 * Task paused by its global circuit breaker (max total rounds or max active duration):
 * offers 1-click extension (customizable rounds/minutes), lifting the cap, or cancelling the task.
 */
function CircuitBreakerCard({
  view,
  need,
}: {
  view: TaskView
  need: Extract<TaskNeed, { kind: 'circuit_breaker' }>
}) {
  const { t } = useTranslation('tasks')
  const isRounds = need.reason === 'max_rounds'
  const defaultAmount = isRounds ? DEFAULT_EXTEND_ROUNDS : DEFAULT_EXTEND_DURATION_MINUTES
  const maxAmount = isRounds ? MAX_WORKFLOW_ROUNDS : MAX_WORKFLOW_DURATION_MINUTES
  const draftKey = taskNeedKey(need)
  const draft = useTasksStore((s) => getTaskNeedDraft(s.needDrafts, view.id, draftKey))
  const amountInput = draft.choice ?? String(defaultAmount)
  const note = draft.text
  const { busy, error, run } = useTaskRequest(view.id)

  const parsedAmount = Number.parseInt(amountInput, 10)
  const validAmount =
    Number.isInteger(parsedAmount) && parsedAmount >= 1 && parsedAmount <= maxAmount
      ? parsedAmount
      : defaultAmount

  const capSummary = [
    need.maxRounds !== null ? t('circuitBreaker.roundsShort', { count: need.maxRounds }) : null,
    need.maxDurationMinutes !== null
      ? t('circuitBreaker.durationShort', { count: need.maxDurationMinutes })
      : null,
  ]
    .filter(Boolean)
    .join(t('separator'))

  return (
    <Card
      icon={Shield01Icon}
      tone="warning"
      title={t(isRounds ? 'circuitBreaker.roundsTitle' : 'circuitBreaker.durationTitle')}
      error={error}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <StopWorkflowButton view={view} disabled={busy} className="mr-auto" />
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void run(() =>
                host('tasks.extendCircuitBreaker', {
                  taskId: view.id,
                  unlimited: true,
                  ...(note.trim() ? { note: note.trim() } : {}),
                }),
              )
            }
          >
            {t('circuitBreaker.removeLimit')}
          </Button>
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              void run(() =>
                host('tasks.extendCircuitBreaker', {
                  taskId: view.id,
                  ...(isRounds ? { addRounds: validAmount } : { addDurationMinutes: validAmount }),
                  ...(note.trim() ? { note: note.trim() } : {}),
                }),
              )
            }
          >
            {t(isRounds ? 'circuitBreaker.extendRounds' : 'circuitBreaker.extendDuration', {
              count: validAmount,
            })}
          </Button>
        </div>
      }
      body={
        <div className="flex flex-col gap-1">
          <span>
            {isRounds
              ? (need.stoppedRounds ?? 0) > 0
                ? t('circuitBreaker.roundsBodyWithStopped', {
                    rounds: need.rounds,
                    limit: need.limit,
                    effective:
                      need.effectiveRounds ?? Math.max(0, need.rounds - (need.stoppedRounds ?? 0)),
                    stopped: need.stoppedRounds ?? 0,
                  })
                : t('circuitBreaker.roundsBody', { rounds: need.rounds, limit: need.limit })
              : t('circuitBreaker.durationBody', {
                  elapsed: runningFor(need.elapsedMs),
                  limit: need.limit,
                })}
          </span>
          {capSummary && (
            <span className="text-hint text-(--thread-muted)">
              {t('circuitBreaker.limitsMeta', { summary: capSummary })}
            </span>
          )}
        </div>
      }
    >
      <div className="flex items-center gap-2">
        <label className="inline-flex items-center gap-1.5 text-small text-(--thread-muted)">
          <span>
            {t(isRounds ? 'circuitBreaker.addRoundsLabel' : 'circuitBreaker.addMinutesLabel')}
          </span>
          <input
            type="number"
            min={1}
            max={maxAmount}
            value={amountInput}
            disabled={busy}
            onChange={(event) => {
              const next = event.target.value
              useTasksStore
                .getState()
                .setNeedDraftChoice(view.id, draftKey, next === String(defaultAmount) ? null : next)
            }}
            className="h-7 w-20 rounded-[8px] bg-(--bg-surface) px-2 text-small font-medium text-(--thread-ink) tabular-nums shadow-[inset_0_0_0_0.5px_var(--border-strong)] outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--focus)]"
          />
        </label>
      </div>
      <NoteField
        value={note}
        onChange={(value) => useTasksStore.getState().setNeedDraftText(view.id, draftKey, value)}
        placeholder={t('circuitBreaker.notePlaceholder')}
      />
    </Card>
  )
}

const BUTTONS = 'flex flex-wrap items-center justify-end gap-2'

/** Retry with an optional note for the step's agent: the field for the card, the button for its foot. */
function useRetry(view: TaskView, stepId: string, draftKey: string, externalBusy = false) {
  const { t } = useTranslation('tasks')
  const note = useTasksStore((s) => getTaskNeedDraft(s.needDrafts, view.id, draftKey).text)
  const { busy, error, run } = useTaskRequest(view.id)
  const disabled = busy || externalBusy
  return {
    note,
    disabled,
    error,
    field: (
      <NoteField
        value={note}
        onChange={(value) => useTasksStore.getState().setNeedDraftText(view.id, draftKey, value)}
        placeholder={t('retry.notePlaceholder')}
      />
    ),
    button: (
      <Button
        size="sm"
        disabled={disabled}
        onClick={() =>
          void run(() =>
            host('tasks.retry', {
              taskId: view.id,
              stepId,
              ...(note.trim() ? { note: note.trim() } : {}),
            }),
          ).then((ok) => {
            if (ok) useTasksStore.getState().clearNeedDraft(view.id, draftKey)
          })
        }
      >
        {t('retry.button')}
      </Button>
    ),
  }
}

/**
 * A card that waits for you, in the thread's card look, its tone on its icon. Pinned above a
 * conversation, its title and `footer` stay in view and what is between them scrolls.
 */
function Card({
  icon,
  tone,
  title,
  body,
  error,
  footer,
  children,
}: {
  icon: Parameters<typeof Glyph>[0]['icon']
  tone?: 'warning' | 'danger'
  title: string
  body: ReactNode
  error?: string | null
  footer?: ReactNode
  children?: ReactNode
}) {
  const room = useCardRoom()
  return (
    <section
      style={{ maxHeight: room ?? undefined }}
      className={cn(
        'flex flex-col gap-3 rounded-2xl bg-(--thread-card) shadow-(--thread-card-shadow)',
        room === null ? 'p-4' : 'p-3',
      )}
    >
      <header className="flex shrink-0 gap-3">
        <span
          className={cn(
            'mt-px grid size-5 shrink-0 place-items-center text-(--thread-muted)',
            tone === 'warning' && 'text-warning',
            tone === 'danger' && 'text-danger',
          )}
        >
          <Glyph icon={icon} size={16} />
        </span>
        <span className="min-w-0 text-label font-medium text-(--thread-ink)">{title}</span>
      </header>
      <div
        className={cn(
          '-mt-2.5 flex min-h-0 flex-col gap-3',
          room !== null && '-mx-1 overflow-y-auto px-1',
        )}
      >
        <div className="min-w-0 pl-8 text-small text-(--thread-text)" data-selectable="">
          {body}
        </div>
        {children}
      </div>
      {footer && <div className="flex shrink-0 flex-col gap-3">{footer}</div>}
      {error && <CardError text={error} />}
    </section>
  )
}

/** Markdown note or person step prompt, clamped when tall until expanded. */
function MarkdownNote({ text, maxHeight = 120 }: { text: string; maxHeight?: number }) {
  const { t } = useTranslation('tasks')
  return (
    <Clamp
      maxHeight={maxHeight}
      more={t('sentBack.more')}
      less={t('sentBack.less')}
      buttonClassName="mt-1"
    >
      <Markdown markdown={text} className="markdown-compact" />
    </Clamp>
  )
}

function NoteField({
  ref,
  value,
  onChange,
  placeholder,
  consumeModEnter = false,
}: {
  ref?: Ref<HTMLTextAreaElement>
  value: string
  onChange: (value: string) => void
  placeholder: string
  /** Prevent Cmd/Ctrl+Enter from bubbling to an outer ApprovalCard while typing feedback. */
  consumeModEnter?: boolean
}) {
  const [imeGuard] = useState(createImeCompositionGuard)
  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      placeholder={placeholder}
      aria-label={placeholder}
      onChange={(event) => onChange(event.target.value)}
      onCompositionStart={() => imeGuard.onCompositionStart()}
      onCompositionEnd={() => imeGuard.onCompositionEnd()}
      onBlur={() => imeGuard.reset()}
      onKeyDown={(event) => {
        if (consumeModEnter) {
          const action = resolveReviewNoteKey(event, { imeGuard })
          if (action === 'blur') {
            event.preventDefault()
            event.stopPropagation()
            event.currentTarget.blur()
          } else if (action === 'consume') {
            event.preventDefault()
            event.stopPropagation()
          }
          return
        }
        // Esc leaves the field rather than answering the card around it.
        if (shouldBlurFieldOnEscape(event, { inEditableField: true, imeGuard })) {
          event.stopPropagation()
          event.currentTarget.blur()
        }
      }}
      className="field-sizing-content max-h-40 min-h-9 w-full resize-none rounded-[9px] bg-(--bg-surface) px-2.5 py-2 text-small text-(--thread-ink) shadow-[inset_0_0_0_0.5px_var(--border-strong)] outline-none placeholder:text-(--thread-faint) focus-visible:shadow-[inset_0_0_0_1.5px_var(--focus)]"
    />
  )
}

function CardError({ text }: { text: string }) {
  return (
    <p role="alert" className="ks-card-error">
      {text}
    </p>
  )
}
