// Bot v3 720px 宽屏文档化记忆阅读与编辑器：彻底取代旧版窄侧栏灰块拼接表单。

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircleIcon,
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  BubbleChatIcon,
  Clock01Icon,
  Copy01Icon,
  Delete02Icon,
  RoboticIcon,
  Tick02Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { defaultBotMemoryDocMode, type BotMemoryDocViewMode } from '@shared/bot-open-targets'
import { botChatOfSession, botChats, botRequestChatSession, type BotView } from '@shared/bots'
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
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Markdown } from '@renderer/features/session/markdown'
import { Glyph } from '@renderer/features/shell/glyph'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { host } from '@renderer/lib/host'
import { memoryErrorText } from '@renderer/lib/memory-errors'
import { modLabel } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { closeBotMemoryDoc, type BotMemoryDocTarget } from '@renderer/stores/bot-panel'
import { useShallow } from 'zustand/react/shallow'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useMemoryChanges } from '@renderer/stores/memory'
import { hydrateSessionSummary } from '@renderer/stores/archived-sessions'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openBotManage, openSession } from '@renderer/stores/view'
import { openBotChat } from './open-bot-chat'

function formatMemoryMarkdown(entry: { title: string; description: string; body: string }): string {
  return [`# ${entry.title}`, entry.description, entry.body].filter(Boolean).join('\n\n')
}

/**
 * 在主区居中展示的 720px 纯白文档化记忆编辑器：支持新建、编辑、Markdown 实时预览、复制与删除。
 */
