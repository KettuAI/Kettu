import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  BubbleChatAddIcon,
  Clock01Icon,
  Folder01Icon,
  LaptopIcon,
  Settings02Icon,
  Shield01Icon,
  SparklesIcon,
  Task01Icon,
  Tick02Icon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { highestGrantLevel } from '@shared/bot-grants'
import type { BotView } from '@shared/bots'
import type { SlashCommand, UserContent } from '@shared/thread'
import { ChatComposer } from '@renderer/components/affect/chat-composer'
import { Button } from '@renderer/components/ui/button'
import { ErrorBoundary, ErrorBoundaryFallback } from '@renderer/components/ui/error-boundary'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { DropOverlay } from '@renderer/features/session/attachments/drop-overlay'
import { useFileDrop } from '@renderer/features/session/attachments/use-file-drop'
import { useAddMenu } from '@renderer/features/session/composer/add-menu'
import { TrayStyles } from '@renderer/features/session/composer/affect-styles'
import { attachmentsBlock } from '@renderer/features/session/composer/attachments'
import { botDraftId, hasMessage } from '@renderer/features/session/composer/drafts'
import { HostChip } from '@renderer/features/session/composer/host-chip'
import { PromptBox } from '@renderer/features/session/composer/prompt-box'
import { SendButton } from '@renderer/features/session/composer/send-button'
import { BotLevelLink } from '@renderer/features/session/composer/session-place'
import { useBlockedEnter } from '@renderer/features/session/composer/use-blocked-enter'
import { useBoxText, usePromptBox } from '@renderer/features/session/composer/use-prompt-box'
import { useSlashCommands } from '@renderer/features/session/composer/use-slash-commands'
import {
  ColumnScroller,
  FirstMessage,
  StartingComposer,
  ThreadSkeleton,
} from '@renderer/features/session/session-states'
import { SessionView } from '@renderer/features/session/session-view'
import { useScrollbarGutter } from '@renderer/hooks/use-scrollbar-gutter'
import { Glyph } from '@renderer/features/shell/glyph'
import { SidePanelButton } from '@renderer/features/shell/header-tools'
import { HostAwayAction } from '@renderer/features/shell/host-away-action'
import { isNarrowWindow, isPhoneWindow } from '@renderer/features/shell/narrow'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { SHEET } from '@renderer/features/shell/sheet'
import { SidePanelArea } from '@renderer/features/shell/side-panel-area'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { botHost, errorMessage, hostAt } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { isMod } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, useHostsStore, useLocalHostLabel, useOtherHost } from '@renderer/stores/hosts'
import { archivedBotMainSessions, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useWebHostStore } from '@renderer/stores/web-host'
import {
  addSideTab,
  botPanel,
  closeBotManage,
  openBotEditor,
  openBotManage,
  toggleSidePane,
  useViewStore,
} from '@renderer/stores/view'
import { AgentModelPicker } from './agent-model-picker'
import { BotAvatar } from './bot-avatar'
import { buildBotFirstPromptContent } from './bot-first-prompt'
import './bot-pages.css'

const NO_COMMANDS: SlashCommand[] = []

const BotSettings = lazy(() => import('./bot-settings'))

/**
 * A Bot's page: its main chat on the standard composer, under a top bar of its own, with its work
 * in the real side panel. The panel is the main chat's once it has one.
 */
