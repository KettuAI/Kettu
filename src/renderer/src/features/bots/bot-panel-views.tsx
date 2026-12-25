import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  AlertCircleIcon,
  ArrowExpand01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  Copy01Icon,
  Download01Icon,
  File01Icon,
  File02Icon,
  Folder01Icon,
  FolderOpenIcon,
  Globe02Icon,
  Idea01Icon,
  Image01Icon,
  LinkSquare02Icon,
  Note01Icon,
  PlayIcon,
  PlugSocketIcon,
  RefreshIcon,
  RoboticIcon,
  Search01Icon,
  Tick02Icon,
  UserIcon,
  VolumeHighIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import {
  botChatOfSession,
  botRequestSourceChat,
  botSpaceBreadcrumbs,
  botSpaceFolderParent,
  type BotMemoryProposal,
  type BotSpacePart,
  type BotView,
  type BotWorkspaceEntry,
  type BotWorkspaceFileContent,
  type BotWorkspaceList,
} from '@shared/bots'
import {
  DOCX_TYPE,
  MEDIA_AUDIO_NAME,
  MEDIA_DOCUMENT_NAME,
  MEDIA_VIDEO_NAME,
  PPTX_TYPE,
  XLS_TYPE,
  XLSX_TYPE,
  isTooLargeToShow,
  mediaGrantVersion,
  mediaKindOfName,
  type MediaGrant,
} from '@shared/media'
import type { MemoryEntry } from '@shared/memory'
import { guardBotMemoryMutation, switchBotLayerToBuiltinOnHost } from '@shared/bot-memory-access'
import {
  resolveBotMemoryTotalCount,
  shouldShowBotMemoryLoadMore,
  shouldUseRemoteBotMemorySearch,
} from '@shared/bot-memory-list'
import { BUILTIN_MEMORY_BACKEND_ID } from '@shared/plugin-memory'
import { mapWslPathToWindows } from '@shared/wsl-path'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import type { DocumentFailure } from '@renderer/features/files/document-failure'
import type { Picture } from '@renderer/features/files/file-preview'
import {
  hostFilePath,
  openFileInDefaultApp,
  showFileInManager,
} from '@renderer/features/files/operations'
import { useLocalWslDistroForHost } from '@renderer/features/files/wsl-local'
import { Markdown } from '@renderer/features/session/markdown'
import { playerFailure } from '@renderer/features/session/media/failure'
import { playOneAtATime } from '@renderer/features/session/media/playback'
import { imageSurface } from '@renderer/features/session/media/surface'
import { openHostSettingsRow } from '@renderer/features/settings/host-sections'
import {
  EXTERNAL_MEMORY_PAGE_SIZE,
  EXTERNAL_MEMORY_SEARCH_DEBOUNCE_MS,
} from '@renderer/features/settings/memory-data'
import {
  backendDisplayName,
  backendDotTone,
  openMemoryBackendPlugin,
  openMemoryPluginsInMarketplace,
  resolveLayerStatus,
} from '@renderer/features/settings/memory-providers'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyText } from '@renderer/lib/copy-text'
import { bytes, clockTime, fullTime, monthDay } from '@renderer/lib/format'
import { errorMessage, host, hostAt } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { memoryErrorText } from '@renderer/lib/memory-errors'
import { isMac, isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { openBotMemoryDoc } from '@renderer/stores/bot-panel'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { enqueueMemoryProvidersChange, useMemoryChanges } from '@renderer/stores/memory'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openViewer } from '@renderer/stores/viewer'
import { openSettings } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import {
  loadMoreBotMemory,
  refreshBotMemory,
  refreshBotMemoryOverview,
  useBotMemoryStore,
} from './bot-memory-store'
import { BotSpaceAsks } from './bot-space-asks'
import { refreshSpace, useSpaceStore } from './bot-space-store'
import { readBotMemoryAccess, useBotMemoryAccess } from './use-bot-memory-access'

const PdfStage = lazyPart(() => import('@renderer/features/files/pdf-viewer'))
const WordStage = lazyPart(() => import('@renderer/features/files/word-viewer'))
const SheetStage = lazyPart(() => import('@renderer/features/files/sheet-viewer'))
const PptxStage = lazyPart(() => import('@renderer/features/files/pptx-viewer'))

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
    return (sessionId: string | null): string | null => {
      if (!sessionId) return null
      const chat = botChatOfSession(bot, sessionId)
      if (chat) return chat.title || (chat.kind === 'main' ? t('chats.main') : t('chats.untitled'))
      const request = botRequests.find((item) => item.sessionId === sessionId)
      if (request) {
        if (request.source.kind === 'channel' && request.source.channelTitle) {
          return request.source.channelTitle
        }
        const owner = botRequestSourceChat(bot, request)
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
  badge,
}: {
  value: string
  onChange: (value: string) => void
  placeholder: string
  clearLabel: string
  badge?: string
}) {
  return (
    <label className="kbp-search kbp-search--panel">
      <Glyph icon={Search01Icon} size={14} />
      <input
        type="search"
        value={value}
        aria-label={placeholder}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
      {value && (
        <button
          type="button"
          className="kbp-search__clear"
          aria-label={clearLabel}
          onClick={() => onChange('')}
        >
          <Glyph icon={Cancel01Icon} size={12} />
        </button>
      )}
      {badge && (
        <Badge variant="neutral" className="h-4.5 px-1.5" aria-hidden>
          {badge}
        </Badge>
      )}
    </label>
  )
}

