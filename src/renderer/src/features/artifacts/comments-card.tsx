import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import {
  Comment01Icon,
  Copy01Icon,
  Delete02Icon,
  Location01Icon,
  MoreHorizontalIcon,
  RotateLeft01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  commentStatus,
  isPending,
  type ArtifactComment,
  type CommentThread,
} from '@shared/artifact-comments'
import type { VersionSummary } from '@shared/artifacts'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { longAgo } from '@renderer/lib/format'
import { host } from '@renderer/lib/host'
import { pageGlide } from '@renderer/lib/row-glide'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { identityOf } from '@renderer/features/account/model'
import { useAccountStore } from '@renderer/stores/account'
import { useSettingsStore } from '@renderer/stores/settings'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { anchorLabel } from './anchors'
import { CommentPinChip } from './comment-pin'
import type { CommentsArtifact } from './comment-send'
import {
  commentPinState,
  groupOpenThreads,
  groupResolvedThreads,
  threadNumbers,
  threadRowMenuKinds,
  threadState,
  type ThreadState,
} from './comment-threads'
import type { SendTargets } from './send-targets'
import { CardHead } from './tool-parts'

const glideThreads = pageGlide('.k-vt-row', '[data-selected]')

/** A thread's state as a small tinted tag (covers all 7 comment states). */
export function StateTag({ state }: { state: ThreadState }) {
  const { t } = useTranslation('artifacts')
  const tone =
    state.kind === 'notSent'
      ? 'neutral'
      : state.kind === 'waiting'
        ? 'neutral'
        : state.kind === 'changing' || state.kind === 'needsReply'
          ? 'warning'
          : state.kind === 'changed'
            ? 'info'
            : state.kind === 'gone'
              ? 'danger'
              : 'success'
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
  const accountStatus = useAccountStore((s) => s.status)
  const hideAccount = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const identity = useMemo(() => identityOf(accountStatus), [accountStatus])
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
          <span aria-hidden className="k-vt-av" data-agent="">
            <AgentMark agent={session.agentId} size={13} hostId={hostOfSession(session)} />
          </span>
        ) : comment.author.session === null && identity.avatar && !hideAccount ? (
          <span aria-hidden className="k-vt-av">
            <img
              src={identity.avatar}
              alt=""
              draggable={false}
              className="size-full rounded-full object-cover"
            />
          </span>
        ) : (
          <span aria-hidden className="k-vt-av">
            {comment.author.session === null && identity.initial && !hideAccount
              ? identity.initial
              : label.slice(0, 1)}
          </span>
        ))}
      {name && <b>{label}</b>}
    </>
  )
}

type Tab = 'open' | 'resolved'

/**
 * The right Comments card: Open tab grouped by state (waiting for answer -> changed -> agent
 * working -> not sent) and Resolved tab grouped by version. Sending lives in the bottom dock.
 */
