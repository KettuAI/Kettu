// Bot 桌面端主工作台（严格复用 Kettu 原生双独立圆角纸片壳层与设计令牌）：
// - 架构：与 SidePanelArea 同源的 ResizablePanelGroup + 双独立 SHEET 纸片 + 8px 桌面缝隙，支持拖拽调宽与收起/展开持久化。
// - 顶栏：单行 52px 原生 TopBar（与右侧 .kp-head 底线无缝连成一线），右侧为全无边框 .kp-tool 图标组与 ··· 更多菜单。
// - 主对话区：已有主会话时复用原生 SessionView；首次空态复用原生 ChatComposer + SendButton + 轻起手建议。
// - 右侧纸片：5 标签 BotWorkPanel（Work / Files / Role / Memory / Channels）。

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  BubbleChatAddIcon,
  Clock01Icon,
  Delete02Icon,
  MoreHorizontalIcon,
  PauseIcon,
  PencilEdit02Icon,
  PlayIcon,
  PlugSocketIcon,
  SentIcon,
  SidebarRightIcon,
  SparklesIcon,
  Task01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useDefaultLayout } from 'react-resizable-panels'
import { useShallow } from 'zustand/react/shallow'
import {
  botProjectBasename,
  filterAuthorizedTargets,
  type BotHostTarget,
  type BotView,
} from '@shared/bots'
import type { SlashCommand } from '@shared/thread'
import { ChatComposer, type ComposerAddSection } from '@renderer/components/affect/chat-composer'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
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
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@renderer/components/ui/resizable'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { DropOverlay } from '@renderer/features/session/attachments/drop-overlay'
import { useFileDrop } from '@renderer/features/session/attachments/use-file-drop'
import { useAddMenu } from '@renderer/features/session/composer/add-menu'
import { TrayStyles } from '@renderer/features/session/composer/affect-styles'
import { attachmentsBlock, dropAttachments } from '@renderer/features/session/composer/attachments'
import { botDraftId, clearDraft, hasMessage } from '@renderer/features/session/composer/drafts'
import { PromptBox } from '@renderer/features/session/composer/prompt-box'
import { SendButton } from '@renderer/features/session/composer/send-button'
import { useBlockedEnter } from '@renderer/features/session/composer/use-blocked-enter'
import { useBoxText, usePromptBox } from '@renderer/features/session/composer/use-prompt-box'
import { useSlashCommands } from '@renderer/features/session/composer/use-slash-commands'
import { SessionView } from '@renderer/features/session/session-view'
import { Glyph } from '@renderer/features/shell/glyph'
import { isPhoneWindow, useNarrowWindow, usePhoneWindow } from '@renderer/features/shell/narrow'
import { PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { SHEET, SHEET_PANEL } from '@renderer/features/shell/sheet'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { botHost, errorMessage } from '@renderer/lib/host'
import { isMod } from '@renderer/lib/platform'
import { layoutStorage } from '@renderer/lib/storage'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import {
  countBotHistoricalSessions,
  isBotBoundToChannel,
  useBotsStore,
} from '@renderer/stores/bots'
import { archivedBotMainSessions, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { openBotEditor, openNewSession } from '@renderer/stores/view'
import { BotAvatar } from './bot-avatar'
import { buildBotFirstPromptContent } from './bot-first-prompt'
import { BotProjectsChip } from './bot-projects-chip'
import { BotWorkPanel, type BotPanelTab } from './bot-work-panel'

const PANEL_OPEN_KEY = 'kettu:bot-panel-open'
const PANEL_DEFAULT_SIZE = '432px'
const PANEL_MIN_WIDTH = 340
const MAIN_MIN_WIDTH = 360
const NO_COMMANDS: SlashCommand[] = []

/** 读取右侧 Bot 面板的展开偏好，默认展开（符合首次直达在线状态与渠道入口的设计约定）。 */
function readPanelOpenPreference(): boolean {
  try {
    const raw = layoutStorage.getItem(PANEL_OPEN_KEY)
    if (raw === '0' || raw === 'false') return false
    return true
  } catch {
    return true
  }
}

function writePanelOpenPreference(open: boolean): void {
  try {
    layoutStorage.setItem(PANEL_OPEN_KEY, open ? '1' : '0')
  } catch {
    // 忽略受限存储异常
  }
}

export default function BotWorkbench({ botId }: { botId: string }) {
  const { t } = useTranslation('bots')
  const bot = useBotsStore((s) => s.byId[botId])
  const targets = useBotsStore((s) => s.targets)
  const channels = useBotsStore((s) => s.channels)
  const requestsById = useBotsStore((s) => s.requestsById)
  const refreshTargets = useBotsStore((s) => s.refreshTargets)
  const refreshChannels = useBotsStore((s) => s.refreshChannels)
  const setPaused = useBotsStore((s) => s.setPaused)
  const resetMain = useBotsStore((s) => s.resetMain)
  const remove = useBotsStore((s) => s.remove)
  const dispatch = useBotsStore((s) => s.dispatch)
  const sessionsById = useSessionsStore((s) => s.byId)
  const archivedMainThreads = useSessionsStore(
    useShallow((s) => archivedBotMainSessions(s.byId, botId)),
  )
  const currentMainSummary = useSessionsStore((s) =>
    bot?.mainSessionId ? s.byId[bot.mainSessionId] : undefined,
  )
  const now = useNow()

  const narrow = useNarrowWindow()
  const phone = usePhoneWindow()
  const compactPane = phone || narrow
  const [panelOpen, setPanelOpenState] = useState<boolean>(() =>
    compactPane ? false : readPanelOpenPreference(),
  )
  const [panelTab, setPanelTab] = useState<BotPanelTab>('work')
  const [quickOpen, setQuickOpen] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [viewingHistory, setViewingHistory] = useState<{
    botId: string
    sessionId: string
  } | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [keepSessions, setKeepSessions] = useState(true)
  const [deleting, setDeleting] = useState(false)

  const activeHistory = useMemo(() => {
    if (!viewingHistory || viewingHistory.botId !== botId) return null
    return archivedMainThreads.find((s) => s.id === viewingHistory.sessionId) ?? null
  }, [viewingHistory, botId, archivedMainThreads])

  const setPanelOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    setPanelOpenState((prev) => {
      const value = typeof next === 'function' ? next(prev) : next
      if (!compactPane) writePanelOpenPreference(value)
      return value
    })
  }

  useEffect(() => {
    void refreshTargets(botHost(botId))
    void refreshChannels()
  }, [botId, refreshTargets, refreshChannels])

  // Refresh host load snapshots (workingSessions) when the Bot or its main conversation changes state.
  const targetLoadSignal = `${bot?.status ?? ''}:${bot?.activeCount ?? 0}:${currentMainSummary?.status ?? ''}`
  const lastTargetLoadSignal = useRef<{ botId: string; signal: string } | null>(null)
  useEffect(() => {
    const prev = lastTargetLoadSignal.current
    lastTargetLoadSignal.current = { botId, signal: targetLoadSignal }
    if (!prev || prev.botId !== botId || prev.signal === targetLoadSignal) return
    void refreshTargets(botHost(botId))
  }, [botId, targetLoadSignal, refreshTargets])

  const layout = useDefaultLayout({
    id: 'bot-work-panel',
    panelIds: !compactPane && panelOpen ? ['bot-main', 'bot-panel'] : ['bot-main'],
    storage: layoutStorage,
    onlySaveAfterUserInteractions: true,
  })

  const homeTarget = useMemo(() => targets.find((item) => item.self), [targets])
  const homeName = homeTarget?.name ?? t('thisComputer')
  const authorizedTargets = useMemo(
    () => (bot ? filterAuthorizedTargets(bot, targets) : []),
    [bot, targets],
  )
  const onlineCount = authorizedTargets.filter((item) => item.online).length

  const sessionCount = useMemo(
    () => (bot ? countBotHistoricalSessions(bot.id, sessionsById, requestsById) : 0),
    [bot, sessionsById, requestsById],
  )

  const channelBadges = useMemo(() => {
    if (!bot) return []
    return channels
      .filter((ch) => isBotBoundToChannel(bot, ch))
      .map((ch) => {
        const needsSetup = ch.missingRequiredSettings.length > 0
        return {
          key: ch.channelKey,
          label: ch.shortLabel,
          state: needsSetup ? ('needsSetup' as const) : ch.state,
          tooltip: needsSetup
            ? t('channels.state.needsSetup')
            : ch.detail || t(`channels.state.${ch.state}`),
        }
      })
  }, [bot, channels, t])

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

  const handleResetMain = async () => {
    if (resetting) return
    setResetting(true)
    try {
      await resetMain(bot.id)
      setViewingHistory(null)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setResetting(false)
    }
  }

  const handleDelete = async () => {
    setDeleting(true)
    try {
      await remove(bot.id, keepSessions)
      const draft = botDraftId(bot.id)
      dropAttachments(draft)
      clearDraft(draft)
      setDeleteOpen(false)
      openNewSession(null, null)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
      setDeleting(false)
    }
  }

  const mainSheet = (
    <div className={cn('flex h-full min-h-0 flex-col', SHEET)}>
      <TopBar className="shadow-[inset_0_-1px_0_var(--border-subtle)]">
        <NoDrag className="min-w-0 flex-1 gap-2 overflow-x-clip">
          <BotAvatar
            avatar={bot.avatar}
            name={bot.name}
            botId={bot.id}
            size={28}
            status={bot.status}
          />
          <h1 className="shrink-0 truncate text-[13.5px] font-semibold text-primary">{bot.name}</h1>
          <span className="shrink-0 font-mono text-[12px] text-tertiary">@{bot.handle}</span>
          <span
            aria-hidden
            className="hidden shrink-0 text-[12px] text-(--text-disabled) sm:inline"
          >
            ·
          </span>
          <span className="hidden min-w-0 truncate text-[12px] text-tertiary sm:inline">
            {t('homeHost', { name: homeName })}
            {authorizedTargets.length > 0
              ? ` · ${t('onlineHosts', { online: onlineCount, total: authorizedTargets.length })}`
              : ''}
          </span>
          {channelBadges.length > 0 && (
            <div className="hidden shrink-0 items-center gap-1 md:flex">
              {channelBadges.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => {
                    setPanelOpen(true)
                    setPanelTab('channels')
                  }}
                  title={item.tooltip}
                  className="inline-flex h-[22px] items-center gap-1.5 rounded-md bg-(--bg-hover) px-2 text-[11px] font-medium text-secondary transition-colors hover:bg-(--bg-selected) hover:text-primary"
                >
                  <span
                    className={cn(
                      'size-1.5 rounded-full',
                      item.state === 'connected'
                        ? 'bg-(--success)'
                        : item.state === 'needsSetup' ||
                            item.state === 'connecting' ||
                            item.state === 'reconnecting'
                          ? 'bg-(--warning)'
                          : item.state === 'error'
                            ? 'bg-(--danger)'
                            : 'bg-(--border-strong)',
                    )}
                  />
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </NoDrag>

        <NoDrag className="shrink-0 gap-0.5">
          <PanelButton
            label={t('resetMain')}
            disabled={resetting || !bot.mainSessionId}
            onClick={() => void handleResetMain()}
          >
            <PaneIcon icon={BubbleChatAddIcon} size={15} />
          </PanelButton>
          {archivedMainThreads.length > 0 && (
            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <DropdownMenuTrigger
                      type="button"
                      aria-label={t('workbench.mainHistory')}
                      className={cn(
                        'kp-tool kp-tool--count app-region-no-drag',
                        activeHistory && 'bg-(--bg-selected) text-primary',
                      )}
                    />
                  }
                >
                  <PaneIcon icon={Clock01Icon} size={14} />
                  <span>{archivedMainThreads.length}</span>
                </TooltipTrigger>
                <TooltipContent>{t('workbench.mainHistory')}</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" sideOffset={6} className="w-72">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{t('workbench.mainHistory')}</DropdownMenuLabel>
                  <DropdownMenuItem onClick={() => setViewingHistory(null)}>
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate font-medium text-primary">
                        {t('workbench.currentMainThread')}
                      </span>
                      <span className="truncate text-[11px] text-tertiary">
                        {currentMainSummary
                          ? sessionTitle(currentMainSummary)
                          : t('workbench.newMainThreadState')}
                      </span>
                    </div>
                    {activeHistory === null && (
                      <Glyph icon={Tick02Icon} size={13} className="shrink-0 text-primary" />
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  {archivedMainThreads.map((item) => {
                    const selected = activeHistory?.id === item.id
                    const when = item.archivedAt ?? item.updatedAt
                    return (
                      <DropdownMenuItem
                        key={item.id}
                        onClick={() => setViewingHistory({ botId: bot.id, sessionId: item.id })}
                      >
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate text-primary">{sessionTitle(item)}</span>
                          <span className="text-[11px] text-tertiary" title={fullTime(when)}>
                            {mediumAgo(when, now)}
                          </span>
                        </div>
                        {selected && (
                          <Glyph icon={Tick02Icon} size={13} className="shrink-0 text-primary" />
                        )}
                      </DropdownMenuItem>
                    )
                  })}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          <PanelButton
            label={t('workbench.quickDispatch')}
            pressed={quickOpen}
            disabled={bot.paused}
            onClick={() => setQuickOpen((v) => !v)}
          >
            <PaneIcon icon={SentIcon} size={15} />
          </PanelButton>

          <PanelButton
            label={bot.paused ? t('resume') : t('pause')}
            pressed={bot.paused}
            onClick={() => void setPaused(bot.id, !bot.paused)}
          >
            <PaneIcon icon={bot.paused ? PlayIcon : PauseIcon} size={14} />
          </PanelButton>

          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger
                render={
                  <DropdownMenuTrigger
                    type="button"
                    aria-label={t('workbench.moreActions')}
                    className="kp-tool app-region-no-drag"
                  />
                }
              >
                <PaneIcon icon={MoreHorizontalIcon} size={15} />
              </TooltipTrigger>
              <TooltipContent>{t('workbench.moreActions')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" sideOffset={6} className="w-48">
              <DropdownMenuItem onClick={() => openBotEditor(bot.id)}>
                <Glyph icon={PencilEdit02Icon} size={14} />
                <span>{t('editBot')}</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-danger focus:text-danger"
                onClick={() => setDeleteOpen(true)}
              >
                <Glyph icon={Delete02Icon} size={14} />
                <span>{t('deleteBot')}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {!panelOpen && (
            <PanelButton label={t('workbench.openPanel')} onClick={() => setPanelOpen(true)}>
              <PaneIcon icon={SidebarRightIcon} size={15} />
            </PanelButton>
          )}
        </NoDrag>
      </TopBar>

      {bot.paused && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-(--border-subtle) bg-(--warning-tint) px-4 py-1.5 text-caption text-(--warning)">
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
      )}

      {quickOpen && (
        <QuickDispatchBar
          bot={bot}
          targets={authorizedTargets}
          onClose={() => setQuickOpen(false)}
          onDispatch={async (params) => {
            await dispatch({ botId: bot.id, ...params })
            setQuickOpen(false)
          }}
        />
      )}

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {activeHistory ? (
          <>
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-(--border-subtle) bg-(--bg-subtle)/70 px-4 py-1.5 text-caption text-secondary">
              <div className="flex min-w-0 items-center gap-1.5">
                <Glyph icon={Clock01Icon} size={13} className="shrink-0 text-tertiary" />
                <span className="shrink-0 font-medium text-primary">
                  {t('workbench.viewingArchivedMain')}
                </span>
                <span aria-hidden className="text-tertiary">
                  ·
                </span>
                <span className="truncate text-secondary">{sessionTitle(activeHistory)}</span>
                <span
                  className="hidden shrink-0 text-tertiary tabular-nums sm:inline"
                  title={fullTime(activeHistory.archivedAt ?? activeHistory.updatedAt)}
                >
                  ({mediumAgo(activeHistory.archivedAt ?? activeHistory.updatedAt, now)})
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="shrink-0"
                onClick={() => setViewingHistory(null)}
              >
                {t('workbench.backToCurrentMain')}
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden">
              <SessionView
                key={activeHistory.id}
                sessionId={activeHistory.id}
                hideHeader
                archivedBar={null}
              />
            </div>
          </>
        ) : bot.mainSessionId ? (
          <SessionView key={bot.mainSessionId} sessionId={bot.mainSessionId} hideHeader />
        ) : (
          <BotEmptyComposer
            key={bot.id}
            bot={bot}
            onSent={() => setViewingHistory(null)}
            onQuickDispatch={() => setQuickOpen(true)}
            onOpenChannels={() => {
              setPanelOpen(true)
              setPanelTab('channels')
            }}
          />
        )}
      </div>
    </div>
  )

  const panelSheet = (
    <BotWorkPanel
      bot={bot}
      targets={authorizedTargets}
      tab={panelTab}
      onTabChange={setPanelTab}
      onClose={() => setPanelOpen(false)}
      onQuickDispatch={() => {
        if (compactPane) setPanelOpen(false)
        setQuickOpen(true)
      }}
      maximized={compactPane && panelOpen}
    />
  )

  return (
    <>
      {compactPane ? (
        <div className="kettu-pane-area relative h-full min-h-0">
          {mainSheet}
          {panelOpen && panelSheet}
        </div>
      ) : (
        <ResizablePanelGroup
          orientation="horizontal"
          defaultLayout={layout.defaultLayout}
          onLayoutChanged={layout.onLayoutChanged}
          className="kettu-pane-area relative h-full"
          style={SHEET_PANEL}
        >
          <ResizablePanel
            id="bot-main"
            minSize={MAIN_MIN_WIDTH}
            className="min-w-0"
            style={SHEET_PANEL}
          >
            {mainSheet}
          </ResizablePanel>

          {panelOpen && (
            <>
              <ResizableHandle className="kp-resizer app-region-no-drag w-(--sheet-gap)" />
              <ResizablePanel
                id="bot-panel"
                defaultSize={PANEL_DEFAULT_SIZE}
                minSize={PANEL_MIN_WIDTH}
                groupResizeBehavior="preserve-pixel-size"
                className="min-w-0"
                style={SHEET_PANEL}
              >
                {panelSheet}
              </ResizablePanel>
            </>
          )}
        </ResizablePanelGroup>
      )}

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('deleteConfirmTitle', { name: bot.name })}</AlertDialogTitle>
            <AlertDialogDescription>{t('deleteConfirmBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          <label className="flex cursor-pointer items-start gap-2 rounded-lg bg-(--bg-subtle) p-2.5 text-caption text-primary">
            <input
              type="checkbox"
              checked={keepSessions}
              onChange={(e) => setKeepSessions(e.target.checked)}
              className="mt-0.5 size-3.5 accent-(--control-on)"
            />
            <span>
              <span className="block font-medium">
                {t('keepSessionsLabel', { count: sessionCount })}
              </span>
              <span className="mt-0.5 block text-[11.5px] text-tertiary">
                {t('keepSessionsHint')}
              </span>
            </span>
          </label>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>{t('work.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={() => void handleDelete()}
            >
              {t('deleteBot')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/**
 * Initial empty-conversation composer for a Bot before its first turn creates `mainSessionId`.
 * Reuses the standard PromptBox, attachment pipeline, file drop overlay, and `+` menu so the
 * very first message has full parity with New Session and Session composers.
 */
export function BotEmptyComposer({
  bot,
  onSent,
  onQuickDispatch,
  onOpenChannels,
}: {
  bot: BotView
  onSent: () => void
  onQuickDispatch: () => void
  onOpenChannels: () => void
}) {
  const { t } = useTranslation('bots')
  const { t: tc } = useTranslation('composer')
  const sendMain = useBotsStore((s) => s.sendMain)
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
  const draft = botDraftId(bot.id)
  const disabled = bot.paused || sending
  const botAgentName = agentName(bot.agentId, null)

  const drop = useFileDrop(bot.paused ? null : draft, sending)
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
  const add = useAddMenu({
    box,
    agentName: botAgentName,
    commands,
  })

  const heldBy = useBoxText(box, (text) => attachmentsBlock(attachments, text)?.message ?? null)
  const held = heldBy === null ? null : attachmentsBlock(attachments, box.source.text)
  const holdsMessage = useBoxText(box, (text) => hasMessage(text, attachments, artifacts))
  const canSend = !disabled && holdsMessage && !held
  const blocked = bot.paused ? t('paused') : (held?.message ?? null)

  useEffect(() => {
    if (!bot.paused && !isPhoneWindow()) editor.current?.focus()
  }, [bot.paused, editor])

  const submitFirstPrompt = async () => {
    if (!canSend || sendingRef.current) return
    const taken = box.take()
    const { text, content } = buildBotFirstPromptContent(taken)
    if (content.length === 0) return
    sendingRef.current = true
    setSending(true)
    try {
      await sendMain(bot.id, text, { content })
      onSent()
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

  const addSections: ComposerAddSection[] = [
    ...add.sections.map((section) => ({
      ...section,
      rows: section.rows.map((row) => ({
        ...row,
        disabled: row.disabled || disabled,
      })),
    })),
    {
      rows: [
        {
          id: 'dispatch',
          label: t('workbench.quickDispatch'),
          description: t('workbench.quickDispatchTitle'),
          icon: <Glyph icon={SentIcon} size={14} />,
          disabled,
        },
        {
          id: 'channels',
          label: t('tabs.channels'),
          description: t('channels.installChannelPlugin'),
          icon: <Glyph icon={PlugSocketIcon} size={14} />,
        },
        {
          id: 'edit',
          label: t('editBot'),
          description: t('channels.configRowTitle'),
          icon: <Glyph icon={PencilEdit02Icon} size={14} />,
        },
      ],
    },
  ]

  const onComposerAttach = (id: string) => {
    if (id === 'dispatch') {
      if (!disabled) onQuickDispatch()
    } else if (id === 'channels') {
      onOpenChannels()
    } else if (id === 'edit') {
      openBotEditor(bot.id)
    } else if (!disabled) {
      add.onAttach(id)
    }
  }

  const placeholder = t('workbench.placeholder', {
    name: bot.name,
    handle: bot.handle,
  })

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
          className="kettu-composer w-full max-w-[680px]"
          data-composer=""
          data-composer-session={draft}
          data-variant="new"
        >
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
            addSections={addSections}
            onAttach={onComposerAttach}
            addRequest={box.addRequest}
            approvalModes={[]}
            models={[]}
            start={<BotProjectsChip bot={bot} />}
            modelSlot={
              <button
                type="button"
                onClick={() => openBotEditor(bot.id)}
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
              bot.paused || shownError ? (
                <div className="ui-as-composer__tray kettu-tray">
                  <TrayStyles />
                  {shownError && (
                    <p className="kettu-tray__error" role="alert" title={shownError}>
                      {shownError}
                    </p>
                  )}
                  {bot.paused && (
                    <span className="ml-auto inline-flex items-center gap-1.5 px-1.5 text-[12px] text-tertiary">
                      <span className="size-1.5 rounded-full bg-(--warning)" />
                      <span>{t('paused')}</span>
                    </span>
                  )}
                </div>
              ) : null
            }
          />
        </div>

        <div className="mt-4 flex max-w-[640px] flex-wrap justify-center gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => applyStarter(t('workbench.starter1'))}
            className="inline-flex h-7 items-center gap-1.5 rounded-full bg-(--bg-hover)/75 px-3 text-[12px] text-secondary shadow-[inset_0_0_0_1px_var(--border-subtle)] transition-colors hover:bg-(--bg-hover) hover:text-primary disabled:opacity-45"
          >
            <Glyph icon={SparklesIcon} size={12} className="text-tertiary" />
            <span>{t('workbench.starter1')}</span>
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => applyStarter(t('workbench.starter2'))}
            className="inline-flex h-7 items-center gap-1.5 rounded-full bg-(--bg-hover)/75 px-3 text-[12px] text-secondary shadow-[inset_0_0_0_1px_var(--border-subtle)] transition-colors hover:bg-(--bg-hover) hover:text-primary disabled:opacity-45"
          >
            <Glyph icon={Task01Icon} size={12} className="text-tertiary" />
            <span>{t('workbench.starter2')}</span>
          </button>
          <button
            type="button"
            onClick={onOpenChannels}
            className="inline-flex h-7 items-center gap-1.5 rounded-full bg-(--bg-hover)/75 px-3 text-[12px] text-secondary shadow-[inset_0_0_0_1px_var(--border-subtle)] transition-colors hover:bg-(--bg-hover) hover:text-primary"
          >
            <Glyph icon={PlugSocketIcon} size={12} className="text-tertiary" />
            <span>{t('workbench.starter3')}</span>
          </button>
        </div>
      </div>

      <DropOverlay shown={drop.over} starting={sending} agentName={bot.name} />
    </div>
  )
}

function QuickDispatchBar({
  bot,
  targets,
  onClose,
  onDispatch,
}: {
  bot: BotView
  targets: BotHostTarget[]
  onClose: () => void
  onDispatch: (params: {
    targetHostId: string | null
    projectPath: string
    title: string
    prompt: string
    worktree: boolean
  }) => Promise<void>
}) {
  const { t } = useTranslation('bots')
  const options = useMemo(() => {
    const rows: Array<{
      key: string
      hostId: string | null
      hostName: string
      online: boolean
      projectPath: string
      projectName: string
    }> = []
    for (const host of targets) {
      for (const proj of host.projects) {
        rows.push({
          key: `${host.hostId ?? 'local'}::${proj.path}`,
          hostId: host.hostId,
          hostName: host.name,
          online: host.online,
          projectPath: proj.path,
          projectName: proj.name,
        })
      }
      for (const folder of host.extraFolders ?? []) {
        const label = folder.name ?? botProjectBasename(folder.path, host.platform)
        const accessTag =
          folder.access === 'write'
            ? t('projectsChip.folderReadWrite')
            : t('projectsChip.folderReadOnly')
        rows.push({
          key: `${host.hostId ?? 'local'}::extra::${folder.path}`,
          hostId: host.hostId,
          hostName: host.name,
          online: host.online,
          projectPath: folder.path,
          projectName: `${label} (${accessTag})`,
        })
      }
    }
    return rows
  }, [targets, t])

  const defaultChoice =
    bot.targets.length > 0
      ? `${bot.targets[0]!.hostId ?? 'local'}::${bot.targets[0]!.projectPath}`
      : (options[0]?.key ?? '')
  const [selectedKey, setSelectedKey] = useState(defaultChoice)
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [worktree, setWorktree] = useState(false)
  const [busy, setBusy] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const picked = options.find((o) => o.key === selectedKey)
    if (!picked || !title.trim() || !prompt.trim()) return
    setBusy(true)
    try {
      await onDispatch({
        targetHostId: picked.hostId,
        projectPath: picked.projectPath,
        title: title.trim(),
        prompt: prompt.trim(),
        worktree,
      })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="flex shrink-0 flex-col gap-2.5 border-b border-(--border-subtle) bg-(--bg-hover)/45 px-5 py-3 text-caption"
    >
      <div className="flex items-center justify-between">
        <span className="font-medium text-primary">{t('workbench.quickDispatchTitle')}</span>
        <button
          type="button"
          onClick={onClose}
          className="text-tertiary transition-colors hover:text-primary"
        >
          {t('work.cancel')}
        </button>
      </div>
      {options.length === 0 ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-(--border-default) bg-(--bg-surface) px-3 py-2 text-tertiary">
          <span>{t('workbench.quickDispatchNoTargets')}</span>
          <Button type="button" size="xs" variant="outline" onClick={() => openBotEditor(bot.id)}>
            {t('work.configureTargets')}
          </Button>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <select
              value={selectedKey}
              onChange={(e) => setSelectedKey(e.target.value)}
              className="h-8 rounded-lg border border-(--border-default) bg-(--bg-surface) px-2 text-caption text-primary focus:border-(--focus) focus:outline-none"
            >
              {options.map((opt) => (
                <option key={opt.key} value={opt.key}>
                  {opt.hostName} / {opt.projectName}
                  {opt.online ? '' : ` (${t('work.offline')})`}
                </option>
              ))}
            </select>
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('workbench.quickDispatchTask')}
              className="h-8 rounded-lg border border-(--border-default) bg-(--bg-surface) px-2.5 text-caption text-primary focus:border-(--focus) focus:outline-none"
            />
          </div>
          <textarea
            rows={2}
            required
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={t('workbench.quickDispatchPrompt')}
            className="resize-none rounded-lg border border-(--border-default) bg-(--bg-surface) p-2 text-caption text-primary focus:border-(--focus) focus:outline-none"
          />
          <div className="flex items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-1.5 text-secondary">
              <input
                type="checkbox"
                checked={worktree}
                onChange={(e) => setWorktree(e.target.checked)}
                className="size-3.5 accent-(--control-on)"
              />
              <span>{t('workbench.quickDispatchWorktree')}</span>
            </label>
            <Button
              type="submit"
              size="xs"
              disabled={busy || !selectedKey || !title.trim() || !prompt.trim()}
            >
              {t('workbench.quickDispatchSubmit')}
            </Button>
          </div>
        </>
      )}
    </form>
  )
}