/** Memory section body inside the Bot column: source indicator, search, proposals, and remembered entries. */
export function BotMemorySection({
  bot,
  proposals,
  offlineHost = null,
}: {
  bot: BotView
  proposals: BotMemoryProposal[]
  offlineHost?: string | null
}) {
  const { t } = useTranslation(['bots', 'settings'])
  const memoryAccess = useBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
  const home = memoryAccess.homeHostId
  const { canAccessHost, canMutateHost } = memoryAccess
  const answer = useBotsStore((s) => s.answerMemoryProposal)
  const memoryChanges = useMemoryChanges(home)
  const chatName = useChatNameOf(bot)
  const now = useNow()
  const hostOverview = useBotMemoryStore((s) => s.overviewByHost[home ?? ''])
  const botStatus = hostOverview?.botLayer ?? resolveLayerStatus(null, 'bot')
  const backends = hostOverview?.backends ?? []
  const providers = hostOverview?.providers ?? { defaultBackend: BUILTIN_MEMORY_BACKEND_ID }
  const isExternal = botStatus.backendId !== BUILTIN_MEMORY_BACKEND_ID
  const isReady = botStatus.state === 'ready'
  const canWrite = canMutateHost && isReady && (botStatus.capabilities?.write ?? true)
  const hasSemantic = canAccessHost && isReady && Boolean(botStatus.capabilities?.semanticSearch)
  const providerName = backendDisplayName(
    botStatus.backendId,
    backends,
    t('settings:memory.providers.builtinOption'),
  )
  const offlineTitle = offlineHost
    ? t('state.offlineTitle', { host: offlineHost })
    : t('profile.offline')
  const offlineBody = offlineHost
    ? t('state.offlineBody', { host: offlineHost, name: bot.name })
    : t('manage.homeOffline')

  // Persistent SWR cache avoids empty flashes when switching between Tasks / Memory / Files.
  const entries = useBotMemoryStore((s) => s.entries[bot.id])
  const pageMeta = useBotMemoryStore((s) => s.meta[bot.id])
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [searchResult, setSearchResult] = useState<{
    key: string
    items: MemoryEntry[]
    hasMore: boolean
    total?: number
    error: string | null
  } | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const searchSeqRef = useRef(0)

  useEffect(() => {
    if (!canAccessHost) return
    void refreshBotMemoryOverview(home).catch(() => {})
  }, [canAccessHost, home, memoryChanges])

  useEffect(() => {
    if (!canAccessHost) return
    if (isExternal && !isReady) return
    void refreshBotMemory(bot.id, { home }).catch(() => {
      if (useBotMemoryStore.getState().entries[bot.id] === undefined) {
        useBotMemoryStore.setState((s) => ({
          entries: { ...s.entries, [bot.id]: [] as MemoryEntry[] },
        }))
      }
    })
  }, [bot.id, canAccessHost, home, memoryChanges, isExternal, isReady])

  const trimmedQuery = query.trim()
  const handleQueryChange = useCallback((next: string) => {
    setQuery(next)
    if (next.trim() === '') {
      setDebouncedQuery('')
    }
  }, [])
  const useRemoteSearch = shouldUseRemoteBotMemorySearch({
    canAccessHost,
    isReady,
    isExternal,
    hasMore: Boolean(pageMeta?.hasMore),
    loadedCount: entries?.length ?? 0,
    total: pageMeta?.total,
  })
  useEffect(() => {
    if (!useRemoteSearch) return
    if (trimmedQuery === debouncedQuery || trimmedQuery === '') return
    const timer = window.setTimeout(
      () => setDebouncedQuery(trimmedQuery),
      EXTERNAL_MEMORY_SEARCH_DEBOUNCE_MS,
    )
    return () => window.clearTimeout(timer)
  }, [trimmedQuery, debouncedQuery, useRemoteSearch])

  const effectiveRemoteQuery = trimmedQuery === '' ? '' : debouncedQuery
  const pendingDebounce = useRemoteSearch && trimmedQuery !== '' && trimmedQuery !== debouncedQuery
  const searchKey =
    useRemoteSearch && effectiveRemoteQuery !== ''
      ? `${bot.id}\n${memoryChanges}\n${effectiveRemoteQuery}`
      : null

  useEffect(() => {
    if (searchKey === null) return
    const liveAccess = readBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
    if (!liveAccess.canAccessHost) return
    const seq = ++searchSeqRef.current
    hostAt(liveAccess.homeHostId, 'memory.query', {
      scope: { layer: 'bot', botId: bot.id },
      query: effectiveRemoteQuery,
      offset: 0,
      limit: EXTERNAL_MEMORY_PAGE_SIZE,
    }).then(
      (page) => {
        if (searchSeqRef.current !== seq) return
        setSearchResult({
          key: searchKey,
          items: page.items,
          hasMore: page.hasMore,
          total: page.total,
          error: null,
        })
      },
      (reason: unknown) => {
        if (searchSeqRef.current !== seq) return
        setSearchResult({
          key: searchKey,
          items: [],
          hasMore: false,
          error: memoryErrorText(reason),
        })
      },
    )
    return () => {
      searchSeqRef.current += 1
    }
  }, [bot.id, effectiveRemoteQuery, offlineHost, searchKey])

  const sorted = useMemo(
    () =>
      isExternal ? (entries ?? []) : [...(entries ?? [])].sort((a, b) => b.updatedAt - a.updatedAt),
    [entries, isExternal],
  )
  const activeSearchResult =
    searchKey !== null && searchResult?.key === searchKey ? searchResult : null
  const searching = pendingDebounce || (searchKey !== null && activeSearchResult === null)
  const shown = useMemo(() => {
    if (useRemoteSearch) {
      if (trimmedQuery !== '') return activeSearchResult?.items ?? []
      return sorted
    }
    const q = trimmedQuery.toLowerCase()
    if (!q) return sorted
    return sorted.filter((entry) =>
      [entry.title, entry.description, entry.body].some((text) => text.toLowerCase().includes(q)),
    )
  }, [useRemoteSearch, activeSearchResult, sorted, trimmedQuery])

  const activeHasMore = shouldShowBotMemoryLoadMore({
    canAccessHost,
    isReady,
    hasQuery: trimmedQuery !== '',
    useRemoteSearch,
    searching,
    listHasMore: Boolean(pageMeta?.hasMore),
    searchHasMore: Boolean(activeSearchResult?.hasMore),
  })

  const handleLoadMore = async () => {
    if (loadingMore || !activeHasMore) return
    const liveAccess = readBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
    if (!liveAccess.canAccessHost) return
    setLoadingMore(true)
    try {
      if (searchKey !== null) {
        const currentItems = activeSearchResult?.items ?? []
        const page = await hostAt(liveAccess.homeHostId, 'memory.query', {
          scope: { layer: 'bot', botId: bot.id },
          query: effectiveRemoteQuery,
          offset: currentItems.length,
          limit: EXTERNAL_MEMORY_PAGE_SIZE,
        })
        setSearchResult((prev) => {
          if (!prev || prev.key !== searchKey) return prev
          const seen = new Set(prev.items.map((item) => item.id))
          return {
            ...prev,
            items: [...prev.items, ...page.items.filter((item) => !seen.has(item.id))],
            hasMore: page.hasMore,
            total: page.total ?? prev.total,
            error: null,
          }
        })
      } else {
        await loadMoreBotMemory(bot.id, liveAccess.homeHostId)
      }
    } catch (caught) {
      toast(memoryErrorText(caught), undefined, { tone: 'warning' })
    } finally {
      setLoadingMore(false)
    }
  }

  const switchBotLayerToBuiltin = async () => {
    if (resetting) return
    const liveAccess = readBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
    if (!liveAccess.canMutateHost) return
    setResetting(true)
    try {
      const result = await switchBotLayerToBuiltinOnHost({
        access: liveAccess,
        providers,
        backends,
        enqueueChange: enqueueMemoryProvidersChange,
        setProviders: (hostId, update) => hostAt(hostId, 'memory.setProviders', update),
        refreshOverview: refreshBotMemoryOverview,
      })
      if (!result.executed) return
      toast(
        t('settings:memory.degraded.switchedBuiltinToast', {
          layer: t('settings:memory.providers.layerShort.bot'),
        }),
        undefined,
        { tone: 'success' },
      )
    } catch (caught) {
      toast(memoryErrorText(caught), undefined, { tone: 'warning' })
    } finally {
      setResetting(false)
    }
  }

  const reload = async () => {
    const liveAccess = readBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
    if (!liveAccess.canAccessHost) return
    await refreshBotMemory(bot.id, { home: liveAccess.homeHostId, force: true }).catch(
      () => entries ?? [],
    )
    await useBotsStore
      .getState()
      .load(liveAccess.homeHostId)
      .catch(() => {})
  }

  const decide = async (proposal: BotMemoryProposal, decision: 'remember' | 'skip') => {
    const liveAccess = readBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
    if (!liveAccess.canMutateHost) return
    setBusy(proposal.entryId)
    try {
      const result = await guardBotMemoryMutation(liveAccess, () =>
        answer(bot.id, proposal, decision),
      )
      if (!result.executed) return
      if (decision === 'remember') await reload()
    } catch (error) {
      toast(memoryErrorText(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(null)
    }
  }

  const openCreateDoc = () => {
    if (!canWrite) return
    const liveAccess = readBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
    if (!liveAccess.canMutateHost) return
    openBotMemoryDoc({ botId: bot.id, mode: 'create', from: 'chat' })
  }

  const openEditDoc = (entryId: string) => {
    openBotMemoryDoc({ botId: bot.id, mode: 'edit', entryId, from: 'chat' })
  }

  const openSourceTarget = () => {
    const liveAccess = readBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
    if (!liveAccess.canAccessHost) return
    if (botStatus.state === 'missing') {
      openHostSettingsRow(liveAccess.homeHostId, 'memory', null, 'providers')
    } else {
      openMemoryBackendPlugin(botStatus.backendId, liveAccess.homeHostId, {
        setup: botStatus.state === 'needs_setup',
      })
    }
  }

  const openProviderSettings = () => {
    const liveAccess = readBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
    if (!liveAccess.canAccessHost) return
    openHostSettingsRow(liveAccess.homeHostId, 'memory', null, 'providers')
  }

  const openDegradedPluginAction = () => {
    const liveAccess = readBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
    if (!liveAccess.canAccessHost) return
    if (botStatus.state === 'missing') {
      openMemoryPluginsInMarketplace(liveAccess.homeHostId)
    } else {
      openMemoryBackendPlugin(botStatus.backendId, liveAccess.homeHostId, {
        setup: botStatus.state === 'needs_setup',
      })
    }
  }

  const loaded = entries !== undefined
  const isEmpty = loaded && entries.length === 0 && proposals.length === 0 && trimmedQuery === ''
  const showOfflineEmpty = !canAccessHost && !loaded && proposals.length === 0
  const totalCount = resolveBotMemoryTotalCount({
    total: pageMeta?.total,
    loadedCount: sorted.length,
  })

  const degradedTitleKey =
    botStatus.state === 'needs_setup'
      ? 'settings:memory.degraded.needsSetupTitle'
      : botStatus.state === 'disabled'
        ? 'settings:memory.degraded.disabledTitle'
        : botStatus.state === 'missing'
          ? 'settings:memory.degraded.missingTitle'
          : 'settings:memory.degraded.errorTitle'
  const degradedBodyKey =
    botStatus.state === 'needs_setup'
      ? 'settings:memory.degraded.needsSetupBody'
      : botStatus.state === 'disabled'
        ? 'settings:memory.degraded.disabledBody'
        : botStatus.state === 'missing'
          ? 'settings:memory.degraded.missingBody'
          : 'settings:memory.degraded.errorBody'

  return (
    <>
      {isExternal && (
        <div className="kbp-mem-source">
          <Badge
            variant="outline"
            className={cn(
              'max-w-full min-w-0 gap-1.25 font-medium text-secondary',
              canAccessHost
                ? 'cursor-pointer hover:border-strong hover:bg-hover hover:text-primary'
                : 'cursor-not-allowed opacity-60',
            )}
            render={
              <button
                type="button"
                title={providerName}
                disabled={!canAccessHost}
                onClick={openSourceTarget}
              />
            }
          >
            <span className="ks-dot" data-tone={backendDotTone(botStatus.state)} aria-hidden />
            <span className="truncate">{providerName}</span>
            <Glyph icon={ArrowUpRight01Icon} size={11} />
          </Badge>
          <button
            type="button"
            className="kbp-mem-source__link"
            disabled={!canAccessHost}
            onClick={openProviderSettings}
          >
            {t('memory.providerSettings')}
          </button>
        </div>
      )}

      {isExternal && !isReady ? (
        <div className="kbp-empty-card" role="status">
          <Glyph
            icon={botStatus.state === 'missing' ? PlugSocketIcon : Alert02Icon}
            size={18}
            className="kbp-empty-card__muted"
          />
          <b>{t(degradedTitleKey, { provider: providerName })}</b>
          <span>{t(degradedBodyKey, { provider: providerName })}</span>
          {botStatus.state === 'error' && botStatus.error && (
            <span className="kbp-empty-card__detail">{botStatus.error}</span>
          )}
          {!canMutateHost && <span className="kbp-empty-card__detail">{offlineTitle}</span>}
          <div className="kbp-empty-card__acts">
            <Button
              type="button"
              size="sm"
              disabled={!canAccessHost}
              onClick={openDegradedPluginAction}
            >
              {botStatus.state === 'missing'
                ? t('settings:memory.providers.browsePlugins')
                : t('settings:memory.degraded.openPluginSettings')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={resetting || !canMutateHost}
              onClick={() => void switchBotLayerToBuiltin()}
            >
              {t('settings:memory.degraded.switchToBuiltin')}
            </Button>
          </div>
        </div>
      ) : showOfflineEmpty ? (
        <div className="kbp-empty-card" role="status">
          <Glyph icon={Idea01Icon} size={18} className="kbp-empty-card__muted" />
          <b>{offlineTitle}</b>
          <span>{offlineBody}</span>
        </div>
      ) : (
        <>
          <ColumnSearch
            value={query}
            onChange={handleQueryChange}
            placeholder={
              hasSemantic
                ? t('memory.semanticSearchPlaceholder', { name: bot.name })
                : t('memory.searchPlaceholder', { name: bot.name })
            }
            clearLabel={t('memory.clearSearch')}
            badge={hasSemantic ? t('settings:memory.search.semanticBadge') : undefined}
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
                        <Button
                          type="button"
                          size="xs"
                          disabled={busy === proposal.entryId || !canWrite}
                          onClick={() => void decide(proposal, 'remember')}
                        >
                          {t('memory.remember')}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={busy === proposal.entryId || !canMutateHost}
                          onClick={() => void decide(proposal, 'skip')}
                        >
                          {t('memory.skip')}
                        </Button>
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
              {canWrite && (
                <Button type="button" size="sm" className="mt-2" onClick={openCreateDoc}>
                  <Glyph icon={Add01Icon} size={14} data-icon="inline-start" />
                  {t('memory.addFirst')}
                </Button>
              )}
            </div>
          ) : loaded ? (
            <div className="kbp-grp-v">
              <div className="kbp-grp-v__h">
                <span>
                  {trimmedQuery
                    ? t('memory.matchCount', {
                        count: activeSearchResult?.total ?? shown.length,
                      })
                    : t('memory.savedGroup')}
                </span>
                {!trimmedQuery && <em>{totalCount}</em>}
                {canWrite && (
                  <button type="button" className="kbp-grp-v__link" onClick={openCreateDoc}>
                    <Glyph icon={Add01Icon} size={13} />
                    <span>{t('memory.add')}</span>
                  </button>
                )}
              </div>

              {activeSearchResult?.error && (
                <div className="kbp-none-v">
                  <p>{activeSearchResult.error}</p>
                </div>
              )}

              {!searching && !activeSearchResult?.error && shown.length === 0 && trimmedQuery && (
                <div className="kbp-none-v">
                  <p>{t('memory.noMatchQuery', { query: trimmedQuery })}</p>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => handleQueryChange('')}
                  >
                    {t('memory.clearSearch')}
                  </Button>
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

              {activeHasMore && (
                <button
                  type="button"
                  className="kbp-mem-more"
                  disabled={loadingMore}
                  onClick={() => void handleLoadMore()}
                >
                  {t('settings:memory.loadMore')}
                </button>
              )}
            </div>
          ) : null}
        </>
      )}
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

const IMAGE = /\.(png|jpe?g|gif|webp|heic|avif|svg|bmp|ico|tiff?)$/i
const MARKDOWN = /\.(md|mdx|markdown)$/i

type SpaceDocumentKind = 'pdf' | 'word' | 'sheet' | 'slides'

function spaceDocumentKind(mimeType: MediaGrant['mimeType']): SpaceDocumentKind | null {
  if (mimeType === 'application/pdf') return 'pdf'
  if (mimeType === DOCX_TYPE) return 'word'
  if (mimeType === PPTX_TYPE) return 'slides'
  return mimeType === XLSX_TYPE || mimeType === XLS_TYPE ? 'sheet' : null
}

function spacePartLabel(part: BotSpacePart, t: T): string {
  if (part === 'notes') return t('space.notes')
  if (part === 'inbox') return t('space.inbox')
  return t('space.temp')
}

function fileIcon(entry: BotWorkspaceEntry, group?: BotSpacePart) {
  if (entry.kind === 'folder') return Folder01Icon
  if (IMAGE.test(entry.name)) return Image01Icon
  if (MEDIA_VIDEO_NAME.test(entry.name)) return PlayIcon
  if (MEDIA_AUDIO_NAME.test(entry.name)) return VolumeHighIcon
  if (MEDIA_DOCUMENT_NAME.test(entry.name)) return File02Icon
  if (group === 'notes' || MARKDOWN.test(entry.name)) return Note01Icon
  return File01Icon
}

function previewHeaderIcon(name: string, media: MediaGrant | null) {
  if (media?.kind === 'image' || IMAGE.test(name)) return Image01Icon
  if (media?.kind === 'video' || MEDIA_VIDEO_NAME.test(name)) return PlayIcon
  if (media?.kind === 'audio' || MEDIA_AUDIO_NAME.test(name)) return VolumeHighIcon
  if (media?.kind === 'document' || MEDIA_DOCUMENT_NAME.test(name)) return File02Icon
  if (MARKDOWN.test(name)) return Note01Icon
  return File01Icon
}

/** Files section body inside the Bot column: root grouped view and in-panel subfolder browsing. */
export function BotSpaceSection({
  bot,
  currentFolder,
  refreshKey = 0,
  onOpenFolder,
  onSelectFile,
}: {
  bot: BotView
  currentFolder: string | null
  refreshKey?: number
  onOpenFolder: (folderPath: string | null) => void
  onSelectFile: (entry: BotWorkspaceEntry) => void
}) {
  const { t } = useTranslation('bots')
  const list = useSpaceStore((s) => s.lists[bot.id])
  const listWorkspace = useBotsStore((s) => s.listWorkspace)
  const activeCount = bot.activeCount
  const now = useNow()
  const [query, setQuery] = useState('')
  const [folderRetrySeq, setFolderRetrySeq] = useState(0)
  const [folderState, setFolderState] = useState<{
    path: string
    data: BotWorkspaceList | null
    error: string | null
  } | null>(null)

  useEffect(() => {
    void refreshSpace(bot.id).catch(() => {})
  }, [bot.id, activeCount, bot.todayCount, refreshKey])

  useEffect(() => {
    if (!currentFolder) return
    let stale = false
    const targetPath = currentFolder
    listWorkspace(bot.id, targetPath)
      .then((data) => {
        if (!stale) setFolderState({ path: targetPath, data, error: null })
      })
      .catch((error: unknown) => {
        if (!stale) setFolderState({ path: targetPath, data: null, error: errorMessage(error) })
      })
    return () => {
      stale = true
    }
  }, [
    bot.id,
    currentFolder,
    listWorkspace,
    activeCount,
    bot.todayCount,
    refreshKey,
    folderRetrySeq,
  ])

  const openFolder = (next: string | null) => {
    setQuery('')
    onOpenFolder(next)
  }

  const dayAgo = now - 24 * 60 * 60_000
  const trimmedQuery = query.trim()
  const q = trimmedQuery.toLowerCase()
  const match = (entry: BotWorkspaceEntry) => !q || entry.name.toLowerCase().includes(q)

  const renderEntryRow = (entry: BotWorkspaceEntry, group?: BotSpacePart) => {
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
          if (entry.kind === 'folder') openFolder(entry.path)
          else onSelectFile(entry)
        }}
      >
        <span className="kbp-it__tile" aria-hidden>
          <Glyph icon={fileIcon(entry, group)} size={15} />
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
        {entry.kind === 'folder' && (
          <span className="kbp-it__chev" aria-hidden>
            <Glyph icon={ArrowRight01Icon} size={13} />
          </span>
        )}
      </button>
    )
  }

  if (currentFolder !== null) {
    const crumbs = botSpaceBreadcrumbs(currentFolder)
    const parent = botSpaceFolderParent(currentFolder)
    const matchedFolder = folderState?.path === currentFolder ? folderState : null
    const loading = matchedFolder === null
    const loadError = matchedFolder?.error ?? null
    const entries = matchedFolder?.data?.entries ?? []
    const shown = entries.filter(match)

    return (
      <>
        <div className="kbs-crumb-bar">
          <button
            type="button"
            className="kbs-crumb-back"
            aria-label={t('space.folderBack')}
            title={t('space.folderBack')}
            onClick={() => openFolder(parent)}
          >
            <Glyph icon={ArrowLeft01Icon} size={14} />
          </button>
          <nav className="kbs-crumbs" aria-label={t('panel.files')}>
            <button type="button" className="kbs-crumb" onClick={() => openFolder(null)}>
              {t('panel.files')}
            </button>
            {crumbs.map((crumb, index) => {
              const label = crumb.part ? spacePartLabel(crumb.part, t) : crumb.segment
              const isLast = index === crumbs.length - 1
              return (
                <span key={crumb.path} className="kbs-crumb-item">
                  <span className="kbs-crumb-sep" aria-hidden>
                    /
                  </span>
                  {isLast ? (
                    <span className="kbs-crumb kbs-crumb--current" title={label}>
                      {label}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="kbs-crumb"
                      title={label}
                      onClick={() => openFolder(crumb.path)}
                    >
                      {label}
                    </button>
                  )}
                </span>
              )
            })}
          </nav>
        </div>

        <ColumnSearch
          value={query}
          onChange={setQuery}
          placeholder={t('space.search', { name: bot.name })}
          clearLabel={t('memory.clearSearch')}
        />

        {loading && (
          <div className="kbs-preview__state">
            <Spinner className="size-4" />
            <span>{t('space.folderLoading')}</span>
          </div>
        )}

        {!loading && loadError && (
          <div className="kbs-preview__state kbs-preview__state--err">
            <Glyph icon={AlertCircleIcon} size={16} />
            <span>{loadError}</span>
            <div className="kbs-preview__state-acts">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setFolderState(null)
                  setFolderRetrySeq((n) => n + 1)
                }}
              >
                <Glyph icon={RefreshIcon} size={14} data-icon="inline-start" />
                <span>{t('space.folderRetry')}</span>
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => openFolder(parent)}>
                <span>{t('space.folderBack')}</span>
              </Button>
            </div>
          </div>
        )}

        {!loading && !loadError && entries.length === 0 && (
          <div className="kbp-none-v">
            <p>{t('space.folderEmpty')}</p>
          </div>
        )}

        {!loading && !loadError && entries.length > 0 && shown.length === 0 && trimmedQuery && (
          <div className="kbp-none-v">
            <p>{t('memory.noMatchQuery', { query: trimmedQuery })}</p>
            <Button type="button" variant="ghost" size="sm" onClick={() => setQuery('')}>
              {t('memory.clearSearch')}
            </Button>
          </div>
        )}

        {!loading && !loadError && shown.length > 0 && (
          <div className="kbp-grp-v">{shown.map((entry) => renderEntryRow(entry))}</div>
        )}
      </>
    )
  }

  const notesAll = list?.notes ?? []
  const inboxAll = list?.inbox ?? []
  const tempAll = list?.temp ?? []
  const totalCount = notesAll.length + inboxAll.length + tempAll.length

  const allParts: {
    key: BotSpacePart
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
          <Button type="button" variant="ghost" size="sm" onClick={() => setQuery('')}>
            {t('memory.clearSearch')}
          </Button>
        </div>
      )}

      {parts.map((part) => (
        <div key={part.key} className="kbp-grp-v">
          <div className="kbp-grp-v__h">
            <span>{part.title}</span>
            <em>{part.items.length}</em>
            <span className="kbp-grp-v__hint">{part.hint}</span>
          </div>
          {part.items.map((entry) => renderEntryRow(entry, part.key))}
        </div>
      ))}
    </>
  )
}