export default function BotWorkbench({ botId }: { botId: string }) {
  const { t } = useTranslation('bots')
  const bot = useBotsStore((s) => s.byId[botId])
  const refreshTargets = useBotsStore((s) => s.refreshTargets)
  const listWorkspace = useBotsStore((s) => s.listWorkspace)
  const mainSummary = useSessionsStore((s) =>
    bot?.mainSessionId ? s.byId[bot.mainSessionId] : undefined,
  )
  const sessionsLoaded = useSessionsStore((s) => s.loaded)
  const homeHostId = useBotsStore((s) => s.homes?.[botId] ?? null) ?? botHost(botId)
  const home = useOtherHost(homeHostId)
  const offline = !!home && isAway(home.connection)
  const localName = useLocalHostLabel(t('thisComputer'))
  const selfName = useHostsStore((s) => s.status?.self.name?.trim() || null)
  const webHostName = useWebHostStore((s) => s.host?.name?.trim() || null)
  const hostName = home?.name ?? selfName ?? webHostName ?? localName
  const [viewing, setViewing] = useState<string | null>(null)
  const viewingSummary = useSessionsStore((s) => (viewing ? s.byId[viewing] : undefined))
  const activeViewing = viewing && viewingSummary ? viewing : null
  const settingsPage = useViewStore((s) => (s.botManage?.botId === botId ? s.botManage.page : null))
  const [folder, setFolder] = useState<{ botId: string; path: string } | null>(null)
  const [syncedMainKey, setSyncedMainKey] = useState<string | null>(null)

  // If a Bot points to a mainSessionId absent from the local session cache (e.g. startup/first-message
  // race or an earlier remote sessions.list failure), trigger one refresh before falling back.
  const missingMainKey =
    bot?.mainSessionId && !mainSummary ? `${homeHostId ?? ''}\0${bot.mainSessionId}` : null
  const waitingInitialLocalSessions = homeHostId === null && !sessionsLoaded
  const needsMainSync =
    missingMainKey !== null &&
    !offline &&
    !waitingInitialLocalSessions &&
    syncedMainKey !== missingMainKey

  useEffect(() => {
    if (!needsMainSync || !missingMainKey) return
    let stale = false
    const sync =
      homeHostId === null
        ? useSessionsStore.getState().refresh()
        : hostAt(homeHostId, 'sessions.list', {}).then((sessions) => {
            useSessionsStore.getState().setAll(sessions, homeHostId)
          })
    void sync
      .catch(() => {})
      .finally(() => {
        if (!stale) setSyncedMainKey(missingMainKey)
      })
    return () => {
      stale = true
    }
  }, [homeHostId, missingMainKey, needsMainSync])

  useEffect(() => {
    void refreshTargets(homeHostId)
  }, [homeHostId, refreshTargets])

  const hasWork = useBotsStore((s) => {
    const current = s.byId[botId]
    if (
      current &&
      (current.activeCount > 0 ||
        current.needsYouCount > 0 ||
        current.pendingHostCount > 0 ||
        current.todayCount > 0)
    ) {
      return true
    }
    return Object.values(s.requestsById).some(
      (request) => request.botId === botId && request.archivedAt === null,
    )
  })

  const panel = bot?.mainSessionId ?? botPanel(botId)
  useEffect(() => {
    useViewStore.setState({ botPagePanel: { botId, panel } })
  }, [botId, panel])

  // Register Work and Memory tabs the first time this panel opens; keep the side panel collapsed
  // when the Bot has no work records yet (or on narrow windows) so the empty composer stays centered.
  useEffect(() => {
    if (!bot) return
    if (useViewStore.getState().sideTabs[panel]?.includes('botWork')) return
    if (hasWork && !isNarrowWindow() && !isPhoneWindow()) toggleSidePane(panel, 'botWork', true)
    else addSideTab(panel, 'botWork')
    addSideTab(panel, 'botMemory')
  }, [bot, hasWork, panel])

  // Before the main chat exists, the side panel works in the Bot's own folder.
  const needsFolder = !!bot && !mainSummary
  useEffect(() => {
    if (!needsFolder) return
    let stale = false
    listWorkspace(botId)
      .then((list) => {
        if (!stale) {
          setFolder({ botId, path: onHost(homeHostId ?? botHost(botId), list.displayPath) })
        }
      })
      .catch(() => {})
    return () => {
      stale = true
    }
  }, [botId, homeHostId, needsFolder, listWorkspace])
  const projectPath =
    mainSummary?.projectPath ?? (folder?.botId === botId ? folder.path : null) ?? null

  if (!bot) {
    return (
      <div
        className={cn(
          'flex h-full flex-col items-center justify-center gap-3 p-6 text-center',
          SHEET,
        )}
      >
        <p className="text-small text-secondary">{t('sidebar.empty')}</p>
        <Button type="button" size="sm" onClick={() => openBotEditor(null)}>
          {t('newBot')}
        </Button>
      </div>
    )
  }

  const topBar = (
    <BotTopBar
      bot={bot}
      hostName={hostName}
      panel={panel}
      projectPath={projectPath}
      viewing={activeViewing}
      onView={setViewing}
      settingsShown={settingsPage !== null}
    />
  )
  const awayBar = offline ? (
    <div role="status" className="ks-bar">
      <HugeiconsIcon
        icon={WifiDisconnected01Icon}
        strokeWidth={1.9}
        aria-hidden
        className="ks-bar__icon size-4 shrink-0"
      />
      <span className="min-w-0 flex-1 text-pretty">
        {t('page.offline', { name: bot.name, host: hostName })}
      </span>
      {home && <HostAwayAction connection={home.connection} className="ks-btn" />}
    </div>
  ) : undefined

  let content: ReactNode
  if (settingsPage) {
    content = (
      <div className="ks-session relative flex h-full min-h-0 flex-col">
        {topBar}
        <Suspense fallback={null}>
          <BotSettings botId={botId} page={settingsPage} />
        </Suspense>
      </div>
    )
  } else if (activeViewing) {
    content = (
      <SessionView
        key={activeViewing}
        sessionId={activeViewing}
        archivedBar={null}
        header={
          <>
            {topBar}
            <HistoryStrip sessionId={activeViewing} onBack={() => setViewing(null)} />
          </>
        }
      />
    )
  } else if (bot.mainSessionId && mainSummary) {
    content = (
      <SessionView
        key={bot.mainSessionId}
        sessionId={bot.mainSessionId}
        awayBar={awayBar}
        header={
          <>
            {topBar}
            <PausedStrip bot={bot} />
          </>
        }
      />
    )
  } else if (bot.mainSessionId && (waitingInitialLocalSessions || needsMainSync)) {
    content = (
      <div className="ks-session relative flex h-full min-h-0 flex-col">
        {topBar}
        <PausedStrip bot={bot} />
        <ColumnScroller className="ks-thread">
          <ThreadSkeleton />
        </ColumnScroller>
      </div>
    )
  } else {
    content = (
      <div className="ks-session relative flex h-full min-h-0 flex-col">
        {topBar}
        <PausedStrip bot={bot} />
        <BotEmptyComposer
          key={bot.id}
          bot={bot}
          offline={offline}
          awayBar={awayBar}
          hostId={homeHostId}
        />
      </div>
    )
  }

  // Offline, the page keeps its last records, greyed.
  const bodyResetKey = `${bot.id}:${settingsPage ?? ''}:${activeViewing ?? ''}:${bot.mainSessionId ?? ''}`
  const page = (
    <div
      className={cn(
        'h-full',
        SHEET,
        offline &&
          '[&_.ks-thread]:opacity-60 [&_.ks-thread]:grayscale [&_.ks-thread]:transition-[opacity,filter]',
      )}
    >
      <ErrorBoundary
        label="bot-workbench"
        resetKey={bodyResetKey}
        fallback={({ error, reset }) => (
          <div className="ks-session relative flex h-full min-h-0 flex-col">
            {topBar}
            <PausedStrip bot={bot} />
            <ErrorBoundaryFallback error={error} onRetry={reset} />
          </div>
        )}
      >
        {content}
      </ErrorBoundary>
    </div>
  )
  return projectPath ? (
    <SidePanelArea projectPath={projectPath} panel={panel}>
      {page}
    </SidePanelArea>
  ) : (
    page
  )
}