export function CommentsCard({
  artifact,
  threads,
  error,
  versions,
  targets,
  target,
  activeThreadIds = null,
  workingAgentName = null,
  heldIds = null,
  selected,
  tab,
  onTab,
  pageFiles,
  onFocus,
  onHoverThread = null,
  canResolve = true,
  onResolve,
  onAllLooksGood = null,
  onDelete = null,
  onDeleteUnsent = null,
  onEnterCommentMode = null,
  emptyText,
}: {
  artifact: CommentsArtifact
  threads: CommentThread[] | null
  error: string | null
  versions: readonly VersionSummary[] | null
  targets: SendTargets
  target: string
  activeThreadIds?: ReadonlySet<string> | null
  workingAgentName?: string | null
  heldIds?: ReadonlySet<string> | null
  /** The thread whose row is picked, and whose pin is lit. */
  selected: string | null
  tab: Tab
  onTab: (tab: Tab) => void
  /** The files of the page on screen, for This page; null where there is one page. */
  pageFiles: ReadonlySet<string> | null
  onFocus: (thread: CommentThread) => void
  onHoverThread?: ((threadId: string | null) => void) | null
  /** Whether the artifact allows resolving or reopening threads; false in Recently deleted. */
  canResolve?: boolean
  onResolve?: (thread: CommentThread, resolved: boolean) => void
  onAllLooksGood?: ((threads: readonly CommentThread[]) => void) | null
  onDelete?: ((thread: CommentThread) => void) | null
  onDeleteUnsent?: ((threads: readonly CommentThread[]) => void) | null
  onEnterCommentMode?: (() => void) | null
  emptyText: string
}) {
  const { t } = useTranslation(['artifacts', 'common'])
  const [onlyPage, setOnlyPage] = useState(false)

  const all = useMemo(() => threads ?? [], [threads])
  const numbers = useMemo(() => threadNumbers(all), [all])
  const onPage = useMemo(
    () => (thread: CommentThread) => !onlyPage || !pageFiles || pageFiles.has(thread.anchor.path),
    [onlyPage, pageFiles],
  )
  const open = useMemo(() => all.filter((thread) => thread.resolvedAt === null), [all])
  const resolved = useMemo(() => all.filter((thread) => thread.resolvedAt !== null), [all])
  const visibleOpen = useMemo(() => open.filter(onPage), [open, onPage])
  const visibleResolved = useMemo(() => resolved.filter(onPage), [resolved, onPage])
  const openGroups = useMemo(
    () => groupOpenThreads(visibleOpen, activeThreadIds),
    [visibleOpen, activeThreadIds],
  )
  const resolvedGroups = useMemo(
    () => groupResolvedThreads(visibleResolved, versions),
    [visibleResolved, versions],
  )

  const changedOpen = useMemo(
    () => open.filter((th) => commentStatus(th, activeThreadIds) === 'changed'),
    [open, activeThreadIds],
  )
  const unsentDrafts = useMemo(() => open.filter(isPending), [open])

  const targetSession = targets.sessions.find((s) => s.id === target) ?? targets.sessions[0] ?? null
  const agentLabel =
    workingAgentName ??
    (targetSession
      ? agentName(targetSession.agentId, hostOfSession(targetSession))
      : t('comments.agent'))

  const box = useRef<HTMLDivElement>(null)
  useEffect(() => glideThreads(box.current), [])
  useEffect(() => {
    if (!selected) return
    box.current
      ?.querySelector(`[data-thread="${selected}"]`)
      ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [selected])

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

  const copyAllOpen = () => {
    if (open.length === 0) return
    const lines = open.map((th) => {
      const n = numbers.get(th.id) ?? 0
      const where = anchorLabel(th.anchor)
      return `${n}. [${where}] ${th.comments.map((c) => c.body).join(' / ')}`
    })
    const text = `${artifact.title} (v${artifact.version})\n\n${lines.join('\n')}`
    void navigator.clipboard
      .writeText(text)
      .then(() =>
        toast(t('comments.copiedAll', { count: open.length }), undefined, { tone: 'success' }),
      )
      .catch(() => toast(t('share.copyFailed'), undefined, { tone: 'warning' }))
  }

  const headerMenu: MenuItem[] = [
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
      label: t('comments.copyAllOpen', { count: open.length }),
      icon: Copy01Icon,
      divider: !!pageFiles,
      disabled: open.length === 0,
      onSelect: copyAllOpen,
    },
    ...(canResolve && onAllLooksGood
      ? [
          {
            label: t('comments.allLooksGood'),
            icon: Tick02Icon,
            disabled: changedOpen.length === 0,
            onSelect: () => onAllLooksGood(changedOpen),
          },
        ]
      : []),
    ...(onDeleteUnsent
      ? [
          {
            label: t('comments.deleteUnsent'),
            icon: Delete02Icon,
            danger: true,
            divider: true,
            disabled: unsentDrafts.length === 0,
            onSelect: () => onDeleteUnsent(unsentDrafts),
          },
        ]
      : []),
  ]

  const renderRow = (thread: CommentThread) => {
    const state = threadState(thread, versions, activeThreadIds)
    const pinState = commentPinState(thread, activeThreadIds)
    const status = commentStatus(thread, activeThreadIds)
    const kinds = threadRowMenuKinds(thread, tab, {
      canResolve,
      canDelete: onDelete !== null,
    }).filter((k) => k !== 'sendOnly' && k !== 'sendAgain')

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
        case 'resolve':
          return {
            label: status === 'changed' ? t('comments.looksGood') : t('comments.resolve'),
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
        default:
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
        state={state}
        pinState={pinState}
        held={pinState === 'draft' && (heldIds?.has(thread.id) ?? false)}
        selected={thread.id === selected}
        compact={tab === 'resolved'}
        onFocus={() => onFocus(thread)}
        onHover={(on) => onHoverThread?.(on ? thread.id : null)}
        menuItems={menuItems}
        onQuickResolve={
          tab === 'open' && canResolve && status === 'changed'
            ? () => resolveThread(thread, true)
            : null
        }
        onQuickDelete={
          tab === 'open' && onDelete && status === 'draft' ? () => onDelete(thread) : null
        }
        onReopen={tab === 'resolved' && canResolve ? () => resolveThread(thread, false) : null}
      />
    )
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
        {onEnterCommentMode && (
          <button type="button" className="k-vt-empty__go" onClick={onEnterCommentMode}>
            {t('comments.startCommenting')}
          </button>
        )}
      </div>
    )
  } else if (tab === 'open') {
    if (openGroups.length === 0) {
      body = <p className="k-vt-none">{t('comments.noneOpen')}</p>
    } else {
      body = openGroups.map((group) => {
        const heading =
          group.key === 'asks'
            ? t('comments.group.asks')
            : group.key === 'changed'
              ? t('comments.group.changed')
              : group.key === 'working'
                ? t('comments.group.working', { agent: agentLabel })
                : t('comments.group.draft')
        return (
          <Fragment key={group.key}>
            <div className="k-vt-gh">
              <span>{heading}</span>
              <small>{group.threads.length}</small>
            </div>
            {group.threads.map(renderRow)}
          </Fragment>
        )
      })
    }
  } else if (resolvedGroups.length === 0) {
    body = <p className="k-vt-none">{t('comments.noneResolved')}</p>
  } else {
    body = resolvedGroups.map((group) => (
      <Fragment key={group.version ?? 'earlier'}>
        <div className="k-vt-gh">
          <span>
            {group.version !== null
              ? t('comments.group.resolvedIn', { version: group.version })
              : t('comments.group.resolvedEarlier')}
          </span>
          <small>{group.threads.length}</small>
        </div>
        {group.threads.map(renderRow)}
      </Fragment>
    ))
  }

  return (
    <aside aria-label={t('comments.title')} className="k-av-side k-vt-card">
      <CardHead title={t('comments.title')}>
        {all.length > 0 && (
          <Dropdown
            align="end"
            items={headerMenu}
            trigger={({ open: menuOpen, toggle }) => (
              <button
                type="button"
                aria-label={t('viewer.more')}
                title={t('viewer.more')}
                aria-expanded={menuOpen}
                onClick={toggle}
                className="k-vt-icon"
              >
                <Icon icon={MoreHorizontalIcon} size={15} />
              </button>
            )}
          />
        )}
      </CardHead>
      {all.length > 0 && (
        <div className="k-vt-bar">
          <SegmentedControl<Tab>
            aria-label={t('comments.title')}
            variant="tray"
            size="sm"
            kind="tabs"
            fullWidth
            value={tab}
            onChange={onTab}
            options={[
              { value: 'open', label: t('comments.open'), count: open.length },
              { value: 'resolved', label: t('comments.resolvedTab'), count: resolved.length },
            ]}
          />
        </div>
      )}
      <div ref={box} role="list" className="k-vt-list">
        {body}
      </div>
    </aside>
  )
}