function SpaceDocumentPreview({
  bot,
  path,
  quotePath,
  name,
  grant,
  onPages,
  onFailed,
}: {
  bot: BotView
  path: string
  /** The file as a quote of its words names it. */
  quotePath: string
  name: string
  grant: MediaGrant
  onPages: (pages: { current: number; total: number } | null) => void
  onFailed: (failure: DocumentFailure) => void
}) {
  const kind = spaceDocumentKind(grant.mimeType)
  const onPicture = useCallback(
    (_path: string, picture: Picture | null) => {
      onPages(picture?.pages ?? null)
    },
    [onPages],
  )
  useEffect(() => () => onPages(null), [onPages])

  if (!kind) return null
  const stage = {
    viewKey: `bot-space:${bot.id}\0${path}`,
    url: grant.url,
    name,
    onFailed,
  }
  return (
    <div className="kbs-preview__doc-stage">
      <PartBoundary
        fallback={
          <div className="kbs-preview__state">
            <Spinner className="size-4" />
          </div>
        }
      >
        {kind === 'sheet' ? (
          <SheetStage {...stage} />
        ) : (
          <BotSpaceAsks bot={bot} path={quotePath}>
            {kind === 'pdf' && <PdfStage {...stage} path={path} onPicture={onPicture} />}
            {kind === 'word' && <WordStage {...stage} path={path} onPicture={onPicture} />}
            {kind === 'slides' && <PptxStage {...stage} />}
          </BotSpaceAsks>
        )}
      </PartBoundary>
    </div>
  )
}

