import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  Delete02Icon,
  Edit02Icon,
  Folder01Icon,
  Globe02Icon,
  MoreHorizontalIcon,
  RefreshIcon,
  RoboticIcon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  canSubmitBotMemory,
  isBotMemoryDraftDirty,
  isBotMemoryDraftEqual,
  validateBotMemoryDraft,
} from '@shared/bot-memory-draft'
import {
  MEMORY_BODY_CHARS,
  MEMORY_DESCRIPTION_CHARS,
  MEMORY_TITLE_CHARS,
  type MemoryEntry,
  type MemoryLayerBackendStatus,
  type MemoryScope,
  type PluginMemoryBackendInfo,
} from '@shared/memory'
import {
  BUILTIN_MEMORY_BACKEND_ID,
  BUILTIN_MEMORY_CAPABILITIES,
  isValidExternalMemoryUrl,
} from '@shared/plugin-memory'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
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
import { Markdown } from '@renderer/features/session/markdown'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { memoryErrorText } from '@renderer/lib/memory-errors'
import { modLabel } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { botKey } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  ALL_MEMORY_PROJECTS,
  chooseMemoryProject,
  getMemoryProject,
  useMemoryProvidersQueueState,
} from '@renderer/stores/memory'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import {
  guardSettingsNavigation,
  runWithoutUnsavedGuard,
  useUnsavedGuard,
} from '@renderer/stores/unsaved-guard'
import { openSession, openSettingsItem } from '@renderer/stores/view'
import { CONFIRM, ControlError, Pill, SetButton, Skel } from './controls'
import { useMemoryEntry, useMemoryOverview, useProjectName, writerName } from './memory-data'
import { memoryItemKey, NEW_MEMORY, parseMemoryItem } from './memory-items'
import {
  openExternalMemoryUrl,
  resolveLayerStatus,
  resolveProvidersConfig,
} from './memory-providers'
import { DegradedLayerCard, LayerSourcePill } from './memory-rows'
import { Notice } from './rows'

const back = () => openSettingsItem('memory', null)

/**
 * A memory entry's page, read as a short document: its layer, provider badge, title, summary, who
 * wrote it and its text; or, for `NEW_MEMORY`, an empty one being written.
 */
export function MemoryEntryPage({ item }: { item: string }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const parsed = useMemo(() => parseMemoryItem(item), [item])
  const adding = parsed?.id === NEW_MEMORY
  const overview = useMemoryOverview(true)
  const read = useMemoryEntry(
    parsed && !adding ? parsed.scope : null,
    parsed && !adding ? parsed.id : null,
  )
  const project = parsed?.scope.layer === 'project' ? parsed.scope.project : null
  // Back on the list, keep the entry's project selected unless the user is in the all-projects view.
  useEffect(() => {
    if (
      project !== null &&
      project !== ALL_MEMORY_PROJECTS &&
      getMemoryProject(hostId) !== ALL_MEMORY_PROJECTS
    ) {
      chooseMemoryProject(hostId, project)
    }
  }, [hostId, project])

  const queueState = useMemoryProvidersQueueState(hostId)
  const layerStatus = parsed ? resolveLayerStatus(overview.value, parsed.scope.layer) : null
  const globalStatus = resolveLayerStatus(overview.value, 'global')
  const backends = overview.value?.availableBackends
  const providers = queueState.effective ?? resolveProvidersConfig(overview.value)
  const layerDegraded =
    layerStatus !== null &&
    layerStatus.backendId !== BUILTIN_MEMORY_BACKEND_ID &&
    layerStatus.state !== 'ready'

  if (parsed && adding) {
    if (layerDegraded && layerStatus) {
      return (
        <Page item={item} scope={parsed.scope} layerStatus={layerStatus} backends={backends}>
          <div className="ui-sg-card mt-4">
            <DegradedLayerCard
              layer={parsed.scope.layer}
              status={layerStatus}
              providers={providers}
              backends={backends}
            />
          </div>
        </Page>
      )
    }
    if (layerStatus && layerStatus.capabilities?.write === false) {
      return (
        <Page
          item={item}
          scope={parsed.scope}
          layerStatus={layerStatus}
          backends={backends}
          readOnly
        >
          <p className="ui-sg-hint">{t('memory.errors.readOnly')}</p>
        </Page>
      )
    }
    return (
      <Page item={item} scope={parsed.scope} layerStatus={layerStatus} backends={backends}>
        <Editor key={item} scope={parsed.scope} entry={null} onDone={back} />
      </Page>
    )
  }

  const entry = read.value?.entry ?? null
  if (parsed && entry) {
    return (
      <EntryPage
        item={item}
        scope={parsed.scope}
        entry={entry}
        layerStatus={layerStatus ?? resolveLayerStatus(null, parsed.scope.layer)}
        globalStatus={globalStatus}
        backends={backends}
      />
    )
  }
  if (parsed && layerDegraded && layerStatus) {
    return (
      <Page item={item} scope={parsed.scope} layerStatus={layerStatus} backends={backends}>
        <div className="ui-sg-card mt-4">
          <DegradedLayerCard
            layer={parsed.scope.layer}
            status={layerStatus}
            providers={providers}
            backends={backends}
          />
        </div>
      </Page>
    )
  }
  if (parsed && read.value === null && read.error === null) {
    return (
      <Page item={item} scope={parsed.scope} layerStatus={layerStatus} backends={backends}>
        <div className="k-mem__pending" aria-busy="true">
          <Skel width={320} className="h-5.5" />
          <Skel width="60%" />
          <div className="k-mem__body">
            <Skel width="90%" />
            <Skel width="75%" />
          </div>
        </div>
      </Page>
    )
  }
  return (
    <Page item={item} scope={parsed?.scope ?? null} layerStatus={layerStatus} backends={backends}>
      {parsed && read.value === null ? (
        <ReadFailed error={read.error ?? ''} onRetry={read.retry} />
      ) : (
        <p className="ui-sg-hint">{t('memory.entry.gone')}</p>
      )}
    </Page>
  )
}

