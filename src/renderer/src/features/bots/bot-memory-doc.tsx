// Wide 720px document reader & editor for Bot memory entries.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Alert02Icon,
  AlertCircleIcon,
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  BubbleChatIcon,
  Clock01Icon,
  Copy01Icon,
  Delete02Icon,
  PlugSocketIcon,
  RoboticIcon,
  Tick02Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  canSubmitBotMemory,
  isBotMemoryDraftDirty,
  isBotMemoryDraftEqual,
  isBotMemoryLoading,
  shouldHydrateBotMemory,
  validateBotMemoryDraft,
} from '@shared/bot-memory-draft'
import { guardBotMemoryMutation, switchBotLayerToBuiltinOnHost } from '@shared/bot-memory-access'
import { defaultBotMemoryDocMode, type BotMemoryDocViewMode } from '@shared/bot-open-targets'
import { botRequestSourceChat, type BotView } from '@shared/bots'
import {
  MEMORY_BODY_CHARS,
  MEMORY_DESCRIPTION_CHARS,
  MEMORY_TITLE_CHARS,
  type MemoryEntry,
  type MemoryScope,
} from '@shared/memory'
import {
  BUILTIN_MEMORY_BACKEND_ID,
  BUILTIN_MEMORY_CAPABILITIES,
  isValidExternalMemoryUrl,
} from '@shared/plugin-memory'
import { copyText } from '@renderer/lib/copy-text'
import { layerOpen } from '@renderer/lib/overlay-layers'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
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
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import { Kbd } from '@renderer/components/ui/kbd'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { UnsavedDot } from '@renderer/components/unsaved-prompt'
import { Markdown } from '@renderer/features/session/markdown'
import { openHostSettingsRow } from '@renderer/features/settings/host-sections'
import {
  backendDisplayName,
  backendDotTone,
  openExternalMemoryUrl,
  openMemoryBackendPlugin,
  openMemoryPluginsInMarketplace,
  resolveLayerStatus,
} from '@renderer/features/settings/memory-providers'
import { Glyph } from '@renderer/features/shell/glyph'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { hostAt, rawSessionId, sessionKeyForHost } from '@renderer/lib/host'
import { memoryErrorText } from '@renderer/lib/memory-errors'
import { isMod, modLabel } from '@renderer/lib/platform'
import { isShortcutRecordingActive } from '@renderer/lib/shortcuts'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { hydrateSessionSummary } from '@renderer/stores/archived-sessions'
import { useBackLayer } from '@renderer/stores/back-layers'
import { closeBotMemoryDoc, type BotMemoryDocTarget } from '@renderer/stores/bot-panel'
import { useBotChatOfSession } from '@renderer/stores/bot-pages'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { enqueueMemoryProvidersChange, useMemoryChanges } from '@renderer/stores/memory'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  guardMainNavigation,
  runWithoutUnsavedGuard,
  useUnsavedGuard,
} from '@renderer/stores/unsaved-guard'
import { openBotManage, openSession } from '@renderer/stores/view'
import { refreshBotMemoryOverview, useBotMemoryStore } from './bot-memory-store'
import { openBotChat } from './open-bot-chat'
import { readBotMemoryAccess, useBotMemoryAccess } from './use-bot-memory-access'

function formatMemoryMarkdown(entry: { title: string; description: string; body: string }): string {
  return [`# ${entry.title}`, entry.description, entry.body].filter(Boolean).join('\n\n')
}

/**
 * Centered 720px document memory reader/editor for creating, viewing, editing, copying, and
 * deleting Bot memory entries across built-in and pluggable external backends.
 */