/** In-place file preview inside the Bot column, with a 52px back header clearing the corner tools. */
export function BotSpacePreview({
  bot,
  entry,
  root,
  sessionId,
  currentFolder,
  onBack,
}: {
  bot: BotView
  entry: BotWorkspaceEntry
  /** Authorized external root (e.g. Bot-granted project or folder) when previewing outside Bot workspace. */
  root?: string
  /** Optional Bot session ID authorizing reads from `root`. */
  sessionId?: string
  currentFolder: string | null
  onBack: () => void
}) {
  const { t } = useTranslation(['bots', 'files'])
  const home = useBotsStore((s) => s.homes?.[bot.id] ?? null)
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const readWorkspaceFile = useBotsStore((s) => s.readWorkspaceFile)
  const listSpace = useBotsStore((s) => s.listSpace)
  const spaceList = useSpaceStore((s) => s.lists[bot.id])
  const externalHost = root ? hostOfPath(root) : home
  const wslDistro = useLocalWslDistroForHost(externalHost)
  const canReveal = !isWeb && (externalHost === null || wslDistro !== null)
  const canDownload = !root || isWeb || externalHost !== null
  const previewKey = root ? `${root}\0${entry.path}` : entry.path
  const now = useNow()
  const [reloadSeq, setReloadSeq] = useState(0)
  const [preview, setPreview] = useState<{
    key: string
    data: BotWorkspaceFileContent | null
    error: string | null
  } | null>(null)
  const [copied, setCopied] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [mediaState, setMediaState] = useState<{
    key: string
    renewed: boolean
    failure: { message: string | null; encrypted?: boolean } | null
    pixels: { width: number; height: number } | null
  }>({ key: '', renewed: false, failure: null, pixels: null })
  const [docPages, setDocPages] = useState<{ current: number; total: number } | null>(null)
  const copyTimer = useRef<number | null>(null)
  const mediaBoxRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    playOneAtATime()
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    }
  }, [])

  useEffect(() => {
    let stale = false
    const path = entry.path
    const load = async () => {
      let data: BotWorkspaceFileContent
      if (root) {
        const content = await host('files.read', {
          projectPath: root,
          path,
          ...(sessionId ? { sessionId } : {}),
        })
        const rootDisplay = hostPath(root)
        if (content.kind === 'text') {
          data = {
            path: content.path,
            content: content.text,
            truncated: false,
            size: content.size,
            binary: false,
            workspacePath: rootDisplay,
          }
        } else if (content.kind === 'media') {
          data = {
            path: content.path,
            content: '',
            truncated: false,
            size: content.grant.size,
            binary: true,
            workspacePath: rootDisplay,
            media: content.grant,
          }
        } else if (content.kind === 'too-large') {
          data = {
            path: content.path,
            content: '',
            truncated: true,
            size: content.size,
            binary: true,
            workspacePath: rootDisplay,
          }
        } else {
          data = {
            path: content.path,
            content: '',
            truncated: false,
            size: content.size,
            binary: true,
            workspacePath: rootDisplay,
          }
        }
      } else {
        data = await readWorkspaceFile(bot.id, path)
        // Legacy remote hosts that do not attach `media` / `workspacePath` to `bots.workspaceRead`
        // can still authorize media previews through `files.read` on the Bot's workspace root.
        const maybeMedia =
          mediaKindOfName(entry.name) !== null || MEDIA_DOCUMENT_NAME.test(entry.name)
        if (data.binary && !data.media && data.workspacePath === undefined && maybeMedia) {
          const displayPath = useSpaceStore.getState().lists[bot.id]?.displayPath
          if (displayPath) {
            const fallback = await hostAt(home, 'files.read', {
              projectPath: displayPath,
              path,
            }).catch(() => null)
            if (fallback && fallback.kind === 'media') {
              data = { ...data, workspacePath: displayPath, media: fallback.grant }
            }
          }
        }
      }
      if (!stale) setPreview({ key: previewKey, data, error: null })
    }
    load().catch((error: unknown) => {
      if (!stale) setPreview({ key: previewKey, data: null, error: errorMessage(error) })
    })
    return () => {
      stale = true
    }
  }, [
    bot.id,
    entry.name,
    entry.path,
    home,
    previewKey,
    readWorkspaceFile,
    reloadSeq,
    root,
    sessionId,
  ])

  const resolveLocalPaths = (
    targetRel: string,
    workspaceRoot?: string | null,
  ): { file: string; withinRoot: string } | null => {
    if (!canReveal) return null
    if (root) {
      const hostTarget = hostFilePath(root, targetRel)
      const hostRoot = hostPath(root)
      if (externalHost === null) return { file: hostTarget, withinRoot: hostRoot }
      if (!wslDistro) return null
      const file = mapWslPathToWindows(hostTarget, wslDistro)
      const withinRoot = mapWslPathToWindows(hostRoot, wslDistro)
      return file && withinRoot ? { file, withinRoot } : null
    }
    const baseRoot = workspaceRoot ?? spaceList?.displayPath ?? null
    if (!baseRoot) return null
    const hostTarget = hostFilePath(baseRoot, targetRel)
    if (externalHost === null) return { file: hostTarget, withinRoot: baseRoot }
    if (!wslDistro) return null
    const file = mapWslPathToWindows(hostTarget, wslDistro)
    const withinRoot = mapWslPathToWindows(baseRoot, wslDistro)
    return file && withinRoot ? { file, withinRoot } : null
  }

  const reveal = (path?: string) => {
    if (!canReveal) return
    const targetRel = path ?? entry.path
    if (root) {
      const resolved = resolveLocalPaths(targetRel)
      if (!resolved) return
      showFileInManager(resolved.file, {
        projectPath: root,
        relativePath: targetRel,
        ...(sessionId ? { sessionId } : {}),
      })
      return
    }
    if (externalHost !== null && wslDistro) {
      const resolved = resolveLocalPaths(
        targetRel,
        preview?.key === previewKey ? preview.data?.workspacePath : null,
      )
      if (!resolved) {
        toast(t('space.revealFailed'), undefined, { tone: 'warning' })
        return
      }
      void window.kettu.shell
        .showItem(resolved.file, resolved.withinRoot)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      return
    }
    revealWorkspace(bot.id, path)
      .then((res) => {
        if (!res.ok) toast(t('space.revealFailed'), undefined, { tone: 'warning' })
      })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  const openWithDefault = () => {
    const resolved = resolveLocalPaths(
      entry.path,
      preview?.key === previewKey ? preview.data?.workspacePath : null,
    )
    if (!resolved) return
    if (root) {
      openFileInDefaultApp(resolved.file, {
        projectPath: root,
        relativePath: entry.path,
        ...(sessionId ? { sessionId } : {}),
      })
      return
    }
    void window.kettu.shell
      .openFile(resolved.file, resolved.withinRoot)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  const copyContent = async (text: string) => {
    if (!(await copyText(text))) {
      toast(t('memory.copyFailed'), undefined, { tone: 'warning' })
      return
    }
    setCopied(true)
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopied(false), 1600)
    toast(t('space.previewCopied'))
  }

  const matched = preview?.key === previewKey ? preview : null
  const data = matched?.data ?? null
  const loading = matched === null
  const loadError = matched?.error ?? null
  const media = data?.media ?? null
  const mediaKey = media ? `${previewKey}\0${mediaGrantVersion(media)}` : ''
  const activeMediaState =
    mediaState.key === mediaKey
      ? mediaState
      : {
          key: mediaKey,
          renewed: false,
          failure: null,
          pixels:
            media?.width && media?.height ? { width: media.width, height: media.height } : null,
        }

  const downloadFile = async () => {
    if (downloading || !canDownload) return
    setDownloading(true)
    try {
      if (!root && !isWeb && home === null) {
        const saved = await window.kettu.dialogs.saveBotFile(bot.id, entry.path)
        if (saved) toast(t('space.previewSaved'))
        return
      }
      const transferHostId = externalHost ?? useWebHostStore.getState().host?.id ?? 'web'
      let workspacePath: string | undefined = root
        ? hostPath(root)
        : (data?.workspacePath ?? spaceList?.displayPath)
      if (!workspacePath && !root) {
        const listed = await listSpace(bot.id).catch(() => null)
        workspacePath = listed?.displayPath
      }
      if (workspacePath) {
        try {
          await window.kettu.remote.downloadFile({
            hostId: transferHostId,
            path: entry.path,
            projectPath: workspacePath,
            suggestedName: entry.name,
          })
          return
        } catch (remoteError) {
          if (media?.url) {
            const saved = await window.kettu.media.saveAs(media.url)
            if (saved) toast(t('space.previewSaved'))
            return
          }
          throw remoteError
        }
      }
      if (media?.url) {
        const saved = await window.kettu.media.saveAs(media.url)
        if (saved) toast(t('space.previewSaved'))
        return
      }
      throw new Error(t('space.revealFailed'))
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setDownloading(false)
    }
  }

  const handleMediaFailed = useCallback(
    (message: string | null) => {
      if (!mediaKey) return
      if (!activeMediaState.renewed) {
        setMediaState({
          key: mediaKey,
          renewed: true,
          failure: null,
          pixels: activeMediaState.pixels,
        })
        setReloadSeq((n) => n + 1)
        return
      }
      setMediaState({
        key: mediaKey,
        renewed: true,
        failure: { message },
        pixels: activeMediaState.pixels,
      })
    },
    [activeMediaState.pixels, activeMediaState.renewed, mediaKey],
  )

  const handleDocumentFailed = useCallback(
    (reason: DocumentFailure) => {
      if (!mediaKey) return
      if (reason === 'unreadable' && !activeMediaState.renewed) {
        setMediaState({
          key: mediaKey,
          renewed: true,
          failure: null,
          pixels: activeMediaState.pixels,
        })
        setReloadSeq((n) => n + 1)
        return
      }
      setMediaState({
        key: mediaKey,
        renewed: true,
        failure: { message: null, encrypted: reason === 'encrypted' },
        pixels: activeMediaState.pixels,
      })
    },
    [activeMediaState.pixels, activeMediaState.renewed, mediaKey],
  )

  const openMediaLightbox = () => {
    if (!media || (media.kind !== 'image' && media.kind !== 'video') || media.tooLarge) return
    const surface =
      media.kind === 'image' &&
      imageSurface({ path: entry.path, mimeType: media.mimeType }) === 'canvas'
        ? 'canvas'
        : 'media'
    openViewer({
      sessionId: null,
      projectPath: null,
      draft: null,
      item: {
        key: `bot-space:${bot.id}:${previewKey}`,
        source: { kind: 'grant', grant: media },
        name: entry.name,
        alt: entry.name,
      },
      from: mediaBoxRef.current,
      surface,
    })
  }

  const isMarkdown = MARKDOWN.test(entry.name)
  // The Bot works in its workspace, so a file there goes by its path in it.
  const quotePath = root ? hostFilePath(root, entry.path) : entry.path
  const canCopy = !!data && !data.binary && data.content.length > 0
  const docKind = media?.kind === 'document' ? spaceDocumentKind(media.mimeType) : null
  const mediaTooLarge = media !== null && isTooLargeToShow(media)
  const isDocStage =
    !loading && !loadError && docKind !== null && !mediaTooLarge && !activeMediaState.failure
  const downloadLabel = isWeb || home !== null ? t('space.download') : t('space.saveAs')

  const backLabel = (() => {
    if (!currentFolder) return t('panel.files')
    const crumbs = botSpaceBreadcrumbs(currentFolder)
    const last = crumbs.at(-1)
    if (!last) return t('panel.files')
    return last.part ? spacePartLabel(last.part, t) : last.segment
  })()

  const sizeBytes = data?.size ?? media?.size ?? entry.size
  const metaParts: { key: string; node: ReactNode }[] = []
  if (activeMediaState.pixels) {
    metaParts.push({
      key: 'pixels',
      node: `${activeMediaState.pixels.width} × ${activeMediaState.pixels.height}`,
    })
  }
  if (docPages && docPages.total > 0) {
    metaParts.push({ key: 'pages', node: `${docPages.current} / ${docPages.total}` })
  }
  if (data !== null || entry.size > 0) {
    metaParts.push({ key: 'size', node: bytes(sizeBytes) })
  }
  if (entry.updatedAt > 0) {
    metaParts.push({
      key: 'date',
      node: <span title={fullTime(entry.updatedAt)}>{fileListDate(entry.updatedAt, now, t)}</span>,
    })
  }

  const canOpenDefault = resolveLocalPaths(entry.path, data?.workspacePath ?? null) !== null

  const renderFallbackActions = () => (
    <div className="kbs-preview__state-acts">
      {canOpenDefault && (
        <Button type="button" size="sm" onClick={openWithDefault}>
          <Glyph icon={LinkSquare02Icon} size={14} data-icon="inline-start" />
          <span>{t('files:preview.openWithDefault')}</span>
        </Button>
      )}
      {canDownload && (
        <Button
          type="button"
          size="sm"
          variant={canOpenDefault ? 'ghost' : 'default'}
          disabled={downloading}
          onClick={() => void downloadFile()}
        >
          <Glyph icon={Download01Icon} size={14} data-icon="inline-start" />
          <span>{downloading ? t('space.downloading') : downloadLabel}</span>
        </Button>
      )}
      {canReveal && (
        <Button type="button" variant="ghost" size="sm" onClick={() => reveal(entry.path)}>
          <Glyph icon={FolderOpenIcon} size={14} data-icon="inline-start" />
          <span>{isMac ? t('space.openFinder') : t('space.openFolder')}</span>
        </Button>
      )}
    </div>
  )

  return (
    <>
      <div className="kbp-subhead app-region-no-drag">
        <button type="button" className="kbp-subhead__back" onClick={onBack}>
          <Glyph icon={ArrowLeft01Icon} size={14} />
          <span className="truncate">{backLabel}</span>
        </button>
      </div>
      <div className={cn('kbs-preview', isDocStage && 'kbs-preview--doc')}>
        <div className="kbs-preview__head">
          <div className="kbs-preview__title-row">
            <div className="kbs-preview__name" title={entry.name}>
              <Glyph icon={previewHeaderIcon(entry.name, media)} size={15} />
              <span className="truncate">{entry.name}</span>
            </div>
            <div className="kbs-preview__acts">
              {media &&
                (media.kind === 'image' || media.kind === 'video') &&
                !mediaTooLarge &&
                !activeMediaState.failure && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t('space.previewZoom')}
                          onClick={openMediaLightbox}
                        />
                      }
                    >
                      <Glyph icon={ArrowExpand01Icon} size={14} />
                    </TooltipTrigger>
                    <TooltipContent>{t('space.previewZoom')}</TooltipContent>
                  </Tooltip>
                )}
              {canCopy && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className={copied ? 'text-success' : undefined}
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
              {canDownload && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={downloadLabel}
                        disabled={downloading}
                        onClick={() => void downloadFile()}
                      />
                    }
                  >
                    <Glyph icon={Download01Icon} size={14} />
                  </TooltipTrigger>
                  <TooltipContent>{downloadLabel}</TooltipContent>
                </Tooltip>
              )}
              {canOpenDefault && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t('files:preview.openWithDefault')}
                        onClick={openWithDefault}
                      />
                    }
                  >
                    <Glyph icon={LinkSquare02Icon} size={14} />
                  </TooltipTrigger>
                  <TooltipContent>{t('files:preview.openWithDefault')}</TooltipContent>
                </Tooltip>
              )}
              {canReveal && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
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
              )}
            </div>
          </div>
          {metaParts.length > 0 && (
            <div className="kbs-preview__meta">
              {metaParts.map((part, index) => (
                <span key={part.key} className="inline-flex items-center gap-[5px]">
                  {index > 0 && <span aria-hidden>·</span>}
                  {part.node}
                </span>
              ))}
            </div>
          )}
        </div>

        {loading && (
          <div className="kbs-preview__state">
            <Spinner className="size-4" />
            <span>{t('space.previewLoading')}</span>
          </div>
        )}

        {!loading && loadError && (
          <div className="kbs-preview__state kbs-preview__state--err">
            <Glyph icon={AlertCircleIcon} size={16} />
            <span>{loadError}</span>
            <div className="kbs-preview__state-acts">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setPreview(null)
                  setReloadSeq((n) => n + 1)
                }}
              >
                <Glyph icon={RefreshIcon} size={14} data-icon="inline-start" />
                <span>{t('space.folderRetry')}</span>
              </Button>
              {canReveal && (
                <Button type="button" variant="ghost" size="sm" onClick={() => reveal(entry.path)}>
                  {isMac ? t('space.openFinder') : t('space.openFolder')}
                </Button>
              )}
            </div>
          </div>
        )}

        {!loading && !loadError && data && (
          <>
            {data.truncated && (
              <div className="kbs-preview__notice">{t('space.previewTruncated')}</div>
            )}
            {media ? (
              mediaTooLarge || activeMediaState.failure ? (
                <div className="kbs-preview__state">
                  <Glyph icon={previewHeaderIcon(entry.name, media)} size={20} />
                  <span>
                    {mediaTooLarge
                      ? t('space.previewMediaTooLarge', { size: bytes(media.size) })
                      : activeMediaState.failure?.encrypted
                        ? t('space.previewDocEncrypted')
                        : (activeMediaState.failure?.message ??
                          t('space.previewMediaFailed', { size: bytes(media.size) }))}
                  </span>
                  {renderFallbackActions()}
                </div>
              ) : media.kind === 'image' ? (
                <div className="kbs-preview__media">
                  <button
                    ref={mediaBoxRef}
                    type="button"
                    data-viewer-key={`bot-space:${bot.id}:${previewKey}`}
                    className={cn(
                      'kbs-preview__image-btn',
                      imageSurface({ path: entry.path, mimeType: media.mimeType }) === 'canvas'
                        ? 'kbs-preview__image-btn--canvas'
                        : 'checkerboard',
                    )}
                    aria-label={t('space.previewZoom')}
                    onClick={openMediaLightbox}
                  >
                    <img
                      key={mediaKey}
                      src={media.url}
                      alt={entry.name}
                      decoding="async"
                      className="kbs-preview__image"
                      onLoad={(event) => {
                        const { naturalWidth, naturalHeight } = event.currentTarget
                        if (naturalWidth > 0 && naturalHeight > 0) {
                          setMediaState((prev) => ({
                            key: mediaKey,
                            renewed: prev.key === mediaKey ? prev.renewed : false,
                            failure: null,
                            pixels: { width: naturalWidth, height: naturalHeight },
                          }))
                        }
                      }}
                      onError={() => handleMediaFailed(null)}
                    />
                    <span className="kbs-preview__image-zoom" aria-hidden>
                      <Glyph icon={ArrowExpand01Icon} size={13} />
                    </span>
                  </button>
                </div>
              ) : media.kind === 'video' ? (
                <div className="kbs-preview__media">
                  <video
                    key={mediaKey}
                    src={media.url}
                    controls
                    playsInline
                    preload="metadata"
                    aria-label={entry.name}
                    className="kbs-preview__video"
                    onLoadedMetadata={(event) => {
                      const { videoWidth, videoHeight } = event.currentTarget
                      if (videoWidth === 0 || videoHeight === 0) {
                        handleMediaFailed(null)
                        return
                      }
                      setMediaState((prev) => ({
                        key: mediaKey,
                        renewed: prev.key === mediaKey ? prev.renewed : false,
                        failure: null,
                        pixels: { width: videoWidth, height: videoHeight },
                      }))
                    }}
                    onError={(event) => handleMediaFailed(playerFailure(event.currentTarget))}
                  />
                </div>
              ) : media.kind === 'audio' ? (
                <div className="kbs-preview__media kbs-preview__media--audio">
                  <audio
                    key={mediaKey}
                    src={media.url}
                    controls
                    preload="metadata"
                    aria-label={entry.name}
                    className="kbs-preview__audio"
                    onError={(event) => handleMediaFailed(playerFailure(event.currentTarget))}
                  />
                </div>
              ) : docKind ? (
                <SpaceDocumentPreview
                  key={mediaKey}
                  bot={bot}
                  path={previewKey}
                  quotePath={quotePath}
                  name={entry.name}
                  grant={media}
                  onPages={setDocPages}
                  onFailed={handleDocumentFailed}
                />
              ) : (
                <div className="kbs-preview__state">
                  <Glyph icon={previewHeaderIcon(entry.name, media)} size={20} />
                  <span>{t('space.previewBinary', { size: bytes(data.size) })}</span>
                  {renderFallbackActions()}
                </div>
              )
            ) : data.binary ? (
              <div className="kbs-preview__state">
                <Glyph icon={previewHeaderIcon(entry.name, null)} size={20} />
                <span>{t('space.previewBinary', { size: bytes(data.size) })}</span>
                {renderFallbackActions()}
              </div>
            ) : data.content.trim().length === 0 ? (
              <div className="kbs-preview__state">
                <span>{t('space.previewEmpty')}</span>
              </div>
            ) : isMarkdown ? (
              <BotSpaceAsks bot={bot} path={quotePath} flow>
                <div className="kbs-preview__md" data-selectable="">
                  <Markdown
                    markdown={data.content}
                    className="[&>:first-child]:mt-0 [&>:last-child]:mb-0"
                  />
                </div>
              </BotSpaceAsks>
            ) : (
              <BotSpaceAsks bot={bot} path={quotePath} code={data.content} flow>
                <pre className="kbs-preview__code" data-selectable="">
                  <code>{data.content}</code>
                </pre>
              </BotSpaceAsks>
            )}
          </>
        )}
      </div>
    </>
  )
}