/** In place of what could not be read: why, and Try again. */
export function ReadFailed({ error, onRetry }: { error: string; onRetry: () => void }) {
  const { t } = useTranslation('settings')
  return (
    <Notice
      variant="error"
      className="k-pending"
      title={t('memory.loadFailed', { error })}
      action={
        <SetButton icon={<Icon icon={RefreshIcon} size={14} />} onClick={onRetry}>
          {t('memory.retry')}
        </SetButton>
      }
    />
  )
}

/** The way back, then the page with its layer/provider tags and what sits at its top right. */
function Page({
  item,
  scope,
  layerStatus,
  backends,
  readOnly,
  actions,
  children,
}: {
  item: string
  scope: MemoryScope | null
  layerStatus?: MemoryLayerBackendStatus | null
  backends?: readonly PluginMemoryBackendInfo[]
  readOnly?: boolean
  actions?: ReactNode
  children: ReactNode
}) {
  const { t } = useTranslation('settings')
  return (
    <>
      <button type="button" onClick={back} className="k-back">
        <Icon icon={ArrowLeft01Icon} size={14} />
        {t('sections.memory')}
      </button>
      <article data-setting-row={item} className="k-mem">
        <div className="k-mem__bar">
          <span className="k-mem__tags">
            {scope && <LayerTag scope={scope} />}
            {layerStatus && <LayerSourcePill status={layerStatus} backends={backends} />}
            {readOnly && <Pill>{t('memory.entry.readOnly')}</Pill>}
          </span>
          {actions && <span className="k-mem__actions">{actions}</span>}
        </div>
        {children}
      </article>
    </>
  )
}

function LayerTag({ scope }: { scope: MemoryScope }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const projectName = useProjectName(hostId, scope.layer === 'project' ? scope.project : null)
  const botName = useBotsStore((s) =>
    scope.layer === 'bot' ? (s.byId[botKey(hostId, scope.botId)]?.name ?? null) : null,
  )
  const icon =
    scope.layer === 'global' ? UserIcon : scope.layer === 'bot' ? RoboticIcon : Folder01Icon
  const label =
    scope.layer === 'global'
      ? t('memory.entry.globalTag')
      : scope.layer === 'bot'
        ? (botName ?? t('memory.entry.botTag'))
        : projectName
  return (
    <span className="k-mem__layer">
      <Icon icon={icon} size={13} />
      {label}
    </span>
  )
}

