import { useContext, useState, type ReactElement, type ReactNode } from 'react'
import {
  Alert02Icon,
  AlertCircleIcon,
  Copy01Icon,
  Link01Icon,
  LinkSquare02Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { isBotRequestWaitingLimit } from '@shared/bots'
import { toClientHostId } from '@shared/bot-session-mentions'
import type { IconGapProps } from '@shared/markdown-icon-link-gap'
import {
  findThreadRef,
  requestRefMark,
  sessionRefMark,
  type ThreadRefHosts,
  type ThreadRefMark,
  type ThreadRefRecord,
  type ThreadRefTarget,
} from '@shared/thread-refs'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { useModelLine } from '@renderer/features/agents/model-line'
import { openSessionHome } from '@renderer/features/bots/open-bot-chat'
import { hasUsableBotSession } from '@renderer/features/bots/bot-tasks'
import { CopyButton } from '@renderer/features/git/copy-button'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import { useModelName } from '@renderer/features/sidebar/use-model-name'
import { formatBotModelDisplay } from '@renderer/lib/bot-ui-state'
import { copyWithToast } from '@renderer/lib/clipboard'
import { basename } from '@renderer/lib/format'
import { botHost, sessionHost } from '@renderer/lib/host'
import { hostPath, onHost } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName } from '@renderer/stores/agents'
import { rawSessionId } from '@shared/session-keys'
import { openBotTask } from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostsStore, useOtherHost, useResolvedHostLabel } from '@renderer/stores/hosts'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { openBot, openSession } from '@renderer/stores/view'
import { InsideLink } from './live'

const NONE = {}

const recordHost = ({ session, request }: ThreadRefRecord): string | null =>
  session ? hostOfSession(session) : (request?.targetHostId ?? null)

/** The computer the thread holding the reference runs on. */
function useThreadHost(): string | null {
  const threadId = useContext(SessionIdContext)
  const listed = useSessionsStore((s) => {
    const thread = threadId ? s.byId[threadId] : undefined
    return thread ? hostOfSession(thread) : null
  })
  return listed ?? (threadId ? sessionHost(threadId) : null)
}

/** The records `target` names in this window's own lists; never asks a host for them. */
function useThreadRef(target: ThreadRefTarget, threadHost: string | null): ThreadRefRecord | null {
  const selfHostId = useHostsStore((s) => s.status?.self.hostId ?? null)
  const hosts: ThreadRefHosts | undefined =
    target.hostId === null
      ? undefined
      : {
          expected: toClientHostId(target.hostId, { composerHostId: threadHost, selfHostId }),
          ofSession: hostOfSession,
          ofRequest: (request) => [botHost(request.botId), request.targetHostId],
        }
  // Each store is read on its own, so a change in either one updates the reference.
  const work = useBotsStore(
    (s) => findThreadRef(target, NONE, s.requestsById, hosts)?.request ?? null,
  )
  const requests = work ? { [work.id]: work } : NONE
  const listed = useSessionsStore(
    (s) => findThreadRef(target, s.byId, requests, hosts)?.session ?? null,
  )
  return findThreadRef(target, listed ? { [listed.id]: listed } : NONE, requests, hosts)
}

function openRecord({ session, request }: ThreadRefRecord): void {
  if (session) {
    openSessionHome(session)
  } else if (request?.sessionId && hasUsableBotSession(request)) {
    openSession(request.sessionId, onHost(request.targetHostId, hostPath(request.projectPath)))
  } else if (request) {
    openBot(request.botId)
    openBotTask(request.botId, 'request', request.id, { highlight: true })
  }
}

const refMark = ({ session, request }: ThreadRefRecord): ThreadRefMark =>
  request ? requestRefMark(request) : session ? sessionRefMark(session) : 'idle'