/** Files footer: file count + total size and local-only Open in Finder (hidden on remote/web). */
export function BotSpaceFooter({
  botId,
  currentFolder,
}: {
  botId: string
  currentFolder?: string | null
}) {
  const { t } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes?.[botId] ?? null)
  const list = useSpaceStore((s) => s.lists[botId])
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const listSpace = useBotsStore((s) => s.listSpace)
  const wslDistro = useLocalWslDistroForHost(home)
  const canReveal = !isWeb && (home === null || wslDistro !== null)
  const totalCount =
    (list?.notes.length ?? 0) + (list?.inbox.length ?? 0) + (list?.temp.length ?? 0)

  const reveal = () => {
    if (!canReveal) return
    if (home !== null && wslDistro) {
      void (async () => {
        const displayPath = list?.displayPath ?? (await listSpace(botId)).displayPath
        if (!displayPath) {
          toast(t('space.revealFailed'), undefined, { tone: 'warning' })
          return
        }
        const rawTarget = currentFolder ? hostFilePath(displayPath, currentFolder) : displayPath
        const mappedTarget = mapWslPathToWindows(rawTarget, wslDistro)
        const mappedRoot = mapWslPathToWindows(displayPath, wslDistro)
        if (!mappedTarget || !mappedRoot) {
          toast(t('space.revealFailed'), undefined, { tone: 'warning' })
          return
        }
        await window.kettu.shell.showItem(mappedTarget, mappedRoot)
      })().catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      return
    }
    revealWorkspace(botId, currentFolder ?? undefined)
      .then((res) => {
        if (!res.ok) toast(t('space.revealFailed'), undefined, { tone: 'warning' })
      })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  return (
    <div className="kbp-foot-v">
      <span className="truncate">
        {list ? t('space.footSummary', { count: totalCount, size: bytes(list.totalBytes) }) : ''}
      </span>
      {canReveal && (
        <button type="button" className="kbp-foot-v__link" onClick={reveal}>
          <Glyph icon={FolderOpenIcon} size={13} />
          <span>{isMac ? t('space.openFinder') : t('space.openFolder')}</span>
        </button>
      )}
    </div>
  )
}