function EntryPage({
  item,
  scope,
  entry,
  layerStatus,
  globalStatus,
  backends,
}: {
  item: string
  scope: MemoryScope
  entry: MemoryEntry
  layerStatus: MemoryLayerBackendStatus
  globalStatus: MemoryLayerBackendStatus
  backends?: readonly PluginMemoryBackendInfo[]
}) {
  const { t } = useTranslation('settings')
  const { hostId, request } = useHostScope()
  const now = useNow()
  const [editing, setEditing] = useState(false)
  const [removing, setRemoving] = useState(false)
  const who = writerName(entry, hostId) ?? t('memory.you')

  const caps = layerStatus.capabilities ?? BUILTIN_MEMORY_CAPABILITIES
  const layerReady = layerStatus.state === 'ready'
  const entryReadOnly = Boolean(entry.readOnly)
  const canEdit = layerReady && caps.update && !entryReadOnly
  const canDelete = layerReady && caps.delete && !entryReadOnly
  const canMoveToGlobal =
    scope.layer === 'project' &&
    canDelete &&
    globalStatus.state === 'ready' &&
    (globalStatus.capabilities?.write ?? true)
  const showReadOnlyPill = entryReadOnly || (!caps.update && !caps.delete)
  const hasExternalUrl = isValidExternalMemoryUrl(entry.externalUrl)

  const moveToGlobal = async (project: string): Promise<void> => {
    try {
      const moved = await request('memory.moveToGlobal', { project, id: entry.id })
      toast(t('memory.entry.move.done'), undefined, { tone: 'success' })
      openSettingsItem('memory', memoryItemKey({ layer: 'global' }, moved.id))
    } catch (failure) {
      toast(memoryErrorText(failure))
    }
  }
  const items: MenuItem[] = []
  // Moving is the user's own consent, which a global write needs.
  if (scope.layer === 'project' && canMoveToGlobal) {
    items.push({
      label: t('memory.entry.move.button'),
      icon: Globe02Icon,
      onSelect: () => void moveToGlobal(scope.project),
    })
  }
  if (canDelete) {
    items.push({
      label: t('memory.entry.remove.button'),
      icon: Delete02Icon,
      danger: true,
      divider: items.length > 0,
      onSelect: () => setRemoving(true),
    })
  }
  // An entry saved once has both times a moment apart; only a later change counts as one.
  const changed = entry.updatedAt - entry.createdAt > 60_000
  const hasActions = !editing && (hasExternalUrl || canEdit || items.length > 0)
  const actions = hasActions ? (
    <>
      {hasExternalUrl && (
        <SetButton
          variant="ghost"
          icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
          onClick={() => openExternalMemoryUrl(entry.externalUrl)}
        >
          {t('memory.entry.openExternally')}
        </SetButton>
      )}
      {canEdit && (
        <SetButton icon={<Icon icon={Edit02Icon} size={14} />} onClick={() => setEditing(true)}>
          {t('memory.entry.edit')}
        </SetButton>
      )}
      {items.length > 0 && (
        <Dropdown
          align="end"
          items={items}
          trigger={({ open, toggle }) => (
            <button
              type="button"
              className="ui-as-icon-btn"
              aria-label={t('memory.entry.more')}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggle}
            >
              <Icon icon={MoreHorizontalIcon} size={16} />
            </button>
          )}
        />
      )}
    </>
  ) : undefined
  return (
    <Page
      item={item}
      scope={scope}
      layerStatus={layerStatus}
      backends={backends}
      readOnly={showReadOnlyPill}
      actions={actions}
    >
      {editing && canEdit ? (
        <Editor key={entry.id} scope={scope} entry={entry} onDone={() => setEditing(false)} />
      ) : (
        <>
          <h1 className="k-mem__title">{entry.title}</h1>
          {entry.description && <p className="k-mem__summary">{entry.description}</p>}
          <p className="k-mem__meta">
            {entry.source.agentId !== null ? (
              <AgentMark agent={entry.source.agentId} size={14} hostId={hostId} />
            ) : (
              <Icon icon={UserIcon} size={14} />
            )}
            <span>{who}</span>
            <span className="k-mem__dot">·</span>
            <span title={fullTime(entry.updatedAt)}>
              {t(changed ? 'memory.entry.changed' : 'memory.entry.written', {
                when: mediumAgo(entry.updatedAt, now),
              })}
            </span>
            {entry.source.sessionId !== null && <SessionLink sessionId={entry.source.sessionId} />}
          </p>
          <div className="k-mem__body" data-selectable="">
            {entry.body ? (
              <Markdown markdown={entry.body} className="k-mem__prose" />
            ) : (
              <p className="k-mem__empty">{t('memory.entry.noBody')}</p>
            )}
          </div>
        </>
      )}
      {canDelete && (
        <RemoveDialog scope={scope} entry={entry} open={removing} onOpenChange={setRemoving} />
      )}
    </Page>
  )
}