/**
 * The page's top bar: the Bot's avatar, name, handle and home computer, then New topic with the
 * earlier topics beside it, the settings toggle and the side panel's button.
 */
export function BotTopBar({
  bot,
  hostName,
  panel,
  projectPath,
  viewing,
  onView,
  settingsShown = false,
}: {
  bot: BotView
  hostName: string
  panel: string
  projectPath: string | null
  viewing: string | null
  onView: (sessionId: string | null) => void
  settingsShown?: boolean
}) {
  const { t } = useTranslation('bots')
  const resetMain = useBotsStore((s) => s.resetMain)
  const topics = useSessionsStore(useShallow((s) => archivedBotMainSessions(s.byId, bot.id)))
  const current = useSessionsStore((s) =>
    bot.mainSessionId ? s.byId[bot.mainSessionId] : undefined,
  )
  const now = useNow()
  const [resetting, setResetting] = useState(false)

  const newTopic = async () => {
    if (resetting) return
    setResetting(true)
    try {
      await resetMain(bot.id)
      onView(null)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setResetting(false)
    }
  }

  const canStartNewTopic = Boolean(bot.mainSessionId) || Boolean(viewing)

  return (
    <TopBar>
      <NoDrag className="kbw-ident">
        <BotAvatar
          avatar={bot.avatar}
          name={bot.name}
          botId={bot.id}
          size={22}
          status={bot.status}
        />
        <h1 className="kbw-ident__name">{bot.name}</h1>
        <span className="kbw-ident__handle">@{bot.handle}</span>
        <span aria-hidden className="kbw-ident__dot">
          ·
        </span>
        <button
          type="button"
          onClick={() => openBotManage(bot.id, 'advanced')}
          className="kbw-ident__home"
        >
          <Glyph icon={LaptopIcon} size={13} />
          <span>{t('page.livesOn', { host: hostName })}</span>
        </button>
      </NoDrag>
      <span className="flex-1" />
      <NoDrag className="kbw-bar-actions">
        {!settingsShown && topics.length > 0 && (
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger
                render={
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        aria-label={t('workbench.mainHistory')}
                        className="kbw-bar-icon"
                      />
                    }
                  />
                }
              >
                <Glyph icon={Clock01Icon} size={15} />
              </TooltipTrigger>
              <TooltipContent>{t('workbench.mainHistory')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" sideOffset={6} className="w-72">
              <DropdownMenuGroup>
                <DropdownMenuLabel>{t('workbench.mainHistory')}</DropdownMenuLabel>
                <DropdownMenuItem onClick={() => onView(null)}>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate font-medium text-primary">
                      {t('workbench.currentMainThread')}
                    </span>
                    <span className="truncate text-[11px] text-tertiary">
                      {current ? sessionTitle(current) : t('workbench.newMainThreadState')}
                    </span>
                  </div>
                  {viewing === null && (
                    <Glyph icon={Tick02Icon} size={13} className="shrink-0 text-primary" />
                  )}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {topics.map((item) => {
                  const when = item.archivedAt ?? item.updatedAt
                  return (
                    <DropdownMenuItem key={item.id} onClick={() => onView(item.id)}>
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="truncate text-primary">{sessionTitle(item)}</span>
                        <span className="text-[11px] text-tertiary" title={fullTime(when)}>
                          {mediumAgo(when, now)}
                        </span>
                      </div>
                      {viewing === item.id && (
                        <Glyph icon={Tick02Icon} size={13} className="shrink-0 text-primary" />
                      )}
                    </DropdownMenuItem>
                  )
                })}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {!settingsShown && canStartNewTopic && (
          <button
            type="button"
            disabled={resetting}
            aria-label={t('resetMain')}
            title={t('resetMain')}
            className="kbw-bar-btn"
            onClick={() => void newTopic()}
          >
            <Glyph icon={BubbleChatAddIcon} size={14} />
            <span className="@max-[520px]/top-bar:hidden">{t('resetMain')}</span>
          </button>
        )}
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={t('page.settings')}
                aria-pressed={settingsShown}
                className="kbw-bar-icon"
                onClick={() => (settingsShown ? closeBotManage() : openBotManage(bot.id))}
              />
            }
          >
            <Glyph icon={Settings02Icon} size={15} />
          </TooltipTrigger>
          <TooltipContent>{t('page.settings')}</TooltipContent>
        </Tooltip>
        {projectPath && (
          <>
            <span aria-hidden className="kbw-bar-sep" />
            <SidePanelButton panel={panel} projectPath={projectPath} />
          </>
        )}
      </NoDrag>
    </TopBar>
  )
}

/** An earlier topic is read only; the strip names it and goes back to the current one. */
function HistoryStrip({ sessionId, onBack }: { sessionId: string; onBack: () => void }) {
  const { t } = useTranslation('bots')
  const summary = useSessionsStore((s) => s.byId[sessionId])
  const now = useNow()
  if (!summary) return null
  const when = summary.archivedAt ?? summary.updatedAt
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-y border-(--border-subtle) bg-(--bg-subtle)/70 px-5 py-1.5 text-caption text-secondary">
      <div className="flex min-w-0 items-center gap-1.5">
        <Glyph icon={Clock01Icon} size={13} className="shrink-0 text-tertiary" />
        <span className="shrink-0 font-medium text-primary">
          {t('workbench.viewingArchivedMain')}
        </span>
        <span aria-hidden className="text-tertiary">
          ·
        </span>
        <span className="truncate">{sessionTitle(summary)}</span>
        <span
          className="hidden shrink-0 text-tertiary tabular-nums sm:inline"
          title={fullTime(when)}
        >
          ({mediumAgo(when, now)})
        </span>
      </div>
      <Button type="button" variant="outline" size="xs" className="shrink-0" onClick={onBack}>
        {t('workbench.backToCurrentMain')}
      </Button>
    </div>
  )
}

