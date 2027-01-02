import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { Project } from '@shared/agent-host'
import { activeBotGrants, isBotPrivate } from '@shared/bots'
import { EXTERNAL_NAMES } from '@shared/external-bots'
import { pluginText } from '@shared/plugins'
import { listed } from '@shared/session-groups'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { useBotChannels } from '@renderer/features/bots/bot-page-model'
import { usesChannel } from '@renderer/features/bots/channel-view'
import { Glyph } from '@renderer/features/shell/glyph'
import { NO_PROJECT_ICON } from '@renderer/features/shell/no-project-icon'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { mediumAgo } from '@renderer/lib/format'
import { hostOfPath } from '@renderer/lib/host-paths'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useGitStore } from '@renderer/stores/git'
import { useOtherHosts } from '@renderer/stores/hosts'
import {
  compactDisplayPath,
  isMultiRepoProject,
  statusChangedCount,
} from '@renderer/stores/project-repos'
import { activeProjects, hostProjectGroups, useProjectsStore } from '@renderer/stores/projects'
import {
  hostGroup,
  hostOfSession,
  noProjectGroup,
  projectGroupSummaries,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { showRepositories } from '@renderer/stores/turn-repositories'
import { THIS_COMPUTER } from '@renderer/stores/view'
import { botRoleSummary, botShownAgent, formatBotModelShort } from './bot-row-line'
import { useHostLabel } from './host-label'
import { HostHoverContext } from './host-hover-context'
import { HostWhere } from './host-where'
import { ProjectReposCard } from './project-repos-card'

const REST_MS = 500
const CLOSE_MS = 150
const ROWS =
  '.kettu-bot-row[data-bot-id], .kettu-bot-fold__av[data-bot-id], [data-project-row], .kettu-pg-head-row, [data-sidebar-row][data-session-id], [data-task-id]'

type HoverKind = 'bot' | 'project' | 'group' | 'session' | 'task'

interface Hovered {
  row: Element
  kind: HoverKind
  hostId: string | null
  /** A Bot's id, or a project's path or No project key. */
  id: string
}

function hostIdOfKey(key: string): string | null {
  const id = key.startsWith('host:') ? key.slice(5) : key
  return id === THIS_COMPUTER ? null : id
}

function resolveRow(row: Element): Hovered | null {
  const kind: HoverKind = row.matches('.kettu-bot-row, .kettu-bot-fold__av')
    ? 'bot'
    : row.matches('[data-project-row]')
      ? 'project'
      : row.matches('.kettu-pg-head-row')
        ? 'group'
        : row.matches('[data-task-id]')
          ? 'task'
          : 'session'
  const id =
    kind === 'bot'
      ? (row.getAttribute('data-bot-id') ?? '')
      : kind === 'project'
        ? (row.getAttribute('data-project-row') ?? '')
        : kind === 'task'
          ? (row.getAttribute('data-task-id') ?? '')
          : (row.getAttribute('data-session-id') ?? '')
  // A folded section's avatar names its own computer; the heading it sits in has none.
  const marked =
    row.getAttribute('data-fold-host') ??
    row.closest('[data-row-host]')?.getAttribute('data-row-host')
  if (marked) return { row, kind, hostId: hostIdOfKey(marked), id }
  if (kind === 'session') {
    const summary = useSessionsStore.getState().byId[id]
    return summary ? { row, kind, hostId: hostOfSession(summary), id } : null
  }
  if (kind === 'task') {
    const task = useTasksStore.getState().summaries[id]
    return task ? { row, kind, hostId: hostOfPath(task.projectPath), id } : null
  }
  return null
}

// A menu, a drag or a rename in the sidebar owns the pointer; the hover layer keeps out of it.
function blocked(): boolean {
  if (
    document.querySelector(
      '.kettu-side-sortable[data-dragging], [data-dnd-dragging], .ui-as-side input:focus',
    )
  ) {
    return true
  }
  // Some menus stay mounted while closed (the composer's), so only a shown one counts.
  for (const menu of document.querySelectorAll('[role="menu"]')) {
    if (menu.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return true
  }
  return false
}

/** Marks every row on `hostKey` with the accent line, and clears the line from every other row. */
function markRail(container: HTMLElement, hostKey: string | null, scope?: Element | null): void {
  for (const el of container.querySelectorAll('[data-same-host]')) {
    el.removeAttribute('data-same-host')
  }
  if (!hostKey) return
  const root: ParentNode = scope ?? container
  for (const el of root.querySelectorAll(`[data-row-host="${CSS.escape(hostKey)}"]`)) {
    el.setAttribute('data-same-host', '')
  }
  // Pinned sessions and tasks sit together whatever their computer, so each is looked up.
  const sessions = useSessionsStore.getState().byId
  const tasks = useTasksStore.getState().summaries
  for (const el of root.querySelectorAll('[data-pinned-rows] > *')) {
    const row = el.querySelector('[data-task-id], [data-session-id]')
    if (!row) continue
    const taskId = row.getAttribute('data-task-id')
    const sessionId = taskId ? null : row.getAttribute('data-session-id')
    const hostId = sessionId
      ? sessions[sessionId]
        ? hostOfSession(sessions[sessionId])
        : undefined
      : taskId && tasks[taskId]
        ? hostOfPath(tasks[taskId].projectPath)
        : undefined
    if (hostId !== undefined && hostGroup(hostId) === hostKey) {
      el.setAttribute('data-same-host', '')
    }
  }
}

function useDupHosts(hosts: readonly (string | null)[] | null) {
  const projects = useProjectsStore((s) => s.projects)
  const others = useOtherHosts()
  return useMemo(() => {
    const map = new Map<string, string>()
    if (!hosts || hosts.length < 2) return map
    const names = new Map(others.map((host) => [host.id, host.name]))
    const shown = new Set(hosts)
    const byName = new Map<string, Project[]>()
    for (const project of activeProjects(projects)) {
      if (!shown.has(hostOfPath(project.path))) continue
      const name = project.name.trim().toLocaleLowerCase()
      byName.set(name, [...(byName.get(name) ?? []), project])
    }
    for (const same of byName.values()) {
      if (new Set(same.map((project) => hostOfPath(project.path))).size < 2) continue
      for (const project of same) {
        const hostId = hostOfPath(project.path)
        if (hostId !== null) map.set(project.path, names.get(hostId) ?? hostId)
      }
    }
    for (const hostId of hosts) {
      if (hostId !== null) map.set(noProjectGroup(hostId), names.get(hostId) ?? hostId)
    }
    return map
  }, [hosts, others, projects])
}

/**
 * Around the sidebar's lists: resting on a Bot or project row for half a second opens a card
 * beside the sidebar that says what it is, where it lives and what it is doing. In the Flat
 * arrangement, pointing at any row also lines up every row on the same computer and shows a tag
 * naming that computer, which the card then grows out of. Nothing covers the list, and nothing
 * shows while a menu is open or a row is dragged.
 */
export function HostHover({
  flat = false,
  hosts = null,
  children,
}: {
  flat?: boolean
  hosts?: readonly (string | null)[] | null
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [hovered, setHovered] = useState<Hovered | null>(null)
  const [rested, setRested] = useState(false)
  const restTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const multiHost = (hosts?.length ?? 0) > 1
  const dupHosts = useDupHosts(hosts)
  const context = useMemo(() => ({ flat, multiHost, dupHosts }), [flat, multiHost, dupHosts])

  const cancelClose = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
    closeTimer.current = null
  }, [])
  const clear = useCallback(() => {
    cancelClose()
    if (restTimer.current) clearTimeout(restTimer.current)
    restTimer.current = null
    setHovered(null)
    setRested(false)
  }, [cancelClose])
  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimer.current = setTimeout(clear, CLOSE_MS)
  }, [cancelClose, clear])

  const hoveredInPins = Boolean(hovered && multiHost && hovered.row.closest('[data-pins]'))

  useEffect(() => clear, [clear])
  useEffect(() => {
    const container = ref.current
    if (!container) return
    if (flat && hovered) {
      markRail(container, hostGroup(hovered.hostId))
    } else if (hoveredInPins && hovered) {
      markRail(container, hostGroup(hovered.hostId), hovered.row.closest('[data-pins]'))
    } else {
      markRail(container, null)
    }
  })

  const onPointerOver = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return
    const row = (event.target as Element).closest(ROWS)
    if (!row || !ref.current?.contains(row)) return
    cancelClose()
    if (blocked()) {
      if (hovered) clear()
      return
    }
    if (hovered?.row === row) return
    const next = resolveRow(row)
    if (!next) return
    setHovered(next)
    // Moving between rows keeps an open card open: it follows the pointer at once.
    if (!rested) {
      if (restTimer.current) clearTimeout(restTimer.current)
      restTimer.current = setTimeout(() => {
        restTimer.current = null
        if (!blocked()) setRested(true)
      }, REST_MS)
    }
  }

  const onPointerDown = () => clear()

  const showCard = rested && hovered && (hovered.kind === 'bot' || hovered.kind === 'project')
  // A session's own hover card takes over from the tag once it has rested.
  const showTag =
    (flat || hoveredInPins) &&
    hovered &&
    !showCard &&
    !(rested && (hovered.kind === 'session' || hovered.kind === 'task'))

  return (
    <HostHoverContext value={context}>
      <div
        ref={ref}
        className="kettu-host-hover"
        data-flat={flat || undefined}
        onPointerOver={onPointerOver}
        onPointerLeave={scheduleClose}
        onPointerDown={onPointerDown}
        onContextMenu={onPointerDown}
        onDragStart={onPointerDown}
      >
        {children}
      </div>
      {hovered &&
        (showTag || showCard) &&
        createPortal(
          <HoverFloat
            row={hovered.row}
            onEnter={cancelClose}
            onLeave={scheduleClose}
            card={Boolean(showCard)}
          >
            {showCard ? (
              hovered.kind === 'bot' ? (
                <BotCard botId={hovered.id} hostId={hovered.hostId} />
              ) : (
                <ProjectCard folderKey={hovered.id} hostId={hovered.hostId} onClose={clear} />
              )
            ) : (
              <HostWhere hostId={hovered.hostId} className="kettu-host-tag__where" />
            )}
          </HoverFloat>,
          document.body,
        )}
    </HostHoverContext>
  )
}

