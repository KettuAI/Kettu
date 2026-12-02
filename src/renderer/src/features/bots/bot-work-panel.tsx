// Bot 右侧独立面板纸片（严格复用 Kettu 原生 .kp-pane / .kp-head / .kp-stabs / .kp-ctx / PaneEmpty / Switch）：
// - 顶栏：严格 52px 等高 .kp-head，5 个紧凑图标+短标签（Work / Files / Role / Memory / Channels）+ 最右收起开关。
// - Work：32px 上下文条（在线电脑与进行中数）+ 分组列表卡片 + 无虚线框原生 PaneEmpty。
// - Files：32px 上下文条（bots/<handle>/workspace · 总大小 + 刷新/在文件管理器打开/清理）+ 面包屑 + 分组文件列表 + 文本内联预览。
// - Role：32px 上下文条（ROLE.md + 复制/编辑图标）+ 清爽 Markdown 视图 / 源码编辑态。
// - Memory：32px 上下文条（条数 + 搜索/新增图标）+ 分组可展开记忆行。
// - Channels：32px 上下文条（连接数 + 浏览插件链接）+ 分组渠道插件行（Kettu 原生软方 Switch）+ Routines + Configuration 入口。

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  Archive01Icon,
  ArrowDataTransferHorizontalIcon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  BulbIcon,
  Calendar03Icon,
  Cancel01Icon,
  CodeIcon,
  ComputerIcon,
  Copy01Icon,
  Delete02Icon,
  File01Icon,
  Folder01Icon,
  FolderOpenIcon,
  LaptopIcon,
  PencilEdit02Icon,
  PlayIcon,
  PlugSocketIcon,
  RefreshIcon,
  Search01Icon,
  Settings02Icon,
  SidebarRightIcon,
  Task01Icon,
  Tick02Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  BOT_TERMINAL_STATUSES,
  botProjectBasename,
  effectiveAuthorizedHosts,
  filterAuthorizedTargets,
  formatChannelHowToAsk,
  groupBotAttempts,
  isWorkingSessionStatus,
  type BotChannelView,
  type BotHostTarget,
  type BotRequest,
  type BotView,
  type BotWorkspaceEntry,
  type BotWorkspaceFileContent,
  type BotWorkspaceList,
} from '@shared/bots'
import type { BotChannelReplyMode } from '@shared/plugin-bot-channels'
import type { MemoryEntry } from '@shared/memory'
import { pluginText } from '@shared/plugins'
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
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { openPlugin } from '@renderer/features/marketplace/plugin-hooks'
import { Markdown } from '@renderer/features/session/markdown'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  PaneBody,
  PaneContext,
  PaneEmpty,
  PaneIcon,
  PaneSpinner,
  PanelButton,
} from '@renderer/features/shell/panel-button'
import { SHEET } from '@renderer/features/shell/sheet'
import { SourceKindBadge } from '@renderer/features/bots/source-kind-badge'
import { bytes, shortAgo } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { isBotBoundToChannel, requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useMemoryChanges } from '@renderer/stores/memory'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openBotEditor, openMarketplace, openRoutine, openSession } from '@renderer/stores/view'

export type BotPanelTab = 'work' | 'files' | 'role' | 'memory' | 'channels'

const GROUP_BOX =
  'overflow-hidden rounded-card border border-(--border-subtle) bg-(--bg-surface) divide-y divide-(--border-subtle)'

export function BotWorkPanel({
  bot,
  targets,
  tab: controlledTab,
  onTabChange,
  onClose,
  onQuickDispatch,
  maximized = false,
}: {
  bot: BotView
  targets: BotHostTarget[]
  tab?: BotPanelTab
  onTabChange?: (next: BotPanelTab) => void
  onClose?: () => void
  onQuickDispatch?: () => void
  maximized?: boolean
}) {
  const { t } = useTranslation('bots')
  const requestsById = useBotsStore((s) => s.requestsById)
  const [internalTab, setInternalTab] = useState<BotPanelTab>('work')
  const tab = controlledTab ?? internalTab
  const setTab = onTabChange ?? setInternalTab

  const activeWorkCount = useMemo(
    () =>
      requestsOfBot(requestsById, bot.id).filter(
        (r) => r.archivedAt === null && !BOT_TERMINAL_STATUSES.has(r.status),
      ).length,
    [requestsById, bot.id],
  )

  const tabs = [
    { id: 'work' as const, label: t('tabs.work'), icon: Task01Icon, count: activeWorkCount },
    { id: 'files' as const, label: t('tabs.files'), icon: Folder01Icon, count: 0 },
    { id: 'role' as const, label: t('tabs.role'), icon: File01Icon, count: 0 },
    { id: 'memory' as const, label: t('tabs.memory'), icon: BulbIcon, count: bot.memoryCount },
    { id: 'channels' as const, label: t('tabs.channels'), icon: PlugSocketIcon, count: 0 },
  ]

  return (
    <aside data-maximized={maximized || undefined} className={cn('kp-pane', SHEET)}>
      <div className="kp-head app-region-drag">
        <div className="kp-head__main">
          <div className="kp-stabs gap-0.5" role="tablist" aria-label={bot.name}>
            {tabs.map((item) => {
              const selected = tab === item.id
              return (
                <div
                  key={item.id}
                  className="kp-stab text-[12px]"
                  data-selected={selected ? '' : undefined}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    title={item.label}
                    onClick={() => setTab(item.id)}
                    className="kp-stab__btn !gap-1 !px-1.5"
                  >
                    <span className="kp-stab__icon !size-4">
                      <PaneIcon icon={item.icon} size={13} />
                    </span>
                    <span className="kp-stab__name">{item.label}</span>
                    {item.count > 0 && (
                      <span className="kp-stab__code text-[10.5px]">{item.count}</span>
                    )}
                  </button>
                </div>
              )
            })}
          </div>
        </div>

        {onClose && (
          <div className="kp-head__tools">
            <PanelButton
              label={t('workbench.closePanel')}
              pressed
              className="kp-head__toggle"
              onClick={onClose}
            >
              <PaneIcon icon={SidebarRightIcon} size={15} />
            </PanelButton>
          </div>
        )}
      </div>

      {tab === 'work' && (
        <WorkTab
          bot={bot}
          targets={targets}
          onQuickDispatch={onQuickDispatch}
          onOpenChannels={() => setTab('channels')}
        />
      )}
      {tab === 'files' && <FilesTab key={bot.id} bot={bot} />}
      {tab === 'role' && <RoleTab key={bot.id} bot={bot} />}
      {tab === 'memory' && <MemoryTab key={bot.id} bot={bot} />}
      {tab === 'channels' && <ChannelsTab key={bot.id} bot={bot} />}
    </aside>
  )
}

function SectionHead({ title, count, end }: { title: string; count?: number; end?: ReactNode }) {
  return (
    <div className="mb-1.5 flex items-center justify-between gap-2 px-0.5">
      <h3 className="inline-flex items-center gap-1.5 text-[12px] font-medium text-tertiary">
        <span>{title}</span>
        {count !== undefined && (
          <span className="text-(--text-disabled) tabular-nums">{count}</span>
        )}
      </h3>
      {end}
    </div>
  )
}

function StatusText({
  tone,
  children,
}: {
  tone: 'ok' | 'need' | 'attn' | 'err' | 'off'
  children: ReactNode
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-[12px]',
        tone === 'need'
          ? 'text-(--warning)'
          : tone === 'attn'
            ? 'text-(--attention)'
            : tone === 'err'
              ? 'text-danger'
              : 'text-tertiary',
      )}
    >
      <span
        className={cn(
          'size-1.5 shrink-0 rounded-full',
          tone === 'ok'
            ? 'bg-(--success)'
            : tone === 'need'
              ? 'bg-(--warning)'
              : tone === 'attn'
                ? 'bg-(--attention-dot)'
                : tone === 'err'
                  ? 'bg-(--danger)'
                  : 'bg-(--border-strong)',
        )}
      />
      <span>{children}</span>
    </span>
  )
}

/* ==================== Tab 1: Work ==================== */

