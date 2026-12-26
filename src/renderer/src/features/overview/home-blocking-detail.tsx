// Single-layer Decision Desk reading & action views for blocking items (`Needs you`),
// native Permission / Plan confirmations (wrapped in ProtectedSurface, zero card-in-card),
// Bot worktree pending deliveries, and safe-permission batch approval.

import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  Alert02Icon,
  Cancel01Icon,
  ComputerIcon,
  Delete02Icon,
  GitMergeIcon,
  GitPullRequestIcon,
  InformationCircleIcon,
  PlayIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotDeliveryAction } from '@shared/bot-delivery'
import {
  botDeliveryHasSteps,
  botDeliveryMerged,
  botDeliveryStuck,
  botDeliveryWaits,
  hostSupportsBotDeliveryActionNote,
} from '@shared/bot-delivery'
import type { BotRequest } from '@shared/bots'
import type { OverviewUndoableHold } from '@shared/home-inbox'
import {
  createImeCompositionGuard,
  resolveOverviewBlockingCardCaptureKey,
  shouldSubmitOnEnterKeyDown,
} from '@shared/ime-guard'
import {
  KETTU_ALLOW_BOT_MCP_OPTION_ID,
  KETTU_ALLOW_SESSION_OPTION_ID,
} from '@shared/permission-modes'
import { previewsCommand, type PermissionOption, type ToolEntry } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { SegmentedControl } from '@renderer/components/segmented-control'
import { Button } from '@renderer/components/ui/button'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { deliveryBaseName } from '@renderer/features/bots/bot-tasks'
import { DeliveryMergeButton } from '@renderer/features/bots/delivery-merge-button'
import { DecisionFullCard } from '@renderer/features/session/decision/decision-card'
import { Entry } from '@renderer/features/session/entries/entry'
import {
  answeredBy,
  codeSpans,
  respondToPermission,
  toolLabel,
} from '@renderer/features/session/entries/helpers'
import { planDiff } from '@renderer/features/session/entries/plan-diff'
import { isCommandEcho } from '@renderer/features/session/entries/shell'
import { WorkflowSuggestionCard } from '@renderer/features/session/entries/suggestion-card'
import { ContentBlock } from '@renderer/features/session/entries/tool-parts'
import { Markdown } from '@renderer/features/session/markdown'
import { basename, shortDuration } from '@renderer/lib/format'
import {
  botHost,
  errorMessage,
  resolveRecordTargetHost,
  sessionKeyForHost,
} from '@renderer/lib/host'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { sendNote } from './send-note'
import { hostPath } from '@renderer/lib/host-paths'
import { formatShortcut } from '@renderer/lib/platform'
import { useProjectHostVersion } from '@renderer/features/sidebar/project-menu-model'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import {
  focusSession,
  registerLiveViewer,
  reloadSession,
  useThreadsStore,
} from '@renderer/stores/threads'
import { openTask } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import { answerDelivery } from '@renderer/features/bots/discard-work'
import { HomeFacts } from './home-agent-message'
import { blockingFactsOf } from './home-helpers'
import {
  lastAgentMessageBefore,
  type InboxEntryItem,
  type InboxRequestItem,
  type InboxSuggestionItem,
  type InboxTaskItem,
  type SettledOutcome,
} from './inbox-model'
import { useRowFacts } from './use-row-facts'

export interface AnsweredHold extends OverviewUndoableHold {
  key: string
  item: InboxEntryItem | InboxSuggestionItem | null
  index: number
  outcome: SettledOutcome
  batchCount?: number
  nextKey: string | null
  startedAt: number
}

const BUILD_MODES: Readonly<Record<string, boolean>> = {
  'exit-plan-auto': true,
  'exit-plan-accept-edits': true,
  'exit-plan-default': true,
}

function plainOptionName(name: string): string {
  return codeSpans(name)
    .map((part) => part.text)
    .join('')
}

function buttonActionHint(target: EventTarget | null): 'allowed' | 'denied' | undefined {
  const btn = (target as HTMLElement | null)?.closest('button')
  if (!btn) return undefined
  if (btn.matches('.ui-prc__btn--deny, .ui-apc__btn--deny')) return 'denied'
  if (btn.matches('.ui-prc__btn--primary, .ui-apc__btn--primary')) return 'allowed'
  return undefined
}

function NoteNotDeliveredCallout({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="k-ov-callout-danger" data-tone="warning" role="alert">
      <Icon icon={Alert02Icon} size={16} />
      <div>
        <strong>{title}</strong>
        <span>{detail}</span>
      </div>
    </div>
  )
}

function NoteFailedDockButtons({
  busy,
  canRetry,
  hasText,
  shortcut,
  doneLabel,
  retryLabel,
  onDone,
  onRetry,
}: {
  busy: boolean
  canRetry: boolean
  hasText: boolean
  shortcut: string
  doneLabel: string
  retryLabel: string
  onDone: () => void
  onRetry: () => void
}) {
  if (!canRetry) {
    return (
      <Button variant="default" size="sm" data-ov-primary="" disabled={busy} onClick={onDone}>
        <span>{doneLabel}</span>
      </Button>
    )
  }
  return (
    <>
      <Button variant="ghost" size="sm" disabled={busy} onClick={onDone}>
        <span>{doneLabel}</span>
      </Button>
      <Button
        variant="default"
        size="sm"
        data-ov-primary=""
        disabled={busy || !hasText}
        onClick={onRetry}
      >
        <span>{retryLabel}</span>
        <kbd className="k-ov-kbd">{shortcut}</kbd>
      </Button>
    </>
  )
}

