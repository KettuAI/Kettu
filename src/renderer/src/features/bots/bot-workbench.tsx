import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDown01Icon,
  BubbleChatAddIcon,
  Clock01Icon,
  LaptopIcon,
  Settings02Icon,
  SparklesIcon,
  Task01Icon,
  Tick02Icon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { BotView } from '@shared/bots'
import type { SlashCommand } from '@shared/thread'
import { ChatComposer } from '@renderer/components/affect/chat-composer'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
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
import { SessionView } from '@renderer/features/session/session-view'
import { Glyph } from '@renderer/features/shell/glyph'
import { SidePanelButton } from '@renderer/features/shell/header-tools'
import { HostAwayAction } from '@renderer/features/shell/host-away-action'
import { isNarrowWindow, isPhoneWindow } from '@renderer/features/shell/narrow'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { SHEET } from '@renderer/features/shell/sheet'
import { SidePanelArea } from '@renderer/features/shell/side-panel-area'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { botHost, errorMessage } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { isMod } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, useHostsStore, useLocalHostLabel, useOtherHost } from '@renderer/stores/hosts'
import { archivedBotMainSessions, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  addSideTab,
  botPanel,
  openBotEditor,
  openBotManage,
  toggleSidePane,
  useViewStore,
} from '@renderer/stores/view'
import { BotAvatar } from './bot-avatar'
import { buildBotFirstPromptContent } from './bot-first-prompt'