export function BotMemoryDocPage({
  bot,
  target,
  offlineHost = null,
}: {
  bot: BotView
  target: BotMemoryDocTarget
  offlineHost?: string | null
}) {
  const { t } = useTranslation(['bots', 'settings', 'common'])
  const memoryAccess = useBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
  const home = memoryAccess.homeHostId
  const { canAccessHost, canMutateHost } = memoryAccess
  const memoryChanges = useMemoryChanges(home)
  const botRequests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  const hostOverview = useBotMemoryStore((s) => s.overviewByHost[home ?? ''])
  const now = useNow()

  const botStatus = hostOverview?.botLayer ?? resolveLayerStatus(null, 'bot')
  const backends = hostOverview?.backends ?? []
  const providers = hostOverview?.providers ?? { defaultBackend: BUILTIN_MEMORY_BACKEND_ID }
  const isExternal = botStatus.backendId !== BUILTIN_MEMORY_BACKEND_ID
  const isReady = botStatus.state === 'ready'
  const caps = botStatus.capabilities ?? BUILTIN_MEMORY_CAPABILITIES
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

  const scope = useMemo<MemoryScope>(() => ({ layer: 'bot', botId: bot.id }), [bot.id])
  const targetEntryId = target.mode === 'edit' ? target.entryId : null
  const cachedEntry = useBotMemoryStore((s) =>
    targetEntryId ? (s.entries[bot.id]?.find((item) => item.id === targetEntryId) ?? null) : null,
  )
  const [entryState, setEntryState] = useState<{
    key: string
    entry: MemoryEntry | null
  } | null>(null)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [body, setBody] = useState('')
  const titleInputRef = useRef<HTMLInputElement>(null)
  const hydratedRef = useRef<string | null>(target.mode === 'create' ? '__create__' : null)
  const userEditedRef = useRef(false)
  const draftRef = useRef({ title: '', description: '', body: '' })
  const defaultMode = defaultBotMemoryDocMode(target.mode)
  const [createdEntry, setCreatedEntry] = useState<MemoryEntry | null>(null)
  const targetKey = `${bot.id}:${target.mode === 'edit' ? `edit:${target.entryId}` : 'create'}`
  const prevTargetKeyRef = useRef(targetKey)
  const [modeTargetKey, setModeTargetKey] = useState(targetKey)
  const [mode, setMode] = useState<BotMemoryDocViewMode>(() => defaultMode)
  if (modeTargetKey !== targetKey) {
    setModeTargetKey(targetKey)
    setMode(defaultMode)
    setCreatedEntry(null)
  }
  useEffect(() => {
    if (prevTargetKeyRef.current === targetKey) return
    prevTargetKeyRef.current = targetKey
    hydratedRef.current = target.mode === 'create' ? '__create__' : null
    userEditedRef.current = false
  }, [target.mode, targetKey])
  const [busy, setBusy] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [removing, setRemoving] = useState(false)
  const copyTimer = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    }
  }, [])

  useEffect(() => {
    if (!canAccessHost) return
    void refreshBotMemoryOverview(home).catch(() => {})
  }, [canAccessHost, home, memoryChanges])

  const entryKey = targetEntryId ? `${bot.id}:${targetEntryId}` : null
  const fetchedEntry = entryKey !== null && entryState?.key === entryKey
  const loadedEntry = fetchedEntry || (!canAccessHost && cachedEntry !== null)
  const entry = fetchedEntry ? entryState.entry : !canAccessHost ? cachedEntry : null

  const canWrite = canMutateHost && isReady && caps.write
  const canUpdate = canMutateHost && isReady && caps.update
  const canDelete = Boolean(entry && canMutateHost && isReady && caps.delete && !entry.readOnly)
  const isReadOnly = target.mode === 'edit' ? Boolean(entry?.readOnly) || !canUpdate : !canWrite
  const hasExternalUrl = isValidExternalMemoryUrl(entry?.externalUrl)
  const degraded = isExternal && !isReady
  const offlineUnavailable =
    !canAccessHost && !degraded && ((target.mode === 'edit' && !entry) || target.mode === 'create')
  const loadingEntry =
    !offlineUnavailable && isBotMemoryLoading({ mode: target.mode, loadedEntry, degraded })

  const activeEntryId = targetEntryId ?? createdEntry?.id ?? null
  const baselineEntry = target.mode === 'edit' ? entry : createdEntry
  const effectiveLoadedEntry = target.mode === 'edit' ? loadedEntry : createdEntry !== null
  const effectiveMode: 'create' | 'edit' = activeEntryId !== null ? 'edit' : 'create'

  const draft = useMemo(() => ({ title, description, body }), [title, description, body])
  const baselineRef = useRef({
    mode: effectiveMode,
    loadedEntry: effectiveLoadedEntry,
    entry: baselineEntry,
    isReadOnly,
    degraded,
  })
  const mountedRef = useRef(true)
  const submittingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    draftRef.current = draft
  }, [draft])

  useLayoutEffect(() => {
    baselineRef.current = {
      mode: effectiveMode,
      loadedEntry: effectiveLoadedEntry,
      entry: baselineEntry,
      isReadOnly,
      degraded,
    }
  }, [effectiveMode, effectiveLoadedEntry, baselineEntry, isReadOnly, degraded])

  useEffect(() => {
    if (!targetEntryId || !entryKey || (isExternal && !isReady)) return
    if (!canAccessHost) return
    const liveAccess = readBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
    if (!liveAccess.canAccessHost) return
    let stale = false
    hostAt(liveAccess.homeHostId, 'memory.get', { scope, id: targetEntryId })
      .then((found) => {
        if (stale || submittingRef.current) return
        const prevEntry = baselineRef.current.entry
        setEntryState({ key: entryKey, entry: found })
        // Hydrate on initial load, and sync background updates whenever the draft is still clean
        // against the previous baseline so preview never appears dirty or writes back stale text.
        if (
          found &&
          shouldHydrateBotMemory({
            entryKey,
            hydratedKey: hydratedRef.current,
            userEdited: userEditedRef.current,
            found: true,
            previousBaseline: prevEntry,
            draft: draftRef.current,
            submitting: submittingRef.current,
          })
        ) {
          hydratedRef.current = entryKey
          userEditedRef.current = false
          draftRef.current = {
            title: found.title,
            description: found.description,
            body: found.body,
          }
          baselineRef.current = {
            ...baselineRef.current,
            loadedEntry: true,
            entry: found,
          }
          setTitle(found.title)
          setDescription(found.description)
          setBody(found.body)
        } else {
          baselineRef.current = {
            ...baselineRef.current,
            loadedEntry: true,
            entry: found,
          }
        }
      })
      .catch(() => {
        if (!stale && !submittingRef.current) setEntryState({ key: entryKey, entry: null })
      })
    return () => {
      stale = true
    }
  }, [
    bot.id,
    canAccessHost,
    scope,
    home,
    memoryChanges,
    offlineHost,
    targetEntryId,
    entryKey,
    isExternal,
    isReady,
  ])

  const goBack = useCallback(
    (force = false) => {
      const leave = () => {
        closeBotMemoryDoc()
        if (target.from === 'settings') {
          openBotManage(bot.id, 'brain')
        }
      }
      if (force) runWithoutUnsavedGuard(leave)
      else guardMainNavigation(leave)
    },
    [bot.id, target.from],
  )

  const isLiveDirty = useCallback(
    () => isBotMemoryDraftDirty({ ...baselineRef.current, draft: draftRef.current }),
    [],
  )

  const dirty = useMemo(
    () =>
      isBotMemoryDraftDirty({
        mode: effectiveMode,
        loadedEntry: effectiveLoadedEntry,
        entry: baselineEntry,
        draft,
        isReadOnly,
        degraded,
      }),
    [effectiveMode, effectiveLoadedEntry, baselineEntry, draft, isReadOnly, degraded],
  )
  const validationErrorCode = validateBotMemoryDraft(draft)
  const validationError = validationErrorCode ? t(`memory.${validationErrorCode}`) : null
  const ready = canSubmitBotMemory({
    mode: effectiveMode,
    loadedEntry: effectiveLoadedEntry,
    entry: baselineEntry,
    draft,
    isReadOnly,
    degraded,
    busy,
  })
  const bodyCount = Array.from(body).length
  const bodyNearLimit = bodyCount >= Math.floor(MEMORY_BODY_CHARS * 0.9)

  const submit = useCallback(
    async ({ exitOnSuccess = true }: { exitOnSuccess?: boolean } = {}): Promise<boolean> => {
      // Never submit an edit before the existing memory entry has finished loading.
      if (target.mode === 'edit' && (!loadedEntry || !entry)) return false
      if (submittingRef.current || !ready || busy) return false
      const liveAccess = readBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
      if (!liveAccess.canMutateHost) return false
      submittingRef.current = true
      setBusy(true)
      setError(null)
      const trimmedTitle = title.trim()
      const trimmedDescription = description.trim()
      const trimmedBody = body.trim()
      const savedSnapshot = {
        title: trimmedTitle,
        description: trimmedDescription,
        body: trimmedBody,
      }
      const wasExisting = activeEntryId !== null
      try {
        const result = await guardBotMemoryMutation(liveAccess, (hostId) =>
          hostAt(hostId, 'memory.save', {
            scope,
            id: activeEntryId,
            draft: savedSnapshot,
          }),
        )
        if (!result.executed) {
          if (mountedRef.current) setBusy(false)
          return false
        }
        const saved = result.value
        const savedBaseline: MemoryEntry = {
          ...saved,
          title: trimmedTitle,
          description: trimmedDescription,
          body: trimmedBody,
        }
        if (mountedRef.current) {
          if (target.mode === 'edit' && entryKey) {
            setEntryState({ key: entryKey, entry: savedBaseline })
          } else {
            setCreatedEntry(savedBaseline)
          }
          baselineRef.current = {
            mode: 'edit',
            loadedEntry: true,
            entry: savedBaseline,
            isReadOnly,
            degraded,
          }
        }
        await useBotsStore
          .getState()
          .load(liveAccess.homeHostId)
          .catch(() => {})
        if (!mountedRef.current) return false
        // Compare the live draft to the saved snapshot so edits typed during save are never lost.
        const stillDirty = !isBotMemoryDraftEqual(draftRef.current, savedSnapshot)
        if (!stillDirty) {
          userEditedRef.current = false
          baselineRef.current = {
            mode: 'edit',
            loadedEntry: true,
            entry: savedBaseline,
            isReadOnly,
            degraded,
          }
        }
        toast(wasExisting ? t('memory.savedToast') : t('memory.createdToast'))
        if (exitOnSuccess && !stillDirty) {
          goBack(true)
        } else {
          setBusy(false)
        }
        return !stillDirty
      } catch (caught) {
        if (mountedRef.current) {
          setError(memoryErrorText(caught))
          setBusy(false)
        }
        return false
      } finally {
        submittingRef.current = false
      }
    },
    [
      activeEntryId,
      body,
      bot.id,
      busy,
      degraded,
      description,
      entry,
      entryKey,
      goBack,
      isReadOnly,
      loadedEntry,
      offlineHost,
      ready,
      scope,
      t,
      target.mode,
      title,
    ],
  )

  const copyDoc = async () => {
    const copied = await copyText(
      formatMemoryMarkdown({
        title: (isReadOnly ? (entry?.title ?? title) : title).trim() || entry?.title || '',
        description: (isReadOnly ? (entry?.description ?? description) : description).trim(),
        body: (isReadOnly ? (entry?.body ?? body) : body).trim(),
      }),
    )
    if (!copied) {
      toast(t('memory.copyFailed'), undefined, { tone: 'warning' })
      return
    }
    setCopied(true)
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopied(false), 1600)
    toast(t('memory.copied'))
  }

  const confirmDelete = async () => {
    if (!entry || !canDelete || busy) return
    const liveAccess = readBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
    if (!liveAccess.canMutateHost) return
    setBusy(true)
    try {
      const result = await guardBotMemoryMutation(liveAccess, (hostId) =>
        hostAt(hostId, 'memory.remove', { scope, id: entry.id }),
      )
      if (!result.executed) {
        setBusy(false)
        return
      }
      await useBotsStore
        .getState()
        .load(liveAccess.homeHostId)
        .catch(() => {})
      toast(t('memory.removed'))
      setRemoving(false)
      goBack(true)
    } catch (caught) {
      toast(memoryErrorText(caught), undefined, { tone: 'warning' })
      setBusy(false)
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

  const rawSourceSessionId = entry?.source.sessionId ?? null
  const matchedSourceRequest = rawSourceSessionId
    ? botRequests.find(
        (item) =>
          item.sessionId !== null &&
          (item.sessionId === rawSourceSessionId ||
            rawSessionId(item.sessionId) === rawSessionId(rawSourceSessionId)),
      )
    : undefined
  const sourceSessionId =
    matchedSourceRequest?.sessionId ?? sessionKeyForHost(rawSourceSessionId, home)
  const sourceHost = matchedSourceRequest ? matchedSourceRequest.targetHostId : home
  const sourceSummary = useSessionsStore((s) =>
    sourceSessionId ? s.byId[sourceSessionId] : undefined,
  )
  useEffect(() => {
    if (!canAccessHost || !sourceSessionId || sourceSummary) return
    void hydrateSessionSummary(sourceSessionId, sourceHost)
  }, [canAccessHost, sourceSessionId, sourceSummary, sourceHost])
  const sourceChat = useBotChatOfSession(bot, sourceSessionId)
  const sourceLabel = useMemo(() => {
    if (!sourceSessionId) return null
    if (sourceChat) {
      return (
        sourceChat.title || (sourceChat.kind === 'main' ? t('chats.main') : t('chats.untitled'))
      )
    }
    if (matchedSourceRequest) {
      if (
        matchedSourceRequest.source.kind === 'channel' &&
        matchedSourceRequest.source.channelTitle
      ) {
        return matchedSourceRequest.source.channelTitle
      }
      const owner = botRequestSourceChat(bot, matchedSourceRequest)
      if (owner)
        return owner.title || (owner.kind === 'main' ? t('chats.main') : t('chats.untitled'))
    }
    return sourceSummary?.title ?? null
  }, [bot, matchedSourceRequest, sourceChat, sourceSessionId, sourceSummary, t])

  const openSource = () => {
    if (!sourceSessionId) return
    if (sourceChat && !sourceChat.archived) {
      guardMainNavigation(() => {
        closeBotMemoryDoc()
        openBotChat(bot.id, sourceChat.sessionId)
      })
      return
    }
    if (sourceSummary) {
      guardMainNavigation(() => {
        closeBotMemoryDoc()
        openSession(sourceSummary.id, sourceSummary.projectPath)
      })
    }
  }

  const openProviderSource = () => {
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

  const missing =
    !degraded && !offlineUnavailable && target.mode === 'edit' && loadedEntry && !entry
  const byUser = !entry || (entry.source.agentId === null && entry.source.sessionId === null)
  const writer =
    entry && entry.source.agentId !== null
      ? agentName(entry.source.agentId, home)
      : t('memory.byYou')

  const promptName =
    title.trim() ||
    entry?.title.trim() ||
    (target.mode === 'edit' ? t('memory.editingTitle') : t('memory.newTitle'))

  useUnsavedGuard({
    scope: 'main',
    dirty,
    isDirty: isLiveDirty,
    name: promptName,
    validationError,
    onSave: () => submit({ exitOnSuccess: false }),
  })

  useBackLayer(true, () => goBack(false))

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (isShortcutRecordingActive() || layerOpen()) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        goBack(false)
        return
      }
      if (!isMod(event) || event.altKey || event.shiftKey) return
      const key = event.key.toLowerCase()
      if (key === 's') {
        event.preventDefault()
        if (isReadOnly || degraded || loadingEntry || missing) return
        void submit({ exitOnSuccess: true })
        return
      }
      if (event.key === 'Enter') {
        if (isReadOnly || degraded || loadingEntry || missing) return
        event.preventDefault()
        void submit({ exitOnSuccess: true })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [degraded, goBack, isReadOnly, loadingEntry, missing, submit])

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
    <div className="kbmd-scroll">
      <div className="kbmd-page">
        <div className="kbmd-topbar">
          <button type="button" className="kbmd-back" onClick={() => goBack(false)}>
            <Glyph icon={ArrowLeft01Icon} size={14} />
            <span>
              {target.from === 'settings' ? t('memory.backToBrain') : t('manage.backToChat')}
            </span>
          </button>
          <div className="kbmd-topbar__acts">
            {hasExternalUrl && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => openExternalMemoryUrl(entry?.externalUrl)}
              >
                <span>{t('settings:memory.entry.openExternally')}</span>
                <Glyph icon={ArrowUpRight01Icon} size={13} data-icon="inline-end" />
              </Button>
            )}
            {entry && (
              <>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className={copied ? 'text-success' : undefined}
                        aria-label={t('memory.copy')}
                        onClick={() => void copyDoc()}
                      />
                    }
                  >
                    <Glyph icon={copied ? Tick02Icon : Copy01Icon} size={15} />
                  </TooltipTrigger>
                  <TooltipContent>{copied ? t('memory.copied') : t('memory.copy')}</TooltipContent>
                </Tooltip>
                {canDelete && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="hover:bg-danger-tint hover:text-danger"
                          aria-label={t('memory.delete')}
                          onClick={() => setRemoving(true)}
                        />
                      }
                    >
                      <Glyph icon={Delete02Icon} size={15} />
                    </TooltipTrigger>
                    <TooltipContent>{t('memory.delete')}</TooltipContent>
                  </Tooltip>
                )}
                {!isReadOnly && <span aria-hidden className="kbmd-topbar__sep" />}
              </>
            )}
            {!isReadOnly && !degraded && (
              <>
                <Button type="button" variant="ghost" size="sm" onClick={() => goBack(true)}>
                  {t('work.cancel')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={!ready || busy || missing || loadingEntry}
                  onClick={() => void submit({ exitOnSuccess: true })}
                >
                  <span>{target.mode === 'edit' ? t('memory.save') : t('memory.remember')}</span>
                  <Kbd className="h-4.5 min-w-4.5 rounded-sm bg-[color-mix(in_srgb,currentcolor_14%,transparent)] px-1 text-key text-[color-mix(in_srgb,currentcolor_70%,transparent)] shadow-none">
                    {modLabel}↵
                  </Kbd>
                </Button>
              </>
            )}
          </div>
        </div>

        {degraded ? (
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
        ) : offlineUnavailable ? (
          <div className="kbp-empty-card" role="status">
            <Glyph icon={Alert02Icon} size={18} className="kbp-empty-card__muted" />
            <b>{offlineTitle}</b>
            <span>{offlineBody}</span>
          </div>
        ) : missing ? (
          <div className="kbp-none">{t('memory.gone')}</div>
        ) : target.mode === 'create' && !canWrite ? (
          <div className="kbp-none">{t('settings:memory.errors.readOnly')}</div>
        ) : loadingEntry ? (
          <article
            className="kbmd-sheet"
            role="status"
            aria-busy="true"
            aria-label={t('common:loading')}
          >
            <div className="kbmd-layer-row">
              <Badge variant="neutral" className="gap-1.25 font-medium">
                <Glyph icon={RoboticIcon} size={12} />
                <span>{t('memory.docLayerBadge', { name: bot.name })}</span>
              </Badge>
              {isExternal && (
                <Badge
                  variant="outline"
                  className={cn(
                    'max-w-55 gap-1.25 font-medium text-secondary',
                    canAccessHost
                      ? 'cursor-pointer hover:border-strong hover:bg-hover hover:text-primary'
                      : 'cursor-not-allowed opacity-60',
                  )}
                  render={
                    <button type="button" disabled={!canAccessHost} onClick={openProviderSource} />
                  }
                >
                  <span
                    className="ks-dot"
                    data-tone={backendDotTone(botStatus.state)}
                    aria-hidden
                  />
                  <span className="truncate">{providerName}</span>
                  <Glyph icon={ArrowUpRight01Icon} size={11} />
                </Badge>
              )}
              <span className="kbmd-layer-hint">
                {t('memory.docLayerHint', { name: bot.name })}
              </span>
            </div>
            <Skeleton
              className="my-1 h-[calc(32px*var(--ui-scale))] w-3/5 max-w-full rounded-md"
              data-memory-skeleton="title"
            />
            <Skeleton
              className="mt-1.5 h-[calc(22px*var(--ui-scale))] w-4/5 max-w-full rounded-md"
              data-memory-skeleton="summary"
            />
            <div className="kbmd-meta" aria-hidden>
              <Skeleton className="h-3.5 w-24 rounded-sm" />
              <Skeleton className="h-3.5 w-16 rounded-sm" />
            </div>
            <div className="kbmd-body-box kbmd-skeleton-body mt-4" data-memory-skeleton="body">
              <Skeleton className="h-4 w-full rounded-sm" />
              <Skeleton className="h-4 w-11/12 rounded-sm" />
              <Skeleton className="h-4 w-4/5 rounded-sm" />
              <Skeleton className="h-4 w-3/5 rounded-sm" />
            </div>
          </article>
        ) : (
          <article className="kbmd-sheet">
            <div className="kbmd-layer-row">
              <Badge variant="neutral" className="gap-1.25 font-medium">
                <Glyph icon={RoboticIcon} size={12} />
                <span>{t('memory.docLayerBadge', { name: bot.name })}</span>
              </Badge>
              {isExternal && (
                <Badge
                  variant="outline"
                  className={cn(
                    'max-w-55 gap-1.25 font-medium text-secondary',
                    canAccessHost
                      ? 'cursor-pointer hover:border-strong hover:bg-hover hover:text-primary'
                      : 'cursor-not-allowed opacity-60',
                  )}
                  render={
                    <button type="button" disabled={!canAccessHost} onClick={openProviderSource} />
                  }
                >
                  <span
                    className="ks-dot"
                    data-tone={backendDotTone(botStatus.state)}
                    aria-hidden
                  />
                  <span className="truncate">{providerName}</span>
                  <Glyph icon={ArrowUpRight01Icon} size={11} />
                </Badge>
              )}
              {isReadOnly && <Badge variant="neutral">{t('settings:memory.entry.readOnly')}</Badge>}
              <span className="kbmd-layer-hint">
                {t('memory.docLayerHint', { name: bot.name })}
              </span>
            </div>

            {isReadOnly ? (
              <>
                <h1 className="kbmd-ro-title">{entry?.title ?? title}</h1>
                {(entry?.description ?? description) && (
                  <p className="kbmd-ro-summary">{entry?.description ?? description}</p>
                )}
              </>
            ) : (
              <>
                <div
                  className="kbmd-title-row"
                  onClick={(event) => {
                    if (event.target !== titleInputRef.current) {
                      titleInputRef.current?.focus()
                    }
                  }}
                >
                  <input
                    ref={titleInputRef}
                    autoFocus={target.mode === 'create'}
                    autoComplete="off"
                    maxLength={MEMORY_TITLE_CHARS}
                    aria-label={t('memory.fieldTitle')}
                    placeholder={t('memory.fieldTitlePlaceholder')}
                    className="kbmd-title"
                    value={title}
                    onChange={(event) => {
                      const next = event.target.value
                      userEditedRef.current = true
                      draftRef.current = { ...draftRef.current, title: next }
                      setTitle(next)
                      if (error) setError(null)
                    }}
                  />
                  {dirty && <UnsavedDot />}
                </div>

                <input
                  autoComplete="off"
                  maxLength={MEMORY_DESCRIPTION_CHARS}
                  aria-label={t('memory.fieldDescription')}
                  placeholder={t('memory.fieldDescriptionPlaceholder')}
                  className="kbmd-summary"
                  value={description}
                  onChange={(event) => {
                    const next = event.target.value.replace(/\s*\n\s*/g, ' ')
                    userEditedRef.current = true
                    draftRef.current = { ...draftRef.current, description: next }
                    setDescription(next)
                    if (error) setError(null)
                  }}
                />
              </>
            )}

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
              {!isReadOnly && (
                <span className="kbmd-meta__count" data-warn={bodyNearLimit ? '' : undefined}>
                  {bodyCount.toLocaleString()} / {MEMORY_BODY_CHARS.toLocaleString()}
                </span>
              )}
            </div>

            {!isReadOnly && (
              <div className="kbmd-editor-head">
                <span>{t('memory.bodyLabel')}</span>
                <SegmentedControl<BotMemoryDocViewMode>
                  variant="tray"
                  size="sm"
                  kind="tabs"
                  aria-label={t('memory.bodyLabel')}
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: 'edit', label: t('memory.docModeEdit') },
                    { value: 'preview', label: t('memory.docModePreview') },
                  ]}
                />
              </div>
            )}

            {!isReadOnly && mode === 'edit' ? (
              <div className="kbmd-body-box" data-error={error ? '' : undefined}>
                <textarea
                  maxLength={MEMORY_BODY_CHARS}
                  aria-label={t('memory.fieldBody')}
                  placeholder={t('memory.fieldBodyPlaceholder')}
                  className="kbmd-textarea"
                  value={body}
                  onChange={(event) => {
                    const next = event.target.value
                    userEditedRef.current = true
                    draftRef.current = { ...draftRef.current, body: next }
                    setBody(next)
                    if (error) setError(null)
                  }}
                />
              </div>
            ) : (
              <div className="kbmd-preview" data-selectable="">
                {(isReadOnly ? (entry?.body ?? body) : body).trim() ? (
                  <Markdown
                    markdown={isReadOnly ? (entry?.body ?? body) : body}
                    className="[&>:first-child]:mt-0 [&>:last-child]:mb-0"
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

      {canDelete && (
        <AlertDialog protected surface="confirm" open={removing} onOpenChange={setRemoving}>
          <AlertDialogContent>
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
      )}
    </div>
  )
}