function Mark({ mark }: { mark: ThreadRefMark }) {
  switch (mark) {
    case 'running':
      return <TurnDots phase="working" />
    case 'background':
      return <BackgroundDots />
    case 'failed':
      return <HugeiconsIcon icon={Alert02Icon} strokeWidth={1.9} className="size-3.5 text-danger" />
    case 'interrupted':
      return (
        <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.9} className="size-3.5 text-warning" />
      )
    case 'done':
      return (
        <HugeiconsIcon icon={Tick02Icon} strokeWidth={1.9} className="size-3.5 text-tertiary" />
      )
    case 'waiting':
      return (
        <span className="size-[calc(var(--status-dot-size)+2px)] rounded-(--status-dot-radius) bg-(--status-dot-waiting)" />
      )
    case 'queued':
      return (
        <span className="size-[calc(var(--status-dot-size)+2px)] rounded-(--status-dot-radius) border-[1.5px] border-current text-tertiary" />
      )
    case 'idle':
      return (
        <span className="size-(--status-dot-size) rounded-(--status-dot-radius) bg-current text-tertiary" />
      )
  }
}

function useStateLabel(record: ThreadRefRecord, mark: ThreadRefMark): string {
  const { t } = useTranslation(['session', 'bots'])
  const { request } = record
  if (request && isBotRequestWaitingLimit(request)) {
    return t('bots:requestStatus.waiting_limit')
  }
  // Delivered work that waits for a choice needs the user, whatever its own status says.
  return request && !(request.status === 'delivered' && mark === 'waiting')
    ? t(`bots:requestStatus.${request.status}`)
    : t(`threadRef.state.${mark}`)
}

/**
 * A session or a Bot's work request named in a reply, drawn like a file or artifact reference: its
 * live status and title over the link's line, with a card on hover. A click opens the session, or
 * the job in its Bot's Tasks while it has none. `fallback` shows for a record this window does not
 * list.
 */