export function BotMemoryDocPage({ bot, target }: { bot: BotView; target: BotMemoryDocTarget }) {
  const { t } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes?.[bot.id] ?? null)
  const memoryChanges = useMemoryChanges(home)
  const botRequests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  const now = useNow()

  const scope = useMemo<MemoryScope>(() => ({ layer: 'bot', botId: bot.id }), [bot.id])
  const [entries, setEntries] = useState<MemoryEntry[] | null>(null)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [body, setBody] = useState('')
  const hydratedRef = useRef<string | null>(target.mode === 'create' ? '__create__' : null)
  const defaultMode = defaultBotMemoryDocMode(target.mode)
  const targetKey = `${bot.id}:${target.mode === 'edit' ? `edit:${target.entryId}` : 'create'}`
  const [modeTargetKey, setModeTargetKey] = useState(targetKey)
  const [mode, setMode] = useState<BotMemoryDocViewMode>(() => defaultMode)
  if (modeTargetKey !== targetKey) {
    setModeTargetKey(targetKey)
    setMode(defaultMode)
  }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [removing, setRemoving] = useState(false)
  const copyTimer = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    }
  }, [])

  const targetEntryId = target.mode === 'edit' ? target.entryId : null

  useEffect(() => {
    let stale = false
    host('memory.list', { scope })
      .then((list) => {
        if (stale) return
        setEntries(list)
        // 编辑模式下首次加载到目标条目时回填草稿，避免覆盖用户已输入的改动。
        if (targetEntryId && hydratedRef.current !== targetEntryId) {
          const found = list.find((item) => item.id === targetEntryId)
          if (found) {
            hydratedRef.current = found.id
            setTitle(found.title)
            setDescription(found.description)
            setBody(found.body)
          }
        }
      })
      .catch(() => {
        if (!stale) setEntries([])
      })
    return () => {
      stale = true
    }
  }, [scope, home, memoryChanges, targetEntryId])

  const entry = useMemo(() => {
    if (!targetEntryId) return null
    return entries?.find((item) => item.id === targetEntryId) ?? null
  }, [entries, targetEntryId])

  const goBack = () => {
    closeBotMemoryDoc()
    if (target.from === 'settings') {
      openBotManage(bot.id, 'brain')
    }
  }

  const changed =
    target.mode === 'create' ||
    !entry ||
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
      await host('memory.save', {
        scope,
        id: target.mode === 'edit' ? target.entryId : null,
        draft: {
          title: title.trim(),
          description: description.trim(),
          body: body.trim(),
        },
      })
      await useBotsStore
        .getState()
        .load(home)
        .catch(() => {})
      toast(target.mode === 'edit' ? t('memory.savedToast') : t('memory.createdToast'))
      goBack()
    } catch (caught) {
      setError(memoryErrorText(caught))
      setBusy(false)
    }
  }

  const copyDoc = async () => {
    try {
      await navigator.clipboard.writeText(
        formatMemoryMarkdown({
          title: title.trim() || entry?.title || '',
          description: description.trim(),
          body: body.trim(),
        }),
      )
      setCopied(true)
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600)
      toast(t('memory.copied'))
    } catch {
      toast(t('memory.copyFailed'), undefined, { tone: 'warning' })
    }
  }

  const confirmDelete = async () => {
    if (!entry || busy) return
    setBusy(true)
    try {
      await host('memory.remove', { scope, id: entry.id })
      await useBotsStore
        .getState()
        .load(home)
        .catch(() => {})
      toast(t('memory.removed'))
      setRemoving(false)
      goBack()
    } catch (caught) {
      toast(memoryErrorText(caught), undefined, { tone: 'warning' })
      setBusy(false)
    }
  }

  // 解析来源对话名称与直达链接，仅细粒度订阅该单条来源会话，避免无关会话心跳引发宽屏文档编辑器整树重渲染。
  const sourceSessionId = entry?.source.sessionId ?? null
  const sourceSummary = useSessionsStore((s) =>
    sourceSessionId ? s.byId[sourceSessionId] : undefined,
  )
  useEffect(() => {
    if (!sourceSessionId || sourceSummary) return
    void hydrateSessionSummary(sourceSessionId, home)
  }, [sourceSessionId, sourceSummary, home])
  const sourceLabel = useMemo(() => {
    if (!sourceSessionId) return null
    const chats = botChats(bot)
    const chat = chats.find((item) => item.sessionId === sourceSessionId)
    if (chat) return chat.title || t('chats.untitled')
    const req = botRequests.find((item) => item.sessionId === sourceSessionId)
    if (req) {
      if (req.source.kind === 'channel' && req.source.channelTitle) return req.source.channelTitle
      const from = botRequestChatSession(bot, req)
      const owner = chats.find((item) => item.sessionId === from)
      if (owner) return owner.title || t('chats.untitled')
    }
    return sourceSummary?.title ?? null
  }, [bot, botRequests, sourceSessionId, sourceSummary, t])

  const openSource = () => {
    if (!sourceSessionId) return
    const chat = botChatOfSession(bot, sourceSessionId)
    if (chat && !chat.archived) {
      closeBotMemoryDoc()
      openBotChat(bot.id, chat.sessionId)
      return
    }
    if (sourceSummary) {
      closeBotMemoryDoc()
      openSession(sourceSummary.id, sourceSummary.projectPath)
    }
  }

  const missing = target.mode === 'edit' && entries !== null && !entry
  const byUser = !entry || (entry.source.agentId === null && entry.source.sessionId === null)
  const writer =
    entry && entry.source.agentId !== null
      ? agentName(entry.source.agentId, home)
      : t('memory.byYou')

  return (
    <div
      className="kbmd-scroll"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Escape') {
          event.stopPropagation()
          goBack()
        }
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault()
          void submit()
        }
      }}
    >
      <div className="kbmd-page">
        <div className="kbmd-topbar">
          <button type="button" className="kbs-back kbmd-back" onClick={goBack}>
            <Glyph icon={ArrowLeft01Icon} size={15} />
            <span>
              {target.from === 'settings' ? t('memory.backToBrain') : t('manage.backToChat')}
            </span>
          </button>
          <div className="kbmd-topbar__acts">
            {entry && (
              <>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        className="kbm-tool-btn kbm-tool-btn--icon"
                        aria-label={t('memory.copy')}
                        onClick={() => void copyDoc()}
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
                        onClick={() => setRemoving(true)}
                      />
                    }
                  >
                    <Glyph icon={Delete02Icon} size={14} />
                  </TooltipTrigger>
                  <TooltipContent>{t('memory.delete')}</TooltipContent>
                </Tooltip>
                <span aria-hidden className="kbmd-topbar__sep" />
              </>
            )}
            <button type="button" className="kbp-btn" data-variant="ghost" onClick={goBack}>
              {t('work.cancel')}
            </button>
            <button
              type="button"
              className="kbp-btn"
              data-variant="primary"
              data-size="md"
              disabled={!ready || busy || missing}
              onClick={() => void submit()}
            >
              <span>{target.mode === 'edit' ? t('memory.save') : t('memory.remember')}</span>
              <span className="kbmd-keyhint">{modLabel}↵</span>
            </button>
          </div>
        </div>

        {missing ? (
          <div className="kbp-none">{t('memory.gone')}</div>
        ) : (
          <article className="kbmd-sheet">
            <div className="kbmd-layer-row">
              <span className="kbmd-layer-pill">
                <Glyph icon={RoboticIcon} size={12} />
                <span>{t('memory.docLayerBadge', { name: bot.name })}</span>
              </span>
              <span className="kbmd-layer-hint">{t('memory.docLayerHint')}</span>
            </div>

            <input
              autoFocus={target.mode === 'create'}
              autoComplete="off"
              maxLength={MEMORY_TITLE_CHARS}
              aria-label={t('memory.fieldTitle')}
              placeholder={t('memory.fieldTitlePlaceholder')}
              className="kbmd-title"
              value={title}
              onChange={(event) => {
                setTitle(event.target.value)
                if (error) setError(null)
              }}
            />

            <input
              autoComplete="off"
              maxLength={MEMORY_DESCRIPTION_CHARS}
              aria-label={t('memory.fieldDescription')}
              placeholder={t('memory.fieldDescriptionPlaceholder')}
              className="kbmd-summary"
              value={description}
              onChange={(event) => {
                setDescription(event.target.value.replace(/\s*\n\s*/g, ' '))
                if (error) setError(null)
              }}
            />

            <div className="kbmd-meta">
              <span className="kbmd-meta__item">
                {entry && entry.source.agentId !== null ? (
                  <AgentMark agent={entry.source.agentId} size={13} hostId={home} />
                ) : (
                  <Glyph icon={byUser ? UserIcon : BubbleChatIcon} size={13} />
                )}
                <span>{writer}</span>
              </span>
              {entry && (
                <>
                  <span aria-hidden className="kbm-row__dot">
                    ·
                  </span>
                  <span className="kbmd-meta__item" title={fullTime(entry.updatedAt)}>
                    <Glyph icon={Clock01Icon} size={13} />
                    <span>{mediumAgo(entry.updatedAt, now)}</span>
                  </span>
                </>
              )}
              {sourceLabel && (
                <>
                  <span aria-hidden className="kbm-row__dot">
                    ·
                  </span>
                  <button type="button" className="kbm-source-link" onClick={openSource}>
                    <Glyph icon={BubbleChatIcon} size={12} />
                    <span className="truncate">{sourceLabel}</span>
                    <Glyph icon={ArrowUpRight01Icon} size={11} />
                  </button>
                </>
              )}
              <span className="kbmd-meta__count" data-warn={bodyNearLimit ? '' : undefined}>
                {bodyCount.toLocaleString()} / {MEMORY_BODY_CHARS.toLocaleString()}
              </span>
            </div>

            <div className="kbmd-editor-head">
              <span>{t('memory.bodyLabel')}</span>
              <div className="kbmd-mode-seg" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'edit'}
                  data-active={mode === 'edit' ? '' : undefined}
                  onClick={() => setMode('edit')}
                >
                  {t('memory.docModeEdit')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'preview'}
                  data-active={mode === 'preview' ? '' : undefined}
                  onClick={() => setMode('preview')}
                >
                  {t('memory.docModePreview')}
                </button>
              </div>
            </div>

            {mode === 'edit' ? (
              <div className="kbmd-body-box" data-error={error ? '' : undefined}>
                <textarea
                  maxLength={MEMORY_BODY_CHARS}
                  aria-label={t('memory.fieldBody')}
                  placeholder={t('memory.fieldBodyPlaceholder')}
                  className="kbmd-textarea"
                  value={body}
                  onChange={(event) => {
                    setBody(event.target.value)
                    if (error) setError(null)
                  }}
                />
              </div>
            ) : (
              <div className="kbmd-preview" data-selectable="">
                {body.trim() ? (
                  <Markdown
                    markdown={body}
                    className="text-[13.5px] leading-[1.75] [&>:first-child]:mt-0 [&>:last-child]:mb-0"
                  />
                ) : (
                  <span className="text-tertiary">{t('memory.noBody')}</span>
                )}
              </div>
            )}

            {error && (
              <div className="kbm-error-bar mt-3" role="alert">
                <Glyph icon={AlertCircleIcon} size={14} />
                <span>{error}</span>
              </div>
            )}
          </article>
        )}
      </div>

      <AlertDialog open={removing} onOpenChange={setRemoving}>
        <AlertDialogContent className="data-[size=default]:sm:max-w-105">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {entry ? t('memory.deleteConfirmTitle', { title: entry.title }) : ''}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('memory.deleteConfirmBody', { name: bot.name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('work.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={() => void confirmDelete()}
            >
              {t('memory.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