function PausedStrip({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const setPaused = useBotsStore((s) => s.setPaused)
  if (!bot.paused) return null
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-y border-(--border-subtle) bg-(--warning-tint) px-5 py-1.5 text-caption text-(--warning)">
      <span>{t('workbench.pausedBanner')}</span>
      <Button
        type="button"
        variant="outline"
        size="xs"
        onClick={() => void setPaused(bot.id, false)}
      >
        {t('resume')}
      </Button>
    </div>
  )
}

/**
 * The composer before the Bot's first message creates its main chat, on the same Chat Composer,
 * prompt box, attachments and `+` menu as New session, with the main chat's place on its tray.
 */
export function BotEmptyComposer({
  bot,
  offline = false,
  awayBar,
  hostId = null,
}: {
  bot: BotView
  offline?: boolean
  awayBar?: ReactNode
  hostId?: string | null
}) {
  const { t } = useTranslation('bots')
  const { t: tc } = useTranslation('composer')
  const sendMain = useBotsStore((s) => s.sendMain)
  const updateBot = useBotsStore((s) => s.update)
  const storePending = useBotsStore((s) => s.pendingMain?.[bot.id] ?? null)
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const gutter = useScrollbarGutter()
  const [sending, setSending] = useState(false)
  const [pendingPrompt, setPendingPrompt] = useState<{
    botId: string
    content: UserContent[]
    startedAt: number
  } | null>(null)
  const sendingRef = useRef(false)
  const draft = botDraftId(bot.id)
  const activePending = (pendingPrompt?.botId === bot.id ? pendingPrompt : null) ?? storePending
  const disabled = bot.paused || offline || sending || activePending !== null
  const botAgentName = agentName(bot.agentId, hostId)

  const drop = useFileDrop(bot.paused || offline ? null : draft, sending || activePending !== null)
  const box = usePromptBox({
    draft,
    sessionId: null,
    projectPath: null,
    noProject: true,
    hostId,
    disabled,
  })
  const { attachments, artifacts, editor } = box
  const slashCommands = useSlashCommands(null, NO_COMMANDS, NO_COMMANDS)
  const commands = useMemo(
    () => slashCommands.filter((command) => command.name !== 'btw'),
    [slashCommands],
  )
  const add = useAddMenu({ box, agentName: botAgentName, commands })

  const heldBy = useBoxText(box, (text) => attachmentsBlock(attachments, text)?.message ?? null)
  const held = heldBy === null ? null : attachmentsBlock(attachments, box.source.text)
  const holdsMessage = useBoxText(box, (text) => hasMessage(text, attachments, artifacts))
  const canSend = !disabled && holdsMessage && !held
  const blocked = bot.paused ? t('paused') : (held?.message ?? null)

  useEffect(() => {
    if (!disabled && !isPhoneWindow()) editor.current?.focus()
  }, [disabled, editor])

  const submitFirstPrompt = async () => {
    if (!canSend || sendingRef.current) return
    const taken = box.take()
    const { text, content } = buildBotFirstPromptContent(taken)
    if (content.length === 0) return
    sendingRef.current = true
    setSending(true)
    setPendingPrompt({ botId: bot.id, content, startedAt: Date.now() })
    try {
      await sendMain(bot.id, text, { content })
    } catch (error) {
      setPendingPrompt(null)
      box.restore(taken)(error)
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const blockedEnter = useBlockedEnter({
    reason: blocked,
    waiting: blocked !== null && blocked === held?.message && held.adding,
    source: box.source,
    attachments,
    send: () => void submitFirstPrompt(),
  })
  const shownError =
    box.error ?? (held && !held.adding ? held.message : null) ?? blockedEnter.refused

  const onKeyDown = (event: globalThis.KeyboardEvent) => {
    if (event.key !== 'Enter') return
    if (event.isComposing || event.keyCode === 229) return
    const sends = sendKey === 'enter' ? !event.shiftKey : isMod(event)
    if (!sends) return
    event.preventDefault()
    if (canSend) void submitFirstPrompt()
    else if (holdsMessage) blockedEnter.enter()
  }

  const applyStarter = (text: string) => {
    if (disabled) return
    box.update(text)
    requestAnimationFrame(() => box.focus())
  }

  const placeholder = t('page.placeholder', { name: bot.name })
  const description = (bot.description ?? '').trim()
  const grants = Array.isArray(bot.grants) ? bot.grants : []
  const grantCount = grants.length
  const onlyProjects = grantCount > 0 && grants.every((grant) => grant.kind === 'project')
  const grantsLabel =
    grantCount === 0
      ? t('manage.noGrants')
      : onlyProjects
        ? t('workbench.authorizedProjectCount', { count: grantCount })
        : t('workbench.grantsCount', { count: grantCount })
  const highestGrant = highestGrantLevel(grants)
  const starters = [
    { text: t('workbench.starter1'), icon: SparklesIcon },
    { text: t('workbench.starter2'), icon: Task01Icon },
  ]

  if (activePending !== null) {
    return (
      <div
        data-bot-starting-main=""
        className="ks-session flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div className="flex min-h-0 flex-1 flex-col">
          <FirstMessage
            agentId={bot.agentId}
            hostId={hostId}
            content={activePending.content}
            startedAt={activePending.startedAt}
          />
        </div>
        <StartingComposer agentId={bot.agentId} hostId={hostId} gutter={gutter} />
      </div>
    )
  }

  return (
    <div
      data-bot-empty-drop-zone=""
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      {...drop.handlers}
    >
      <div className="kbw-empty">
        <div className="kbw-empty__inner">
          <div className="kbw-hero">
            <BotAvatar
              avatar={bot.avatar}
              name={bot.name}
              botId={bot.id}
              size={56}
              status={bot.status}
            />
            <h2 className="kbw-hero__title">{bot.name}</h2>
            {description && <p className="kbw-hero__desc">{description}</p>}
            <div className="kbw-hero__meta">
              <button
                type="button"
                className="kbw-hero__meta-link"
                onClick={() => openBotManage(bot.id, 'grants')}
              >
                <Glyph icon={Folder01Icon} size={13} />
                <span>{grantsLabel}</span>
              </button>
              {highestGrant && (
                <>
                  <span aria-hidden className="kbw-hero__meta-dot">
                    ·
                  </span>
                  <span className="kbw-hero__meta-static">
                    <Glyph icon={Shield01Icon} size={13} />
                    <span>
                      {t('workbench.maxGrantLevel', {
                        level: t(`grants.levels.${highestGrant}`),
                      })}
                    </span>
                  </span>
                </>
              )}
            </div>
          </div>

          <div
            className="kettu-composer kbw-composer"
            data-composer=""
            data-composer-session={draft}
            data-variant="new"
          >
            {offline && awayBar ? (
              awayBar
            ) : (
              <ChatComposer
                field={
                  <PromptBox
                    box={box}
                    agentId={bot.agentId}
                    hostId={hostId}
                    agentName={botAgentName}
                    commands={commands}
                    placeholder={placeholder}
                    label={placeholder}
                    size={{
                      minHeight: 'calc(2 * var(--prose-size) + 14px)',
                      padding: '0',
                      lineHeight: 'calc(var(--prose-size) + 7px)',
                    }}
                    onKeyDown={onKeyDown}
                  />
                }
                onFieldFocus={box.focus}
                addSections={add.sections.map((section) => ({
                  ...section,
                  rows: section.rows.map((row) => ({ ...row, disabled: row.disabled || disabled })),
                }))}
                onAttach={(id) => {
                  if (!disabled) add.onAttach(id)
                }}
                addRequest={box.addRequest}
                approvalModes={[]}
                models={[]}
                modelSlot={
                  <AgentModelPicker
                    hostId={hostId}
                    owner={bot.name}
                    value={{ agentId: bot.agentId, model: bot.model, effort: bot.effort }}
                    onChange={(next) =>
                      void updateBot(bot.id, next).catch((error: unknown) =>
                        toast(errorMessage(error), undefined, { tone: 'warning' }),
                      )
                    }
                  />
                }
                voice={false}
                send={
                  blocked && holdsMessage ? (
                    <Tooltip>
                      <TooltipTrigger render={<span className="kettu-send-wrap" />}>
                        <SendButton disabled label={t('workbench.send')} />
                      </TooltipTrigger>
                      <TooltipContent>{blocked}</TooltipContent>
                    </Tooltip>
                  ) : (
                    <SendButton
                      disabled={!canSend}
                      busy={sending}
                      label={t('workbench.send')}
                      onClick={() => void submitFirstPrompt()}
                    />
                  )
                }
                labels={{
                  composer: placeholder,
                  add: tc('attachments.add'),
                  addMenu: tc('attachments.add'),
                  approvalMenu: tc('controls.permissionMode'),
                  selected: (label) => tc('controls.selected', { label }),
                  voiceInput: tc('controls.voiceInput'),
                  discardRecording: tc('controls.discardRecording'),
                  useRecording: tc('controls.useRecording'),
                }}
                foot={
                  <div className="ui-as-composer__tray kettu-tray">
                    <TrayStyles />
                    <span className="kettu-tray__group">
                      <HostChip hostId={hostId} />
                      <span className="ui-as-tray-link kettu-tray-link--project" data-static="">
                        <ProjectMark open />
                        <span className="kettu-tray-link__text">
                          {t('workbench.space', { name: bot.name })}
                        </span>
                      </span>
                      <BotLevelLink />
                    </span>
                    {shownError && (
                      <p className="kettu-tray__error" role="alert" title={shownError}>
                        {shownError}
                      </p>
                    )}
                  </div>
                }
              />
            )}
          </div>

          {!offline && (
            <div className="kbw-starters">
              {starters.map((starter) => (
                <button
                  key={starter.text}
                  type="button"
                  disabled={disabled}
                  onClick={() => applyStarter(starter.text)}
                  className="kbw-starter"
                >
                  <Glyph icon={starter.icon} size={13} />
                  <span>{starter.text}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <DropOverlay shown={drop.over} starting={sending} agentName={bot.name} />
    </div>
  )
}