const NO_COMMANDS: SlashCommand[] = []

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
  const homeHostId = botHost(botId)
  const home = useOtherHost(homeHostId)
  const offline = !!home && isAway(home.connection)
  const localName = useLocalHostLabel(t('thisComputer'))
  const selfName = useHostsStore((s) => s.status?.self.name?.trim() || null)
  const hostName = home?.name ?? selfName ?? localName
  const [viewing, setViewing] = useState<string | null>(null)
  const [folder, setFolder] = useState<{ botId: string; path: string } | null>(null)

  useEffect(() => {
    void refreshTargets(homeHostId)
  }, [homeHostId, refreshTargets])

  const panel = bot?.mainSessionId ?? botPanel(botId)
  useEffect(() => {
    useViewStore.setState({ botPagePanel: { botId, panel } })
  }, [botId, panel])

  // The first time a panel shows on the page, its row gets Work and Memory, Work shown.
  useEffect(() => {
    if (useViewStore.getState().sideTabs[panel]?.includes('botWork')) return
    // A narrow window lays the panel over the chat, so it waits for the user there.
    if (isNarrowWindow() || isPhoneWindow()) addSideTab(panel, 'botWork')
    else toggleSidePane(panel, 'botWork', true)
    addSideTab(panel, 'botMemory')
  }, [panel])

  // Before the main chat exists, the side panel works in the Bot's own folder.
  const needsFolder = !!bot && !mainSummary
  useEffect(() => {
    if (!needsFolder) return
    let stale = false
    listWorkspace(botId)
      .then((list) => {
        if (!stale) setFolder({ botId, path: onHost(homeHostId, list.displayPath) })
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
      viewing={viewing}
      onView={setViewing}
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
  if (viewing) {
    content = (
      <SessionView
        key={viewing}
        sessionId={viewing}
        archivedBar={null}
        header={
          <>
            {topBar}
            <HistoryStrip sessionId={viewing} onBack={() => setViewing(null)} />
          </>
        }
      />
    )
  } else if (bot.mainSessionId) {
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
  } else {
    content = (
      <div className="flex h-full min-h-0 flex-col">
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
  const page = (
    <div
      className={cn(
        'h-full',
        SHEET,
        offline &&
          '[&_.ks-thread]:opacity-60 [&_.ks-thread]:grayscale [&_.ks-thread]:transition-[opacity,filter]',
      )}
    >
      {content}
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
 * earlier topics beside it, Manage and the side panel's button.
 */
export function BotTopBar({
  bot,
  hostName,
  panel,
  projectPath,
  viewing,
  onView,
}: {
  bot: BotView
  hostName: string
  panel: string
  projectPath: string | null
  viewing: string | null
  onView: (sessionId: string | null) => void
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

  return (
    <TopBar>
      <NoDrag className="min-w-0 gap-2 overflow-x-clip">
        <BotAvatar
          avatar={bot.avatar}
          name={bot.name}
          botId={bot.id}
          size={24}
          status={bot.status}
        />
        <h1 className="min-w-8 shrink truncate text-label font-semibold text-primary">
          {bot.name}
        </h1>
        <span className="shrink-0 font-mono text-caption text-tertiary">@{bot.handle}</span>
        <button
          type="button"
          onClick={() => openBotManage(bot.id, 'advanced')}
          className="ks-chip ks-workspace-chip app-region-no-drag ml-1 min-w-0 shrink-1000"
        >
          <Glyph icon={LaptopIcon} size={13} className="shrink-0" />
          <span className="ks-chip__text">{t('page.livesOn', { host: hostName })}</span>
        </button>
      </NoDrag>
      <span className="flex-1" />
      <NoDrag className="kp-bar-tools shrink-0 gap-1.5">
        <div className="flex items-center gap-px">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={resetting || !bot.mainSessionId}
            className={cn(topics.length > 0 && 'rounded-r-none')}
            onClick={() => void newTopic()}
          >
            <Glyph icon={BubbleChatAddIcon} size={14} />
            <span className="@max-[520px]/top-bar:hidden">{t('resetMain')}</span>
          </Button>
          {topics.length > 0 && (
            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <DropdownMenuTrigger
                      render={
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-label={t('workbench.mainHistory')}
                          className="rounded-l-none px-1.5"
                        />
                      }
                    />
                  }
                >
                  <Glyph icon={ArrowDown01Icon} size={13} />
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
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => openBotManage(bot.id)}>
          <Glyph icon={Settings02Icon} size={14} />
          <span className="@max-[520px]/top-bar:hidden">{t('page.manage')}</span>
        </Button>
        {projectPath && <SidePanelButton panel={panel} projectPath={projectPath} />}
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
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
  const draft = botDraftId(bot.id)
  const disabled = bot.paused || offline || sending
  const botAgentName = agentName(bot.agentId, null)

  const drop = useFileDrop(bot.paused || offline ? null : draft, sending)
  const box = usePromptBox({
    draft,
    sessionId: null,
    projectPath: null,
    noProject: true,
    hostId: null,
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
    try {
      await sendMain(bot.id, text, { content })
    } catch (error) {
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
  const starters = [
    { text: t('workbench.starter1'), icon: SparklesIcon },
    { text: t('workbench.starter2'), icon: Task01Icon },
  ]

  return (
    <div
      data-bot-empty-drop-zone=""
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      {...drop.handlers}
    >
      <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8 pb-14">
        <div className="mb-6 flex max-w-[440px] flex-col items-center text-center">
          <BotAvatar
            avatar={bot.avatar}
            name={bot.name}
            botId={bot.id}
            size={56}
            status={bot.status}
          />
          <h2 className="mt-3.5 text-[20px] leading-snug font-semibold tracking-tight text-primary">
            {bot.name}
          </h2>
          <p className="mt-1 text-[13px] leading-relaxed text-tertiary">
            {bot.description || t('workbench.emptyBody', { name: bot.name })}
          </p>
        </div>

        <div
          className="kettu-composer w-full max-w-(--thread-column)"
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
                  hostId={null}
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
                <button
                  type="button"
                  onClick={() => openBotManage(bot.id, 'advanced')}
                  title={t('editor.harness')}
                  className="inline-flex h-7 max-w-[220px] items-center gap-1.5 rounded-lg px-2 text-[12.5px] font-medium text-secondary transition-colors hover:bg-(--bg-hover) hover:text-primary"
                >
                  <AgentMark agent={bot.agentId} size={14} hostId={null} />
                  <span className="truncate">{bot.model || botAgentName}</span>
                </button>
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
          <div className="mt-4 flex max-w-[640px] flex-wrap justify-center gap-1.5">
            {starters.map((starter) => (
              <button
                key={starter.text}
                type="button"
                disabled={disabled}
                onClick={() => applyStarter(starter.text)}
                className="inline-flex h-7 items-center gap-1.5 rounded-full bg-(--bg-hover)/75 px-3 text-[12px] text-secondary shadow-[inset_0_0_0_1px_var(--border-subtle)] transition-colors hover:bg-(--bg-hover) hover:text-primary disabled:opacity-45"
              >
                <Glyph icon={starter.icon} size={12} className="text-tertiary" />
                <span>{starter.text}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <DropOverlay shown={drop.over} starting={sending} agentName={bot.name} />
    </div>
  )
}
