import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react'
import {
  Add01Icon,
  AlertCircleIcon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  Copy01Icon,
  Delete02Icon,
  Edit02Icon,
  File02Icon,
  Folder01Icon,
  FolderOpenIcon,
  Globe02Icon,
  Idea01Icon,
  Image01Icon,
  RoboticIcon,
  Search01Icon,
  Tick02Icon,
  Upload01Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  BOT_SPACE_ADD_MAX_BYTES,
  botChatOfSession,
  botChats,
  botRequestChatSession,
  type BotMemoryProposal,
  type BotView,
  type BotWorkspaceEntry,
  type BotWorkspaceFileContent,
} from '@shared/bots'
import type { MemoryEntry, MemoryScope } from '@shared/memory'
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
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Markdown } from '@renderer/features/session/markdown'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { PanelButton, PaneIcon } from '@renderer/features/shell/panel-button'
import { bytes, clockTime, fullTime, monthDay } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { memoryErrorText } from '@renderer/lib/memory-errors'
import { isMac } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { openBotMemoryDoc } from '@renderer/stores/bot-panel'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useMemoryChanges } from '@renderer/stores/memory'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openBotManage, openSession, openSettings } from '@renderer/stores/view'
import { refreshSpace, useSpaceStore } from './bot-space-store'
import { openBotChat } from './open-bot-chat'

type T = TFunction<'bots'>