function ThreadRow({
  thread,
  n,
  state,
  pinState,
  held,
  selected,
  compact,
  onFocus,
  onHover,
  menuItems,
  onQuickResolve,
  onQuickDelete,
  onReopen,
}: {
  thread: CommentThread
  n: number
  state: ThreadState
  pinState: ReturnType<typeof commentPinState>
  held: boolean
  selected: boolean
  compact: boolean
  onFocus: () => void
  onHover: (hovering: boolean) => void
  menuItems: MenuItem[]
  onQuickResolve: (() => void) | null
  onQuickDelete: (() => void) | null
  onReopen: (() => void) | null
}) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  const first = thread.comments[0]
  const reply = thread.comments.length > 1 ? thread.comments.at(-1) : null
  const replySession = useSessionsStore((s) =>
    reply?.author.session ? (s.byId[reply.author.session] ?? null) : null,
  )
  const replyAuthor = reply
    ? reply.author.session === null
      ? t('comments.you')
      : replySession
        ? agentName(replySession.agentId, hostOfSession(replySession))
        : t('comments.agent')
    : null
  const when = thread.comments.at(-1)?.createdAt
  // Drop repetitive "just now" labels on fresh comments; show time once at least a minute has passed.
  const timeText = when !== undefined && now - when >= 60_000 ? longAgo(when, now) : ''
  const rawWhere = anchorLabel(thread.anchor)
  const spotChanged =
    thread.anchor.missing &&
    (state.kind === 'changed' ||
      state.kind === 'changing' ||
      state.kind === 'needsReply' ||
      state.kind === 'waiting')
  const where = spotChanged
    ? t('comments.spotChanged')
    : state.kind === 'gone' || thread.anchor.missing
      ? t('comments.state.gone')
      : rawWhere

  return (
    <div
      role="listitem"
      tabIndex={0}
      data-thread={thread.id}
      data-selected={selected || undefined}
      data-compact={compact || undefined}
      data-held={held || undefined}
      aria-label={t('comments.rowLabel', { n, text: first?.body ?? '' })}
      onPointerEnter={() => onHover(true)}
      onPointerLeave={() => onHover(false)}
      onClick={onFocus}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onFocus()
      }}
      className="k-vt-row"
    >
      <CommentPinChip n={n} state={pinState} held={held} />
      <div className="k-vt-row__body">
        {first && <p className="k-vt-row__text">{first.body}</p>}
        {reply && replyAuthor && (
          <p className="k-vt-row__reply">
            <b>{replyAuthor}：</b>
            {reply.body}
          </p>
        )}
        <span className="k-vt-row__foot">
          <span className="k-vt-row__where" title={rawWhere}>
            {where}
          </span>
          {timeText && <span className="k-vt-row__time">{timeText}</span>}
        </span>
      </div>
      <span
        className="k-vt-row__act"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {onQuickResolve && (
          <button
            type="button"
            aria-label={t('comments.looksGood')}
            title={t('comments.looksGood')}
            onClick={onQuickResolve}
            className="k-vt-icon"
          >
            <Icon icon={Tick02Icon} size={14} />
          </button>
        )}
        {onQuickDelete && (
          <button
            type="button"
            aria-label={t('comments.delete')}
            title={t('comments.delete')}
            onClick={onQuickDelete}
            className="k-vt-icon k-vt-icon--danger"
          >
            <Icon icon={Delete02Icon} size={14} />
          </button>
        )}
        {onReopen && (
          <button
            type="button"
            aria-label={t('comments.reopen')}
            title={t('comments.reopen')}
            onClick={onReopen}
            className="k-vt-icon"
          >
            <Icon icon={RotateLeft01Icon} size={14} />
          </button>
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
                <Icon icon={MoreHorizontalIcon} size={14} />
              </button>
            )}
          />
        )}
      </span>
    </div>
  )
}
