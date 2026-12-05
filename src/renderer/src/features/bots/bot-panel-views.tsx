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
import {
  BOT_SPACE_ADD_MAX_BYTES,
  botChatOfSession,
  botChats,
  botRequestChatSession,
  type BotMemoryProposal,
  type BotView,
  type BotWorkspaceEntry,
} from '@shared/bots'
import {
  MEMORY_BODY_CHARS,
  MEMORY_DESCRIPTION_CHARS,
  MEMORY_TITLE_CHARS,
  type MemoryEntry,
  type MemoryScope,
} from '@shared/memory'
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
import { Glyph } from '@renderer/features/shell/glyph'
import { PanelButton, PaneIcon } from '@renderer/features/shell/panel-button'
import { bytes, clockTime, fullTime, monthDay } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { memoryErrorText } from '@renderer/lib/memory-errors'
import { isMac, modLabel } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useMemoryChanges } from '@renderer/stores/memory'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession, openSettings } from '@renderer/stores/view'
import { refreshSpace, useSpaceStore } from './bot-space-store'
import { openBotChat } from './open-bot-chat'

type T = TFunction<'bots'>

function startOfDay(at: number): number {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/** A time in a list: the clock today, yesterday, or the date. */
function listTime(at: number, now: number, t: T): string {
  const today = startOfDay(now)
  if (at >= today) return clockTime(at)
  if (at >= startOfDay(today - 1)) return t('tasks.groups.yesterday')
  return monthDay(at)
}

/** The name of the chat a session belongs to: one of the Bot's chats, or the chat its work came from. */
function useChatNameOf(bot: BotView): (sessionId: string | null) => string | null {
  const { t } = useTranslation('bots')
  const requests = useBotsStore((s) => s.requestsById)
  const summaries = useSessionsStore((s) => s.byId)
  return useMemo(() => {
    const chats = botChats(bot)
    const nameOf = (sessionId: string | null): string | null => {
      if (!sessionId) return null
      const chat = chats.find((item) => item.sessionId === sessionId)
      if (chat) return chat.kind === 'main' ? t('chats.main') : chat.title || t('chats.untitled')
      const request = requestsOfBot(requests, bot.id).find((item) => item.sessionId === sessionId)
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
      const summary = summaries[sessionId]
      return summary?.title ?? null
    }
    return nameOf
  }, [bot, requests, summaries, t])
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

type MemoryPage =
  | { kind: 'list' }
  | { kind: 'detail'; id: string }
  | { kind: 'create' }
  | { kind: 'edit'; id: string; from: 'list' | 'detail' }

function formatMemoryMarkdown(entry: MemoryEntry): string {
  return [`# ${entry.title}`, entry.description, entry.body].filter(Boolean).join('\n\n')
}

/**
 * The Bot's memory, shared by every chat: pending outside proposals wait on top for the user's
 * approval, then entries drill into a reading view or a document-style editor inside the panel.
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

  const count = entries?.length ?? bot.memoryCount

  if (page.kind === 'create') {
    return (
      <div className="kbp-body">
        <MemoryEditor
          scope={scope}
          entry={null}
          backLabel={t('panel.memory')}
          onCancel={() => setPage({ kind: 'list' })}
          onSaved={async (saved) => {
            await reload()
            setPage({ kind: 'detail', id: saved.id })
          }}
        />
      </div>
    )
  }

  if (page.kind === 'edit') {
    const target = entries?.find((item) => item.id === page.id) ?? null
    if (!target) {
      return (
        <div className="kbp-body">
          <MemoryMissing backLabel={t('panel.memory')} onBack={() => setPage({ kind: 'list' })} />
          <MemoryFooter botName={bot.name} count={count} />
        </div>
      )
    }
    return (
      <div className="kbp-body">
        <MemoryEditor
          key={target.id}
          scope={scope}
          entry={target}
          backLabel={page.from === 'detail' ? t('memory.back') : t('panel.memory')}
          onCancel={() =>
            setPage(page.from === 'detail' ? { kind: 'detail', id: target.id } : { kind: 'list' })
          }
          onSaved={async (saved) => {
            await reload()
            setPage(page.from === 'detail' ? { kind: 'detail', id: saved.id } : { kind: 'list' })
          }}
        />
      </div>
    )
  }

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
            onEdit={() => setPage({ kind: 'edit', id: current.id, from: 'detail' })}
            onDelete={() => setRemoving(current)}
          />
        ) : (
          <MemoryMissing backLabel={t('panel.memory')} onBack={() => setPage({ kind: 'list' })} />
        )}
        <MemoryFooter botName={bot.name} count={count} />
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
                  onClick={() => setPage({ kind: 'create' })}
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
              onClick={() => setPage({ kind: 'create' })}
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
                              aria-label={t('memory.edit')}
                              onClick={() => setPage({ kind: 'edit', id: entry.id, from: 'list' })}
                            />
                          }
                        >
                          <Glyph icon={Edit02Icon} size={13} />
                        </TooltipTrigger>
                        <TooltipContent>{t('memory.edit')}</TooltipContent>
                      </Tooltip>
                    </span>
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>
      <MemoryFooter botName={bot.name} count={count} />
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

/** Reading view of a single Bot memory entry inside the side panel. */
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
            <span>{t('memory.edit')}</span>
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

/** Document-style create/edit form inside the Bot memory panel. */
function MemoryEditor({
  scope,
  entry,
  backLabel,
  onCancel,
  onSaved,
}: {
  scope: MemoryScope
  entry: MemoryEntry | null
  backLabel: string
  onCancel: () => void
  onSaved: (saved: MemoryEntry) => Promise<void>
}) {
  const { t } = useTranslation('bots')
  const [title, setTitle] = useState(entry?.title ?? '')
  const [description, setDescription] = useState(entry?.description ?? '')
  const [body, setBody] = useState(entry?.body ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const changed =
    entry === null ||
    title !== entry.title ||
    description !== entry.description ||
    body !== entry.body
  const ready = title.trim().length > 0 && changed
  const bodyCount = Array.from(body).length
  const bodyNearLimit = bodyCount >= Math.floor(MEMORY_BODY_CHARS * 0.9)

  const submit = async () => {
    if (!ready || busy) return
    setBusy(true)
    setError(null)
    try {
      const saved = await host('memory.save', {
        scope,
        id: entry?.id ?? null,
        draft: {
          title: title.trim(),
          description: description.trim(),
          body: body.trim(),
        },
      })
      await onSaved(saved)
    } catch (caught) {
      setError(memoryErrorText(caught))
      setBusy(false)
    }
  }

  return (
    <div
      className="kbm-editor"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Escape') {
          event.stopPropagation()
          onCancel()
        }
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault()
          void submit()
        }
      }}
    >
      <div className="kbm-subbar">
        <button type="button" className="kbm-back" onClick={onCancel}>
          <Glyph icon={ArrowLeft01Icon} size={14} />
          <span>{backLabel}</span>
        </button>
        <span className="kbm-subbar__label">
          {entry ? t('memory.editingTitle') : t('memory.newTitle')}
        </span>
      </div>
      <div className="kbm-editor__canvas">
        <input
          autoFocus
          autoComplete="off"
          maxLength={MEMORY_TITLE_CHARS}
          aria-label={t('memory.fieldTitle')}
          placeholder={t('memory.fieldTitlePlaceholder')}
          className="kbm-ed-title"
          value={title}
          onChange={(event) => {
            setTitle(event.target.value)
            if (error) setError(null)
          }}
        />
        <textarea
          rows={1}
          maxLength={MEMORY_DESCRIPTION_CHARS}
          aria-label={t('memory.fieldDescription')}
          placeholder={t('memory.fieldDescriptionPlaceholder')}
          className="kbm-ed-summary"
          value={description}
          onChange={(event) => {
            setDescription(event.target.value.replace(/\s*\n\s*/g, ' '))
            if (error) setError(null)
          }}
        />
        <div className="kbm-ed-meta-row">
          <span>{t('memory.bodyLabel')}</span>
          <span className="kbm-ed-count" data-warn={bodyNearLimit ? '' : undefined}>
            {bodyCount.toLocaleString()} / {MEMORY_BODY_CHARS.toLocaleString()}
          </span>
        </div>
        <div className="kbm-ed-body-box" data-error={error ? '' : undefined}>
          <textarea
            maxLength={MEMORY_BODY_CHARS}
            aria-label={t('memory.fieldBody')}
            placeholder={t('memory.fieldBodyPlaceholder')}
            className="kbm-ed-textarea"
            value={body}
            onChange={(event) => {
              setBody(event.target.value)
              if (error) setError(null)
            }}
          />
        </div>
        {error && (
          <div className="kbm-error-bar" role="alert">
            <Glyph icon={AlertCircleIcon} size={14} />
            <span>{error}</span>
          </div>
        )}
      </div>
      <div className="kbm-savebar">
        <span className="kbm-keys">
          {t('memory.editorKeys', {
            mod: modLabel,
            action: entry ? t('memory.save') : t('memory.remember'),
          })}
        </span>
        <div className="kbm-savebar__acts">
          <button type="button" className="kbp-btn" data-variant="ghost" onClick={onCancel}>
            {t('work.cancel')}
          </button>
          <button
            type="button"
            className="kbp-btn"
            data-variant="primary"
            disabled={!ready || busy}
            onClick={() => void submit()}
          >
            {entry ? t('memory.save') : t('memory.remember')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Confirmation dialog before deleting a Bot memory entry. */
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

/** Panel footer with entry count and interactive memory layer priority popover. */
function MemoryFooter({ botName, count }: { botName: string; count: number }) {
  const { t } = useTranslation('bots')
  const [open, setOpen] = useState(false)

  return (
    <div className="kbp-foot kbm-foot">
      <span>{t('memory.countShared', { count })}</span>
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
    </div>
  )
}

const IMAGE = /\.(png|jpe?g|gif|webp|heic|svg|bmp|tiff?)$/i

/** The Bot's own folder in three parts: its notes, what the user sent it and temporary files. */
export function BotSpaceView({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const list = useSpaceStore((s) => s.lists[bot.id])
  const addToSpace = useBotsStore((s) => s.addToSpace)
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const activeCount = bot.activeCount
  const now = useNow()
  const [query, setQuery] = useState('')
  const [over, setOver] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  // What the Bot writes shows once its work moves on.
  useEffect(() => {
    void refreshSpace(bot.id).catch(() => {})
  }, [bot.id, activeCount, bot.todayCount])

  const reveal = (path?: string) => {
    revealWorkspace(bot.id, path).catch((error: unknown) =>
      toast(errorMessage(error), undefined, { tone: 'warning' }),
    )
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

  const q = query.trim().toLowerCase()
  const match = (entry: BotWorkspaceEntry) => !q || entry.name.toLowerCase().includes(q)
  const parts: { key: string; title: string; hint: string; items: BotWorkspaceEntry[] }[] = [
    {
      key: 'notes',
      title: t('space.notes'),
      hint: t('space.notesHint', { name: bot.name }),
      items: (list?.notes ?? []).filter(match),
    },
    {
      key: 'inbox',
      title: t('space.inbox'),
      hint: t('space.inboxHint'),
      items: (list?.inbox ?? []).filter(match),
    },
    {
      key: 'temp',
      title: t('space.temp'),
      hint: t('space.tempHint'),
      items: (list?.temp ?? []).filter(match),
    },
  ]
  const dayAgo = now - 24 * 60 * 60_000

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
      <div className="kbp-scroll" style={{ paddingTop: 0 }}>
        <SearchRow
          value={query}
          onChange={setQuery}
          placeholder={t('space.search', { name: bot.name })}
        >
          <PanelButton
            label={isMac ? t('space.revealMac') : t('space.reveal')}
            onClick={() => reveal()}
          >
            <PaneIcon icon={FolderOpenIcon} size={15} />
          </PanelButton>
        </SearchRow>
        {parts.map((part) => (
          <div key={part.key}>
            <div className="kbp-part">
              {part.title}
              <em>{part.hint}</em>
            </div>
            {part.items.length === 0 ? (
              <div className="kbp-file__empty">{list ? t('space.empty') : '…'}</div>
            ) : (
              part.items.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  className="kbp-file"
                  title={entry.path}
                  onClick={() => reveal(entry.path)}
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