export function SessionRef({
  target,
  label,
  fallback,
  'data-icon-gap-start': iconGapStart,
  'data-icon-gap-end': iconGapEnd,
}: {
  target: ThreadRefTarget
  /** The reply's own words for it; the live title without them. */
  label?: ReactNode
  fallback: ReactElement
} & IconGapProps) {
  const { t } = useTranslation(['session', 'sidebar'])
  const threadHost = useThreadHost()
  const record = useThreadRef(target, threadHost)
  const [hovered, setHovered] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const hostId = record ? recordHost(record) : null
  const host = useOtherHost(hostId)
  const hostName = useResolvedHostLabel(hostId, record?.request?.targetHostName)
  if (!record) return fallback

  const { session, request } = record
  const title = session ? sessionTitle(session) : request!.title
  const archived = session ? session.archivedAt !== null : request!.archivedAt !== null
  const offline = hostId !== null && host?.connection.state !== 'online'
  const remote = hostId !== threadHost
  const mark = refMark(record)
  const linkHost = target.hostId ?? hostId
  const copyId = rawSessionId(target.id)
  const link = `kettu://${target.kind}/${linkHost === null ? '' : `${linkHost}/`}${copyId}`
  const dim = archived || offline
  return (
    <ContextMenu
      open={menuOpen}
      onOpenChange={(next) => {
        setMenuOpen(next)
        if (next) setHovered(false)
      }}
    >
      <HoverCard open={hovered && !menuOpen} onOpenChange={(next) => setHovered(next && !menuOpen)}>
        <HoverCardTrigger
          delay={400}
          render={
            <ContextMenuTrigger
              className="select-auto"
              render={
                <button
                  type="button"
                  data-session-ref={mark}
                  data-live-title={label === undefined ? '' : undefined}
                  data-dim={dim || undefined}
                  data-icon-gap-start={iconGapStart}
                  data-icon-gap-end={iconGapEnd}
                  onClick={() => openRecord(record)}
                  className={cn(
                    'cursor-pointer rounded-xs text-left outline-none focus-ring data-dim:opacity-70',
                    label === undefined && 'max-w-full',
                  )}
                />
              }
            />
          }
        >
          <span className={cn('thread-link', label === undefined && 'whitespace-nowrap')}>
            <span
              aria-hidden
              className="relative -top-[1.5px] mr-1 inline-grid size-3.5 place-items-center align-middle"
            >
              <Mark mark={mark} />
            </span>
            {label === undefined ? (
              // Clipped rather than hidden, which would take the title off the text's baseline.
              <span className="session-ref-title inline-block max-w-72 overflow-x-clip align-baseline text-ellipsis">
                {title}
              </span>
            ) : (
              <InsideLink value>{label}</InsideLink>
            )}
            {remote && <span className="text-tertiary"> · {hostName}</span>}
          </span>
        </HoverCardTrigger>
        <HoverCardContent side="top" align="start" className="w-72 p-3">
          <RefCard
            record={record}
            id={copyId}
            title={title}
            mark={mark}
            archived={archived}
            offline={offline}
            hostId={hostId}
            hostName={remote ? hostName : null}
          />
        </HoverCardContent>
      </HoverCard>
      <ContextMenuContent className="min-w-48">
        <ContextMenuItem onClick={() => openRecord(record)}>
          <HugeiconsIcon icon={LinkSquare02Icon} strokeWidth={1.9} aria-hidden />
          {t('sidebar:row.open')}
        </ContextMenuItem>
        <ContextMenuItem onClick={() => copyWithToast(copyId, t('threadRef.copied'))}>
          <HugeiconsIcon icon={Copy01Icon} strokeWidth={1.9} aria-hidden />
          {t('threadRef.copyId')}
        </ContextMenuItem>
        <ContextMenuItem onClick={() => copyWithToast(link, t('threadRef.copiedLink'))}>
          <HugeiconsIcon icon={Link01Icon} strokeWidth={1.9} aria-hidden />
          {t('link.copy')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

function RefCard({
  record,
  id,
  title,
  mark,
  archived,
  offline,
  hostId,
  hostName,
}: {
  record: ThreadRefRecord
  id: string
  title: string
  mark: ThreadRefMark
  archived: boolean
  offline: boolean
  hostId: string | null
  /** The computer it runs on, when that is another than the thread's. */
  hostName: string | null
}) {
  const { t } = useTranslation(['session', 'sidebar', 'bots'])
  const { session, request } = record
  const state = useStateLabel(record, mark)
  const project = useProjectsStore((s) =>
    session && !session.scratch ? findProjectForSession(s.projects, session)?.name : undefined,
  )
  const botId = request?.botId ?? session?.bot?.botId
  const bot =
    useBotsStore((s) => (botId ? s.byId[botId]?.name : undefined)) ?? session?.bot?.botName
  const place =
    project ??
    (request
      ? request.workspace
        ? t('bots:tasks.space', { name: bot ?? '' })
        : request.projectName
      : session!.scratch
        ? t('sidebar:project.noProject')
        : basename(hostPath(session!.projectPath)))
  const { providers } = useHostModelProviders(hostId)
  const sessionModel = useModelName(session)
  const line = useModelLine()
  const model = formatBotModelDisplay(sessionModel ?? request?.model, providers, line)
  const agentId = session?.agentId ?? request!.agentId
  return (
    <div className="grid gap-1.5">
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <span aria-hidden className="grid size-3.5 flex-none place-items-center">
          <Mark mark={mark} />
        </span>
        <span className="truncate">
          {[state, archived && t('threadRef.archived'), offline && t('threadRef.offline')]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </span>
      <b className="line-clamp-3 text-sm font-medium wrap-anywhere text-foreground">{title}</b>
      <span className="truncate text-xs text-muted-foreground">
        {[place, bot, hostName].filter(Boolean).join(' · ')}
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <AgentMark agent={agentId} size={13} hostId={hostId} />
        <span className="truncate">
          {[agentName(agentId, hostId), model].filter(Boolean).join(' · ')}
        </span>
      </span>
      <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
        <span className="min-w-0 truncate font-mono text-code select-text">{id}</span>
        <CopyButton text={id} label={t('threadRef.copyId')} className="ml-auto" />
      </span>
    </div>
  )
}
