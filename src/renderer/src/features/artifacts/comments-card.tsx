import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  CheckListIcon,
  Comment01Icon,
  Delete02Icon,
  FilterHorizontalIcon,
  Location01Icon,
  MoreHorizontalIcon,
  RotateLeft01Icon,
  SentIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isPending, type ArtifactComment, type CommentThread } from '@shared/artifact-comments'
import type { VersionSummary } from '@shared/artifacts'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { longAgo } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { pageGlide } from '@renderer/lib/row-glide'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { anchorLabel } from './anchors'
import {
  CommentSendError,
  retrySendOperation,
  sendThreads,
  type CommentsArtifact,
  type CommentSendOperation,
} from './comment-send'
import {
  openOrder,
  pruneSelection,
  runBatchThreadOp,
  selectAllVisible,
  selectionSummary,
  threadNumbers,
  threadRowMenuKinds,
  threadState,
  toggleThreadSelection,
  type BatchThreadOpResult,
  type ThreadState,
} from './comment-threads'
import { NEW_SESSION, useTargetName, type SendTargets } from './send-targets'
import { ToMenu } from './send-to'
import { CardHead } from './tool-parts'

const glideThreads = pageGlide('.k-vt-row', '[data-selected], [data-checked]')

const EMPTY_SELECTION: ReadonlySet<string> = new Set()

/** A thread's state as a small tinted tag. */
export function StateTag({ state }: { state: ThreadState }) {
  const { t } = useTranslation('artifacts')
  const tone =
    state.kind === 'notSent'
      ? 'warning'
      : state.kind === 'needsReply'
        ? 'info'
        : state.kind === 'gone'
          ? 'danger'
          : state.kind === 'resolved'
            ? 'success'
            : 'neutral'
  const label =
    state.kind === 'resolved'
      ? state.version === null
        ? t('comments.state.resolved')
        : t('comments.state.resolvedIn', { version: state.version })
      : t(`comments.state.${state.kind}`)
  return (
    <span className="k-vt-tag" data-tone={tone}>
      {label}
    </span>
  )
}

/** Who wrote a comment, the user or the agent of the session that wrote it: its mark and name. */
export function Writer({
  comment,
  mark = true,
  name = true,
}: {
  comment: ArtifactComment
  mark?: boolean
  name?: boolean
}) {
  const { t } = useTranslation('artifacts')
  const session = useSessionsStore((s) =>
    comment.author.session ? (s.byId[comment.author.session] ?? null) : null,
  )
  const label =
    comment.author.session === null
      ? t('comments.you')
      : session
        ? agentName(session.agentId, hostOfSession(session))
        : t('comments.agent')
  return (
    <>
      {mark &&
        (session ? (
          <AgentMark agent={session.agentId} size={14} hostId={hostOfSession(session)} />
        ) : comment.author.session === null ? (
          <span aria-hidden className="k-vt-you" />
        ) : (
          <span aria-hidden className="k-vt-unknown" />
        ))}
      {name && <b>{label}</b>}
    </>
  )
}

/** The pin's number as the card shows it beside a row. */
function PinChip({ n, state }: { n: number; state: ThreadState }) {
  const kind = state.kind === 'resolved' ? 'done' : state.kind === 'gone' ? 'lost' : undefined
  return (
    <span className="k-vt-pinchip" data-kind={kind}>
      {kind === 'done' ? <Icon icon={Tick02Icon} size={12} stroke={2.2} /> : n}
    </span>
  )
}

type Tab = 'open' | 'resolved'

/**
 * The Comments card: the open threads, those asking back first, and the resolved ones in a tab of
 * their own; the unsent ones go together from its foot to one session.
 */
