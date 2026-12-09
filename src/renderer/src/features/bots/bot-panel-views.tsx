import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  AlertCircleIcon,
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  Copy01Icon,
  File01Icon,
  Folder01Icon,
  FolderOpenIcon,
  Globe02Icon,
  Idea01Icon,
  Image01Icon,
  Note01Icon,
  RoboticIcon,
  Search01Icon,
  Tick02Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  botChats,
  botRequestChatSession,
  type BotMemoryProposal,
  type BotView,
  type BotWorkspaceEntry,
  type BotWorkspaceFileContent,
} from '@shared/bots'
import type { MemoryEntry } from '@shared/memory'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Markdown } from '@renderer/features/session/markdown'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { bytes, clockTime, fullTime, monthDay } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { memoryErrorText } from '@renderer/lib/memory-errors'
import { isMac } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { openBotMemoryDoc } from '@renderer/stores/bot-panel'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useMemoryChanges } from '@renderer/stores/memory'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSettings } from '@renderer/stores/view'
import { refreshBotMemory, useBotMemoryStore } from './bot-memory-store'
import { refreshSpace, useSpaceStore } from './bot-space-store'

type T = TFunction<'bots'>

function startOfDay(at: number): number {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/** Formats a list timestamp as Today / Yesterday / month-day (or clock time when requested). */
function memoryListTime(at: number, now: number, t: T): string {
  const today = startOfDay(now)
  if (at >= today) return clockTime(at)
  if (at >= startOfDay(today - 1)) return t('tasks.groups.yesterday')
  return monthDay(at)
}

/** Formats a file timestamp as Today / Yesterday / month-day. */
function fileListDate(at: number, now: number, t: T): string {
  const today = startOfDay(now)
  if (at >= today) return t('tasks.groups.today')
  if (at >= startOfDay(today - 1)) return t('tasks.groups.yesterday')
  return monthDay(at)
}

/** Extracts a concise single-paragraph summary fallback from markdown body text. */
function bodySnippet(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const clean = line
      .trim()
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_`~]/g, '')
      .trim()
    if (clean) return clean
  }
  return ''
}

/** Resolves a chat or channel display name for a session owned by `bot`. */
function useChatNameOf(bot: BotView): (sessionId: string | null) => string | null {
  const { t } = useTranslation('bots')
  const botRequests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  return useMemo(() => {
    const chats = botChats(bot)
    return (sessionId: string | null): string | null => {
      if (!sessionId) return null
      const chat = chats.find((item) => item.sessionId === sessionId)
      if (chat) return chat.title || (chat.kind === 'main' ? t('chats.main') : t('chats.untitled'))
      const request = botRequests.find((item) => item.sessionId === sessionId)
      if (request) {
        if (request.source.kind === 'channel' && request.source.channelTitle) {
          return request.source.channelTitle
        }
        const from = botRequestChatSession(bot, request)
        const owner = chats.find((item) => item.sessionId === from)
        if (owner) {
          return owner.title || (owner.kind === 'main' ? t('chats.main') : t('chats.untitled'))
        }
      }
      const summary = useSessionsStore.getState().byId[sessionId]
      return summary?.title ?? null
    }
  }, [bot, botRequests, t])
}

function ColumnSearch({
  value,
  onChange,
  placeholder,
  clearLabel,
}: {
  value: string
  onChange: (value: string) => void
  placeholder: string
  clearLabel: string
}) {
  return (
    <label className="kbp-search-box">
      <Glyph icon={Search01Icon} size={14} />
      <input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
      {value && (
        <button
          type="button"
          className="kbp-search-box__clear"
          aria-label={clearLabel}
          onClick={() => onChange('')}
        >
          <Glyph icon={Cancel01Icon} size={12} />
        </button>
      )}
    </label>
  )
}

/** Memory section body inside the Bot column: search, external proposals, and remembered entries. */
export function BotMemorySection({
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
  // 使用持久化 SWR 缓存，切回 Memory 首帧立即呈现上次列表，避免先闪空再跳出条目。
  const entries = useBotMemoryStore((s) => s.entries[bot.id])
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState<string | null>(null)

  useEffect(() => {
    void refreshBotMemory(bot.id).catch(() => {
      // 仅在尚无任何缓存时落为空数组，保留已有缓存避免瞬时报错闪空。
      if (useBotMemoryStore.getState().entries[bot.id] === undefined) {
        useBotMemoryStore.setState((s) => ({
          entries: { ...s.entries, [bot.id]: [] as MemoryEntry[] },
        }))
      }
    })
  }, [bot.id, home, memoryChanges])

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
    await refreshBotMemory(bot.id).catch(() => entries ?? [])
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

  const trimmedQuery = query.trim()
  const loaded = entries !== undefined
  const isEmpty = loaded && entries.length === 0 && proposals.length === 0

  return (
    <>
      <ColumnSearch
        value={query}
        onChange={setQuery}
        placeholder={t('memory.searchPlaceholder', { name: bot.name })}
        clearLabel={t('memory.clearSearch')}
      />

      {proposals.length > 0 && (
        <div className="kbp-grp-v">
          <div className="kbp-grp-v__h" data-tone="fox">
            <span>{t('memory.pendingGroup')}</span>
            <em>{proposals.length}</em>
          </div>
          {proposals.map((proposal) => {
            const from = chatName(proposal.sessionId) ?? t('memory.outside')
            const desc = proposal.description
              ? `${proposal.description} ${t('memory.proposalNote')}`
              : t('memory.proposalFromNote', { from })
            return (
              <div key={`${proposal.sessionId}:${proposal.entryId}`} className="kbp-ask">
                <span className="kbp-it__tile" aria-hidden>
                  <Glyph icon={BubbleChatIcon} size={15} />
                </span>
                <div className="kbp-it__main">
                  <span className="kbp-it__t" title={proposal.title}>
                    {proposal.title}
                  </span>
                  <span className="kbp-it__d">{desc}</span>
                  <div className="kbp-ask__acts">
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
              </div>
            )
          })}
        </div>
      )}

      {isEmpty ? (
        <div className="kbp-empty-card">
          <Glyph icon={Idea01Icon} size={18} className="kbp-empty-card__muted" />
          <b>{t('memory.emptyTitle')}</b>
          <span>{t('memory.empty')}</span>
          <button
            type="button"
            className="kbp-btn mt-2"
            data-variant="primary"
            onClick={openCreateDoc}
          >
            <Glyph icon={Add01Icon} size={13} />
            {t('memory.addFirst')}
          </button>
        </div>
      ) : loaded ? (
        <div className="kbp-grp-v">
          <div className="kbp-grp-v__h">
            <span>
              {trimmedQuery
                ? t('memory.matchCount', { count: shown.length })
                : t('memory.savedGroup')}
            </span>
            {!trimmedQuery && <em>{sorted.length}</em>}
            <button type="button" className="kbp-grp-v__link" onClick={openCreateDoc}>
              <Glyph icon={Add01Icon} size={13} />
              <span>{t('memory.add')}</span>
            </button>
          </div>

          {entries.length > 0 && shown.length === 0 && trimmedQuery && (
            <div className="kbp-none-v">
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

          {shown.map((entry) => {
            const byUser = entry.source.agentId === null && entry.source.sessionId === null
            const fromChat = entry.source.sessionId ? chatName(entry.source.sessionId) : null
            const byAgent = entry.source.agentId !== null
            let tile: ReactNode
            let sourceText: string
            if (byUser) {
              tile = <Glyph icon={UserIcon} size={15} />
              sourceText = t('memory.byYou')
            } else if (fromChat) {
              tile = <Glyph icon={BubbleChatIcon} size={15} />
              sourceText = fromChat
            } else if (byAgent && entry.source.agentId !== null) {
              tile = <AgentMark agent={entry.source.agentId} size={15} hostId={home} />
              sourceText = agentName(entry.source.agentId, home)
            } else {
              tile = <Glyph icon={BubbleChatIcon} size={15} />
              sourceText = t('memory.outside')
            }
            const desc = entry.description || bodySnippet(entry.body)
            return (
              <button
                key={entry.id}
                type="button"
                className="kbp-it kbp-it--btn"
                onClick={() => openEditDoc(entry.id)}
              >
                <span className="kbp-it__tile" aria-hidden>
                  {tile}
                </span>
                <span className="kbp-it__main">
                  <span className="kbp-it__t" title={entry.title}>
                    {entry.title}
                  </span>
                  {desc && <span className="kbp-it__d kbp-clamp-2">{desc}</span>}
                  <span className="kbp-it__m">
                    <span className="truncate">{sourceText}</span>
                    <span className="kbp-sep-dot">·</span>
                    <span>{memoryListTime(entry.updatedAt, now, t)}</span>
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      ) : null}
    </>
  )
}

/** Memory footer: shared-by-chats summary and clickable three-layer priority popover. */
export function BotMemoryFooter({ botName, count }: { botName: string; count: number }) {
  const { t } = useTranslation('bots')
  const [open, setOpen] = useState(false)

  return (
    <div className="kbp-foot-v">
      <span className="truncate">{t('memory.sharedByChats')}</span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="kbp-foot-v__link"
              aria-expanded={open}
              data-open={open ? '' : undefined}
            />
          }
        >
          <span>{t('memory.layersShort', { name: botName })}</span>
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
    </div>
  )
}

const IMAGE = /\.(png|jpe?g|gif|webp|heic|svg|bmp|tiff?)$/i
const MARKDOWN = /\.(md|mdx|markdown)$/i

function fileIcon(entry: BotWorkspaceEntry, group: 'notes' | 'inbox' | 'temp') {
  if (entry.kind === 'folder') return Folder01Icon
  if (IMAGE.test(entry.name)) return Image01Icon
  if (group === 'notes' || MARKDOWN.test(entry.name)) return Note01Icon
  return File01Icon
}

/** Files section body inside the Bot column: search and three non-empty groups. */
export function BotSpaceSection({
  bot,
  onSelectFile,
}: {
  bot: BotView
  onSelectFile: (entry: BotWorkspaceEntry) => void
}) {
  const { t } = useTranslation('bots')
  const list = useSpaceStore((s) => s.lists[bot.id])
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const activeCount = bot.activeCount
  const now = useNow()
  const [query, setQuery] = useState('')

  useEffect(() => {
    void refreshSpace(bot.id).catch(() => {})
  }, [bot.id, activeCount, bot.todayCount])

  const reveal = (path?: string) => {
    revealWorkspace(bot.id, path).catch((error: unknown) =>
      toast(errorMessage(error), undefined, { tone: 'warning' }),
    )
  }

  const notesAll = list?.notes ?? []
  const inboxAll = list?.inbox ?? []
  const tempAll = list?.temp ?? []
  const totalCount = notesAll.length + inboxAll.length + tempAll.length

  const q = query.trim().toLowerCase()
  const match = (entry: BotWorkspaceEntry) => !q || entry.name.toLowerCase().includes(q)
  const allParts: {
    key: 'notes' | 'inbox' | 'temp'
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
  const parts = allParts.filter((part) => part.items.length > 0)

  const dayAgo = now - 24 * 60 * 60_000
  const trimmedQuery = query.trim()

  return (
    <>
      <ColumnSearch
        value={query}
        onChange={setQuery}
        placeholder={t('space.search', { name: bot.name })}
        clearLabel={t('memory.clearSearch')}
      />

      {list && totalCount === 0 && (
        <div className="kbp-none-v">
          <p>{t('space.emptyAll', { name: bot.name })}</p>
        </div>
      )}

      {list && totalCount > 0 && parts.length === 0 && trimmedQuery && (
        <div className="kbp-none-v">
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

      {parts.map((part) => (
        <div key={part.key} className="kbp-grp-v">
          <div className="kbp-grp-v__h">
            <span>{part.title}</span>
            <em>{part.items.length}</em>
            <span className="kbp-grp-v__hint">{part.hint}</span>
          </div>
          {part.items.map((entry) => {
            const isNew = entry.updatedAt >= dayAgo
            const dateText = fileListDate(entry.updatedAt, now, t)
            const sizeText =
              entry.kind === 'folder'
                ? t('space.items', { count: entry.itemCount ?? 0 })
                : bytes(entry.size)
            return (
              <button
                key={entry.path}
                type="button"
                className="kbp-it kbp-it--btn"
                title={entry.name}
                onClick={() => {
                  if (entry.kind === 'folder') reveal(entry.path)
                  else onSelectFile(entry)
                }}
              >
                <span className="kbp-it__tile" aria-hidden>
                  <Glyph icon={fileIcon(entry, part.key)} size={15} />
                </span>
                <span className="kbp-it__main">
                  <span className="kbp-it__t">{entry.name}</span>
                  <span className="kbp-it__m">
                    {isNew && <span className="kbp-new">{t('space.new')}</span>}
                    <span>
                      {dateText} · {sizeText}
                    </span>
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      ))}
    </>
  )
}

/** In-place file preview inside the Bot column, with a 52px back header clearing the corner tools. */
export function BotSpacePreview({
  bot,
  entry,
  onBack,
}: {
  bot: BotView
  entry: BotWorkspaceEntry
  onBack: () => void
}) {
  const { t } = useTranslation('bots')
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const readWorkspaceFile = useBotsStore((s) => s.readWorkspaceFile)
  const now = useNow()
  const [preview, setPreview] = useState<{
    path: string
    data: BotWorkspaceFileContent | null
    error: string | null
  } | null>(null)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    }
  }, [])

  useEffect(() => {
    let stale = false
    const path = entry.path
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
  }, [bot.id, entry.path, readWorkspaceFile])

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

  const matched = preview?.path === entry.path ? preview : null
  const data = matched?.data ?? null
  const loading = matched === null
  const loadError = matched?.error ?? null
  const isMarkdown = MARKDOWN.test(entry.name)
  const isImage = IMAGE.test(entry.name)
  const canCopy = !!data && !data.binary && data.content.length > 0

  return (
    <>
      <div className="kbp-subhead">
        <button type="button" className="kbp-subhead__back" onClick={onBack}>
          <Glyph icon={ArrowLeft01Icon} size={14} />
          <span>{t('panel.files')}</span>
        </button>
      </div>
      <div className="kbs-preview">
        <div className="kbs-preview__head">
          <div className="kbs-preview__title-row">
            <div className="kbs-preview__name" title={entry.name}>
              <Glyph
                icon={isImage ? Image01Icon : isMarkdown ? Note01Icon : File01Icon}
                size={15}
              />
              <span className="truncate">{entry.name}</span>
            </div>
            <div className="kbs-preview__acts">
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
                      className="kbm-tool-btn kbm-tool-btn--icon"
                      aria-label={isMac ? t('space.openFinder') : t('space.openFolder')}
                      onClick={() => reveal(entry.path)}
                    />
                  }
                >
                  <Glyph icon={FolderOpenIcon} size={14} />
                </TooltipTrigger>
                <TooltipContent>
                  {isMac ? t('space.openFinder') : t('space.openFolder')}
                </TooltipContent>
              </Tooltip>
            </div>
          </div>
          {(data !== null || entry.size > 0 || entry.updatedAt > 0) && (
            <div className="kbs-preview__meta">
              {(data !== null || entry.size > 0) && <span>{bytes(data?.size ?? entry.size)}</span>}
              {(data !== null || entry.size > 0) && entry.updatedAt > 0 && (
                <span aria-hidden>·</span>
              )}
              {entry.updatedAt > 0 && (
                <span title={fullTime(entry.updatedAt)}>
                  {fileListDate(entry.updatedAt, now, t)}
                </span>
              )}
            </div>
          )}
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
              onClick={() => reveal(entry.path)}
            >
              {isMac ? t('space.openFinder') : t('space.openFolder')}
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
                <Glyph icon={isImage ? Image01Icon : File01Icon} size={20} />
                <span>{t('space.previewBinary', { size: bytes(data.size) })}</span>
                <button
                  type="button"
                  className="kbp-btn"
                  data-variant="primary"
                  onClick={() => reveal(entry.path)}
                >
                  <Glyph icon={FolderOpenIcon} size={13} />
                  <span>{isMac ? t('space.openFinder') : t('space.openFolder')}</span>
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
    </>
  )
}

/** Files footer: file count + total size and Open in Finder (no absolute path). */
export function BotSpaceFooter({ botId }: { botId: string }) {
  const { t } = useTranslation('bots')
  const list = useSpaceStore((s) => s.lists[botId])
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const totalCount =
    (list?.notes.length ?? 0) + (list?.inbox.length ?? 0) + (list?.temp.length ?? 0)

  const reveal = () => {
    revealWorkspace(botId).catch((error: unknown) =>
      toast(errorMessage(error), undefined, { tone: 'warning' }),
    )
  }

  return (
    <div className="kbp-foot-v">
      <span className="truncate">
        {list ? t('space.footSummary', { count: totalCount, size: bytes(list.totalBytes) }) : ''}
      </span>
      <button type="button" className="kbp-foot-v__link" onClick={reveal}>
        <Glyph icon={FolderOpenIcon} size={13} />
        <span>{isMac ? t('space.openFinder') : t('space.openFolder')}</span>
      </button>
    </div>
  )
}
