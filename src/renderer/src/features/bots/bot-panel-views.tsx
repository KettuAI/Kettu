import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react'
import {
  Add01Icon,
  BubbleChatIcon,
  File02Icon,
  Folder01Icon,
  FolderOpenIcon,
  Image01Icon,
  Search01Icon,
  Upload01Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  BOT_SPACE_ADD_MAX_BYTES,
  botChats,
  botRequestChatSession,
  type BotMemoryProposal,
  type BotView,
  type BotWorkspaceEntry,
} from '@shared/bots'
import type { MemoryEntry } from '@shared/memory'
import { toast } from '@renderer/components/ui/toast'
import { Markdown } from '@renderer/features/session/markdown'
import { Glyph } from '@renderer/features/shell/glyph'
import { PanelButton, PaneIcon } from '@renderer/features/shell/panel-button'
import { bytes, clockTime, monthDay } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { isMac } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useMemoryChanges } from '@renderer/stores/memory'
import { useSessionsStore } from '@renderer/stores/sessions'
import { refreshSpace, useSpaceStore } from './bot-space-store'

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
  children,
}: {
  value: string
  onChange: (value: string) => void
  placeholder: string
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
      </label>
      {children}
    </div>
  )
}

/**
 * The Bot's memory, shared by every chat: what outside sessions proposed waits on top for the
 * user's answer, then every entry with the chat and time it was written.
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
  const [adding, setAdding] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [draft, setDraft] = useState({ title: '', description: '', body: '' })

  const scope = useMemo(() => ({ layer: 'bot' as const, botId: bot.id }), [bot.id])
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

  const shown = useMemo(() => {
    const sorted = [...(entries ?? [])].sort((a, b) => b.updatedAt - a.updatedAt)
    const q = query.trim().toLowerCase()
    if (!q) return sorted
    return sorted.filter((entry) =>
      [entry.title, entry.description, entry.body].some((text) => text.toLowerCase().includes(q)),
    )
  }, [entries, query])

  const reload = async () => {
    setEntries(await host('memory.list', { scope }).catch(() => entries ?? []))
    await useBotsStore
      .getState()
      .load(home)
      .catch(() => {})
  }

  const save = async () => {
    if (!draft.title.trim()) return
    setBusy('add')
    try {
      await host('memory.save', {
        scope,
        id: null,
        draft: {
          title: draft.title.trim(),
          description: draft.description.trim(),
          body: draft.body.trim(),
        },
      })
      setDraft({ title: '', description: '', body: '' })
      setAdding(false)
      await reload()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(null)
    }
  }

  const remove = async (id: string) => {
    setBusy(id)
    try {
      await host('memory.remove', { scope, id })
      await reload()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(null)
    }
  }

  const decide = async (proposal: BotMemoryProposal, decision: 'remember' | 'skip') => {
    setBusy(proposal.entryId)
    try {
      await answer(bot.id, proposal, decision)
      if (decision === 'remember') await reload()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="kbp-body">
      <div className="kbp-scroll" style={{ paddingTop: 0 }}>
        <SearchRow
          value={query}
          onChange={setQuery}
          placeholder={t('memory.searchPlaceholder', { name: bot.name })}
        >
          <PanelButton
            label={t('memory.addOne')}
            pressed={adding}
            onClick={() => setAdding((v) => !v)}
          >
            <PaneIcon icon={Add01Icon} size={15} />
          </PanelButton>
        </SearchRow>
        {adding && (
          <div className="kbp-form">
            <input
              autoFocus
              value={draft.title}
              onChange={(event) => setDraft({ ...draft, title: event.target.value })}
              placeholder={t('memory.fieldTitle')}
            />
            <input
              value={draft.description}
              onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              placeholder={t('memory.fieldDescription')}
            />
            <textarea
              rows={3}
              value={draft.body}
              onChange={(event) => setDraft({ ...draft, body: event.target.value })}
              placeholder={t('memory.fieldBody')}
            />
            <div className="kbp-form__acts">
              <button
                type="button"
                className="kbp-btn"
                data-variant="ghost"
                onClick={() => setAdding(false)}
              >
                {t('work.cancel')}
              </button>
              <button
                type="button"
                className="kbp-btn"
                data-variant="primary"
                disabled={!draft.title.trim() || busy === 'add'}
                onClick={() => void save()}
              >
                {t('memory.save')}
              </button>
            </div>
          </div>
        )}
        {proposals.map((proposal) => (
          <div key={`${proposal.sessionId}:${proposal.entryId}`} className="kbp-row" data-attn="">
            <span className="kbp-row__mk">
              <Glyph icon={BubbleChatIcon} size={15} />
            </span>
            <span className="kbp-row__main">
              <span className="kbp-row__top">
                <span className="kbp-row__title" title={proposal.title}>
                  {t('memory.proposal', {
                    from: chatName(proposal.sessionId) ?? t('memory.outside'),
                    name: bot.name,
                    title: proposal.title,
                  })}
                </span>
              </span>
              <span className="kbp-row__meta">{t('memory.proposalNote')}</span>
              <span className="kbp-row__acts">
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
              </span>
            </span>
          </div>
        ))}
        {entries !== null && shown.length === 0 && proposals.length === 0 && !adding && (
          <div className="kbp-none">{query ? t('memory.noMatch') : t('memory.empty')}</div>
        )}
        {shown.map((entry) => {
          const from = entry.source.sessionId ? chatName(entry.source.sessionId) : null
          const byUser = entry.source.agentId === null && entry.source.sessionId === null
          const expanded = open === entry.id
          return (
            <div key={entry.id} className="kbp-mem">
              <button
                type="button"
                className="w-full text-left"
                aria-expanded={expanded}
                onClick={() => setOpen(expanded ? null : entry.id)}
              >
                <div className="kbp-mem__t">{entry.title}</div>
                {entry.description && <div className="kbp-mem__d">{entry.description}</div>}
                <div className="kbp-mem__m">
                  <Glyph icon={byUser ? UserIcon : BubbleChatIcon} size={12} />
                  {[
                    byUser ? t('memory.byYou') : (from ?? t('memory.outside')),
                    listTime(entry.updatedAt, now, t),
                  ].join(' · ')}
                </div>
              </button>
              {expanded && (
                <>
                  {entry.body && (
                    <div className="kbp-mem__body" data-selectable="">
                      <Markdown
                        markdown={entry.body}
                        className="text-[12px] leading-relaxed [&>:first-child]:mt-0 [&>:last-child]:mb-0"
                      />
                    </div>
                  )}
                  <div className="kbp-mem__acts">
                    <button
                      type="button"
                      className="kbp-btn"
                      data-variant="danger"
                      disabled={busy === entry.id}
                      onClick={() => void remove(entry.id)}
                    >
                      {t('memory.delete')}
                    </button>
                  </div>
                </>
              )}
            </div>
          )
        })}
      </div>
      <div className="kbp-foot">
        <span>{t('memory.countShared', { count: entries?.length ?? bot.memoryCount })}</span>
        <span className="kbp-foot__end">{t('memory.layers')}</span>
      </div>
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