export function CommentsCard({
  artifact,
  threads,
  error,
  versions,
  targets,
  target,
  onTarget,
  selected,
  tab,
  onTab,
  pageFiles,
  onFocus,
  canResolve = true,
  onResolve,
  onResolveBatch,
  onDelete = null,
  onDeleteBatch = null,
  selecting: selectingProp,
  onSelectingChange,
  hint,
  emptyText,
}: {
  artifact: CommentsArtifact
  threads: CommentThread[] | null
  error: string | null
  versions: readonly VersionSummary[] | null
  targets: SendTargets
  target: string
  onTarget: (target: string) => void
  /** The thread whose row is picked, and whose pin is lit. */
  selected: string | null
  tab: Tab
  onTab: (tab: Tab) => void
  /** The files of the page on screen, for This page; null where there is one page. */
  pageFiles: ReadonlySet<string> | null
  onFocus: (thread: CommentThread) => void
  /** Whether the artifact allows resolving or reopening threads; false in Recently deleted. */
  canResolve?: boolean
  /** Marks a thread resolved or reopens it; falls back to calling the host directly. */
  onResolve?: (thread: CommentThread, resolved: boolean) => void
  /** Marks multiple threads resolved or reopens them in one batch action; falls back to host calls. */
  onResolveBatch?: (
    threads: readonly CommentThread[],
    resolved: boolean,
  ) => Promise<BatchThreadOpResult | void> | void
  /** Requests deleting a thread with confirmation; null when unavailable. */
  onDelete?: ((thread: CommentThread) => void) | null
  /** Requests deleting multiple threads with confirmation; null when unavailable. */
  onDeleteBatch?:
    | ((
        threads: readonly CommentThread[],
        onDeleted?: (removedIds: readonly string[]) => void,
      ) => void)
    | null
  /** Controlled multi-select mode; manages internal state when omitted. */
  selecting?: boolean
  /** Called whenever multi-select mode enters or exits. */
  onSelectingChange?: (selecting: boolean) => void
  /** What a click on the content does, under the title. */
  hint: string
  /** What the empty card says, for the kind shown. */
  emptyText: string
}) {
  const { t } = useTranslation(['artifacts', 'common'])
  const [onlyPage, setOnlyPage] = useState(false)
  const [onlyUnsent, setOnlyUnsent] = useState(false)
  const [ownSelecting, setOwnSelecting] = useState(false)
  const scope = `${artifact.id}:${tab}`
  const [selectionState, setSelectionState] = useState<{
    scope: string
    ids: ReadonlySet<string>
    anchorId: string | null
  }>({ scope, ids: EMPTY_SELECTION, anchorId: null })
  const [resolvingBatch, setResolvingBatch] = useState(false)
  const [batchError, setBatchError] = useState<string | null>(null)

  const all = useMemo(() => threads ?? [], [threads])
  const numbers = useMemo(() => threadNumbers(all), [all])
  const open = useMemo(() => openOrder(all), [all])
  const resolved = useMemo(
    () =>
      all
        .filter((thread) => thread.resolvedAt !== null)
        .toSorted((a, b) => b.resolvedAt! - a.resolvedAt!),
    [all],
  )
  const pending = open.filter(isPending)
  const list = useMemo(() => {
    const onPage = (thread: CommentThread) =>
      !onlyPage || !pageFiles || pageFiles.has(thread.anchor.path)
    return (tab === 'open' ? open.filter((th) => !onlyUnsent || isPending(th)) : resolved).filter(
      onPage,
    )
  }, [tab, open, resolved, onlyUnsent, onlyPage, pageFiles])

  const rawSelecting = selectingProp ?? ownSelecting
  const setSelecting = useCallback(
    (next: boolean) => {
      if (selectingProp === undefined) setOwnSelecting(next)
      onSelectingChange?.(next)
    },
    [selectingProp, onSelectingChange],
  )
  const canBatchDelete = onDeleteBatch !== null
  const canSelectTab = tab === 'open' || canResolve || canBatchDelete
  const isSelecting = rawSelecting && all.length > 0 && canSelectTab

  const scopedSelection =
    selectionState.scope === scope
      ? selectionState
      : { scope, ids: EMPTY_SELECTION, anchorId: null }
  const visibleIds = useMemo(() => list.map((thread) => thread.id), [list])
  const activeSelectedIds = useMemo(
    () => (isSelecting ? pruneSelection(scopedSelection.ids, visibleIds) : EMPTY_SELECTION),
    [isSelecting, scopedSelection.ids, visibleIds],
  )
  const selectedThreads = useMemo(
    () => list.filter((thread) => activeSelectedIds.has(thread.id)),
    [list, activeSelectedIds],
  )
  const summary = useMemo(
    () => selectionSummary(visibleIds, activeSelectedIds),
    [visibleIds, activeSelectedIds],
  )

  const box = useRef<HTMLDivElement>(null)
  useEffect(() => glideThreads(box.current), [])
  useEffect(() => {
    if (!selected) return
    box.current
      ?.querySelector(`[data-thread="${selected}"]`)
      ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [selected])

  const [sending, setSending] = useState<{
    artifactId: string
    ids: string[]
    target: string
  } | null>(null)
  const [failed, setFailed] = useState<{
    artifactId: string
    op: CommentSendOperation
    error: string
  } | null>(null)
  const activeSending = sending?.artifactId === artifact.id ? sending : null
  const activeFailed = failed?.artifactId === artifact.id ? failed : null
  const batchBusy = !!activeSending || resolvingBatch
  const name = useTargetName()
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  const artifactIdRef = useRef(artifact.id)
  useEffect(() => {
    artifactIdRef.current = artifact.id
  }, [artifact.id])

  const exitSelectMode = useCallback(() => {
    setSelectionState({ scope, ids: EMPTY_SELECTION, anchorId: null })
    setBatchError(null)
    setFailed(null)
    setSelecting(false)
  }, [scope, setSelecting])

  const enterSelectMode = useCallback(() => {
    setSelectionState({ scope, ids: EMPTY_SELECTION, anchorId: null })
    setBatchError(null)
    setFailed(null)
    setSelecting(true)
  }, [scope, setSelecting])

  const toggleSelectMode = () => {
    if (isSelecting) exitSelectMode()
    else enterSelectMode()
  }

  const handleTabChange = (next: Tab) => {
    setSelectionState({ scope: `${artifact.id}:${next}`, ids: EMPTY_SELECTION, anchorId: null })
    setBatchError(null)
    setFailed(null)
    onTab(next)
  }

  const toggleRow = (threadId: string, shiftKey: boolean) => {
    if (batchBusy) return
    setBatchError(null)
    setFailed(null)
    const next = toggleThreadSelection(
      activeSelectedIds,
      visibleIds,
      threadId,
      scopedSelection.anchorId,
      shiftKey,
    )
    setSelectionState({ scope, ids: next.selected, anchorId: next.anchorId })
  }

  const selectAll = () => {
    if (batchBusy) return
    setBatchError(null)
    setFailed(null)
    setSelectionState({
      scope,
      ids: selectAllVisible(visibleIds),
      anchorId: visibleIds.at(-1) ?? null,
    })
  }

  const clearSelection = () => {
    if (batchBusy) return
    setBatchError(null)
    setFailed(null)
    setSelectionState({ scope, ids: EMPTY_SELECTION, anchorId: null })
  }

  const runSend = (
    artifactId: string,
    ids: readonly string[],
    sendTarget: string,
    promise: Promise<'sent' | 'drafted'>,
    options?: { exitOnSuccess?: boolean; fallbackOp?: CommentSendOperation },
  ) => {
    setSending({ artifactId, ids: [...ids], target: sendTarget })
    setFailed(null)
    setBatchError(null)
    promise
      .then(
        () => {
          if (!aliveRef.current || artifactIdRef.current !== artifactId) return
          if (options?.exitOnSuccess) exitSelectMode()
        },
        (reason: unknown) => {
          if (!aliveRef.current || artifactIdRef.current !== artifactId) return
          const op = reason instanceof CommentSendError ? reason.operation : options?.fallbackOp
          const rawError = reason instanceof CommentSendError ? reason.cause : reason
          if (op) {
            setFailed({ artifactId, op, error: sendErrorMessage(rawError) })
          } else {
            setBatchError(sendErrorMessage(rawError))
          }
        },
      )
      .finally(() => {
        if (!aliveRef.current) return
        setSending((current) => (current?.artifactId === artifactId ? null : current))
      })
  }

  const send = (batch: readonly CommentThread[], options?: { exitOnSuccess?: boolean }) => {
    if (batch.length === 0 || activeSending || resolvingBatch) return
    const ids = batch.map((thread) => thread.id)
    runSend(artifact.id, ids, target, sendThreads(artifact, batch, target), options)
  }

  const retryFailed = (options?: { exitOnSuccess?: boolean }) => {
    if (!activeFailed || activeSending || resolvingBatch) return
    const { op } = activeFailed
    const effectiveTarget = op.enqueued === 'sent' ? op.target : target
    const switchedBeforeEnqueue = op.enqueued === null && target !== op.target
    const retryThreads = switchedBeforeEnqueue
      ? open.filter((th) => op.threadIds.includes(th.id))
      : undefined
    if (switchedBeforeEnqueue && retryThreads && retryThreads.length === 0) {
      setFailed(null)
      return
    }
    runSend(
      artifact.id,
      retryThreads ? retryThreads.map((th) => th.id) : op.threadIds,
      effectiveTarget,
      retrySendOperation(op, {
        nextTarget: target,
        artifact,
        threads: retryThreads,
      }),
      { ...options, fallbackOp: op },
    )
  }

  const runBatchResolve = (nextResolved: boolean) => {
    if (selectedThreads.length === 0 || batchBusy || !canResolve) return
    const batch = selectedThreads
    setResolvingBatch(true)
    setBatchError(null)
    setFailed(null)
    const run = onResolveBatch
      ? Promise.resolve(onResolveBatch(batch, nextResolved))
      : runBatchThreadOp(
          batch,
          (thread) =>
            host('artifacts.resolve', {
              id: artifact.id,
              threadId: thread.id,
              resolved: nextResolved,
            }).then(() => undefined),
          errorMessage,
        )
    run
      .then(
        (result) => {
          if (!result || result.failedIds.length === 0) {
            if (!onResolveBatch && !nextResolved) onTab('open')
            exitSelectMode()
            return
          }
          const remaining = new Set(result.failedIds)
          setSelectionState({ scope, ids: remaining, anchorId: null })
          if (result.firstError !== null) {
            setBatchError(
              result.succeededIds.length > 0
                ? t('comments.resolveBatchPartial', {
                    done: result.succeededIds.length,
                    total: batch.length,
                    error: result.firstError,
                  })
                : t('comments.resolveFailed', { error: result.firstError }),
            )
          }
        },
        (reason: unknown) =>
          setBatchError(t('comments.resolveFailed', { error: errorMessage(reason) })),
      )
      .finally(() => setResolvingBatch(false))
  }

  const requestBatchDelete = () => {
    if (selectedThreads.length === 0 || batchBusy || !onDeleteBatch) return
    setBatchError(null)
    const pendingIds = new Set(selectedThreads.map((thread) => thread.id))
    onDeleteBatch(selectedThreads, (removedIds) => {
      if (removedIds.length === 0) return
      const removed = new Set(removedIds)
      for (const id of removed) pendingIds.delete(id)
      setSelectionState((prev) => {
        if (prev.scope !== scope) return prev
        const next = new Set<string>()
        for (const id of prev.ids) {
          if (!removed.has(id)) next.add(id)
        }
        return {
          scope,
          ids: next,
          anchorId: prev.anchorId && !removed.has(prev.anchorId) ? prev.anchorId : null,
        }
      })
      if (pendingIds.size === 0) exitSelectMode()
    })
  }

  let body: React.ReactNode
  if (error && !threads) body = <p className="k-av-error k-vt-pad">{error}</p>
  else if (!threads) {
    body = (
      <div aria-busy className="k-av-side__wait k-vt-pad">
        <Skeleton className="h-16 w-full rounded-xl" />
        <Skeleton className="h-16 w-full rounded-xl" />
      </div>
    )
  } else if (all.length === 0) {
    body = (
      <div className="k-vt-empty">
        <Icon icon={Comment01Icon} size={20} />
        <b>{t('comments.emptyTitle')}</b>
        <p>{emptyText}</p>
      </div>
    )
  } else if (list.length === 0) {
    body = (
      <p className="k-vt-none">
        {tab === 'resolved'
          ? t('comments.noneResolved')
          : onlyUnsent
            ? t('comments.allSentList')
            : t('comments.noneOpen')}
      </p>
    )
  } else {
    const resolveThread = (thread: CommentThread, nextResolved: boolean) => {
      if (onResolve) {
        onResolve(thread, nextResolved)
        return
      }
      void host('artifacts.resolve', {
        id: artifact.id,
        threadId: thread.id,
        resolved: nextResolved,
      }).then(() => {
        if (!nextResolved) onTab('open')
      })
    }
    body = list.map((thread) => {
      const kinds = isSelecting
        ? []
        : threadRowMenuKinds(thread, tab, {
            canResolve,
            canDelete: onDelete !== null,
          })
      const menuItems: MenuItem[] = kinds.map((kind) => {
        switch (kind) {
          case 'locate':
            return {
              label: t('comments.locate'),
              icon: Location01Icon,
              onSelect: () => onFocus(thread),
            }
          case 'view':
            return {
              label: t('comments.viewThread'),
              icon: Comment01Icon,
              onSelect: () => onFocus(thread),
            }
          case 'sendOnly':
            return {
              label: t('comments.sendOnly'),
              icon: SentIcon,
              onSelect: () => send([thread]),
            }
          case 'sendAgain':
            return {
              label: t('comments.sendAgain'),
              icon: SentIcon,
              onSelect: () => send([thread]),
            }
          case 'resolve':
            return {
              label: t('comments.resolve'),
              icon: Tick02Icon,
              onSelect: () => resolveThread(thread, true),
            }
          case 'reopen':
            return {
              label: t('comments.reopen'),
              icon: RotateLeft01Icon,
              onSelect: () => resolveThread(thread, false),
            }
          case 'delete':
            return {
              label: t('comments.delete'),
              icon: Delete02Icon,
              danger: true,
              divider: true,
              onSelect: () => onDelete?.(thread),
            }
        }
      })
      return (
        <ThreadRow
          key={thread.id}
          thread={thread}
          n={numbers.get(thread.id) ?? 0}
          state={threadState(thread, versions)}
          selected={!isSelecting && thread.id === selected}
          selecting={isSelecting}
          checked={activeSelectedIds.has(thread.id)}
          selectionDisabled={batchBusy}
          compact={tab === 'resolved'}
          onFocus={() => onFocus(thread)}
          onToggleSelect={(shiftKey) => toggleRow(thread.id, shiftKey)}
          menuItems={menuItems}
          onResolve={
            !isSelecting && tab === 'open' && canResolve ? () => resolveThread(thread, true) : null
          }
          onReopen={
            !isSelecting && tab === 'resolved' && canResolve
              ? () => resolveThread(thread, false)
              : null
          }
        />
      )
    })
  }

  return (
    <aside
      aria-label={t('comments.title')}
      className="k-av-side k-vt-card"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !isSelecting || event.defaultPrevented) return
        event.preventDefault()
        exitSelectMode()
      }}
    >
      <CardHead icon={Comment01Icon} title={t('comments.title')} sub={hint} />
      {all.length > 0 && (
        <div className="k-vt-bar">
          <SegmentedControl<Tab>
            aria-label={t('comments.title')}
            variant="tray"
            size="sm"
            kind="tabs"
            value={tab}
            onChange={handleTabChange}
            options={[
              { value: 'open', label: t('comments.open'), count: open.length },
              { value: 'resolved', label: t('comments.resolvedTab') },
            ]}
          />
          <span className="k-vt-bar__acts">
            {canSelectTab && (
              <button
                type="button"
                aria-label={isSelecting ? t('comments.exitSelectMode') : t('comments.selectMode')}
                title={isSelecting ? t('comments.exitSelectMode') : t('comments.selectMode')}
                aria-pressed={isSelecting}
                data-on={isSelecting || undefined}
                disabled={list.length === 0 && !isSelecting}
                onClick={toggleSelectMode}
                className="k-vt-icon k-vt-select-toggle"
              >
                <Icon icon={CheckListIcon} size={15} />
              </button>
            )}
            <Dropdown
              align="end"
              items={[
                ...(pageFiles
                  ? [
                      {
                        label: t('comments.allPages'),
                        checked: !onlyPage,
                        onSelect: () => setOnlyPage(false),
                      },
                      {
                        label: t('comments.thisPage'),
                        checked: onlyPage,
                        onSelect: () => setOnlyPage(true),
                      },
                    ]
                  : []),
                {
                  label: t('comments.unsentOnly'),
                  checked: onlyUnsent,
                  divider: !!pageFiles,
                  disabled: tab !== 'open',
                  onSelect: () => setOnlyUnsent((on) => !on),
                },
              ]}
              trigger={({ open: menuOpen, toggle }) => (
                <button
                  type="button"
                  aria-label={t('comments.filter')}
                  title={t('comments.filter')}
                  aria-expanded={menuOpen}
                  data-on={onlyPage || onlyUnsent || undefined}
                  onClick={toggle}
                  className="k-vt-icon k-vt-filter"
                >
                  <Icon icon={FilterHorizontalIcon} size={15} />
                </button>
              )}
            />
          </span>
        </div>
      )}
      {isSelecting && (
        <div className="k-vt-selbar">
          <span className="k-vt-selbar__lead">
            <Checkbox
              data-select-all=""
              checked={summary.allSelected}
              indeterminate={summary.someSelected}
              disabled={list.length === 0 || batchBusy}
              aria-label={
                summary.allSelected ? t('comments.clearSelection') : t('comments.selectAll')
              }
              onCheckedChange={() => {
                if (summary.allSelected) clearSelection()
                else selectAll()
              }}
            />
            <span className="k-vt-selbar__count">
              {summary.count > 0
                ? t('comments.selectedCount', { count: summary.count })
                : t('comments.selectNone')}
            </span>
          </span>
          <span className="k-vt-selbar__acts">
            {summary.count > 0 && summary.allSelected ? (
              <button
                type="button"
                disabled={batchBusy}
                onClick={clearSelection}
                className="k-vt-selbar__btn"
              >
                {t('comments.clearSelection')}
              </button>
            ) : list.length > 0 ? (
              <button
                type="button"
                disabled={batchBusy}
                onClick={selectAll}
                className="k-vt-selbar__btn"
              >
                {t('comments.selectAll')}
              </button>
            ) : null}
            {summary.count > 0 && !summary.allSelected && (
              <button
                type="button"
                disabled={batchBusy}
                onClick={clearSelection}
                className="k-vt-selbar__btn"
              >
                {t('comments.clearSelection')}
              </button>
            )}
            <button
              type="button"
              disabled={batchBusy}
              onClick={exitSelectMode}
              className="k-vt-selbar__btn k-vt-selbar__btn--done"
            >
              {t('comments.done')}
            </button>
          </span>
        </div>
      )}
      <div ref={box} className="k-vt-list">
        {body}
      </div>
      {isSelecting
        ? selectedThreads.length > 0 && (
            <div role="region" aria-label={t('comments.batchBar')} className="k-vt-send k-vt-batch">
              {activeFailed ? (
                <p role="alert" className="k-vt-send__fail" title={activeFailed.error}>
                  {t('comments.sendFailedCount', { count: activeFailed.op.threadIds.length })}
                </p>
              ) : null}
              {batchError ? (
                <p role="alert" className="k-vt-send__fail" title={batchError}>
                  {batchError}
                </p>
              ) : null}
              {tab === 'open' && (
                <>
                  <div className="k-vt-send__row">
                    {activeSending ? (
                      <span role="status" className="k-vt-send__status">
                        {t('comments.sending', {
                          count: activeSending.ids.length,
                          session: name(targets, activeSending.target),
                        })}
                      </span>
                    ) : (
                      <ToMenu targets={targets} target={target} onPick={onTarget} />
                    )}
                    {activeFailed && !activeSending ? (
                      <Button
                        size="sm"
                        disabled={resolvingBatch}
                        onClick={() => retryFailed({ exitOnSuccess: true })}
                      >
                        {t('viewer.retry')}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        icon={<Icon icon={SentIcon} size={14} />}
                        loading={!!activeSending}
                        disabled={resolvingBatch}
                        aria-label={t('comments.sendSelected', { count: selectedThreads.length })}
                        onClick={() => send(selectedThreads, { exitOnSuccess: true })}
                      >
                        {t('comments.sendCount', { count: selectedThreads.length })}
                      </Button>
                    )}
                  </div>
                  {target === NEW_SESSION && (
                    <p className="k-vt-send__note">{t('comments.newSessionNote')}</p>
                  )}
                </>
              )}
              {(canResolve || canBatchDelete) && (
                <div className="k-vt-batch__acts">
                  {canResolve && (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="k-vt-batch__grow"
                      icon={
                        <Icon icon={tab === 'open' ? Tick02Icon : RotateLeft01Icon} size={14} />
                      }
                      loading={resolvingBatch}
                      disabled={!!activeSending}
                      onClick={() => runBatchResolve(tab === 'open')}
                    >
                      {resolvingBatch
                        ? t('comments.resolving')
                        : tab === 'open'
                          ? t('comments.resolve')
                          : t('comments.reopen')}
                    </Button>
                  )}
                  {canBatchDelete && (
                    <Button
                      variant="destructive"
                      size="sm"
                      icon={<Icon icon={Delete02Icon} size={14} />}
                      disabled={batchBusy}
                      onClick={requestBatchDelete}
                    >
                      {t('comments.delete')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )
        : open.length > 0 && (
            <div className="k-vt-send">
              {activeFailed ? (
                <p role="alert" className="k-vt-send__fail" title={activeFailed.error}>
                  {t('comments.sendFailedCount', { count: activeFailed.op.threadIds.length })}
                </p>
              ) : null}
              <div className="k-vt-send__row">
                {activeSending ? (
                  <span role="status" className="k-vt-send__status">
                    {t('comments.sending', {
                      count: activeSending.ids.length,
                      session: name(targets, activeSending.target),
                    })}
                  </span>
                ) : (
                  <ToMenu targets={targets} target={target} onPick={onTarget} />
                )}
                {activeFailed && !activeSending ? (
                  <Button size="sm" onClick={() => retryFailed()}>
                    {t('viewer.retry')}
                  </Button>
                ) : pending.length > 0 ? (
                  <Button
                    size="sm"
                    icon={<Icon icon={SentIcon} size={14} />}
                    loading={!!activeSending}
                    onClick={() => send(pending)}
                  >
                    {t('comments.sendCount', { count: pending.length })}
                  </Button>
                ) : (
                  <span className="k-vt-allsent">
                    <Icon icon={Tick02Icon} size={14} />
                    {t('comments.allSentShort')}
                  </span>
                )}
              </div>
              {target === NEW_SESSION && pending.length > 0 && (
                <p className="k-vt-send__note">{t('comments.newSessionNote')}</p>
              )}
            </div>
          )}
    </aside>
  )
}

function ThreadRow({
  thread,
  n,
  state,
  selected,
  selecting,
  checked,
  selectionDisabled,
  compact,
  onFocus,
  onToggleSelect,
  menuItems,
  onResolve,
  onReopen,
}: {
  thread: CommentThread
  n: number
  state: ThreadState
  selected: boolean
  selecting: boolean
  checked: boolean
  selectionDisabled: boolean
  compact: boolean
  onFocus: () => void
  onToggleSelect: (shiftKey: boolean) => void
  menuItems: MenuItem[]
  onResolve: (() => void) | null
  onReopen: (() => void) | null
}) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  const shiftClickRef = useRef(false)
  const first = thread.comments[0]
  const last = thread.comments.length > 1 ? thread.comments.at(-1) : undefined
  if (!first) return null
  return (
    <div
      role={selecting ? undefined : 'button'}
      tabIndex={selecting ? undefined : 0}
      data-thread={thread.id}
      data-selected={selected || undefined}
      data-selecting={selecting || undefined}
      data-checked={(selecting && checked) || undefined}
      data-compact={compact || undefined}
      aria-label={selecting ? undefined : t('comments.rowLabel', { n, text: first.body })}
      onClick={(event) => {
        if (selecting) {
          onToggleSelect(event.shiftKey)
          return
        }
        onFocus()
      }}
      onKeyDown={
        selecting
          ? undefined
          : (event) => {
              if (event.target !== event.currentTarget) return
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onFocus()
              }
            }
      }
      className="k-vt-row"
    >
      <span className="k-vt-row__meta">
        {selecting && (
          <span className="k-vt-row__check">
            <Checkbox
              checked={checked}
              disabled={selectionDisabled}
              aria-label={t('comments.selectRow', { n })}
              onClick={(event) => {
                shiftClickRef.current = event.shiftKey
                event.stopPropagation()
              }}
              onKeyDown={(event) => {
                shiftClickRef.current = event.shiftKey
              }}
              onCheckedChange={() => {
                const shift = shiftClickRef.current
                shiftClickRef.current = false
                onToggleSelect(shift)
              }}
            />
          </span>
        )}
        <PinChip n={n} state={state} />
        <Writer comment={first} mark={!compact} />
        <time className="k-vt-row__time" dateTime={new Date(first.createdAt).toISOString()}>
          {longAgo(first.createdAt, now)}
        </time>
        {!selecting && (
          <span className="k-vt-row__act" onClick={(event) => event.stopPropagation()}>
            {onResolve && (
              <button
                type="button"
                aria-label={t('comments.resolve')}
                title={t('comments.resolve')}
                onClick={onResolve}
                className="k-vt-icon"
              >
                <Icon icon={Tick02Icon} size={14} />
              </button>
            )}
            {onReopen && (
              <Button variant="secondary" size="sm" onClick={onReopen}>
                {t('comments.reopen')}
              </Button>
            )}
            {menuItems.length > 0 && (
              <Dropdown
                align="end"
                items={menuItems}
                trigger={({ open, toggle }) => (
                  <button
                    type="button"
                    aria-label={t('viewer.more')}
                    title={t('viewer.more')}
                    aria-expanded={open}
                    onClick={toggle}
                    className="k-vt-icon"
                  >
                    <Icon icon={MoreHorizontalIcon} size={15} />
                  </button>
                )}
              />
            )}
          </span>
        )}
      </span>
      <p className="k-vt-row__text">{first.body}</p>
      {last && !compact && (
        <p className="k-vt-row__reply">
          <Writer comment={last} name={false} />
          <span>{last.body}</span>
        </p>
      )}
      <span className="k-vt-row__foot">
        {!compact && <span className="k-vt-row__where">{anchorLabel(thread.anchor)}</span>}
        <StateTag state={state} />
      </span>
    </div>
  )
}