/** Shared sticky bottom unified action dock (680px centered). */
export function StageActionDock({
  noteRef,
  noteValue,
  notePlaceholder,
  noteDisabled,
  onNoteChange,
  onNoteEnter,
  leftSlot,
  overrideActions,
  children,
}: {
  noteRef?: RefObject<HTMLInputElement | HTMLTextAreaElement | null>
  noteValue?: string
  notePlaceholder?: string
  noteDisabled?: boolean
  onNoteChange?: (value: string) => void
  onNoteEnter?: () => void
  leftSlot?: ReactNode
  overrideActions?: ReactNode
  children: ReactNode
}) {
  const [noteIme] = useState(createImeCompositionGuard)
  return (
    <div className="k-ov-dock">
      <div className="k-ov-dock__inner">
        {leftSlot ? (
          <div className="k-ov-dock__left">{leftSlot}</div>
        ) : onNoteChange !== undefined ? (
          <div className="k-ov-note-field">
            <input
              ref={noteRef as RefObject<HTMLInputElement | null>}
              type="text"
              className="k-ov-note-input"
              value={noteValue ?? ''}
              placeholder={notePlaceholder}
              aria-label={notePlaceholder}
              aria-keyshortcuts="R"
              dir="auto"
              disabled={noteDisabled}
              onChange={(e) => onNoteChange(e.target.value)}
              onBlur={() => noteIme.reset()}
              onCompositionStart={() => noteIme.onCompositionStart()}
              onCompositionEnd={() => noteIme.onCompositionEnd()}
              onKeyDown={(e) => {
                if (onNoteEnter && shouldSubmitOnEnterKeyDown(e, { imeGuard: noteIme })) {
                  e.preventDefault()
                  e.stopPropagation()
                  onNoteEnter()
                }
              }}
            />
            <kbd className="k-ov-kbd k-ov-note-kbd" aria-hidden="true">
              R
            </kbd>
          </div>
        ) : (
          <div className="k-ov-dock__spacer" />
        )}
        <div className="k-ov-dock__buttons">{overrideActions ?? children}</div>
      </div>
    </div>
  )
}