function WorkTab({
  bot,
  targets,
  onQuickDispatch,
  onOpenChannels,
}: {
  bot: BotView
  targets: BotHostTarget[]
  onQuickDispatch?: () => void
  onOpenChannels: () => void
}) {
  const { t } = useTranslation('bots')
  const requestsById = useBotsStore((s) => s.requestsById)
  const retryPending = useBotsStore((s) => s.retryPending)
  const cancelRequest = useBotsStore((s) => s.cancelRequest)
  const moveRequest = useBotsStore((s) => s.moveRequest)
  const archiveDone = useBotsStore((s) => s.archiveDone)
  const detachSession = useBotsStore((s) => s.detachSession)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [archiving, setArchiving] = useState(false)

  const visibleTargets = useMemo(() => filterAuthorizedTargets(bot, targets), [bot, targets])
  const hostModeById = useMemo(
    () => new Map(effectiveAuthorizedHosts(bot).map((h) => [h.hostId, h.projectMode])),
    [bot],
  )

  // Retries of one task show as its latest attempt, with the attempts it superseded under it.
  const { rows: all, earlier } = useMemo(
    () =>
      groupBotAttempts(requestsOfBot(requestsById, bot.id).filter((r) => r.archivedAt === null)),
    [requestsById, bot.id],
  )
  const active = all.filter(
    (r) =>
      r.archivedAt === null &&
      (r.status === 'received' ||
        r.status === 'queued' ||
        r.status === 'running' ||
        r.status === 'waiting_user'),
  )
  const pendingHost = all.filter((r) => r.archivedAt === null && r.status === 'waiting_host')
  const completed = all.filter((r) => r.archivedAt === null && BOT_TERMINAL_STATUSES.has(r.status))

  const onlineCount = visibleTargets.filter((item) => item.online).length
  const totalWorking = visibleTargets.reduce(
    (sum, item) => sum + (item.load?.workingSessions ?? 0),
    0,
  )
  const singleTarget = visibleTargets.length === 1 ? visibleTargets[0] : null
  const isEmpty = active.length === 0 && pendingHost.length === 0 && completed.length === 0
  const mainWorking = isEmpty && bot.status === 'running'
  const emptyIcon = (
    <span className="grid size-9 place-items-center rounded-[10px] bg-(--bg-hover) text-tertiary">
      {mainWorking ? <PaneSpinner /> : <PaneIcon icon={Task01Icon} size={17} />}
    </span>
  )

  const handleRetry = async (id: string) => {
    setBusyId(id)
    try {
      await retryPending(id)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusyId(null)
    }
  }

  const handleMove = async (id: string, hostId: string | null) => {
    setBusyId(id)
    try {
      await moveRequest(id, hostId)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusyId(null)
    }
  }

  const handleCancel = async (id: string) => {
    setBusyId(id)
    try {
      await cancelRequest(id)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusyId(null)
    }
  }

  const handleDetach = async (req: BotRequest) => {
    if (!req.sessionId) return
    setBusyId(req.id)
    try {
      const ok = await detachSession(req.sessionId)
      if (ok) toast(t('work.detachedToast'), undefined, { tone: 'success' })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusyId(null)
    }
  }

  const handleArchiveAll = async () => {
    setArchiving(true)
    try {
      const count = await archiveDone(bot.id)
      toast(t('work.archivedCount', { count }), undefined, { tone: 'success' })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setArchiving(false)
    }
  }

  return (
    <PaneBody>
      <PaneContext
        tools={
          onQuickDispatch && (
            <PanelButton
              size="icon-xs"
              label={t('workbench.quickDispatch')}
              disabled={bot.paused}
              onClick={onQuickDispatch}
            >
              <PaneIcon icon={Add01Icon} size={13} />
            </PanelButton>
          )
        }
      >
        <div className="kp-ctx__place">
          {singleTarget ? (
            <>
              <Glyph
                icon={singleTarget.platform === 'darwin' ? LaptopIcon : ComputerIcon}
                size={13}
                className="shrink-0 text-tertiary"
              />
              <b>{singleTarget.name}</b>
              <StatusText tone={singleTarget.online ? 'ok' : 'off'}>
                {singleTarget.online ? t('work.online') : t('work.offline')}
              </StatusText>
              <span aria-hidden className="text-(--text-disabled)">
                ·
              </span>
              <span className="tabular-nums">
                {t('work.workingCount', { count: singleTarget.load?.workingSessions ?? 0 })}
              </span>
            </>
          ) : (
            <>
              <Glyph icon={LaptopIcon} size={13} className="shrink-0 text-tertiary" />
              <b>
                {t('work.onlineSummary', { online: onlineCount, total: visibleTargets.length })}
              </b>
              <span aria-hidden className="text-(--text-disabled)">
                ·
              </span>
              <span className="tabular-nums">
                {t('work.workingCount', { count: totalWorking })}
              </span>
            </>
          )}
        </div>
      </PaneContext>

      {isEmpty && visibleTargets.length <= 1 ? (
        <PaneEmpty
          icon={emptyIcon}
          title={
            mainWorking
              ? t('work.mainWorkingTitle')
              : visibleTargets.length === 0
                ? t('work.noAuthorizedTargets')
                : t('work.emptyTitle')
          }
          text={
            mainWorking
              ? t('work.mainWorkingBody', { name: bot.name })
              : t('work.emptyBody', { name: bot.name })
          }
        >
          {(!mainWorking || visibleTargets.length === 0) && (
            <div className="mt-3 flex items-center gap-2">
              {visibleTargets.length === 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => openBotEditor(bot.id)}
                >
                  {t('work.configureTargets')}
                </Button>
              ) : (
                onQuickDispatch && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={bot.paused}
                    onClick={onQuickDispatch}
                  >
                    {t('workbench.quickDispatch')}
                  </Button>
                )
              )}
              {!mainWorking && (
                <Button type="button" size="sm" variant="ghost" onClick={onOpenChannels}>
                  {t('tabs.channels')}
                </Button>
              )}
            </div>
          )}
        </PaneEmpty>
      ) : (
        <div className="kp-body overflow-y-auto p-3.5">
          <div className="flex flex-col gap-4">
            {visibleTargets.length > 0 && (
              <section>
                <SectionHead title={t('work.computersShort')} count={visibleTargets.length} />
                <div className={GROUP_BOX}>
                  {visibleTargets.map((target) => {
                    const extraFolders = target.extraFolders ?? []
                    const itemNames = [
                      ...target.projects.map((p) => p.name),
                      ...extraFolders.map(
                        (f) => f.name ?? botProjectBasename(f.path, target.platform),
                      ),
                    ]
                    const projectSummary = itemNames.slice(0, 4).join(', ')
                    const hostMode = hostModeById.get(target.hostId) ?? 'selected_projects'
                    return (
                      <div
                        key={target.hostId ?? 'local'}
                        className="flex min-h-[44px] items-center gap-2.5 px-3 py-2.5"
                      >
                        {target.self ? (
                          <Glyph
                            icon={target.platform === 'darwin' ? LaptopIcon : ComputerIcon}
                            size={15}
                            className="shrink-0 text-secondary"
                          />
                        ) : (
                          <HostIcon
                            platform={target.platform}
                            className="size-3.5 shrink-0 text-secondary"
                          />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[13px] font-medium text-primary">
                              {target.name}
                            </span>
                            {target.self && (
                              <span className="shrink-0 text-[11px] text-tertiary">
                                {t('thisComputer')}
                              </span>
                            )}
                            <span className="shrink-0 rounded bg-(--bg-subtle) px-1.5 py-0.5 text-[10px] font-medium text-tertiary">
                              {hostMode === 'all_projects'
                                ? t('work.scopeAllProjects')
                                : target.projects.length === 0 && extraFolders.length > 0
                                  ? t('work.extraFoldersCount', { count: extraFolders.length })
                                  : t('work.scopeSelectedProjects', {
                                      count: target.projects.length,
                                    })}
                            </span>
                            {extraFolders.length > 0 &&
                              (hostMode === 'all_projects' || target.projects.length > 0) && (
                                <span className="shrink-0 rounded bg-(--bg-subtle) px-1.5 py-0.5 text-[10px] font-medium text-secondary">
                                  {t('projectsChip.extraFoldersBadge', {
                                    count: extraFolders.length,
                                  })}
                                </span>
                              )}
                          </div>
                          {projectSummary && (
                            <div className="mt-0.5 truncate text-[12px] text-tertiary">
                              {projectSummary}
                            </div>
                          )}
                        </div>
                        <div className="shrink-0">
                          <StatusText tone={target.online ? 'ok' : 'off'}>
                            <span className="tabular-nums">
                              {target.online
                                ? t('work.workingCount', {
                                    count: target.load?.workingSessions ?? 0,
                                  })
                                : t('work.offline')}
                            </span>
                          </StatusText>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            )}

            {pendingHost.length > 0 && (
              <section>
                <SectionHead title={t('work.pendingOffline')} count={pendingHost.length} />
                <div className={GROUP_BOX}>
                  {pendingHost.map((req) => (
                    <WorkRow
                      key={req.id}
                      request={req}
                      earlier={earlier.get(req.id)}
                      busy={busyId === req.id}
                      moveTargets={visibleTargets.filter(
                        (target) => target.online && target.hostId !== req.targetHostId,
                      )}
                      onMove={(hostId) => void handleMove(req.id, hostId)}
                      onCancel={() => void handleCancel(req.id)}
                    />
                  ))}
                </div>
              </section>
            )}

            {active.length > 0 && (
              <section>
                <SectionHead title={t('work.active')} count={active.length} />
                <div className={GROUP_BOX}>
                  {active.map((req) => (
                    <WorkRow
                      key={req.id}
                      request={req}
                      earlier={earlier.get(req.id)}
                      busy={busyId === req.id}
                      onCancel={() => void handleCancel(req.id)}
                      onDetach={
                        req.sessionId && req.targetHostId === null
                          ? () => void handleDetach(req)
                          : undefined
                      }
                    />
                  ))}
                </div>
              </section>
            )}

            {completed.length > 0 && (
              <section>
                <SectionHead
                  title={t('work.completed')}
                  count={completed.length}
                  end={
                    <button
                      type="button"
                      disabled={archiving}
                      onClick={() => void handleArchiveAll()}
                      className="inline-flex items-center gap-1 text-[12px] text-tertiary transition-colors hover:text-primary disabled:opacity-45"
                    >
                      <Glyph icon={Archive01Icon} size={12} />
                      <span>{t('work.archiveDone')}</span>
                    </button>
                  }
                />
                <div className={GROUP_BOX}>
                  {completed.map((req) => (
                    <WorkRow
                      key={req.id}
                      request={req}
                      earlier={earlier.get(req.id)}
                      busy={busyId === req.id}
                      onRetry={req.status === 'failed' ? () => void handleRetry(req.id) : undefined}
                      onDetach={
                        req.sessionId && req.targetHostId === null
                          ? () => void handleDetach(req)
                          : undefined
                      }
                    />
                  ))}
                </div>
              </section>
            )}

            {isEmpty && (
              <PaneEmpty
                className="py-10"
                icon={emptyIcon}
                title={mainWorking ? t('work.mainWorkingTitle') : t('work.emptyTitle')}
                text={
                  mainWorking
                    ? t('work.mainWorkingBody', { name: bot.name })
                    : t('work.emptyBody', { name: bot.name })
                }
              />
            )}
          </div>
        </div>
      )}
    </PaneBody>
  )
}

/** The key of what happened between the work and its computer, shown under its title. */
function hostLineKey(request: BotRequest): string | null {
  if (request.status === 'waiting_host') return 'work.waitingFor'
  if (request.cutAt !== undefined && request.status === 'running') return 'work.unreachable'
  if ((request.interruptions ?? 0) > 1 && request.status === 'waiting_user') {
    return 'work.interruptedAgain'
  }
  if ((request.interruptions ?? 0) > 0) return 'work.interruptedResumed'
  return null
}

function WorkRow({
  request,
  earlier,
  busy,
  onRetry,
  onCancel,
  onDetach,
  moveTargets,
  onMove,
}: {
  request: BotRequest
  /** Attempts of the same task this one superseded, newest first. */
  earlier?: BotRequest[]
  busy: boolean
  onRetry?: () => void
  onCancel?: () => void
  onDetach?: () => void
  moveTargets?: BotHostTarget[]
  onMove?: (hostId: string | null) => void
}) {
  const { t } = useTranslation('bots')
  const lineKey = hostLineKey(request)
  const openRow = () => {
    if (request.sessionId) {
      openSession(request.sessionId, onHost(request.targetHostId, request.projectPath))
    }
  }

  const statusTone: 'ok' | 'need' | 'attn' | 'err' | 'off' =
    request.status === 'waiting_user'
      ? 'attn'
      : request.status === 'running'
        ? 'attn'
        : request.status === 'waiting_host'
          ? 'need'
          : request.status === 'failed'
            ? 'err'
            : request.status === 'delivered'
              ? 'ok'
              : 'off'

  return (
    <div className="flex flex-col gap-1.5 px-3 py-2.5 transition-colors hover:bg-(--bg-hover)/55">
      <div className="flex items-start gap-2">
        <div className="pt-0.5">
          <SourceKindBadge kind={request.source.kind} label={request.source.channelShortLabel} />
        </div>
        <button
          type="button"
          disabled={!request.sessionId}
          onClick={openRow}
          className="min-w-0 flex-1 text-left disabled:cursor-default"
        >
          <div className="truncate text-[13px] font-medium text-primary">{request.title}</div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-tertiary">
            {request.attempt && (
              <span className="shrink-0">
                {t('work.attempt', { count: request.attempt })}
                <span aria-hidden> ·</span>
              </span>
            )}
            {request.targetHostId === null ? (
              <Glyph
                icon={request.targetPlatform === 'darwin' ? LaptopIcon : ComputerIcon}
                size={12}
                className="shrink-0"
              />
            ) : (
              <HostIcon platform={request.targetPlatform} className="size-3 shrink-0" />
            )}
            <span className="truncate">
              {request.targetHostName} · {request.projectName}
            </span>
          </div>
        </button>
        <div className="shrink-0 pt-0.5">
          {request.status === 'delivered' ? (
            <Glyph icon={Tick02Icon} size={14} className="text-tertiary" />
          ) : (
            <StatusText tone={statusTone}>{t(`requestStatus.${request.status}`)}</StatusText>
          )}
        </div>
      </div>

      {request.source.repliedAt && (
        <span className="inline-flex items-center gap-1 text-[11px] text-(--success)">
          <Glyph icon={Tick02Icon} size={11} />
          {t('work.repliedExternal')}
        </span>
      )}
      {lineKey && (
        <p className="text-[11.5px] text-tertiary">
          {t(lineKey as 'work.waitingFor', { host: request.targetHostName })}
        </p>
      )}
      {request.error && <p className="text-[11.5px] text-danger">{request.error}</p>}

      {earlier && earlier.length > 0 && (
        <div className="flex flex-col border-l border-(--border-subtle) pl-2">
          {earlier.map((item) => (
            <button
              key={item.id}
              type="button"
              disabled={!item.sessionId}
              onClick={() => {
                if (item.sessionId) {
                  openSession(item.sessionId, onHost(item.targetHostId, item.projectPath))
                }
              }}
              className="flex min-w-0 items-center gap-1.5 rounded-sm px-1 py-0.5 text-left text-[12px] text-tertiary transition-colors hover:text-secondary disabled:cursor-default"
            >
              <span className="shrink-0 tabular-nums">
                {t('work.attempt', { count: item.attempt ?? 1 })}
              </span>
              <span aria-hidden>·</span>
              <span className="min-w-0 truncate">{item.title}</span>
              <span className="ml-auto shrink-0">{t('work.superseded')}</span>
            </button>
          ))}
        </div>
      )}

      {(request.sessionId || onDetach || onRetry || onCancel || onMove) && (
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          {request.sessionId && (
            <Button type="button" variant="ghost" size="xs" onClick={openRow}>
              <span>{t('work.openSession')}</span>
              <Glyph icon={ArrowRight01Icon} size={11} />
            </Button>
          )}
          {onDetach && (
            <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onDetach}>
              {t('work.detachSession')}
            </Button>
          )}
          {onRetry && (
            <Button type="button" variant="secondary" size="xs" disabled={busy} onClick={onRetry}>
              <Glyph icon={PlayIcon} size={11} />
              {t('work.dispatchNow')}
            </Button>
          )}
          {onMove && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={busy || !moveTargets || moveTargets.length === 0}
                  />
                }
              >
                <Glyph icon={ArrowDataTransferHorizontalIcon} size={11} />
                {t('work.moveTo')}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" sideOffset={4} className="w-56">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{t('work.moveTo')}</DropdownMenuLabel>
                  {(moveTargets ?? []).map((target) => (
                    <DropdownMenuItem
                      key={target.hostId ?? 'self'}
                      onClick={() => onMove(target.hostId)}
                    >
                      <HostIcon platform={target.platform} className="size-3.5 shrink-0" />
                      <span className="truncate">{target.name}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {onCancel && (
            <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={onCancel}>
              <Glyph icon={Cancel01Icon} size={11} />
              {t('work.cancel')}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

/* ==================== Tab 2: Files (workspace/) ==================== */

function isMarkdownPath(relPath: string): boolean {
  const lower = relPath.toLowerCase()
  return lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.mdx')
}

function FilesTab({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const listWorkspace = useBotsStore((s) => s.listWorkspace)
  const readWorkspaceFile = useBotsStore((s) => s.readWorkspaceFile)
  const cleanWorkspace = useBotsStore((s) => s.cleanWorkspace)
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const mainSessionStatus = useSessionsStore((s) =>
    bot.mainSessionId ? s.byId[bot.mainSessionId]?.status : undefined,
  )
  const mainSessionLastTurnEndedAt = useSessionsStore((s) =>
    bot.mainSessionId ? s.byId[bot.mainSessionId]?.lastTurn?.endedAt : undefined,
  )

  const [currentPath, setCurrentPath] = useState('')
  const [reloadTick, setReloadTick] = useState(0)
  const [listing, setListing] = useState<BotWorkspaceList | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selectedFile, setSelectedFile] = useState<BotWorkspaceEntry | null>(null)
  const [fileContent, setFileContent] = useState<BotWorkspaceFileContent | null>(null)
  const [readingFile, setReadingFile] = useState(false)
  const [rawMarkdown, setRawMarkdown] = useState(false)
  const [cleanDialogOpen, setCleanDialogOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<BotWorkspaceEntry | null>(null)
  const [busyClean, setBusyClean] = useState(false)

  const currentPathRef = useRef(currentPath)
  const selectedFileRef = useRef<BotWorkspaceEntry | null>(selectedFile)
  useEffect(() => {
    currentPathRef.current = currentPath
  }, [currentPath])
  useEffect(() => {
    selectedFileRef.current = selectedFile
  }, [selectedFile])

  useEffect(() => {
    let cancelled = false
    listWorkspace(bot.id, currentPath || undefined)
      .then((res) => {
        if (cancelled) return
        setListing(res)
        setError(null)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(errorMessage(err))
      })
      .finally(() => {
        if (cancelled) return
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [bot.id, currentPath, reloadTick, listWorkspace])

  const prevTurnSignal = useRef<{
    mainSessionId: string | null
    mainSessionStatus: string | undefined
    lastTurnEndedAt: number | undefined
    botStatus: BotView['status']
  } | null>(null)

  useEffect(() => {
    const prev = prevTurnSignal.current
    const next = {
      mainSessionId: bot.mainSessionId,
      mainSessionStatus,
      lastTurnEndedAt: mainSessionLastTurnEndedAt,
      botStatus: bot.status,
    }
    prevTurnSignal.current = next
    if (!prev) return

    const mainSessionChanged = prev.mainSessionId !== next.mainSessionId
    const turnCompleted =
      !mainSessionChanged &&
      next.lastTurnEndedAt !== undefined &&
      next.lastTurnEndedAt !== prev.lastTurnEndedAt
    const sessionSettled =
      !mainSessionChanged &&
      isWorkingSessionStatus(prev.mainSessionStatus) &&
      !isWorkingSessionStatus(next.mainSessionStatus)
    const botSettled =
      !mainSessionChanged &&
      next.mainSessionStatus === undefined &&
      prev.botStatus === 'running' &&
      next.botStatus !== 'running'

    if (!mainSessionChanged && !turnCompleted && !sessionSettled && !botSettled) return

    // Silently refresh workspace listing and any open preview after a Bot main turn finishes.
    let cancelled = false
    const pathToLoad = currentPathRef.current
    listWorkspace(bot.id, pathToLoad || undefined)
      .then((res) => {
        if (cancelled || currentPathRef.current !== pathToLoad) return
        setListing(res)
        setError(null)
      })
      .catch(() => {
        // Keep the last rendered listing if background refresh fails.
      })

    const openEntry = selectedFileRef.current
    if (openEntry) {
      readWorkspaceFile(bot.id, openEntry.path)
        .then((res) => {
          if (cancelled || selectedFileRef.current?.path !== openEntry.path) return
          setFileContent(res)
        })
        .catch(() => {
          if (cancelled || selectedFileRef.current?.path !== openEntry.path) return
          setSelectedFile(null)
          setFileContent(null)
        })
    }

    return () => {
      cancelled = true
    }
  }, [
    bot.id,
    bot.mainSessionId,
    bot.status,
    mainSessionStatus,
    mainSessionLastTurnEndedAt,
    listWorkspace,
    readWorkspaceFile,
  ])

  const triggerReload = useCallback((nextPath?: string) => {
    setLoading(true)
    setError(null)
    if (nextPath !== undefined) {
      setCurrentPath(nextPath)
    }
    setReloadTick((n) => n + 1)
  }, [])

  const openFile = useCallback(
    async (entry: BotWorkspaceEntry) => {
      setSelectedFile(entry)
      setFileContent(null)
      setRawMarkdown(false)
      setReadingFile(true)
      try {
        const res = await readWorkspaceFile(bot.id, entry.path)
        setFileContent(res)
      } catch (err) {
        toast(errorMessage(err), undefined, { tone: 'warning' })
        setSelectedFile(null)
      } finally {
        setReadingFile(false)
      }
    },
    [bot.id, readWorkspaceFile],
  )

  const handleRefresh = async () => {
    triggerReload()
    if (selectedFile) {
      await openFile(selectedFile)
    }
  }

  const handleReveal = async (relPath?: string) => {
    try {
      const res = await revealWorkspace(bot.id, relPath || undefined)
      if (!res.ok) {
        toast(t('files.revealUnavailable'), undefined, { tone: 'warning' })
      }
    } catch (err) {
      toast(errorMessage(err), undefined, { tone: 'warning' })
    }
  }

  const handleCleanAll = async () => {
    setBusyClean(true)
    try {
      const res = await cleanWorkspace(bot.id)
      setCleanDialogOpen(false)
      setSelectedFile(null)
      setFileContent(null)
      triggerReload('')
      toast(t('files.cleanDone', { count: res.removed }), undefined, { tone: 'success' })
    } catch (err) {
      toast(errorMessage(err), undefined, { tone: 'warning' })
    } finally {
      setBusyClean(false)
    }
  }

  const handleDeleteEntry = async () => {
    if (!deleteTarget) return
    setBusyClean(true)
    try {
      await cleanWorkspace(bot.id, deleteTarget.path)
      const removedName = deleteTarget.name
      if (selectedFile?.path === deleteTarget.path) {
        setSelectedFile(null)
        setFileContent(null)
      }
      setDeleteTarget(null)
      triggerReload()
      toast(t('files.deleted', { name: removedName }), undefined, { tone: 'success' })
    } catch (err) {
      toast(errorMessage(err), undefined, { tone: 'warning' })
    } finally {
      setBusyClean(false)
    }
  }

  const copyFileContent = () => {
    if (!selectedFile || !fileContent || fileContent.binary) return
    void navigator.clipboard.writeText(fileContent.content).then(() => {
      toast(t('files.copied', { name: selectedFile.name }), undefined, { tone: 'success' })
    })
  }

  const displayPath = listing?.displayPath ?? ''
  const totalBytes = listing?.totalBytes ?? 0
  const entries = listing?.entries ?? []
  const folders = entries.filter((e) => e.kind === 'folder')
  const files = entries.filter((e) => e.kind === 'file')
  const hasAnyFiles = totalBytes > 0 || entries.length > 0 || currentPath !== ''

  const breadcrumbSegments = useMemo(
    () => (currentPath ? currentPath.split('/').filter(Boolean) : []),
    [currentPath],
  )

  const navigateTo = (nextPath: string) => {
    setSelectedFile(null)
    setFileContent(null)
    triggerReload(nextPath)
  }

  return (
    <PaneBody>
      <PaneContext
        tools={
          <>
            <PanelButton
              size="icon-xs"
              label={t('files.refresh')}
              disabled={loading}
              onClick={() => void handleRefresh()}
            >
              <PaneIcon icon={RefreshIcon} size={13} />
            </PanelButton>
            <PanelButton
              size="icon-xs"
              label={t('files.reveal')}
              onClick={() => void handleReveal(selectedFile?.path ?? (currentPath || undefined))}
            >
              <PaneIcon icon={FolderOpenIcon} size={13} />
            </PanelButton>
            <PanelButton
              size="icon-xs"
              label={t('files.cleanAll')}
              disabled={!hasAnyFiles || busyClean}
              onClick={() => setCleanDialogOpen(true)}
            >
              <PaneIcon icon={Delete02Icon} size={13} />
            </PanelButton>
          </>
        }
      >
        <div className="kp-ctx__place">
          <span title={displayPath} className="truncate font-mono text-[11.5px] text-secondary">
            {displayPath}
          </span>
          <span aria-hidden className="text-(--text-disabled)">
            ·
          </span>
          <span className="shrink-0 tabular-nums">{bytes(totalBytes)}</span>
        </div>
      </PaneContext>

      {(breadcrumbSegments.length > 0 || selectedFile) && (
        <nav
          aria-label="Workspace path"
          className="flex shrink-0 flex-wrap items-center gap-1 border-b border-(--border-subtle) px-3.5 py-1.5 text-[11.5px] text-tertiary"
        >
          <button
            type="button"
            onClick={() => navigateTo('')}
            className={cn(
              'rounded px-1 py-0.5 font-mono transition-colors hover:bg-(--bg-hover) hover:text-primary',
              breadcrumbSegments.length === 0 && !selectedFile && 'font-medium text-primary',
            )}
          >
            {t('files.rootLabel')}
          </button>
          {breadcrumbSegments.map((segment, index) => {
            const segmentPath = breadcrumbSegments.slice(0, index + 1).join('/')
            const isLast = index === breadcrumbSegments.length - 1 && !selectedFile
            return (
              <span key={segmentPath} className="inline-flex min-w-0 items-center gap-1">
                <span aria-hidden className="text-(--text-disabled)">
                  /
                </span>
                <button
                  type="button"
                  onClick={() => navigateTo(segmentPath)}
                  className={cn(
                    'max-w-[140px] truncate rounded px-1 py-0.5 font-mono transition-colors hover:bg-(--bg-hover) hover:text-primary',
                    isLast && 'font-medium text-primary',
                  )}
                >
                  {segment}
                </button>
              </span>
            )
          })}
          {selectedFile && (
            <span className="inline-flex min-w-0 items-center gap-1">
              <span aria-hidden className="text-(--text-disabled)">
                /
              </span>
              <span className="max-w-[160px] truncate px-1 font-mono font-medium text-primary">
                {selectedFile.name}
              </span>
            </span>
          )}
        </nav>
      )}

      {selectedFile ? (
        <div className="kp-body flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* 文件内联预览操作条 */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-(--border-subtle) bg-(--bg-hover)/35 px-3 py-1.5">
            <button
              type="button"
              onClick={() => {
                setSelectedFile(null)
                setFileContent(null)
              }}
              className="inline-flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] font-medium text-secondary transition-colors hover:bg-(--bg-hover) hover:text-primary"
            >
              <Glyph icon={ArrowLeft01Icon} size={13} className="shrink-0" />
              <span className="truncate">{t('files.back')}</span>
            </button>
            <div className="flex shrink-0 items-center gap-1">
              <span className="mr-1 text-[11px] text-tertiary tabular-nums">
                {bytes(fileContent?.size ?? selectedFile.size)}
              </span>
              {fileContent && !fileContent.binary && isMarkdownPath(selectedFile.path) && (
                <PanelButton
                  size="icon-xs"
                  label={rawMarkdown ? t('files.previewView') : t('files.sourceView')}
                  pressed={rawMarkdown}
                  onClick={() => setRawMarkdown((v) => !v)}
                >
                  <PaneIcon icon={rawMarkdown ? ViewIcon : CodeIcon} size={13} />
                </PanelButton>
              )}
              {fileContent && !fileContent.binary && (
                <PanelButton size="icon-xs" label={t('files.copy')} onClick={copyFileContent}>
                  <PaneIcon icon={Copy01Icon} size={13} />
                </PanelButton>
              )}
              <PanelButton
                size="icon-xs"
                label={t('files.deleteItem')}
                onClick={() => setDeleteTarget(selectedFile)}
              >
                <PaneIcon icon={Delete02Icon} size={13} />
              </PanelButton>
            </div>
          </div>

          {readingFile ? (
            <div className="flex flex-1 items-center justify-center p-6 text-[12px] text-tertiary">
              …
            </div>
          ) : fileContent?.binary ? (
            <PaneEmpty
              icon={
                <span className="grid size-9 place-items-center rounded-[10px] bg-(--bg-hover) text-tertiary">
                  <PaneIcon icon={File01Icon} size={17} />
                </span>
              }
              title={t('files.binaryTitle')}
              text={t('files.binaryBody')}
            >
              <div className="mt-3">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => void handleReveal(selectedFile.path)}
                >
                  {t('files.reveal')}
                </Button>
              </div>
            </PaneEmpty>
          ) : fileContent ? (
            <div data-selectable="" className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
              {fileContent.truncated && (
                <div className="mb-3 rounded-lg bg-(--warning-tint) px-2.5 py-1.5 text-[11.5px] text-(--warning)">
                  {t('files.truncatedNotice', { size: bytes(fileContent.size) })}
                </div>
              )}
              {isMarkdownPath(selectedFile.path) && !rawMarkdown ? (
                <Markdown
                  markdown={fileContent.content}
                  className="text-[13px] leading-relaxed [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_h1]:text-[15.5px] [&_h2]:text-[13.5px] [&_h3]:text-[13px]"
                />
              ) : (
                <pre className="m-0 font-mono text-[12px] leading-relaxed break-words whitespace-pre-wrap text-primary">
                  {fileContent.content}
                </pre>
              )}
            </div>
          ) : null}
        </div>
      ) : error ? (
        <PaneEmpty
          icon={
            <span className="grid size-9 place-items-center rounded-[10px] bg-(--bg-hover) text-tertiary">
              <PaneIcon icon={Folder01Icon} size={17} />
            </span>
          }
          title={t('tabs.files')}
          text={error}
        >
          <div className="mt-3">
            <Button type="button" size="sm" variant="secondary" onClick={() => triggerReload()}>
              {t('files.refresh')}
            </Button>
          </div>
        </PaneEmpty>
      ) : !loading && entries.length === 0 ? (
        <PaneEmpty
          icon={
            <span className="grid size-9 place-items-center rounded-[10px] bg-(--bg-hover) text-tertiary">
              <PaneIcon icon={Folder01Icon} size={17} />
            </span>
          }
          title={currentPath ? t('files.emptyFolderTitle') : t('files.emptyTitle')}
          text={currentPath ? t('files.emptyFolderBody') : t('files.emptyBody', { name: bot.name })}
        />
      ) : (
        <div className="kp-body overflow-y-auto p-3.5">
          <div className="flex flex-col gap-4">
            {folders.length > 0 && (
              <section>
                <SectionHead title={t('files.folders')} count={folders.length} />
                <div className={GROUP_BOX}>
                  {folders.map((entry) => (
                    <div
                      key={entry.path}
                      className="group flex min-h-[42px] items-center gap-2 px-3 py-2 transition-colors hover:bg-(--bg-hover)/55"
                    >
                      <button
                        type="button"
                        onClick={() => navigateTo(entry.path)}
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      >
                        <Glyph icon={Folder01Icon} size={15} className="shrink-0 text-secondary" />
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-primary">
                          {entry.name}
                        </span>
                        <span className="shrink-0 text-[11.5px] text-tertiary tabular-nums">
                          {t('files.itemsCount', { count: entry.itemCount ?? 0 })}
                        </span>
                        <Glyph
                          icon={ArrowRight01Icon}
                          size={13}
                          className="shrink-0 text-(--text-disabled)"
                        />
                      </button>
                      <PanelButton
                        size="icon-xs"
                        label={t('files.deleteItem')}
                        className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                        onClick={() => setDeleteTarget(entry)}
                      >
                        <PaneIcon icon={Delete02Icon} size={12.5} />
                      </PanelButton>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {files.length > 0 && (
              <section>
                <SectionHead title={t('files.files')} count={files.length} />
                <div className={GROUP_BOX}>
                  {files.map((entry) => (
                    <div
                      key={entry.path}
                      className="group flex min-h-[44px] items-center gap-2 px-3 py-2 transition-colors hover:bg-(--bg-hover)/55"
                    >
                      <button
                        type="button"
                        onClick={() => void openFile(entry)}
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      >
                        <Glyph icon={File01Icon} size={15} className="shrink-0 text-tertiary" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium text-primary">
                            {entry.name}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-[11.5px] text-tertiary tabular-nums">
                            <span>{bytes(entry.size)}</span>
                            <span aria-hidden className="text-(--text-disabled)">
                              ·
                            </span>
                            <span>{shortAgo(entry.updatedAt)}</span>
                          </div>
                        </div>
                      </button>
                      <PanelButton
                        size="icon-xs"
                        label={t('files.deleteItem')}
                        className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                        onClick={() => setDeleteTarget(entry)}
                      >
                        <PaneIcon icon={Delete02Icon} size={12.5} />
                      </PanelButton>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>
      )}

      {/* 底部隔离说明 */}
      <div className="shrink-0 border-t border-(--border-subtle) px-3.5 py-2 text-[11.5px] leading-relaxed text-tertiary">
        {t('files.isolationNote')}
      </div>

      {/* 清空整个工作域二次确认 */}
      <AlertDialog open={cleanDialogOpen} onOpenChange={setCleanDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('files.cleanConfirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('files.cleanConfirmBody', { path: displayPath })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyClean}>{t('work.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busyClean}
              onClick={() => void handleCleanAll()}
            >
              {t('files.cleanAll')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 删除单个文件或目录二次确认 */}
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('files.deleteConfirmTitle', { name: deleteTarget?.name ?? '' })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t('files.deleteConfirmBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyClean}>{t('work.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busyClean}
              onClick={() => void handleDeleteEntry()}
            >
              {t('files.deleteItem')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PaneBody>
  )
}

/* ==================== Tab 3: Role (ROLE.md) ==================== */

function RoleTab({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const update = useBotsStore((s) => s.update)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const value = draft ?? bot.roleMarkdown
  const dirty = value !== bot.roleMarkdown
  const hasContent = bot.roleMarkdown.trim().length > 0

  const startEdit = () => {
    setDraft(bot.roleMarkdown)
    setEditing(true)
  }

  const cancelEdit = () => {
    setDraft(null)
    setEditing(false)
  }

  const copyRole = () => {
    if (!bot.roleMarkdown.trim()) return
    void navigator.clipboard.writeText(bot.roleMarkdown).then(() => {
      toast(t('channels.copied', { label: 'ROLE.md' }), undefined, { tone: 'success' })
    })
  }

  const save = async () => {
    setSaving(true)
    try {
      await update(bot.id, { roleMarkdown: value })
      setDraft(null)
      setEditing(false)
      toast(t('role.saved'), undefined, { tone: 'success' })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <PaneBody>
      <PaneContext
        tools={
          editing ? (
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={saving}
                onClick={cancelEdit}
              >
                {t('work.cancel')}
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={!dirty || saving}
                onClick={() => void save()}
              >
                {t('saveChanges')}
              </Button>
            </div>
          ) : (
            <>
              {hasContent && (
                <PanelButton size="icon-xs" label={t('role.copy')} onClick={copyRole}>
                  <PaneIcon icon={Copy01Icon} size={13} />
                </PanelButton>
              )}
              <PanelButton size="icon-xs" label={t('role.edit')} onClick={startEdit}>
                <PaneIcon icon={PencilEdit02Icon} size={13} />
              </PanelButton>
            </>
          )
        }
      >
        <div className="kp-ctx__place">
          <span className="font-mono text-[11.5px] text-secondary">ROLE.md</span>
          <span aria-hidden className="text-(--text-disabled)">
            ·
          </span>
          <span>{t('role.syncedHome')}</span>
        </div>
      </PaneContext>

      {editing ? (
        <div className="kp-body p-3.5">
          <textarea
            value={value}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t('role.placeholder')}
            autoFocus
            className="min-h-0 flex-1 resize-none rounded-card border border-(--border-default) bg-(--bg-surface) p-3 font-mono text-[12.5px] leading-relaxed text-primary focus:border-(--focus) focus:outline-none"
          />
        </div>
      ) : hasContent ? (
        <div data-selectable="" className="kp-body overflow-y-auto px-4.5 py-4">
          <Markdown
            markdown={bot.roleMarkdown}
            className="text-[13px] leading-relaxed [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_h1]:text-[15.5px] [&_h2]:text-[13.5px] [&_h3]:text-[13px]"
          />
        </div>
      ) : (
        <PaneEmpty
          icon={
            <span className="grid size-9 place-items-center rounded-[10px] bg-(--bg-hover) text-tertiary">
              <PaneIcon icon={File01Icon} size={17} />
            </span>
          }
          title={t('role.emptyTitle')}
          text={t('role.empty')}
        >
          <div className="mt-3">
            <Button type="button" size="sm" variant="secondary" onClick={startEdit}>
              {t('role.edit')}
            </Button>
          </div>
        </PaneEmpty>
      )}
    </PaneBody>
  )
}

/* ==================== Tab 3: Memory ==================== */

function MemoryTab({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const memoryChanges = useMemoryChanges(null)
  const [entries, setEntries] = useState<MemoryEntry[]>([])
  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [body, setBody] = useState('')
  const [saving, setSaving] = useState(false)

  const loadEntries = useCallback(async () => {
    try {
      const list = await host('memory.list', { scope: { layer: 'bot', botId: bot.id } })
      setEntries(list)
    } catch {
      setEntries([])
    }
  }, [bot.id])

  useEffect(() => {
    let cancelled = false
    host('memory.list', { scope: { layer: 'bot', botId: bot.id } })
      .then((list) => {
        if (!cancelled) setEntries(list)
      })
      .catch(() => {
        if (!cancelled) setEntries([])
      })
    return () => {
      cancelled = true
    }
  }, [bot.id, memoryChanges])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return entries
    return entries.filter(
      (e) =>
        e.title.toLowerCase().includes(q) ||
        e.description.toLowerCase().includes(q) ||
        e.body.toLowerCase().includes(q),
    )
  }, [entries, query])

  const addEntry = async () => {
    if (!title.trim()) return
    setSaving(true)
    try {
      await host('memory.save', {
        scope: { layer: 'bot', botId: bot.id },
        id: null,
        draft: { title: title.trim(), description: description.trim(), body: body.trim() },
      })
      setTitle('')
      setDescription('')
      setBody('')
      setAdding(false)
      await loadEntries()
      await useBotsStore.getState().load()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setSaving(false)
    }
  }

  const removeEntry = async (id: string) => {
    try {
      await host('memory.remove', { scope: { layer: 'bot', botId: bot.id }, id })
      await loadEntries()
      await useBotsStore.getState().load()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }

  return (
    <PaneBody>
      <PaneContext
        tools={
          <>
            <PanelButton
              size="icon-xs"
              label={t('memory.search')}
              pressed={searchOpen}
              onClick={() => setSearchOpen((v) => !v)}
            >
              <PaneIcon icon={Search01Icon} size={13} />
            </PanelButton>
            <PanelButton
              size="icon-xs"
              label={t('memory.add')}
              pressed={adding}
              onClick={() => setAdding((v) => !v)}
            >
              <PaneIcon icon={Add01Icon} size={13} />
            </PanelButton>
          </>
        }
      >
        <div className="kp-ctx__place">
          <b className="tabular-nums">{t('memory.count', { count: entries.length })}</b>
          <span aria-hidden className="text-(--text-disabled)">
            ·
          </span>
          <span>{t('memory.layer')}</span>
        </div>
      </PaneContext>

      {filtered.length === 0 && !adding && !searchOpen && !query ? (
        <PaneEmpty
          icon={
            <span className="grid size-9 place-items-center rounded-[10px] bg-(--bg-hover) text-tertiary">
              <PaneIcon icon={BulbIcon} size={17} />
            </span>
          }
          title={t('memory.emptyTitle')}
          text={t('memory.empty')}
        >
          <div className="mt-3">
            <Button type="button" size="sm" variant="secondary" onClick={() => setAdding(true)}>
              {t('memory.add')}
            </Button>
          </div>
        </PaneEmpty>
      ) : (
        <div className="kp-body overflow-y-auto p-3.5">
          <div className="flex flex-col gap-3">
            {searchOpen && (
              <div className="relative">
                <Glyph
                  icon={Search01Icon}
                  size={13}
                  className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-tertiary"
                />
                <input
                  type="search"
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('memory.search')}
                  className="h-8 w-full rounded-lg border border-(--border-subtle) bg-(--bg-surface) pr-2.5 pl-8 text-caption text-primary focus:border-(--focus) focus:outline-none"
                />
              </div>
            )}

            {adding && (
              <div className="flex flex-col gap-2 rounded-card border border-(--border-default) bg-(--bg-surface) p-3">
                <input
                  type="text"
                  autoFocus
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t('memory.fieldTitle')}
                  className="h-8 rounded-md border border-(--border-default) bg-(--bg-app) px-2.5 text-caption text-primary focus:border-(--focus) focus:outline-none"
                />
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={t('memory.fieldDescription')}
                  className="h-8 rounded-md border border-(--border-default) bg-(--bg-app) px-2.5 text-caption text-primary focus:border-(--focus) focus:outline-none"
                />
                <textarea
                  rows={3}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder={t('memory.fieldBody')}
                  className="resize-y rounded-md border border-(--border-default) bg-(--bg-app) p-2 text-caption text-primary focus:border-(--focus) focus:outline-none"
                />
                <div className="flex justify-end gap-1.5">
                  <Button type="button" variant="ghost" size="xs" onClick={() => setAdding(false)}>
                    {t('work.cancel')}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    disabled={!title.trim() || saving}
                    onClick={() => void addEntry()}
                  >
                    {t('memory.save')}
                  </Button>
                </div>
              </div>
            )}

            {filtered.length === 0 ? (
              <PaneEmpty
                className="py-10"
                title={t('memory.emptyTitle')}
                text={t('memory.empty')}
              />
            ) : (
              <div className={GROUP_BOX}>
                {filtered.map((entry) => {
                  const isOpen = expandedId === entry.id || filtered.length === 1
                  return (
                    <div key={entry.id}>
                      <div className="flex items-center gap-2 px-3 py-2.5 transition-colors hover:bg-(--bg-hover)/60">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedId((cur) => (cur === entry.id ? null : entry.id))
                          }
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="truncate text-[13px] font-medium text-primary">
                            {entry.title}
                          </div>
                          {entry.description && (
                            <div className="mt-0.5 truncate text-[12px] text-tertiary">
                              {entry.description}
                            </div>
                          )}
                        </button>
                        <button
                          type="button"
                          aria-label={t('memory.delete')}
                          onClick={() => void removeEntry(entry.id)}
                          className="grid size-6 shrink-0 place-items-center rounded-md text-tertiary transition-colors hover:bg-(--danger-tint) hover:text-danger"
                        >
                          <Glyph icon={Delete02Icon} size={13} />
                        </button>
                      </div>
                      {isOpen && entry.body && (
                        <div
                          data-selectable=""
                          className="border-t border-(--border-subtle) bg-(--bg-hover)/45 px-3 py-2.5 text-[12px] text-secondary"
                        >
                          <Markdown
                            markdown={entry.body}
                            className="text-[12px] leading-relaxed [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_h1]:text-[13.5px] [&_h2]:text-[13px] [&_h3]:text-[12.5px]"
                          />
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </PaneBody>
  )
}

/* ==================== Tab 4: Channels (Plugins, Routines & Configuration) ==================== */

function PluginChannelRow({
  bot,
  channel,
  onCopy,
}: {
  bot: BotView
  channel: BotChannelView
  onCopy: (text: string, label: string) => void
}) {
  const { t, i18n } = useTranslation('bots')
  const configureChannel = useBotsStore((s) => s.configureChannel)
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const testChannel = useBotsStore((s) => s.testChannel)
  const startPairing = useBotsStore((s) => s.startPairing)
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const savedScopes = bot.channels?.[channel.channelKey]?.scope ?? []
  const savedScopeText = savedScopes.join(', ')
  const [draftScope, setDraftScope] = useState<string | null>(null)
  const [editingScope, setEditingScope] = useState(false)
  const scopeInput = draftScope ?? savedScopeText

  const title = pluginText(channel.title, channel.pluginTitle, i18n.language)
  const description = channel.description ? pluginText(channel.description, '', i18n.language) : ''
  const needsSetup = channel.missingRequiredSettings.length > 0
  const bound = isBotBoundToChannel(bot, channel)
  const isDefault = channel.config.defaultBotId === bot.id
  const replyModes = channel.capabilities.replyModes ?? []
  const currentReplyMode: BotChannelReplyMode =
    bot.channels?.[channel.channelKey]?.replyMode ?? replyModes[0] ?? 'summary'
  const howToAsk = formatChannelHowToAsk(channel.howToAsk, bot.handle)

  const statusTone: 'ok' | 'need' | 'err' | 'off' = needsSetup
    ? 'need'
    : channel.state === 'connected'
      ? 'ok'
      : channel.state === 'connecting' || channel.state === 'reconnecting'
        ? 'need'
        : channel.state === 'error'
          ? 'err'
          : 'off'
  const statusLabel = needsSetup
    ? t('channels.state.needsSetup')
    : t(`channels.state.${channel.state}`)

  const toggleBotBinding = async (checked: boolean) => {
    setBusy(true)
    try {
      await bindChannel(bot.id, channel.channelKey, { enabled: checked })
      if (checked && !channel.config.enabled && !needsSetup) {
        await configureChannel(channel.channelKey, {
          enabled: true,
          ...(channel.config.defaultBotId ? {} : { defaultBotId: bot.id }),
        })
      }
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  const updateShared = async (patch: Parameters<typeof configureChannel>[1]) => {
    setBusy(true)
    try {
      await configureChannel(channel.channelKey, patch)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  const updateReplyMode = async (replyMode: BotChannelReplyMode) => {
    setBusy(true)
    try {
      await bindChannel(bot.id, channel.channelKey, {
        enabled: bound,
        replyMode,
        ...(channel.capabilities.scopes ? { scope: savedScopes } : {}),
      })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  const saveScopes = async () => {
    const scope = [
      ...new Set(
        scopeInput
          .split(/[\n,]/)
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ]
    setBusy(true)
    try {
      await bindChannel(bot.id, channel.channelKey, {
        enabled: bound,
        replyMode: currentReplyMode,
        scope,
      })
      setDraftScope(null)
      setEditingScope(false)
      toast(t('channels.saved'), undefined, { tone: 'success' })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  const runTest = async () => {
    setBusy(true)
    try {
      const res = await testChannel(channel.channelKey)
      if (res.ok) {
        toast(t('channels.testOk', { label: res.label ?? title }), undefined, { tone: 'success' })
      } else {
        toast(res.error ?? t('channels.testFailed'), undefined, { tone: 'warning' })
      }
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  const runPair = async () => {
    setBusy(true)
    try {
      await startPairing(channel.channelKey)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <div className="flex min-h-[50px] items-center gap-2.5 px-3 py-2.5 transition-colors hover:bg-(--bg-hover)/45">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
        >
          <span className="grid size-7 shrink-0 place-items-center overflow-hidden rounded-[7px] bg-(--bg-hover) shadow-[inset_0_0_0_1px_var(--border-subtle)]">
            {channel.pluginIcon ? (
              <img src={channel.pluginIcon} alt="" className="size-full object-cover" />
            ) : (
              <Glyph icon={PlugSocketIcon} size={14} className="text-secondary" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[13px] font-medium text-primary">{title}</span>
              {isDefault && (
                <span className="inline-flex h-[17px] shrink-0 items-center rounded bg-(--bot-avatar-indigo-bg) px-1.5 text-[10px] font-medium text-(--bot-avatar-indigo-fg)">
                  {t('channels.defaultBadge')}
                </span>
              )}
            </div>
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12px] text-tertiary">
              <StatusText tone={statusTone}>{statusLabel}</StatusText>
              {description && !needsSetup && (
                <>
                  <span aria-hidden className="text-(--text-disabled)">
                    ·
                  </span>
                  <span className="truncate">{description}</span>
                </>
              )}
            </div>
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-2">
          {needsSetup && (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={() => openPlugin(channel.pluginId, 'plugins')}
            >
              {t('channels.configurePlugin')}
            </Button>
          )}
          {/* 使用 Kettu 统一风格的软方开关 Switch */}
          <Switch
            checked={bound}
            disabled={busy}
            aria-label={title}
            onCheckedChange={(checked) => void toggleBotBinding(checked)}
          />
        </div>
      </div>

      {(bound || expanded) && (
        <div className="flex flex-col gap-2.5 border-t border-(--border-subtle) bg-(--bg-hover)/45 py-2.5 pr-3 pl-[50px] text-[12px]">
          {replyModes.length > 1 && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-secondary">{t('channels.replyPolicy')}</span>
              <select
                value={currentReplyMode}
                disabled={busy}
                onChange={(e) => void updateReplyMode(e.target.value as BotChannelReplyMode)}
                className="h-6 rounded-md border border-(--border-default) bg-(--bg-surface) px-2 text-[11.5px] text-primary focus:border-(--focus) focus:outline-none"
              >
                {replyModes.map((mode) => (
                  <option key={mode} value={mode}>
                    {t(`channels.replyMode.${mode}`)}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <span className="shrink-0 text-secondary">{t('channels.howToAskGeneric')}</span>
            <button
              type="button"
              onClick={() => onCopy(howToAsk, title)}
              title={t('channels.copy')}
              className="inline-flex min-w-0 items-center gap-1 rounded px-1 py-0.5 font-mono text-[11.5px] text-primary transition-colors hover:bg-(--bg-selected)"
            >
              <span className="truncate">{howToAsk}</span>
              <Glyph icon={Copy01Icon} size={11} className="shrink-0 text-tertiary" />
            </button>
          </div>

          {channel.capabilities.scopes && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-secondary">{t('channels.scopesLabel')}</span>
              </div>
              {editingScope ? (
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    autoFocus
                    value={scopeInput}
                    disabled={busy}
                    onChange={(e) => setDraftScope(e.target.value)}
                    placeholder={t('channels.scopesPlaceholder')}
                    className="h-7 min-w-0 flex-1 rounded-md border border-(--border-default) bg-(--bg-surface) px-2 font-mono text-[11px] text-primary focus:border-(--focus) focus:outline-none"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={busy || scopeInput.trim() === savedScopeText.trim()}
                    onClick={() => void saveScopes()}
                  >
                    {t('channels.save')}
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5">
                  {savedScopes.map((item) => (
                    <span
                      key={item}
                      className="inline-flex h-[22px] items-center rounded-md border border-(--border-default) bg-(--bg-surface) px-2 font-mono text-[11px] text-primary"
                    >
                      {item}
                    </span>
                  ))}
                  <button
                    type="button"
                    onClick={() => setEditingScope(true)}
                    className="inline-flex h-[22px] items-center rounded-md border border-(--border-default) px-2 text-[11px] text-tertiary transition-colors hover:bg-(--bg-surface) hover:text-primary"
                  >
                    + {t('role.edit')}
                  </button>
                </div>
              )}
            </div>
          )}

          <label className="flex cursor-pointer items-center justify-between gap-2 text-secondary">
            <span>{t('channels.channelEnabled')}</span>
            <Switch
              size="sm"
              checked={channel.config.enabled}
              disabled={busy || needsSetup}
              onCheckedChange={(checked) => void updateShared({ enabled: checked })}
            />
          </label>

          <label className="flex cursor-pointer items-center justify-between gap-2 text-secondary">
            <span>{t('channels.defaultBotForChannel')}</span>
            <Switch
              size="sm"
              checked={isDefault}
              disabled={busy}
              onCheckedChange={(checked) =>
                void updateShared({ defaultBotId: checked ? bot.id : null })
              }
            />
          </label>

          {channel.capabilities.group && channel.capabilities.direct !== false && (
            <label className="flex cursor-pointer items-center justify-between gap-2 text-secondary">
              <span>{t('channels.allowGroupMention')}</span>
              <Switch
                size="sm"
                checked={channel.config.allowGroupMention}
                disabled={busy}
                onCheckedChange={(checked) => void updateShared({ allowGroupMention: checked })}
              />
            </label>
          )}

          {channel.capabilities.pairing !== false && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-secondary">
                  {channel.config.ownerIds.length > 0
                    ? t('channels.ownersPaired', { count: channel.config.ownerIds.length })
                    : t('channels.ownerNotPaired')}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  onClick={() => void runPair()}
                >
                  {t('channels.generatePair')}
                </Button>
              </div>
              {channel.pairingCode && (
                <div className="flex items-center justify-between gap-2 rounded-md border border-(--border-subtle) bg-(--bg-surface) px-2.5 py-1.5">
                  <code className="font-mono text-[11.5px] font-semibold text-primary">
                    /pair {channel.pairingCode.code}
                  </code>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => onCopy(`/pair ${channel.pairingCode!.code}`, '/pair')}
                  >
                    {t('channels.copy')}
                  </Button>
                </div>
              )}
            </div>
          )}

          {channel.detail && channel.state === 'error' && (
            <p className="text-[11.5px] text-danger">{channel.detail}</p>
          )}

          <div className="flex items-center justify-end gap-1.5 pt-0.5">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={busy || needsSetup}
              onClick={() => void runTest()}
            >
              {t('channels.test')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => openPlugin(channel.pluginId, 'plugins')}
            >
              <Glyph icon={Settings02Icon} size={11} />
              {t('channels.pluginSettings')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

function ChannelsTab({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const channels = useBotsStore((s) => s.channels)
  const refreshChannels = useBotsStore((s) => s.refreshChannels)
  const routinesById = useRoutinesStore((s) => s.byId)

  useEffect(() => {
    void refreshChannels()
  }, [bot.id, refreshChannels])

  const boundRoutines = useMemo(
    () => Object.values(routinesById).filter((r) => r.botId === bot.id),
    [routinesById, bot.id],
  )

  const connectedCount = useMemo(
    () =>
      channels.filter(
        (ch) =>
          isBotBoundToChannel(bot, ch) &&
          ch.missingRequiredSettings.length === 0 &&
          ch.state === 'connected',
      ).length,
    [bot, channels],
  )

  const copyText = (text: string, label: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      toast(t('channels.copied', { label }), undefined, { tone: 'success' })
    })
  }

  const authorizedHosts = useMemo(() => effectiveAuthorizedHosts(bot), [bot])
  const allTargets = useBotsStore((s) => s.targets)
  const authorizedSummary = useMemo(() => {
    if (authorizedHosts.length === 0) return t('changeCard.targetsNone')
    if (
      authorizedHosts.length === 1 &&
      authorizedHosts[0]!.hostId === null &&
      authorizedHosts[0]!.projectMode === 'all_projects'
    ) {
      return t('changeCard.targetsLocal')
    }
    const visible = filterAuthorizedTargets(bot, allTargets)
    const projectCount =
      visible.length > 0
        ? visible.reduce((sum, h) => sum + h.projects.length, 0)
        : authorizedHosts.reduce((sum, h) => sum + h.projects.length, 0)
    return t('changeCard.targetsHostsCount', {
      hosts: authorizedHosts.length,
      projects: projectCount,
    })
  }, [authorizedHosts, allTargets, bot, t])

  const configSummary = [
    bot.model || agentName(bot.agentId, null),
    authorizedSummary,
    t('channels.configMaxConcurrent', { count: bot.limits.maxConcurrent }),
  ].join(' · ')

  return (
    <PaneBody>
      <PaneContext
        tools={
          <button
            type="button"
            onClick={() => openMarketplace({ tab: 'plugins' })}
            className="rounded-md px-1.5 py-0.5 text-[12px] font-medium text-(--control-on) transition-colors hover:bg-(--control-on-tint)"
          >
            {t('channels.browsePlugins')}
          </button>
        }
      >
        <div className="kp-ctx__place">
          <b className="tabular-nums">
            {t('channels.connectedSummary', { connected: connectedCount })}
          </b>
          <span aria-hidden className="text-(--text-disabled)">
            ·
          </span>
          <span className="tabular-nums">
            {t('channels.pluginsCount', { count: channels.length })}
          </span>
        </div>
      </PaneContext>

      <div className="kp-body overflow-y-auto p-3.5">
        <div className="flex flex-col gap-4">
          <section>
            <SectionHead
              title={t('channels.title')}
              count={channels.length}
              end={
                <span className="text-[11.5px] text-(--text-disabled)">
                  {t('channels.approvalsInKettu')}
                </span>
              }
            />
            {channels.length === 0 ? (
              <div className="rounded-card border border-(--border-subtle) bg-(--bg-surface)">
                <PaneEmpty
                  className="py-7"
                  icon={
                    <span className="grid size-9 place-items-center rounded-[10px] bg-(--bg-hover) text-tertiary">
                      <PaneIcon icon={PlugSocketIcon} size={17} />
                    </span>
                  }
                  title={t('channels.emptyTitle')}
                  text={t('channels.emptyBody')}
                >
                  <div className="mt-3">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => openMarketplace({ tab: 'plugins' })}
                    >
                      <Glyph icon={Add01Icon} size={12} />
                      {t('channels.installChannelPlugin')}
                    </Button>
                  </div>
                </PaneEmpty>
              </div>
            ) : (
              <div className={GROUP_BOX}>
                {channels.map((channel) => (
                  <PluginChannelRow
                    key={channel.channelKey}
                    bot={bot}
                    channel={channel}
                    onCopy={copyText}
                  />
                ))}
              </div>
            )}
          </section>

          <section>
            <SectionHead
              title={t('channels.routinesTitle')}
              count={boundRoutines.length}
              end={
                <button
                  type="button"
                  onClick={() => openRoutine(null)}
                  className="text-[12px] text-tertiary transition-colors hover:text-primary"
                >
                  {t('channels.newRoutine')}
                </button>
              }
            />
            <div className={GROUP_BOX}>
              {boundRoutines.length === 0 ? (
                <div className="px-3 py-3 text-[12px] text-tertiary">
                  {t('channels.routinesEmpty')}
                </div>
              ) : (
                boundRoutines.map((routine) => (
                  <button
                    key={routine.id}
                    type="button"
                    onClick={() => openRoutine(routine.id)}
                    className="flex min-h-[44px] w-full items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-(--bg-hover)/60"
                  >
                    <Glyph icon={Calendar03Icon} size={14} className="shrink-0 text-secondary" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-primary">
                        {routine.name}
                      </div>
                      <div className="mt-0.5 truncate text-[12px] text-tertiary">
                        {routine.enabled ? t('work.online') : t('paused')}
                      </div>
                    </div>
                    <Glyph icon={ArrowRight01Icon} size={14} className="shrink-0 text-tertiary" />
                  </button>
                ))
              )}
            </div>
          </section>

          <section>
            <SectionHead title={t('channels.configTitle')} />
            <div className={GROUP_BOX}>
              <button
                type="button"
                onClick={() => openBotEditor(bot.id)}
                className="flex min-h-[48px] w-full items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-(--bg-hover)/60"
              >
                <Glyph icon={Settings02Icon} size={15} className="shrink-0 text-secondary" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-primary">
                    {t('channels.configRowTitle')}
                  </div>
                  <div className="mt-0.5 truncate text-[12px] text-tertiary">{configSummary}</div>
                </div>
                <Glyph icon={ArrowRight01Icon} size={14} className="shrink-0 text-tertiary" />
              </button>
            </div>
          </section>
        </div>
      </div>
    </PaneBody>
  )
}