/** The session that wrote the entry, as a link while the window still knows it. */
function SessionLink({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('settings')
  const summary = useSessionsStore((s) => s.byId[sessionId])
  if (!summary) return null
  const title = sessionTitle(summary)
  return (
    <>
      <span className="k-mem__dot">·</span>
      <button
        type="button"
        className="k-mem__session"
        aria-label={t('memory.entry.openSession', { title })}
        onClick={() => openSession(summary.id, summary.projectPath)}
      >
        <span>{title}</span>
        <Icon icon={ArrowUpRight01Icon} size={12} />
      </button>
    </>
  )
}

function RemoveDialog({
  scope,
  entry,
  open,
  onOpenChange,
}: {
  scope: MemoryScope
  entry: MemoryEntry
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { request } = useHostScope()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const remove = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await request('memory.remove', { scope, id: entry.id })
      onOpenChange(false)
      toast(t('memory.entry.remove.done'))
      back()
    } catch (failure) {
      setError(memoryErrorText(failure))
      setBusy(false)
    }
  }
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (next) setError(null)
        onOpenChange(next)
      }}
    >
      <AlertDialogContent className={CONFIRM}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('memory.entry.remove.title', { title: entry.title })}
          </AlertDialogTitle>
          <AlertDialogDescription>{t('memory.entry.remove.body')}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p className="text-xs text-danger">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void remove()}>
            {t('memory.entry.remove.confirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * An entry written where it is read: the title and summary as fields in place, the text as its
 * Markdown source. With no entry it adds one and shows its page.
 */
function Editor({
  scope,
  entry,
  onDone,
}: {
  scope: MemoryScope
  entry: MemoryEntry | null
  onDone: () => void
}) {
  const { t } = useTranslation(['settings', 'common', 'bots'])
  const { request } = useHostScope()
  const [savedEntry, setSavedEntry] = useState<MemoryEntry | null>(entry)
  const [title, setTitle] = useState(entry?.title ?? '')
  const [description, setDescription] = useState(entry?.description ?? '')
  const [body, setBody] = useState(entry?.body ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const activeEntry = savedEntry ?? entry
  const activeEntryId = activeEntry?.id ?? null
  const effectiveMode: 'create' | 'edit' = activeEntryId !== null ? 'edit' : 'create'

  const draft = useMemo(() => ({ title, description, body }), [title, description, body])
  const draftRef = useRef({
    title: entry?.title ?? '',
    description: entry?.description ?? '',
    body: entry?.body ?? '',
  })
  const baselineRef = useRef<{ mode: 'create' | 'edit'; entry: MemoryEntry | null }>({
    mode: effectiveMode,
    entry: activeEntry,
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
      entry: activeEntry,
    }
  }, [effectiveMode, activeEntry])

  const isLiveDirty = useCallback(
    () =>
      isBotMemoryDraftDirty({
        mode: baselineRef.current.mode,
        loadedEntry: baselineRef.current.entry !== null,
        entry: baselineRef.current.entry,
        draft: draftRef.current,
        isReadOnly: false,
        degraded: false,
      }),
    [],
  )

  const dirty = useMemo(
    () =>
      isBotMemoryDraftDirty({
        mode: effectiveMode,
        loadedEntry: activeEntry !== null,
        entry: activeEntry,
        draft,
        isReadOnly: false,
        degraded: false,
      }),
    [effectiveMode, activeEntry, draft],
  )
  const validationErrorCode = validateBotMemoryDraft(draft)
  const validationError = validationErrorCode ? t(`bots:memory.${validationErrorCode}`) : null
  const ready = canSubmitBotMemory({
    mode: effectiveMode,
    loadedEntry: activeEntry !== null,
    entry: activeEntry,
    draft,
    isReadOnly: false,
    degraded: false,
    busy,
  })

  const save = useCallback(
    async ({ exitOnSuccess = true }: { exitOnSuccess?: boolean } = {}): Promise<boolean> => {
      if (submittingRef.current || !ready || busy) return false
      submittingRef.current = true
      setBusy(true)
      setError(null)
      const savedSnapshot = {
        title: draftRef.current.title,
        description: draftRef.current.description,
        body: draftRef.current.body,
      }
      try {
        const saved = await request('memory.save', {
          scope,
          id: activeEntryId,
          draft: savedSnapshot,
        })
        if (!mountedRef.current) return false
        const savedBaseline: MemoryEntry = {
          ...saved,
          title: savedSnapshot.title,
          description: savedSnapshot.description,
          body: savedSnapshot.body,
        }
        setSavedEntry(savedBaseline)
        baselineRef.current = {
          mode: 'edit',
          entry: savedBaseline,
        }
        // Compare the live draft to the saved snapshot so edits typed during save are never lost.
        const stillDirty = !isBotMemoryDraftEqual(draftRef.current, savedSnapshot)
        if (exitOnSuccess && !stillDirty) {
          if (entry === null) {
            runWithoutUnsavedGuard(() => openSettingsItem('memory', memoryItemKey(scope, saved.id)))
          } else {
            runWithoutUnsavedGuard(onDone)
          }
        } else {
          setBusy(false)
        }
        return !stillDirty
      } catch (failure) {
        if (mountedRef.current) {
          setError(memoryErrorText(failure))
          setBusy(false)
        }
        return false
      } finally {
        submittingRef.current = false
      }
    },
    [activeEntryId, busy, entry, onDone, ready, request, scope],
  )

  const requestClose = useCallback(() => {
    if (submittingRef.current || busy) return
    guardSettingsNavigation(() => onDone())
  }, [busy, onDone])

  const promptName =
    title.trim() ||
    activeEntry?.title.trim() ||
    (effectiveMode === 'edit' ? t('bots:memory.editingTitle') : t('bots:memory.newTitle'))

  useUnsavedGuard({
    scope: 'settings',
    dirty,
    isDirty: isLiveDirty,
    name: promptName,
    validationError,
    onSave: () => save({ exitOnSuccess: false }),
  })

  return (
    <div
      className="k-mem__edit"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          requestClose()
          return
        }
        if (
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          !event.shiftKey &&
          (event.key === 'Enter' || event.key.toLowerCase() === 's')
        ) {
          event.preventDefault()
          void save({ exitOnSuccess: true })
        }
      }}
    >
      <input
        value={title}
        autoFocus
        autoComplete="off"
        aria-label={t('memory.editor.title')}
        placeholder={t('memory.editor.titlePlaceholder')}
        maxLength={MEMORY_TITLE_CHARS}
        className="k-mem__title k-mem__field"
        onChange={(event) => {
          const next = event.target.value
          draftRef.current = { ...draftRef.current, title: next }
          setTitle(next)
          if (error) setError(null)
        }}
      />
      <textarea
        value={description}
        rows={1}
        aria-label={t('memory.editor.description')}
        placeholder={t('memory.editor.descriptionPlaceholder')}
        maxLength={MEMORY_DESCRIPTION_CHARS}
        className="k-mem__summary k-mem__field k-mem__field--grow"
        // The summary is one line in the index agents read, so a pasted break becomes a space.
        onChange={(event) => {
          const next = event.target.value.replace(/\s*\n\s*/g, ' ')
          draftRef.current = { ...draftRef.current, description: next }
          setDescription(next)
          if (error) setError(null)
        }}
      />
      <div className="k-mem__body k-mem__body--edit">
        <span className="k-mem__hint" aria-hidden>
          {t('memory.editor.markdown')}
        </span>
        <textarea
          value={body}
          aria-label={t('memory.editor.body')}
          placeholder={t('memory.editor.bodyPlaceholder')}
          maxLength={MEMORY_BODY_CHARS}
          className="k-mem__source"
          onChange={(event) => {
            const next = event.target.value
            draftRef.current = { ...draftRef.current, body: next }
            setBody(next)
            if (error) setError(null)
          }}
        />
      </div>
      <div className="k-mem__savebar">
        <span className="k-mem__keys">{t('memory.editor.keys', { mod: modLabel })}</span>
        <ControlError error={error} />
        <SetButton size="md" variant="ghost" disabled={busy} onClick={requestClose}>
          {t('common:actions.cancel')}
        </SetButton>
        <SetButton
          size="md"
          variant="primary"
          loading={busy}
          disabled={!ready}
          onClick={() => void save({ exitOnSuccess: true })}
        >
          {activeEntry ? t('memory.editor.save') : t('memory.add')}
        </SetButton>
      </div>
    </div>
  )
}