function startOfDay(at: number): number {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/** 列表时间：当天显示时分，昨天显示「昨天」，更早显示月日。 */
function listTime(at: number, now: number, t: T): string {
  const today = startOfDay(now)
  if (at >= today) return clockTime(at)
  if (at >= startOfDay(today - 1)) return t('tasks.groups.yesterday')
  return monthDay(at)
}

/** 解析会话所属的 Bot 对话或外部渠道名称：仅订阅当前 Bot 请求，普通会话按需读取避免全量心跳重渲染。 */
function useChatNameOf(bot: BotView): (sessionId: string | null) => string | null {
  const { t } = useTranslation('bots')
  const botRequests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  return useMemo(() => {
    const chats = botChats(bot)
    const nameOf = (sessionId: string | null): string | null => {
      if (!sessionId) return null
      const chat = chats.find((item) => item.sessionId === sessionId)
      if (chat) return chat.kind === 'main' ? t('chats.main') : chat.title || t('chats.untitled')
      const request = botRequests.find((item) => item.sessionId === sessionId)
      if (request) {
        if (request.source.kind === 'channel' && request.source.channelTitle) {
          return request.source.channelTitle
        }
        const from = botRequestChatSession(bot, request)
        const owner = chats.find((item) => item.sessionId === from)
        if (owner) {
          return owner.kind === 'main' ? t('chats.main') : owner.title || t('chats.untitled')
        }
      }
      const summary = useSessionsStore.getState().byId[sessionId]
      return summary?.title ?? null
    }
    return nameOf
  }, [bot, botRequests, t])
}

function SearchRow({
  value,
  onChange,
  placeholder,
  clearLabel,
  children,
}: {
  value: string
  onChange: (value: string) => void
  placeholder: string
  clearLabel?: string
  children: ReactNode
}) {
  return (
    <div className="kbp-toprow">
      <label className="kbp-search">
        <Glyph icon={Search01Icon} size={13} />
        <input
          type="search"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
        />
        {value && clearLabel && (
          <button
            type="button"
            className="kbm-search__clear"
            aria-label={clearLabel}
            onClick={() => onChange('')}
          >
            <Glyph icon={Cancel01Icon} size={12} />
          </button>
        )}
      </label>
      {children}
    </div>
  )
}

type MemoryPage = { kind: 'list' } | { kind: 'detail'; id: string }

function formatMemoryMarkdown(entry: MemoryEntry): string {
  return [`# ${entry.title}`, entry.description, entry.body].filter(Boolean).join('\n\n')
}

/**
 * 原生侧栏「记忆」速查面板：
 * 仅承担外部待审提案审批、快速搜索、无灰块只读轻阅读；所有新建与编辑一律跳转到主区 720px 文档编辑器。
 */
export function BotMemoryView({
  bot,
  proposals,
}: {
  bot: BotView
  proposals: BotMemoryProposal[]
}) {
  const { t } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes?.[bot.id] ?? null)
  const answer = useBotsStore((s) => s.answerMemoryProposal)
  const memoryChanges = useMemoryChanges(home)
  const chatName = useChatNameOf(bot)
  const now = useNow()
  const [entries, setEntries] = useState<MemoryEntry[] | null>(null)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState<MemoryPage>({ kind: 'list' })
  const [busy, setBusy] = useState<string | null>(null)
  const [removing, setRemoving] = useState<MemoryEntry | null>(null)

  const scope = useMemo<MemoryScope>(() => ({ layer: 'bot', botId: bot.id }), [bot.id])
  useEffect(() => {
    let stale = false
    host('memory.list', { scope })
      .then((list) => {
        if (!stale) setEntries(list)
      })
      .catch(() => {
        if (!stale) setEntries([])
      })
    return () => {
      stale = true
    }
  }, [scope, home, memoryChanges])

  const sorted = useMemo(
    () => [...(entries ?? [])].sort((a, b) => b.updatedAt - a.updatedAt),
    [entries],
  )
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return sorted
    return sorted.filter((entry) =>
      [entry.title, entry.description, entry.body].some((text) => text.toLowerCase().includes(q)),
    )
  }, [sorted, query])

  const reload = async () => {
    const list = await host('memory.list', { scope }).catch(() => entries ?? [])
    setEntries(list)
    await useBotsStore
      .getState()
      .load(home)
      .catch(() => {})
  }

  const decide = async (proposal: BotMemoryProposal, decision: 'remember' | 'skip') => {
    setBusy(proposal.entryId)
    try {
      await answer(bot.id, proposal, decision)
      if (decision === 'remember') await reload()
    } catch (error) {
      toast(memoryErrorText(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(null)
    }
  }

  const openCreateDoc = () => {
    openBotMemoryDoc({ botId: bot.id, mode: 'create', from: 'chat' })
  }

  const openEditDoc = (entryId: string) => {
    openBotMemoryDoc({ botId: bot.id, mode: 'edit', entryId, from: 'chat' })
  }

  const count = entries?.length ?? bot.memoryCount

  if (page.kind === 'detail') {
    const current = entries?.find((item) => item.id === page.id) ?? null
    return (
      <div className="kbp-body">
        {current ? (
          <MemoryDetail
            bot={bot}
            home={home}
            entry={current}
            now={now}
            chatName={chatName}
            onBack={() => setPage({ kind: 'list' })}
            onEdit={() => openEditDoc(current.id)}
            onDelete={() => setRemoving(current)}
          />
        ) : (
          <MemoryMissing backLabel={t('panel.memory')} onBack={() => setPage({ kind: 'list' })} />
        )}
        <MemoryFooter botId={bot.id} botName={bot.name} count={count} />
        <RemoveMemoryDialog
          scope={scope}
          botName={bot.name}
          entry={removing}
          onOpenChange={(open) => {
            if (!open) setRemoving(null)
          }}
          onRemoved={async () => {
            setRemoving(null)
            setPage({ kind: 'list' })
            await reload()
          }}
        />
      </div>
    )
  }

  const trimmedQuery = query.trim()
  const isEmpty = entries !== null && entries.length === 0 && proposals.length === 0

  return (
    <div className="kbp-body">
      <div className="kbm-toolbar">
        <SearchRow
          value={query}
          onChange={setQuery}
          placeholder={t('memory.searchPlaceholder', { name: bot.name })}
          clearLabel={t('memory.clearSearch')}
        >
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="kbm-add-btn"
                  aria-label={t('memory.addOne')}
                  onClick={openCreateDoc}
                />
              }
            >
              <Glyph icon={Add01Icon} size={15} />
            </TooltipTrigger>
            <TooltipContent>{t('memory.addOne')}</TooltipContent>
          </Tooltip>
        </SearchRow>
      </div>
      <div className="kbm-scroll">
        {proposals.length > 0 && (
          <>
            <div className="kbm-sec">
              <span aria-hidden className="kbm-sec__dot" />
              <span>{t('memory.pendingGroup')}</span>
              <em>{proposals.length}</em>
            </div>
            {proposals.map((proposal) => (
              <div key={`${proposal.sessionId}:${proposal.entryId}`} className="kbm-prop">
                <div className="kbm-prop__top">
                  <span className="kbm-prop__ico" aria-hidden>
                    <Glyph icon={BubbleChatIcon} size={15} />
                  </span>
                  <div className="kbm-prop__main">
                    <div className="kbm-prop__title" title={proposal.title}>
                      {t('memory.proposal', {
                        from: chatName(proposal.sessionId) ?? t('memory.outside'),
                        name: bot.name,
                        title: proposal.title,
                      })}
                    </div>
                    {proposal.description && (
                      <div className="kbm-prop__summary">{proposal.description}</div>
                    )}
                    <div className="kbm-prop__meta">{t('memory.proposalNote')}</div>
                  </div>
                </div>
                <div className="kbm-prop__acts">
                  <button
                    type="button"
                    className="kbp-btn"
                    data-variant="primary"
                    disabled={busy === proposal.entryId}
                    onClick={() => void decide(proposal, 'remember')}
                  >
                    {t('memory.remember')}
                  </button>
                  <button
                    type="button"
                    className="kbp-btn"
                    data-variant="ghost"
                    disabled={busy === proposal.entryId}
                    onClick={() => void decide(proposal, 'skip')}
                  >
                    {t('memory.skip')}
                  </button>
                </div>
              </div>
            ))}
          </>
        )}

        {isEmpty && (
          <div className="kbm-empty">
            <span className="kbm-empty__ico" aria-hidden>
              <Glyph icon={Idea01Icon} size={18} />
            </span>
            <div className="kbm-empty__title">{t('memory.emptyTitle')}</div>
            <p className="kbm-empty__desc">{t('memory.empty')}</p>
            <button
              type="button"
              className="kbp-btn"
              data-variant="primary"
              data-size="md"
              onClick={openCreateDoc}
            >
              <Glyph icon={Add01Icon} size={14} />
              <span>{t('memory.addFirst')}</span>
            </button>
          </div>
        )}

        {entries !== null && entries.length > 0 && shown.length === 0 && trimmedQuery && (
          <div className="kbm-nomatch">
            <p>{t('memory.noMatchQuery', { query: trimmedQuery })}</p>
            <button
              type="button"
              className="kbp-btn"
              data-variant="ghost"
              onClick={() => setQuery('')}
            >
              {t('memory.clearSearch')}
            </button>
          </div>
        )}

        {shown.length > 0 && (
          <>
            {trimmedQuery ? (
              <div className="kbm-sec">
                <span>{t('memory.matchCount', { count: shown.length })}</span>
              </div>
            ) : proposals.length > 0 ? (
              <div className="kbm-sec">
                <span>{t('memory.savedGroup')}</span>
                <em>{sorted.length}</em>
              </div>
            ) : null}
            <div className="kbm-list">
              {shown.map((entry) => {
                const from = entry.source.sessionId ? chatName(entry.source.sessionId) : null
                const byUser = entry.source.agentId === null && entry.source.sessionId === null
                return (
                  <div key={entry.id} className="kbm-row">
                    <button
                      type="button"
                      className="kbm-row__hit"
                      aria-label={entry.title}
                      onClick={() => setPage({ kind: 'detail', id: entry.id })}
                    />
                    <div className="kbm-row__main">
                      <div className="kbm-row__title">{entry.title}</div>
                      {entry.description && (
                        <div className="kbm-row__desc">{entry.description}</div>
                      )}
                      <div className="kbm-row__meta">
                        <Glyph icon={byUser ? UserIcon : BubbleChatIcon} size={12} />
                        <span className="truncate">
                          {byUser ? t('memory.byYou') : (from ?? t('memory.outside'))}
                        </span>
                        <span aria-hidden className="kbm-row__dot">
                          ·
                        </span>
                        <span>{listTime(entry.updatedAt, now, t)}</span>
                      </div>
                    </div>
                    <span className="kbm-row__chev" aria-hidden>
                      <Glyph icon={ArrowRight01Icon} size={14} />
                    </span>
                    <span className="kbm-row__quick">
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              className="kbm-qbtn"
                              aria-label={t('memory.editInDoc')}
                              onClick={() => openEditDoc(entry.id)}
                            />
                          }
                        >
                          <Glyph icon={Edit02Icon} size={13} />
                        </TooltipTrigger>
                        <TooltipContent>{t('memory.editInDoc')}</TooltipContent>
                      </Tooltip>
                    </span>
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>
      <MemoryFooter botId={bot.id} botName={bot.name} count={count} />
    </div>
  )
}

function MemoryMissing({ backLabel, onBack }: { backLabel: string; onBack: () => void }) {
  const { t } = useTranslation('bots')
  return (
    <>
      <div className="kbm-subbar">
        <button type="button" className="kbm-back" onClick={onBack}>
          <Glyph icon={ArrowLeft01Icon} size={14} />
          <span>{backLabel}</span>
        </button>
      </div>
      <div className="kbm-detail">
        <div className="kbp-none">{t('memory.gone')}</div>
      </div>
    </>
  )
}

/** 侧栏内的单条记忆只读轻阅读视图（纯净无灰块），点击「宽屏编辑」进入主区 720px 文档编辑器。 */
function MemoryDetail({
  bot,
  home,
  entry,
  now,
  chatName,
  onBack,
  onEdit,
  onDelete,
}: {
  bot: BotView
  home: string | null
  entry: MemoryEntry
  now: number
  chatName: (sessionId: string | null) => string | null
  onBack: () => void
  onEdit: () => void
  onDelete: () => void
}) {
  const { t } = useTranslation('bots')
  const summaries = useSessionsStore((s) => s.byId)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    }
  }, [])

  const byUser = entry.source.agentId === null && entry.source.sessionId === null
  const writer =
    entry.source.agentId !== null ? agentName(entry.source.agentId, home) : t('memory.byYou')
  const sessionId = entry.source.sessionId
  const botChat = sessionId ? botChatOfSession(bot, sessionId) : null
  const openableBotChat = botChat && !botChat.archived ? botChat : null
  const sessionSummary = sessionId ? summaries[sessionId] : undefined
  const sourceLabel = sessionId ? (chatName(sessionId) ?? sessionSummary?.title ?? null) : null
  const canOpenSource = Boolean(openableBotChat || sessionSummary)
  const changed = entry.updatedAt - entry.createdAt > 60_000

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(formatMemoryMarkdown(entry))
      setCopied(true)
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600)
      toast(t('memory.copied'))
    } catch {
      toast(t('memory.copyFailed'), undefined, { tone: 'warning' })
    }
  }

  const openSource = () => {
    if (openableBotChat) {
      openBotChat(bot.id, openableBotChat.sessionId)
      return
    }
    if (sessionSummary) {
      openSession(sessionSummary.id, sessionSummary.projectPath)
    }
  }

  return (
    <>
      <div className="kbm-subbar">
        <button type="button" className="kbm-back" onClick={onBack}>
          <Glyph icon={ArrowLeft01Icon} size={14} />
          <span>{t('panel.memory')}</span>
        </button>
        <div className="kbm-subbar__acts">
          <button type="button" className="kbm-tool-btn" onClick={onEdit}>
            <Glyph icon={Edit02Icon} size={13} />
            <span>{t('memory.editInDoc')}</span>
            <Glyph icon={ArrowUpRight01Icon} size={11} />
          </button>
          <span aria-hidden className="kbm-subbar__sep" />
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="kbm-tool-btn kbm-tool-btn--icon"
                  data-copied={copied ? '' : undefined}
                  aria-label={t('memory.copy')}
                  onClick={() => void copy()}
                />
              }
            >
              <Glyph icon={copied ? Tick02Icon : Copy01Icon} size={14} />
            </TooltipTrigger>
            <TooltipContent>{copied ? t('memory.copied') : t('memory.copy')}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="kbm-tool-btn kbm-tool-btn--icon kbm-tool-btn--danger"
                  aria-label={t('memory.delete')}
                  onClick={onDelete}
                />
              }
            >
              <Glyph icon={Delete02Icon} size={14} />
            </TooltipTrigger>
            <TooltipContent>{t('memory.delete')}</TooltipContent>
          </Tooltip>
        </div>
      </div>
      <div className="kbm-detail">
        <h3 className="kbm-detail__title">{entry.title}</h3>
        {entry.description && <p className="kbm-detail__summary">{entry.description}</p>}
        <div className="kbm-detail__meta">
          <span className="kbm-detail__meta-item">
            {entry.source.agentId !== null ? (
              <AgentMark agent={entry.source.agentId} size={13} hostId={home} />
            ) : (
              <Glyph icon={byUser ? UserIcon : BubbleChatIcon} size={13} />
            )}
            <span>{writer}</span>
          </span>
          <span aria-hidden className="kbm-row__dot">
            ·
          </span>
          <span title={fullTime(entry.updatedAt)}>
            {t(changed ? 'memory.updatedAt' : 'memory.writtenAt', {
              time: listTime(entry.updatedAt, now, t),
            })}
          </span>
          {sourceLabel &&
            (canOpenSource ? (
              <button
                type="button"
                className="kbm-source-link"
                aria-label={t('memory.openSource', { name: sourceLabel })}
                onClick={openSource}
              >
                <Glyph icon={BubbleChatIcon} size={12} />
                <span className="truncate">{sourceLabel}</span>
                <Glyph icon={ArrowUpRight01Icon} size={11} />
              </button>
            ) : (
              <span className="kbm-source-tag">
                <Glyph icon={BubbleChatIcon} size={12} />
                <span className="truncate">{sourceLabel}</span>
              </span>
            ))}
        </div>
        <div className="kbm-divider" />
        {entry.body ? (
          <div className="kbm-detail__body" data-selectable="">
            <Markdown
              markdown={entry.body}
              className="text-[13px] leading-[1.7] [&>:first-child]:mt-0 [&>:last-child]:mb-0"
            />
          </div>
        ) : (
          <div className="kbm-empty-body">
            <span>{t('memory.noBody')}</span>
            <button type="button" className="kbm-tool-btn" onClick={onEdit}>
              {t('memory.addDetails')}
            </button>
          </div>
        )}
      </div>
    </>
  )
}