/** The tag or card, 8 px outside the sidebar, its first line centred on the row. */
function HoverFloat({
  row,
  card,
  onEnter,
  onLeave,
  children,
}: {
  row: Element
  card: boolean
  onEnter: () => void
  onLeave: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !row.isConnected) return
    const side = row.closest('.ui-as-side, aside') ?? row
    const r = row.getBoundingClientRect()
    const left = side.getBoundingClientRect().right + 8
    const line = card ? (el.firstElementChild as HTMLElement) : el
    const middle = card ? line.offsetTop + line.offsetHeight / 2 : el.offsetHeight / 2
    let top = r.top + r.height / 2 - middle
    const height = el.offsetHeight
    if (top + height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - 8 - height)
    el.style.left = `${left}px`
    el.style.top = `${Math.max(8, top)}px`
    el.style.visibility = 'visible'
  })
  return (
    <div
      ref={ref}
      role="tooltip"
      className={card ? 'kettu-host-card' : 'kettu-host-tag'}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
    >
      {children}
    </div>
  )
}

function CardRows({ rows }: { rows: [string, ReactNode][] }) {
  if (rows.length === 0) return null
  return (
    <dl className="kettu-host-card__rows">
      {rows.map(([key, value]) => (
        <div key={key} className="kettu-host-card__row">
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function BotCard({ botId, hostId }: { botId: string; hostId: string | null }) {
  const { t, i18n } = useTranslation('sidebar')
  const bot = useBotsStore((s) => s.byId[botId])
  const channels = useBotChannels(botId)
  const { providers: hostProviders } = useHostModelProviders(hostId)
  const shown = useSessionsStore(useShallow((s) => (bot ? botShownAgent(bot, s.byId) : null)))
  const modelChoices = useAgentOptionsStore((s) =>
    shown
      ? optionsOn(s, hostId)[shown.agentId]?.config?.find((option) => option.category === 'model')
          ?.choices
      : undefined,
  )
  const [chats, lastChatAt] = useSessionsStore(
    useShallow((s): [number, number] => {
      let count = 0
      let last = 0
      for (const summary of Object.values(s.byId)) {
        if (summary.origin !== 'bot_main' || summary.bot?.botId !== botId) continue
        if (summary.archivedAt != null) continue
        count++
        last = Math.max(last, summary.updatedAt)
      }
      return [count, last]
    }),
  )
  if (!bot || !shown) return <HostWhere hostId={hostId} className="kettu-host-card__where" />
  const agent = agentName(shown.agentId, hostId)
  const model = formatBotModelShort(shown.agentId, shown.model, agent, modelChoices, hostProviders)
  const state = bot.paused
    ? ['paused', t('hostHover.state.paused')]
    : bot.needsYouCount > 0
      ? ['wait', t('hostHover.state.waiting')]
      : bot.status === 'running' || bot.activeCount > 0
        ? ['run', t('hostHover.state.running')]
        : ['idle', t('hostHover.state.idle')]
  const now =
    bot.needsYouCount > 0
      ? t('hostHover.botWaiting', { count: bot.needsYouCount })
      : bot.activeCount > 0
        ? t('hostHover.botActive', { count: bot.activeCount })
        : t('hostHover.botIdle')
  const lastAt = Math.max(lastChatAt, bot.lastActivityAt ?? 0)
  const role = botRoleSummary(bot)
  const rows: [string, ReactNode][] = [
    [t('hostHover.now'), now],
    [
      t('hostHover.chats'),
      chats > 0 && lastAt > 0
        ? t('hostHover.chatsLine', { count: chats, ago: mediumAgo(lastAt) })
        : t('hostHover.chatsCount', { count: chats }),
    ],
  ]
  if (!bot.external) {
    const channelNames = channels
      .filter((channel) => usesChannel(bot, channel))
      .map((channel) => pluginText(channel.title, channel.pluginTitle, i18n.language))
    const webhookCount = bot.webhooks?.filter((hook) => hook.enabled).length ?? 0
    const entryParts = [
      ...channelNames,
      webhookCount > 0 ? t('hostHover.webhooks', { count: webhookCount }) : null,
    ].filter(Boolean)
    if (entryParts.length > 0) {
      rows.push([t('hostHover.entries'), entryParts.join(t('hostHover.sep'))])
    }

    const grants = activeBotGrants(bot)
    let projects = 0
    let computers = 0
    let ssh = 0
    for (const grant of grants) {
      if (grant.kind === 'project' || grant.kind === 'folder') projects++
      else if (grant.kind === 'computer') computers++
      else if (grant.kind === 'ssh') ssh++
    }
    const accessParts = [
      isBotPrivate(bot) ? t('hostHover.accessPrivate') : null,
      projects > 0 ? t('hostHover.accessProjects', { count: projects }) : null,
      computers > 0 ? t('hostHover.accessHosts', { count: computers }) : null,
      ssh > 0 ? t('hostHover.accessSsh', { count: ssh }) : null,
    ].filter(Boolean)
    if (accessParts.length > 0) {
      rows.push([t('hostHover.access'), accessParts.join(t('hostHover.sep'))])
    }
  }
  return (
    <>
      <HostWhere hostId={hostId} className="kettu-host-card__where" />
      <div className="kettu-host-card__head">
        <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={32} surface="sidebar" />
        <div className="kettu-host-card__title">
          <span className="kettu-host-card__title-line">
            <b>{bot.name}</b>
            {bot.handle && <span className="kettu-host-card__handle">@{bot.handle}</span>}
          </span>
          <small>
            {bot.external ? (
              <span>
                {t('hostHover.botExternal', { service: EXTERNAL_NAMES[bot.external.provider] })}
              </span>
            ) : (
              <>
                <AgentMark agent={shown.agentId} size={12} hostId={hostId} />
                <span>{model === agent ? agent : `${agent} · ${model}`}</span>
              </>
            )}
          </small>
        </div>
        <span className="kettu-host-card__state" data-tone={state[0]}>
          {state[1]}
        </span>
      </div>
      {role && <p className="kettu-host-card__role">{role}</p>}
      <CardRows rows={rows} />
    </>
  )
}

function useRepoCounts(project: Project | null): { repos: number; changes: number } {
  const roots = useMemo(
    () => (project?.repositories ?? []).filter((r) => r.git && !r.missing).map((r) => r.path),
    [project?.repositories],
  )
  const summaries = useGitStore((s) => (project ? s.repositories[project.path] : undefined))
  const live = useGitStore((s) =>
    roots.map((root) => (s.status[root]?.repo ? statusChangedCount(s.status[root]) : -1)).join(','),
  )
  return useMemo(() => {
    const counts = live ? live.split(',').map(Number) : []
    const byRoot = new Map((summaries ?? []).map((item) => [item.root, item]))
    let changes = 0
    roots.forEach((root, i) => {
      const count = counts[i]
      changes += count !== undefined && count >= 0 ? count : (byRoot.get(root)?.changed ?? 0)
    })
    return { repos: roots.length, changes }
  }, [roots, summaries, live])
}

function ProjectCard({
  folderKey,
  hostId,
  onClose,
}: {
  folderKey: string
  hostId: string | null
  onClose: () => void
}) {
  const { t } = useTranslation('sidebar')
  const allProjects = useProjectsStore((s) => s.projects)
  const project = useMemo(
    () => allProjects.find((item) => item.path === folderKey) ?? null,
    [allProjects, folderKey],
  )
  const groupName = useProjectsStore((s) =>
    project?.groupId
      ? (hostProjectGroups(s.projectGroups, hostId).find((g) => g.id === project.groupId)?.name ??
        null)
      : null,
  )
  const [count, running, unread] = useSessionsStore(
    useShallow((s): [number, number, number] => {
      let total = 0
      let live = 0
      let fresh = 0
      for (const summary of projectGroupSummaries(s.byId, project, hostId, allProjects)) {
        if (summary.archivedAt != null || !listed(summary)) continue
        total++
        if (summary.status === 'running' || summary.status === 'starting') live++
        else if (summary.attention === 'unread') fresh++
      }
      return [total, live, fresh]
    }),
  )
  const { repos, changes } = useRepoCounts(project)
  const reposPath = project && isMultiRepoProject(project) ? project.path : null
  useEffect(() => {
    if (reposPath) return showRepositories(reposPath)
  }, [reposPath])
  const hostLabel = useHostLabel(hostId)
  const sessions = [
    t('hostHover.sessionsCount', { count }),
    running > 0 ? t('hostHover.sessionsRunning', { count: running }) : null,
    unread > 0 ? t('hostHover.sessionsUnread', { count: unread }) : null,
  ]
    .filter(Boolean)
    .join(t('hostHover.sep'))
  const rows: [string, ReactNode][] = [[t('hostHover.sessions'), sessions]]
  if (project) {
    rows.push([
      t('hostHover.repos'),
      repos === 0
        ? t('hostHover.noRepos')
        : changes > 0
          ? t('hostHover.reposChanged', { count: repos, changes })
          : t('hostHover.reposCount', { count: repos }),
    ])
  }
  if (groupName) rows.push([t('hostHover.group'), groupName])
  return (
    <>
      <HostWhere hostId={hostId} className="kettu-host-card__where" />
      <div className="kettu-host-card__head">
        <span className="kettu-host-card__folder" aria-hidden>
          {project ? (
            <ProjectMark icon={project.icon} folderSize={18} />
          ) : (
            <Glyph icon={NO_PROJECT_ICON} size={18} />
          )}
        </span>
        <div className="kettu-host-card__title">
          <b>{project?.name ?? t('project.noProject')}</b>
          <small className="kettu-host-card__path">
            {project ? compactDisplayPath(project.path) : hostLabel}
          </small>
        </div>
      </div>
      <CardRows rows={rows} />
      {project && isMultiRepoProject(project) && (
        <div className="kettu-host-card__repos">
          <ProjectReposCard project={project} onClose={onClose} />
        </div>
      )}
    </>
  )
}