/** Interactive single-layer body + sticky dock for a blocking thread entry (`sessions.requests`). */
export function HomeBlockingEntryBody({
  item,
  header,
  contextChips,
  replyRef,
  onMarkActed,
  onPinReview,
  onUnpinReview,
  onCompleteActed,
  onRecordPartial,
  onPartialNoteDelivered,
  onDismissPartial,
  onLater,
  onEnlarge,
}: {
  item: InboxEntryItem
  header: ReactNode
  contextChips?: ReactNode
  replyRef: RefObject<HTMLInputElement | HTMLTextAreaElement | null>
  onMarkActed: (hint?: 'allowed' | 'denied', note?: string) => void
  onPinReview?: () => void
  onUnpinReview?: () => void
  onCompleteActed?: (hint: 'allowed' | 'denied', note?: string, background?: boolean) => void
  onRecordPartial?: (
    hint: 'allowed' | 'denied',
    failure?: { background?: boolean; warningTitle?: string; note?: string },
  ) => void
  onPartialNoteDelivered?: (note: string) => void
  onDismissPartial?: () => void
  onLater: () => void
  onEnlarge?: () => void
}) {
  const { t } = useTranslation('overview')
  const { t: ts } = useTranslation('session')
  const hostName = useHostName()
  const workSessionId =
    item.entry.kind === 'bot_work_request'
      ? sessionKeyForHost(
          item.entry.workSessionId,
          resolveRecordTargetHost(item.hostId, item.entry.workHostId),
        )
      : null
  const replica = useThreadsStore((s) => s.replicas[item.sessionId])
  const workReplica = useThreadsStore((s) =>
    workSessionId ? s.replicas[workSessionId] : undefined,
  )
  const liveEntry = replica?.state?.byId[item.entryId] ?? item.entry
  const [noteText, setNoteText] = useState('')
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [settledOutcome, setSettledOutcome] = useState<'allowed' | 'denied' | null>(null)
  const [noteDeliveryError, setNoteDeliveryError] = useState<string | null>(null)
  const [cardIme] = useState(createImeCompositionGuard)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    void focusSession(item.sessionId)
    const stops = [registerLiveViewer(item.sessionId)]
    if (workSessionId) {
      void focusSession(workSessionId)
      stops.push(registerLiveViewer(workSessionId))
    }
    return () => {
      for (const stop of stops) stop()
    }
  }, [item.sessionId, workSessionId])

  const agentDisplay = agentName(item.agentId, item.agentHostId)
  const shortcut = formatShortcut('Mod+Enter')

  // Check if this entry is a native plain Permission or Plan confirmation we render directly
  // without nesting a full thread card inside the reading stage. Fall back to `item.entry`'s
  // permission while pinned after settlement so a follow-up note failure stays on the same card.
  const itemToolLike =
    item.entry.kind === 'tool' || item.entry.kind === 'bot_work_request' ? item.entry : null
  const toolLike =
    liveEntry.kind === 'tool' || liveEntry.kind === 'bot_work_request' ? liveEntry : itemToolLike
  const permission = toolLike?.permission ?? itemToolLike?.permission ?? null
  const isNativePermission =
    item.requestKind === 'permission' &&
    permission !== null &&
    !permission.plan &&
    !permission.elicitation &&
    !permission.questions
  const isNativePlan = item.requestKind === 'plan' && permission?.plan !== undefined

  const lastMessage = item.showLastMessage
    ? (lastAgentMessageBefore(replica?.state, item.entryId) ??
      (item.entry.kind === 'bot_work_request'
        ? lastAgentMessageBefore(workReplica?.state, item.entryId)
        : null))
    : null

  const remoteHostName = item.hostId !== null ? hostName(item.hostId) : null
  const facts = useMemo(
    () =>
      isNativePermission
        ? blockingFactsOf(item, remoteHostName, {
            command: t('home.facts.command'),
            directory: t('home.facts.directory'),
            target: t('home.facts.target'),
            host: t('home.facts.host'),
          })
        : [],
    [isNativePermission, item, remoteHostName, t],
  )

  const planOptions = useMemo(() => {
    if (!isNativePlan || !permission) return null
    const opts = permission.options
    const keepOption =
      opts.find((o) => o.note) ??
      opts.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always') ??
      null
    const choices = opts.filter((o) => o !== keepOption)
    const modes = choices.filter((o) => BUILD_MODES[o.id])
    const defaultId = (choices.find((o) => o.preferred) ?? choices[0])?.id ?? ''
    return { keepOption, choices, modes, defaultId }
  }, [isNativePlan, permission])

  const [planChoiceId, setPlanChoiceId] = useState('')
  const effectivePlanChoice = planChoiceId || planOptions?.defaultId || ''

  const noteArrived = (sent: string) => {
    if (mountedRef.current) setNoteText((now) => (now.trim() === sent ? '' : now))
  }

  const noteFailedTitle = (hint: 'allowed' | 'denied') =>
    isNativePlan
      ? hint === 'denied'
        ? t('workbench.stage.noteNotDeliveredPlanChanges')
        : t('workbench.stage.noteNotDeliveredPlanApproved')
      : hint === 'denied'
        ? t('workbench.stage.noteNotDeliveredDenied')
        : t('workbench.stage.noteNotDeliveredApproved')

  const noteFailed = settledOutcome !== null && noteDeliveryError !== null

  const submitDecision = async (option: PermissionOption | null, hint: 'allowed' | 'denied') => {
    if (!option || busy || settledOutcome !== null || !permission) return
    setBusy(true)
    setActionError(null)
    setNoteDeliveryError(null)
    const note = noteText.trim()
    const noteInResponse = Boolean(option.note && note)
    const needsFollowUp = Boolean(note && !noteInResponse)
    onPinReview?.()
    try {
      await respondToPermission(
        item.sessionId,
        permission.requestId,
        option.id,
        noteInResponse ? note : undefined,
      )
      if (mountedRef.current) setSettledOutcome(hint)
    } catch (caught) {
      if (mountedRef.current) {
        onUnpinReview?.()
        if (answeredBy(caught) === undefined) setActionError(errorMessage(caught))
        setBusy(false)
      }
      return
    }
    if (!needsFollowUp) {
      const background = !mountedRef.current
      if (!background) {
        setNoteText('')
        setBusy(false)
      }
      if (onCompleteActed) onCompleteActed(hint, noteInResponse ? note : undefined, background)
      else onMarkActed(hint, noteInResponse ? note : undefined)
      return
    }
    try {
      await sendNote(item.sessionId, note, noteArrived)
      const background = !mountedRef.current
      if (!background) setNoteText('')
      if (onCompleteActed) onCompleteActed(hint, note, background)
      else onMarkActed(hint, note)
    } catch (caught) {
      if (!mountedRef.current) {
        onRecordPartial?.(hint, { background: true, warningTitle: noteFailedTitle(hint), note })
        return
      }
      setNoteDeliveryError(sendErrorMessage(caught))
      onRecordPartial?.(hint)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const retryFollowUpNote = async () => {
    if (busy || settledOutcome === null) return
    const trimmed = noteText.trim()
    if (!trimmed) return
    setBusy(true)
    try {
      await sendNote(item.sessionId, trimmed, noteArrived)
      if (!mountedRef.current) return
      setNoteText('')
      setNoteDeliveryError(null)
      onPartialNoteDelivered?.(trimmed)
    } catch (caught) {
      if (mountedRef.current) setNoteDeliveryError(sendErrorMessage(caught))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const settledDockActions = noteFailed ? (
    <NoteFailedDockButtons
      busy={busy}
      canRetry
      hasText={Boolean(noteText.trim())}
      shortcut={shortcut}
      doneLabel={t('workbench.stage.doneAfterNoteFailure')}
      retryLabel={t('workbench.stage.retryNote')}
      onDone={() => onDismissPartial?.()}
      onRetry={() => void retryFollowUpNote()}
    />
  ) : undefined

  // ---- Native single-layer Permission view (safe / risky / destructive) ----
  if (isNativePermission && toolLike && permission) {
    const options = permission.options
    const isDestructive = item.risk === 'destructive'
    const allowOnce =
      options.find((o) => o.kind === 'allow_once') ??
      options.find((o) => o.kind === 'allow_always' && !isDestructive) ??
      options[0] ??
      null
    const denyOption =
      options.find((o) => o.kind === 'reject_once') ??
      options.find((o) => o.kind === 'reject_always') ??
      null
    const extraAllow = !isDestructive
      ? (options.find(
          (o) =>
            o !== allowOnce &&
            o !== denyOption &&
            (o.id === KETTU_ALLOW_SESSION_OPTION_ID ||
              o.id === KETTU_ALLOW_BOT_MCP_OPTION_ID ||
              o.kind === 'allow_always'),
        ) ?? null)
      : null

    const toolKind = toolLike.toolKind
    const rawInput = toolLike.rawInput
    const toolTitle = toolLike.kind === 'tool' ? toolLike.title : toolLike.toolTitle
    const syntheticTool: Pick<ToolEntry, 'toolKind' | 'title' | 'locations' | 'rawInput'> = {
      toolKind,
      title: toolTitle,
      locations: toolLike.locations,
      rawInput,
    }
    const label = toolLabel(syntheticTool, item.projectPath)
    const command = label.kind === 'command' ? label.target : null
    const reason =
      permission.reason ?? (toolLike.kind === 'tool' ? toolLike.description : toolLike.reason)
    const extraContent =
      toolLike.kind === 'tool'
        ? toolLike.content.filter((c) => !(command && isCommandEcho(c, command)))
        : []

    const respond = (option: PermissionOption | null, hint: 'allowed' | 'denied') =>
      submitDecision(option, hint)

    const extraAllowLabel = extraAllow
      ? extraAllow.id === KETTU_ALLOW_SESSION_OPTION_ID
        ? t('workbench.stage.allowSession')
        : extraAllow.id === KETTU_ALLOW_BOT_MCP_OPTION_ID
          ? ts('permission.card.allowBotMcp')
          : extraAllow.kind === 'allow_always'
            ? t('workbench.stage.allowAlways')
            : plainOptionName(extraAllow.name)
      : null

    const primaryLabel =
      allowOnce?.kind === 'allow_once'
        ? t('workbench.stage.allowOnce')
        : allowOnce
          ? plainOptionName(allowOnce.name)
          : t('workbench.stage.allowOnce')

    return (
      <div className="k-ov-stage-shell" data-entry-id={item.entryId}>
        <div className="k-ov-stage-scroll">
          <div className="k-ov-stage-inner">
            {header}

            <ProtectedSurface surface="permission" scope="plain" elevated>
              {isDestructive && (
                <div className="k-ov-callout-danger" role="alert">
                  <Icon icon={Alert02Icon} size={16} />
                  <div>
                    <strong>{t('workbench.stage.destructiveTitle')}</strong>
                    <span>{t('workbench.stage.destructiveBody')}</span>
                  </div>
                </div>
              )}

              {reason && (
                <p className="k-ov-detail-lead" dir="auto">
                  {reason}
                </p>
              )}

              {command && previewsCommand(command) && (
                <div
                  className={isDestructive ? 'k-ov-cmd k-ov-cmd--danger' : 'k-ov-cmd'}
                  data-selectable=""
                >
                  <pre className="k-ov-mono">
                    <span className="k-ov-cmd__prompt" aria-hidden="true">
                      $
                    </span>
                    {command}
                  </pre>
                </div>
              )}

              {facts.length > 0 && <HomeFacts facts={facts} />}
            </ProtectedSurface>

            {lastMessage && (
              <div className="k-ov-quote">
                <div className="k-ov-quote__label">{t('inbox.itJustSaid')}</div>
                <p className="k-ov-quote__body" dir="auto">
                  {lastMessage}
                </p>
              </div>
            )}

            {extraContent.length > 0 && (
              <div className="k-ov-extra-content">
                {extraContent.map((content, idx) => (
                  <ContentBlock
                    key={`content:${idx}`}
                    sessionId={item.sessionId}
                    entryId={item.entryId}
                    index={idx}
                    content={content}
                    projectPath={item.projectPath}
                  />
                ))}
              </div>
            )}

            {!noteFailed && extraAllow && extraAllowLabel && (
              <div className="k-ov-inline-extra">
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  title={extraAllow.description}
                  onClick={() => void respond(extraAllow, 'allowed')}
                >
                  <Icon icon={Tick02Icon} size={13} />
                  <span>{extraAllowLabel}</span>
                </Button>
              </div>
            )}

            {settledOutcome !== null && noteDeliveryError && (
              <NoteNotDeliveredCallout
                title={
                  settledOutcome === 'denied'
                    ? t('workbench.stage.noteNotDeliveredDenied')
                    : t('workbench.stage.noteNotDeliveredApproved')
                }
                detail={noteDeliveryError}
              />
            )}

            {actionError && (
              <p role="alert" className="k-ov-inline-error">
                {actionError}
              </p>
            )}

            {contextChips}
          </div>
        </div>

        <div className="k-ov-dock-host">
          <ProtectedSurface surface="permission" scope="plain" elevated>
            <StageActionDock
              noteRef={replyRef}
              noteValue={noteText}
              notePlaceholder={t('workbench.stage.notePlaceholder')}
              noteDisabled={busy}
              onNoteChange={setNoteText}
              onNoteEnter={() =>
                void (noteFailed ? retryFollowUpNote() : respond(allowOnce, 'allowed'))
              }
              overrideActions={settledDockActions}
            >
              <Button
                variant="ghost"
                size="sm"
                aria-keyshortcuts="L"
                disabled={busy}
                onClick={onLater}
              >
                <span>{t('home.actions.later')}</span>
                <kbd className="k-ov-kbd">L</kbd>
              </Button>
              {denyOption && (
                <Button
                  variant="outline"
                  size="sm"
                  data-ov-secondary=""
                  disabled={busy}
                  onClick={() => void respond(denyOption, 'denied')}
                >
                  <span>{t('workbench.stage.deny')}</span>
                </Button>
              )}
              <Button
                variant={isDestructive ? 'destructive-outline' : 'default'}
                size="sm"
                data-ov-primary=""
                disabled={busy || !allowOnce}
                onClick={() => void respond(allowOnce, 'allowed')}
              >
                <span>{primaryLabel}</span>
                <kbd className="k-ov-kbd">{shortcut}</kbd>
              </Button>
            </StageActionDock>
          </ProtectedSurface>
        </div>
      </div>
    )
  }

  // ---- Native single-layer Plan Confirmation view ----
  if (isNativePlan && permission?.plan && planOptions) {
    const plan = permission.plan
    const diffLines = plan.previous ? planDiff(plan.previous, plan.markdown) : null
    const chosenOption =
      planOptions.choices.find((o) => o.id === effectivePlanChoice) ??
      planOptions.choices[0] ??
      null

    const submitPlan = (option: PermissionOption | null, hint: 'allowed' | 'denied') =>
      submitDecision(option, hint)

    return (
      <div className="k-ov-stage-shell" data-entry-id={item.entryId}>
        <div className="k-ov-stage-scroll">
          <div className="k-ov-stage-inner">
            {header}

            {diffLines && diffLines.length > 0 && (
              <div className="k-ov-plan-diff">
                <div className="k-ov-plan-diff__head">
                  <span>{ts('planCard.changesSince')}</span>
                </div>
                <div className="k-ov-plan-diff__list" data-selectable="">
                  {diffLines.map((line, idx) =>
                    line.kind === 'same' ? (
                      <div key={idx} className="k-ov-plan-step k-ov-plan-step--same">
                        <span className="k-ov-plan-step__sign" aria-hidden="true">
                          ·
                        </span>
                        <span>{ts('planCard.unchanged', { count: line.count })}</span>
                      </div>
                    ) : (
                      <div key={idx} className="k-ov-plan-step" data-kind={line.kind}>
                        <span className="k-ov-plan-step__sign" aria-hidden="true">
                          {line.kind === 'added' ? '+' : '−'}
                        </span>
                        <span dir="auto">{line.text}</span>
                      </div>
                    ),
                  )}
                </div>
              </div>
            )}

            <div className="k-ov-plan-body" data-selectable="">
              <Markdown markdown={plan.markdown} className="markdown-compact" />
            </div>

            {!noteFailed && planOptions.choices.length > 1 && (
              <div className="k-ov-plan-modes">
                <SegmentedControl
                  size="small"
                  value={effectivePlanChoice}
                  onChange={setPlanChoiceId}
                  segments={planOptions.choices.map((opt) => ({
                    value: opt.id,
                    label: plainOptionName(opt.name),
                    tooltip: opt.description,
                  }))}
                />
              </div>
            )}

            {settledOutcome !== null && noteDeliveryError && (
              <NoteNotDeliveredCallout
                title={
                  settledOutcome === 'denied'
                    ? t('workbench.stage.noteNotDeliveredPlanChanges')
                    : t('workbench.stage.noteNotDeliveredPlanApproved')
                }
                detail={noteDeliveryError}
              />
            )}

            {actionError && (
              <p role="alert" className="k-ov-inline-error">
                {actionError}
              </p>
            )}

            {contextChips}
          </div>
        </div>

        <div className="k-ov-dock-host">
          <ProtectedSurface surface="permission" scope="plain" elevated>
            <StageActionDock
              noteRef={replyRef}
              noteValue={noteText}
              notePlaceholder={t('workbench.stage.notePlaceholderPlan')}
              noteDisabled={busy}
              onNoteChange={setNoteText}
              onNoteEnter={() =>
                void (noteFailed
                  ? retryFollowUpNote()
                  : submitPlan(
                      noteText.trim() && planOptions.keepOption
                        ? planOptions.keepOption
                        : chosenOption,
                      noteText.trim() && planOptions.keepOption ? 'denied' : 'allowed',
                    ))
              }
              overrideActions={settledDockActions}
            >
              <Button
                variant="ghost"
                size="sm"
                aria-keyshortcuts="L"
                disabled={busy}
                onClick={onLater}
              >
                <span>{t('home.actions.later')}</span>
                <kbd className="k-ov-kbd">L</kbd>
              </Button>
              {planOptions.keepOption && (
                <Button
                  variant="outline"
                  size="sm"
                  data-ov-secondary=""
                  disabled={busy}
                  onClick={() => void submitPlan(planOptions.keepOption, 'denied')}
                >
                  <span>{t('workbench.stage.requestChanges')}</span>
                </Button>
              )}
              <Button
                variant="default"
                size="sm"
                data-ov-primary=""
                disabled={busy || !chosenOption}
                onClick={() => void submitPlan(chosenOption, 'allowed')}
              >
                <span>{t('workbench.stage.approvePlan')}</span>
                <kbd className="k-ov-kbd">{shortcut}</kbd>
              </Button>
            </StageActionDock>
          </ProtectedSurface>
        </div>
      </div>
    )
  }

  // ---- Embedded specialized interactive entries (Decision / Question / Form / Access / Step) ----
  const isDecision = item.entry.kind === 'decision'
  const decisionEntry =
    isDecision && liveEntry?.kind === 'decision'
      ? liveEntry
      : item.entry.kind === 'decision'
        ? item.entry
        : null

  return (
    <div className="k-ov-stage-shell" data-entry-id={item.entryId}>
      <div className="k-ov-stage-scroll">
        <div className="k-ov-stage-inner">
          {header}

          {lastMessage && (
            <div className="k-ov-quote">
              <div className="k-ov-quote__label">{t('inbox.itJustSaid')}</div>
              <p className="k-ov-quote__body" dir="auto">
                {lastMessage}
              </p>
            </div>
          )}

          <div
            data-kettu-slot="overview-card"
            className="ks-thread k-ov-card-host"
            data-inbox-card-host=""
            data-risk={item.risk ?? undefined}
            onCompositionStart={() => cardIme.onCompositionStart()}
            onCompositionEnd={() => cardIme.onCompositionEnd()}
            onBlur={() => cardIme.reset()}
            onClickCapture={(event) => {
              const btn = (event.target as HTMLElement | null)?.closest('button')
              if (!btn) return
              if (isDecision && !btn.closest('.ks-dec__actions')) return
              onMarkActed(buttonActionHint(event.target))
            }}
            onKeyDownCapture={(event) => {
              const action = resolveOverviewBlockingCardCaptureKey(event, {
                isDecision,
                imeGuard: cardIme,
              })
              if (action === 'acted') onMarkActed()
              else if (action === 'denied') onMarkActed('denied')
              else if (action === 'allowed') onMarkActed('allowed')
            }}
          >
            {decisionEntry ? (
              <DecisionFullCard
                sessionId={item.sessionId}
                entry={decisionEntry}
                agentName={agentDisplay}
                embedded
                hideHeaderStatus
                onEnlarge={onEnlarge}
              />
            ) : replica?.state?.byId[item.entryId] ? (
              <Entry
                sessionId={item.sessionId}
                entryId={item.entryId}
                projectPath={item.summary.projectPath}
                agentName={agentDisplay}
              />
            ) : replica?.status === 'error' ? (
              <div className="k-ov-card-fallback" role="alert">
                <p>{replica.error || t('inbox.loadFailed')}</p>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void reloadSession(item.sessionId)}
                >
                  {t('inbox.retry')}
                </Button>
              </div>
            ) : (
              <div
                className="k-ov-card-skeleton"
                aria-busy="true"
                aria-label={t('inbox.loadingCard')}
              >
                <Skeleton className="h-4 w-48" />
                <Skeleton className="h-12 w-full" />
                <Skeleton className="ml-auto h-7 w-40" />
              </div>
            )}
          </div>

          {contextChips}
        </div>
      </div>

      <StageActionDock
        noteRef={replyRef}
        noteValue={noteText}
        notePlaceholder={t('workbench.stage.notePlaceholder')}
        noteDisabled={busy}
        onNoteChange={setNoteText}
        onNoteEnter={async () => {
          const trimmed = noteText.trim()
          if (!trimmed || busy) return
          setBusy(true)
          try {
            await sendNote(item.sessionId, trimmed, noteArrived)
            setNoteText('')
            toast(t('home.replySentToast'))
          } catch (caught) {
            toast(sendErrorMessage(caught))
          } finally {
            setBusy(false)
          }
        }}
      >
        <Button variant="ghost" size="sm" aria-keyshortcuts="L" onClick={onLater}>
          <span>{t('home.actions.later')}</span>
          <kbd className="k-ov-kbd">L</kbd>
        </Button>
        {noteText.trim().length > 0 && (
          <Button
            variant="default"
            size="sm"
            disabled={busy}
            onClick={async () => {
              const trimmed = noteText.trim()
              if (!trimmed || busy) return
              setBusy(true)
              try {
                await sendNote(item.sessionId, trimmed, noteArrived)
                setNoteText('')
                toast(t('home.replySentToast'))
              } catch (caught) {
                toast(sendErrorMessage(caught))
              } finally {
                setBusy(false)
              }
            }}
          >
            <span>{t('home.actions.send')}</span>
          </Button>
        )}
      </StageActionDock>
    </div>
  )
}

/** Interactive body + sticky dock for a blocking workflow suggestion (`workflows.suggestion`). */
export function HomeBlockingSuggestionBody({
  item,
  header,
  contextChips,
  onMarkActed,
  onLater,
}: {
  item: InboxSuggestionItem
  header: ReactNode
  contextChips?: ReactNode
  onMarkActed: (hint?: 'allowed' | 'denied') => void
  onLater: () => void
}) {
  const { t } = useTranslation('overview')
  const live = useSuggestionsStore((s) => s.byId[item.suggestion.id] ?? item.suggestion)
  const agentDisplay = agentName(item.agentId, item.agentHostId)

  return (
    <div className="k-ov-stage-shell">
      <div className="k-ov-stage-scroll">
        <div className="k-ov-stage-inner">
          {header}
          <div
            data-kettu-slot="overview-card"
            className="ks-thread k-ov-card-host"
            data-inbox-card-host=""
            onClickCapture={(event) => {
              if ((event.target as HTMLElement | null)?.closest('button')) {
                onMarkActed(buttonActionHint(event.target))
              }
            }}
          >
            <WorkflowSuggestionCard card={live} hostId={item.hostId} agent={agentDisplay} />
          </div>
          {contextChips}
        </div>
      </div>

      <StageActionDock>
        <Button variant="ghost" size="sm" aria-keyshortcuts="L" onClick={onLater}>
          <span>{t('home.actions.later')}</span>
          <kbd className="k-ov-kbd">L</kbd>
        </Button>
      </StageActionDock>
    </div>
  )
}

/** Single-layer body + sticky dock for a blocking workflow task waiting directly on the user. */
export function HomeBlockingTaskBody({
  item,
  header,
  contextChips,
  onLater,
}: {
  item: InboxTaskItem
  header: ReactNode
  contextChips?: ReactNode
  onLater: () => void
}) {
  const { t } = useTranslation('overview')
  const facts = useRowFacts(item.row)
  const question = item.task.steps.find((step) => step.question)?.question
  const shortcut = formatShortcut('Mod+Enter')

  return (
    <div className="k-ov-stage-shell">
      <div className="k-ov-stage-scroll">
        <div className="k-ov-stage-inner">
          {header}
          <p className="k-ov-detail-lead" dir="auto">
            {facts.now}
          </p>
          {question && <Markdown markdown={question} className="markdown-compact" />}
          {contextChips}
        </div>
      </div>

      <StageActionDock>
        <Button variant="ghost" size="sm" aria-keyshortcuts="L" onClick={onLater}>
          <span>{t('home.actions.later')}</span>
          <kbd className="k-ov-kbd">L</kbd>
        </Button>
        <Button
          variant="default"
          size="sm"
          data-ov-primary=""
          onClick={() => openTask(item.task.id)}
        >
          <span>{t('detail.openTask')}</span>
          <kbd className="k-ov-kbd">{shortcut}</kbd>
        </Button>
      </StageActionDock>
    </div>
  )
}

/** Single-layer native view for a pending Bot worktree delivery in Overview's Decision Desk. */
export function NativeBotDeliveryDetail({
  request,
  header,
  contextChips,
  replyRef,
  onLater,
  onActed,
  onPinReview,
  onUnpinReview,
  onRecordPartial,
  onPartialNoteDelivered,
  onDismissPartial,
}: {
  request: BotRequest
  header: ReactNode
  contextChips?: ReactNode
  replyRef: RefObject<HTMLInputElement | HTMLTextAreaElement | null>
  onLater: () => void
  onActed: (action: BotDeliveryAction, note?: string, background?: boolean) => void
  onPinReview?: () => void
  onUnpinReview?: () => void
  onRecordPartial?: (
    action: BotDeliveryAction,
    failure?: { background?: boolean; warningTitle?: string; note?: string },
  ) => void
  onPartialNoteDelivered?: (note: string) => void
  onDismissPartial?: () => void
}) {
  const { t } = useTranslation('overview')
  const { t: tb } = useTranslation('bots')
  const [busy, setBusy] = useState(false)
  const [noteText, setNoteText] = useState('')
  const [settledAction, setSettledAction] = useState<BotDeliveryAction | null>(null)
  const [noteDeliveryError, setNoteDeliveryError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const botHomeHost = useBotsStore((s) => s.homes[request.botId] ?? null) ?? botHost(request.botId)
  const botHomeVersion = useProjectHostVersion(botHomeHost)
  const supportsDeliveryNote = hostSupportsBotDeliveryActionNote(
    botHomeVersion,
    botHomeHost !== null,
  )
  const delivery = request.delivery!
  const stuck = botDeliveryStuck(delivery)
  const waits = botDeliveryWaits(delivery)
  const shortcut = formatShortcut('Mod+Enter')
  const noteFailed = settledAction !== null && noteDeliveryError !== null
  const canRetryNote =
    settledAction !== null && settledAction !== 'discard' && Boolean(request.sessionId)
  const deliveryFailedTitle = (action: BotDeliveryAction) =>
    action === 'discard'
      ? t('workbench.stage.noteNotDeliveredDiscard')
      : t('workbench.stage.noteNotDeliveredDelivery')

  const runAction = async (action: BotDeliveryAction) => {
    if (busy || settledAction !== null) return
    setBusy(true)
    setNoteDeliveryError(null)
    const note = noteText.trim()
    const noteInAction = Boolean(note && action !== 'discard' && supportsDeliveryNote)
    if (note) onPinReview?.()
    let answered: boolean
    try {
      answered = await answerDelivery(request, action, noteInAction ? note : undefined)
    } catch (caught) {
      if (mountedRef.current) {
        if (note) onUnpinReview?.()
        setBusy(false)
      }
      toast(errorMessage(caught), undefined, { tone: 'warning' })
      return
    }
    if (!answered) {
      if (mountedRef.current) {
        if (note) onUnpinReview?.()
        setBusy(false)
      }
      return
    }
    if (mountedRef.current) setSettledAction(action)
    const updated = useBotsStore.getState().requestsById[request.id]
    const deliveredWithAction = Boolean(
      noteInAction &&
      updated?.delivery?.cleanedAt === undefined &&
      !(updated?.delivery && botDeliveryMerged(updated.delivery)),
    )
    if (!note || deliveredWithAction) {
      const background = !mountedRef.current
      if (!background) {
        setNoteText('')
        onUnpinReview?.()
        setBusy(false)
      }
      onActed(action, note || undefined, background)
      return
    }
    if (action === 'discard' || !request.sessionId) {
      if (!mountedRef.current) {
        onRecordPartial?.(action, {
          background: true,
          warningTitle: deliveryFailedTitle(action),
          note,
        })
        return
      }
      setNoteDeliveryError(
        action === 'discard'
          ? t('workbench.stage.noteDiscardUnsupportedReason')
          : t('workbench.stage.noteNoSessionReason'),
      )
      onRecordPartial?.(action)
      setBusy(false)
      return
    }
    try {
      await sendNote(request.sessionId, note)
      const background = !mountedRef.current
      if (!background) {
        setNoteText('')
        onUnpinReview?.()
      }
      onActed(action, note, background)
    } catch (caught) {
      if (!mountedRef.current) {
        onRecordPartial?.(action, {
          background: true,
          warningTitle: deliveryFailedTitle(action),
          note,
        })
        return
      }
      setNoteDeliveryError(sendErrorMessage(caught))
      onRecordPartial?.(action)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const retryDeliveryNote = async () => {
    if (busy || !canRetryNote || !request.sessionId) return
    const trimmed = noteText.trim()
    if (!trimmed) return
    setBusy(true)
    try {
      await sendNote(request.sessionId, trimmed)
      if (!mountedRef.current) return
      setNoteText('')
      setNoteDeliveryError(null)
      onPartialNoteDelivered?.(trimmed)
    } catch (caught) {
      if (mountedRef.current) setNoteDeliveryError(sendErrorMessage(caught))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const facts: { label: string; value: string; mono?: boolean }[] = []
  if ((delivery.files ?? 0) > 0) {
    facts.push({
      label: t('workbench.stage.botDeliveryStats'),
      value: `+${delivery.added ?? 0} −${delivery.removed ?? 0} · ${t('workbench.stage.botDeliveryFiles', { count: delivery.files ?? 0 })}`,
      mono: true,
    })
  }
  if (delivery.base) {
    facts.push({
      label: t('workbench.stage.botDeliveryBase'),
      value: delivery.base,
      mono: true,
    })
  }
  if (delivery.rule) {
    facts.push({
      label: tb('delivery.ruleLabel'),
      value: delivery.rule,
    })
  }

  const primaryAction: BotDeliveryAction =
    delivery.held && !waits ? 'continue' : delivery.base ? 'merge' : 'push_pr'
  const primaryLabel =
    primaryAction === 'continue'
      ? t('workbench.stage.botDeliveryContinue')
      : primaryAction === 'merge'
        ? delivery.base
          ? t('workbench.stage.botDeliveryMerge', { base: deliveryBaseName(delivery.base) })
          : t('workbench.stage.botDeliveryMergeAny')
        : t('workbench.stage.botDeliveryPushPr')

  return (
    <div className="k-ov-stage-shell">
      <div className="k-ov-stage-scroll">
        <div className="k-ov-stage-inner">
          {header}

          {stuck && (
            <div className="k-ov-callout-danger" role="alert">
              <Icon icon={Alert02Icon} size={16} />
              <div>
                <strong>
                  {t('workbench.stage.botDeliveryStuck', { project: request.projectName })}
                </strong>
              </div>
            </div>
          )}

          <p className="k-ov-detail-lead" dir="auto">
            {delivery.summary}
          </p>

          {delivery.held && !waits ? (
            <p className="k-ov-nonblocking-hint">{t('workbench.stage.botDeliveryHeld')}</p>
          ) : !delivery.rule || !botDeliveryHasSteps(delivery) ? (
            <p className="k-ov-nonblocking-hint">{t('workbench.stage.botDeliveryNoRule')}</p>
          ) : null}

          {delivery.checks.length > 0 && (
            <div className="k-ov-checks-strip">
              {delivery.checks.map((check) => (
                <span key={check.name} className="k-ov-check-item">
                  <span
                    className="k-ov-dot"
                    data-tone={check.ok ? 'ok' : 'danger'}
                    aria-hidden="true"
                  />
                  <span>
                    {check.count !== undefined ? `${check.name} (${check.count})` : check.name}
                  </span>
                </span>
              ))}
              {(delivery.checksMs ?? 0) > 0 && (
                <span className="k-ov-check-item k-ov-mono">
                  {shortDuration(delivery.checksMs ?? 0)}
                </span>
              )}
            </div>
          )}

          {facts.length > 0 && <HomeFacts facts={facts} />}

          {!noteFailed && waits && delivery.base && (
            <div className="k-ov-inline-extra">
              <Button
                variant="outline"
                size="xs"
                disabled={busy}
                onClick={() => void runAction('push_pr')}
              >
                <Icon icon={GitPullRequestIcon} size={13} />
                <span>{t('workbench.stage.botDeliveryPushPr')}</span>
              </Button>
            </div>
          )}

          {settledAction !== null && noteDeliveryError && (
            <NoteNotDeliveredCallout
              title={
                settledAction === 'discard'
                  ? t('workbench.stage.noteNotDeliveredDiscard')
                  : t('workbench.stage.noteNotDeliveredDelivery')
              }
              detail={noteDeliveryError}
            />
          )}

          {contextChips}
        </div>
      </div>

      <StageActionDock
        noteRef={replyRef}
        noteValue={noteText}
        notePlaceholder={t('workbench.stage.notePlaceholder')}
        noteDisabled={busy}
        onNoteChange={setNoteText}
        onNoteEnter={
          noteFailed
            ? canRetryNote
              ? () => void retryDeliveryNote()
              : undefined
            : () => void runAction(primaryAction)
        }
        overrideActions={
          noteFailed ? (
            <NoteFailedDockButtons
              busy={busy}
              canRetry={canRetryNote}
              hasText={Boolean(noteText.trim())}
              shortcut={shortcut}
              doneLabel={t('workbench.stage.doneAfterNoteFailure')}
              retryLabel={t('workbench.stage.retryNote')}
              onDone={() => onDismissPartial?.()}
              onRetry={() => void retryDeliveryNote()}
            />
          ) : undefined
        }
      >
        <Button variant="ghost" size="sm" aria-keyshortcuts="L" disabled={busy} onClick={onLater}>
          <span>{t('home.actions.later')}</span>
          <kbd className="k-ov-kbd">L</kbd>
        </Button>
        <Button
          variant="outline"
          size="sm"
          data-ov-secondary=""
          disabled={busy}
          onClick={() => void runAction('discard')}
        >
          <Icon icon={Delete02Icon} size={13} />
          <span>{t('workbench.stage.botDeliveryDiscard')}</span>
        </Button>
        <DeliveryMergeButton
          variant="default"
          size="sm"
          data-ov-primary=""
          className="max-w-60"
          disabled={busy}
          onClick={() => void runAction(primaryAction)}
          base={primaryAction === 'merge' ? delivery.base : null}
          icon={
            <Icon
              icon={
                primaryAction === 'continue'
                  ? PlayIcon
                  : primaryAction === 'merge'
                    ? GitMergeIcon
                    : GitPullRequestIcon
              }
              size={13}
            />
          }
          label={primaryLabel}
        >
          <kbd className="k-ov-kbd">{shortcut}</kbd>
        </DeliveryMergeButton>
      </StageActionDock>
    </div>
  )
}

/** Batch approval pane strictly for selected safe permissions (`Allow all once` / `Deny all`). */
export function HomeBatchDetail({
  picked,
  allBlocking,
  busy,
  error,
  onRemove,
  onClear,
  onRespond,
}: {
  picked: readonly InboxEntryItem[]
  allBlocking: readonly InboxRequestItem[]
  busy: boolean
  error: string | null
  onRemove: (key: string) => void
  onClear: () => void
  onRespond: (decision: 'allow' | 'deny') => void
}) {
  const { t } = useTranslation('overview')
  const { t: ts } = useTranslation('sidebar')
  const hostName = useHostName()
  const destructive = allBlocking.find(
    (item) => item.requestKind === 'permission' && item.risk === 'destructive',
  )
  const hasSkipped = allBlocking.some((item) => !item.batchEligible)
  const shortcut = formatShortcut('Mod+Enter')

  return (
    <div className="k-ov-stage-shell" aria-label={t('inbox.batch.title', { count: picked.length })}>
      <div className="k-ov-stage-scroll">
        <div className="k-ov-stage-inner">
          <div className="k-ov-detail-kicker">
            <span className="k-ov-pill" data-tone="wait">
              {t('inbox.batch.label')}
            </span>
          </div>
          <h2 className="k-ov-detail-title">{t('inbox.batch.title', { count: picked.length })}</h2>
          <p className="k-ov-detail-lead">{t('inbox.batch.why')}</p>

          <div className="k-ov-batch-list">
            {picked.map((item) => {
              const project = item.summary.scratch
                ? ts('project.noProject')
                : basename(hostPath(item.projectPath))
              const remoteHost = item.hostId !== null ? hostName(item.hostId) : null
              return (
                <div key={item.key} className="k-ov-batch-item">
                  <AgentMark agent={item.agentId} size={15} hostId={item.agentHostId} />
                  <div className="k-ov-batch-item__text">
                    <code className="k-ov-mono">{item.title}</code>
                    <div className="k-ov-batch-item__meta">
                      <span>
                        {item.subtitleSession}
                        {project ? `${t('separator')}${project}` : ''}
                      </span>
                      {remoteHost && (
                        <span className="k-ov-host-tag">
                          <Icon icon={ComputerIcon} size={10} />
                          <span>{remoteHost}</span>
                        </span>
                      )}
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    title={t('inbox.batch.remove')}
                    aria-label={t('inbox.batch.remove')}
                    disabled={busy}
                    onClick={() => onRemove(item.key)}
                  >
                    <Icon icon={Cancel01Icon} size={12} />
                  </Button>
                </div>
              )
            })}
          </div>

          {hasSkipped && (
            <p className="k-ov-batch-skip">
              <Icon icon={InformationCircleIcon} size={14} />
              <span>
                {destructive
                  ? t('inbox.batch.skipDestructive', { command: destructive.title })
                  : t('inbox.batch.skipOther')}
              </span>
            </p>
          )}

          {error && (
            <p role="alert" className="k-ov-inline-error">
              {error}
            </p>
          )}
        </div>
      </div>

      <StageActionDock
        leftSlot={
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClear}>
            <span>{t('inbox.batch.clearSelection')}</span>
          </Button>
        }
      >
        <Button variant="outline" size="sm" disabled={busy} onClick={() => onRespond('deny')}>
          <span>{t('inbox.batch.denyAll')}</span>
        </Button>
        <Button
          variant="default"
          size="sm"
          data-ov-primary=""
          disabled={busy}
          onClick={() => onRespond('allow')}
        >
          <span>{t('inbox.batch.allowAllOnce')}</span>
          <kbd className="k-ov-kbd">{shortcut}</kbd>
        </Button>
      </StageActionDock>
    </div>
  )
}