/** 删除 Bot 记忆前的确认弹窗。 */
function RemoveMemoryDialog({
  scope,
  botName,
  entry,
  onOpenChange,
  onRemoved,
}: {
  scope: MemoryScope
  botName: string
  entry: MemoryEntry | null
  onOpenChange: (open: boolean) => void
  onRemoved: () => Promise<void>
}) {
  const { t } = useTranslation('bots')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const confirm = async () => {
    if (!entry || busy) return
    setBusy(true)
    setError(null)
    try {
      await host('memory.remove', { scope, id: entry.id })
      toast(t('memory.removed'))
      await onRemoved()
    } catch (caught) {
      setError(memoryErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog
      open={entry !== null}
      onOpenChange={(next) => {
        if (next) setError(null)
        onOpenChange(next)
      }}
    >
      <AlertDialogContent className="data-[size=default]:sm:max-w-105">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {entry ? t('memory.deleteConfirmTitle', { title: entry.title }) : ''}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t('memory.deleteConfirmBody', { name: botName })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p className="text-xs text-danger">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel>{t('work.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {t('memory.delete')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** 记忆侧栏底栏：统计条数、三层优先级说明与跳转宽屏管理入口。 */
function MemoryFooter({
  botId,
  botName,
  count,
}: {
  botId: string
  botName: string
  count: number
}) {
  const { t } = useTranslation('bots')
  const [open, setOpen] = useState(false)

  return (
    <div className="kbp-foot kbm-foot">
      <span>{t('memory.countShared', { count })}</span>
      <div className="kbm-foot__acts">
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            render={
              <button
                type="button"
                className="kbm-foot__btn"
                aria-expanded={open}
                data-open={open ? '' : undefined}
              />
            }
          >
            <span>{t('memory.layersButton')}</span>
            <Glyph icon={ArrowRight01Icon} size={12} />
          </PopoverTrigger>
          <PopoverContent side="top" align="end" sideOffset={8} className="kbm-layers-pop">
            <div className="kbm-layers-pop__head">{t('memory.layersTitle')}</div>
            <p className="kbm-layers-pop__sub">{t('memory.layersDesc')}</p>
            <div className="kbm-layer-list">
              <div className="kbm-layer-item">
                <span className="kbm-layer-item__rank">1</span>
                <Glyph icon={Folder01Icon} size={13} />
                <span className="kbm-layer-item__name">{t('memory.layerProject')}</span>
                <span className="kbm-layer-item__desc">{t('memory.layerProjectHint')}</span>
              </div>
              <div className="kbm-layer-item" data-current="">
                <span className="kbm-layer-item__rank">2</span>
                <Glyph icon={RoboticIcon} size={13} />
                <span className="kbm-layer-item__name">
                  {t('memory.layerBot', { name: botName })}
                </span>
                <span className="kbm-layer-item__desc">{t('memory.layerBotHint', { count })}</span>
              </div>
              <div className="kbm-layer-item">
                <span className="kbm-layer-item__rank">3</span>
                <Glyph icon={Globe02Icon} size={13} />
                <span className="kbm-layer-item__name">{t('memory.layerGlobal')}</span>
                <span className="kbm-layer-item__desc">{t('memory.layerGlobalHint')}</span>
              </div>
            </div>
            <div className="kbm-layers-pop__foot">
              <button
                type="button"
                className="kbm-layers-pop__link"
                onClick={() => {
                  setOpen(false)
                  openSettings('memory')
                }}
              >
                <span>{t('memory.manageAll')}</span>
                <Glyph icon={ArrowUpRight01Icon} size={13} />
              </button>
            </div>
          </PopoverContent>
        </Popover>
        <button
          type="button"
          className="kbm-foot__btn"
          onClick={() => openBotManage(botId, 'brain')}
        >
          <span>{t('memory.openWide')}</span>
          <Glyph icon={ArrowUpRight01Icon} size={12} />
        </button>
      </div>
    </div>
  )
}

const IMAGE = /\.(png|jpe?g|gif|webp|heic|svg|bmp|tiff?)$/i
const MARKDOWN = /\.(md|mdx|markdown)$/i

type SpaceGroup = 'all' | 'notes' | 'inbox' | 'temp'

/** 原生侧栏「工作区」视图：支持分组筛选胶囊、拖拽上传及原地 Markdown/文本内联预览。 */
export function BotSpaceView({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const list = useSpaceStore((s) => s.lists[bot.id])
  const addToSpace = useBotsStore((s) => s.addToSpace)
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const readWorkspaceFile = useBotsStore((s) => s.readWorkspaceFile)
  const activeCount = bot.activeCount
  const now = useNow()
  const [query, setQuery] = useState('')
  const [group, setGroup] = useState<SpaceGroup>('all')
  const [over, setOver] = useState(false)
  const [selected, setSelected] = useState<BotWorkspaceEntry | null>(null)
  const [preview, setPreview] = useState<{
    path: string
    data: BotWorkspaceFileContent | null
    error: string | null
  } | null>(null)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<number | null>(null)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    }
  }, [])

  // 工作区在 Bot 执行完任务或切换 Bot 时自动刷新。
  useEffect(() => {
    void refreshSpace(bot.id).catch(() => {})
  }, [bot.id, activeCount, bot.todayCount])

  // 读取当前选中文件的内联预览内容（仅在异步回调中写入状态，避免同步触发级联渲染）。
  useEffect(() => {
    if (!selected) return
    let stale = false
    const path = selected.path
    readWorkspaceFile(bot.id, path)
      .then((data) => {
        if (!stale) setPreview({ path, data, error: null })
      })
      .catch((error: unknown) => {
        if (!stale) setPreview({ path, data: null, error: errorMessage(error) })
      })
    return () => {
      stale = true
    }
  }, [bot.id, selected, readWorkspaceFile])

  const reveal = (path?: string) => {
    revealWorkspace(bot.id, path).catch((error: unknown) =>
      toast(errorMessage(error), undefined, { tone: 'warning' }),
    )
  }

  const copyContent = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600)
      toast(t('space.previewCopied'))
    } catch {
      toast(t('memory.copyFailed'), undefined, { tone: 'warning' })
    }
  }

  const hand = async (files: readonly File[]) => {
    let added = 0
    for (const file of files) {
      if (file.size > BOT_SPACE_ADD_MAX_BYTES) {
        toast(t('space.tooLarge', { name: file.name }), undefined, { tone: 'warning' })
        continue
      }
      try {
        await addToSpace(bot.id, file)
        added++
      } catch (error) {
        toast(errorMessage(error), undefined, { tone: 'warning' })
      }
    }
    if (added > 0) {
      toast(t('space.added', { count: added, name: bot.name }), undefined, { tone: 'success' })
      await refreshSpace(bot.id).catch(() => {})
    }
  }

  const onDrop = (event: DragEvent) => {
    event.preventDefault()
    setOver(false)
    const files = [...event.dataTransfer.files].filter((file) => file.size > 0 || file.type)
    if (files.length > 0) void hand(files)
  }

  const notesAll = list?.notes ?? []
  const inboxAll = list?.inbox ?? []
  const tempAll = list?.temp ?? []
  const totalCount = notesAll.length + inboxAll.length + tempAll.length

  const q = query.trim().toLowerCase()
  const match = (entry: BotWorkspaceEntry) => !q || entry.name.toLowerCase().includes(q)
  const allParts: {
    key: Exclude<SpaceGroup, 'all'>
    title: string
    hint: string
    items: BotWorkspaceEntry[]
  }[] = [
    {
      key: 'notes',
      title: t('space.notes'),
      hint: t('space.notesHint', { name: bot.name }),
      items: notesAll.filter(match),
    },
    {
      key: 'inbox',
      title: t('space.inbox'),
      hint: t('space.inboxHint'),
      items: inboxAll.filter(match),
    },
    {
      key: 'temp',
      title: t('space.temp'),
      hint: t('space.tempHint'),
      items: tempAll.filter(match),
    },
  ]
  const visibleParts = group === 'all' ? allParts : allParts.filter((part) => part.key === group)
  const dayAgo = now - 24 * 60 * 60_000

  const filters: { id: SpaceGroup; label: string; count: number }[] = [
    { id: 'all', label: t('space.filterAll'), count: totalCount },
    { id: 'notes', label: t('space.notes'), count: notesAll.length },
    { id: 'inbox', label: t('space.inbox'), count: inboxAll.length },
    { id: 'temp', label: t('space.temp'), count: tempAll.length },
  ]

  // 选中单个文件时展示原地内联预览视图。
  if (selected) {
    const matched = preview?.path === selected.path ? preview : null
    const data = matched?.data ?? null
    const loading = matched === null
    const loadError = matched?.error ?? null
    const isMarkdown = MARKDOWN.test(selected.name)
    const isImage = IMAGE.test(selected.name)
    const canCopy = !!data && !data.binary && data.content.length > 0

    return (
      <div className="kbp-body">
        <div className="kbm-subbar">
          <button
            type="button"
            className="kbm-back"
            onClick={() => {
              setSelected(null)
              setPreview(null)
              setCopied(false)
            }}
          >
            <Glyph icon={ArrowLeft01Icon} size={14} />
            <span>{t('panel.space')}</span>
          </button>
          <div className="kbm-subbar__acts">
            {canCopy && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      className="kbm-tool-btn kbm-tool-btn--icon"
                      data-copied={copied ? '' : undefined}
                      aria-label={t('space.previewCopy')}
                      onClick={() => void copyContent(data.content)}
                    />
                  }
                >
                  <Glyph icon={copied ? Tick02Icon : Copy01Icon} size={14} />
                </TooltipTrigger>
                <TooltipContent>
                  {copied ? t('space.previewCopied') : t('space.previewCopy')}
                </TooltipContent>
              </Tooltip>
            )}
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="kbm-tool-btn"
                    onClick={() => reveal(selected.path)}
                  />
                }
              >
                <Glyph icon={FolderOpenIcon} size={13} />
                <span>{isMac ? t('space.revealShortMac') : t('space.revealShort')}</span>
              </TooltipTrigger>
              <TooltipContent>{isMac ? t('space.revealMac') : t('space.reveal')}</TooltipContent>
            </Tooltip>
          </div>
        </div>
        <div className="kbs-preview">
          <div className="kbs-preview__head">
            <div className="kbs-preview__name" title={selected.path}>
              <Glyph icon={isImage ? Image01Icon : File02Icon} size={14} />
              <span className="truncate">{selected.name}</span>
            </div>
            <div className="kbs-preview__meta">
              <span className="truncate">{selected.path}</span>
              {data && (
                <>
                  <span aria-hidden>·</span>
                  <span>{bytes(data.size)}</span>
                </>
              )}
              <span aria-hidden>·</span>
              <span title={fullTime(selected.updatedAt)}>
                {listTime(selected.updatedAt, now, t)}
              </span>
            </div>
          </div>

          {loading && (
            <div className="kbs-preview__state">
              <TurnDots phase="working" />
              <span>{t('space.previewLoading')}</span>
            </div>
          )}

          {!loading && loadError && (
            <div className="kbs-preview__state kbs-preview__state--err">
              <Glyph icon={AlertCircleIcon} size={16} />
              <span>{loadError}</span>
              <button
                type="button"
                className="kbp-btn"
                data-variant="ghost"
                onClick={() => reveal(selected.path)}
              >
                {isMac ? t('space.revealMac') : t('space.reveal')}
              </button>
            </div>
          )}

          {!loading && !loadError && data && (
            <>
              {data.truncated && (
                <div className="kbs-preview__notice">{t('space.previewTruncated')}</div>
              )}
              {data.binary ? (
                <div className="kbs-preview__state">
                  <Glyph icon={isImage ? Image01Icon : File02Icon} size={20} />
                  <span>{t('space.previewBinary', { size: bytes(data.size) })}</span>
                  <button
                    type="button"
                    className="kbp-btn"
                    data-variant="primary"
                    onClick={() => reveal(selected.path)}
                  >
                    <Glyph icon={FolderOpenIcon} size={13} />
                    <span>{isMac ? t('space.revealMac') : t('space.reveal')}</span>
                  </button>
                </div>
              ) : data.content.trim().length === 0 ? (
                <div className="kbs-preview__state">
                  <span>{t('space.previewEmpty')}</span>
                </div>
              ) : isMarkdown ? (
                <div className="kbs-preview__md" data-selectable="">
                  <Markdown
                    markdown={data.content}
                    className="text-[13px] leading-[1.7] [&>:first-child]:mt-0 [&>:last-child]:mb-0"
                  />
                </div>
              ) : (
                <pre className="kbs-preview__code" data-selectable="">
                  <code>{data.content}</code>
                </pre>
              )}
            </>
          )}
        </div>
        <div className="kbp-foot">
          <span className="kbp-foot__path" title={list?.displayPath}>
            {list?.displayPath ?? ''}
          </span>
          {list && <span className="kbp-foot__end">{bytes(list.totalBytes)}</span>}
        </div>
      </div>
    )
  }

  return (
    <div
      className="kbp-body"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        setOver(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false)
      }}
      onDrop={onDrop}
    >
      <div className="kbs-toolbar">
        <SearchRow
          value={query}
          onChange={setQuery}
          placeholder={t('space.search', { name: bot.name })}
          clearLabel={t('memory.clearSearch')}
        >
          <PanelButton
            label={isMac ? t('space.revealMac') : t('space.reveal')}
            onClick={() => reveal()}
          >
            <PaneIcon icon={FolderOpenIcon} size={15} />
          </PanelButton>
        </SearchRow>
        <div className="kbs-filters" role="tablist" aria-label={t('panel.space')}>
          {filters.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={group === item.id}
              className="kbs-filter"
              data-active={group === item.id ? '' : undefined}
              onClick={() => setGroup(item.id)}
            >
              <span>{item.label}</span>
              {item.count > 0 && <em>{item.count}</em>}
            </button>
          ))}
        </div>
      </div>
      <div className="kbp-scroll" style={{ paddingTop: 4 }}>
        {visibleParts.map((part) => (
          <div key={part.key}>
            <div className="kbp-part">
              {part.title}
              <em>{part.hint}</em>
            </div>
            {part.items.length === 0 ? (
              <div className="kbp-file__empty">{list ? t('space.empty') : '…'}</div>
            ) : (
              part.items.map((entry) => (
                <div key={entry.path} className="kbp-file-row">
                  <button
                    type="button"
                    className="kbp-file"
                    title={entry.path}
                    onClick={() => {
                      if (entry.kind === 'folder') reveal(entry.path)
                      else setSelected(entry)
                    }}
                  >
                    <span className="kbp-file__ico">
                      <Glyph
                        icon={
                          entry.kind === 'folder'
                            ? Folder01Icon
                            : IMAGE.test(entry.name)
                              ? Image01Icon
                              : File02Icon
                        }
                        size={15}
                      />
                    </span>
                    <span className="kbp-file__name">
                      {part.key === 'temp' ? `tmp/${entry.name}` : entry.name}
                    </span>
                    {part.key === 'notes' && entry.updatedAt >= dayAgo && (
                      <span className="kbp-file__new">{t('space.new')}</span>
                    )}
                    <small>
                      {entry.kind === 'folder'
                        ? t('space.items', { count: entry.itemCount ?? 0 })
                        : listTime(entry.updatedAt, now, t)}
                    </small>
                  </button>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          className="kbp-file__reveal"
                          aria-label={isMac ? t('space.revealMac') : t('space.reveal')}
                          onClick={() => reveal(entry.path)}
                        />
                      }
                    >
                      <Glyph icon={FolderOpenIcon} size={13} />
                    </TooltipTrigger>
                    <TooltipContent>
                      {isMac ? t('space.revealMac') : t('space.reveal')}
                    </TooltipContent>
                  </Tooltip>
                </div>
              ))
            )}
          </div>
        ))}
        <button
          type="button"
          className="kbp-drop"
          data-over={over ? '' : undefined}
          onClick={() => input.current?.click()}
        >
          <Glyph icon={Upload01Icon} size={16} />
          {t('space.drop', { name: bot.name })}
        </button>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            const files = [...(event.target.files ?? [])]
            event.target.value = ''
            if (files.length > 0) void hand(files)
          }}
        />
      </div>
      <div className="kbp-foot">
        <span className="kbp-foot__path" title={list?.displayPath}>
          {list?.displayPath ?? ''}
        </span>
        {list && <span className="kbp-foot__end">{bytes(list.totalBytes)}</span>}
      </div>
    </div>
  )
}
