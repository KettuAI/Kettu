// Session-scoped Prompt Stash composer hook:
// Binds stashing, one-click restore (with atomic swap when composer is non-empty; never auto-sends),
// undoable delete / scoped clear with deferred orphan attachment cleanup, dual-purpose `Alt+Shift+S`,
// and per-scope restoration handles for cancel-restore toasts.

import { useCallback, useEffect, useEffectEvent, useId, useMemo, useRef } from 'react'
import { ArrowTurnBackwardIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { ATTACHMENT_LIMIT } from '@shared/attachments'
import { referencedHostMentions } from '@shared/host-mentions'
import { referencedModelMentions } from '@shared/model-mentions'
import { referencedDraftSessionMentions } from '@shared/prompt-stash'
import { emitAppEvent, onAppEvent } from '@renderer/app/events'
import { dismissToast, toast, undoToast } from '@renderer/components/ui/toast'
import { usePane } from '@renderer/features/split/pane-context'
import { i18n } from '@renderer/lib/i18n'
import { draftAttachments } from '@renderer/stores/attachments'
import {
  clearStashedPromptsForScope,
  filterStashedPromptsForScope,
  hasStashableContent,
  migratePromptStashScope,
  partitionAttachmentsForHost,
  PROMPT_STASH_STORAGE_KEY,
  reloadStashedPrompts,
  removeStashedPrompt,
  removeStashedPromptsByScope,
  removeStashedPromptsForBot,
  resolveRestoredComments,
  resolveRestoredDelegateTarget,
  restoreRemovedStashedPrompts,
  stashedPromptsForScope,
  stashPrompt,
  swapStashedPrompt,
  takeStashedPrompt,
  usePromptStashStore,
  type StashedPrompt,
  type StashedPromptInput,
} from '@renderer/stores/prompt-stash'
import {
  commentsOf,
  removeComments,
  setReplyComments,
  useReplyComments,
} from '@renderer/stores/reply-comments'
import { draftArtifactAttachments, setDraftArtifactAttachments } from './artifact-attachments'
import {
  attachmentsOverMessage,
  releaseUnusedSavedAttachments,
  restoreSavedAttachments,
  savedAttachmentsOf,
} from './attachments'
import { draftBrowserAnnotations, setDraftBrowserAnnotations } from './browser-annotations'
import { draftDelegateTarget, setDraftDelegateTarget } from './delegation'
import { draftQuotes, referencedDraftQuotes, setDraftQuotes } from './draft-quotes'
import { flushDraft, hasMessage } from './drafts'
import { draftHostMentions, setDraftHostMentions } from './host-mentions'
import { draftModelMentions, setDraftModelMentions } from './model-mentions'
import { draftMentions, setDraftMentions } from './plugin-mentions'
import { draftSessionMentions, setDraftSessionMentions } from './session-mentions'
import type { PromptBoxState, StashDraft } from './use-prompt-box'

const STASH_UNDO_WINDOW_MS = 6_000

interface PendingRemovalCleanup {
  attachments: StashedPrompt['attachments']
  settled: boolean
}

const pendingCleanups = new Set<PendingRemovalCleanup>()
let unloadListenerBound = false

function flushPendingCleanups(): void {
  for (const item of pendingCleanups) {
    if (item.settled) continue
    item.settled = true
    if (item.attachments.length > 0) {
      releaseUnusedSavedAttachments(item.attachments)
    }
  }
  pendingCleanups.clear()
}

function scheduleRemovalUndoToast(
  removed: readonly StashedPrompt[],
  title: string,
  toastId: string,
): void {
  if (removed.length === 0) return
  const cleanup: PendingRemovalCleanup = {
    attachments: removed.flatMap((item) => item.attachments),
    settled: false,
  }
  pendingCleanups.add(cleanup)
  if (!unloadListenerBound && typeof window !== 'undefined') {
    unloadListenerBound = true
    window.addEventListener('beforeunload', flushPendingCleanups)
  }

  const finalize = () => {
    if (cleanup.settled) return
    cleanup.settled = true
    pendingCleanups.delete(cleanup)
    if (cleanup.attachments.length > 0) {
      releaseUnusedSavedAttachments(cleanup.attachments)
    }
  }

  undoToast(
    { title },
    {
      label: i18n.t('composer:stash.undo'),
      icon: ArrowTurnBackwardIcon,
      onClick: () => {
        if (cleanup.settled) return
        cleanup.settled = true
        pendingCleanups.delete(cleanup)
        dismissToast(toastId)
        const { evicted, persisted } = restoreRemovedStashedPrompts(removed)
        if (evicted.length > 0) {
          releaseUnusedSavedAttachments(evicted.flatMap((item) => item.attachments))
        }
        if (!persisted) {
          toast(i18n.t('composer:stash.stashedMemoryOnly'), undefined, { tone: 'warning' })
        }
      },
    },
    { id: toastId, duration: STASH_UNDO_WINDOW_MS, onDismiss: finalize },
  )
}

/** Removes a single stashed entry with an Undo toast and deferred orphan attachment cleanup. */
export function removeStashedPromptEntry(id: string): void {
  const { removed, persisted } = removeStashedPrompt(id)
  if (!persisted) {
    toast(i18n.t('composer:stash.updateStorageFailed'), undefined, {
      tone: 'warning',
      description: i18n.t('composer:stash.updateStorageFailedHint'),
    })
    return
  }
  if (!removed) return
  scheduleRemovalUndoToast(
    [removed],
    i18n.t('composer:stash.removed'),
    `prompt-stash-undo-remove-${removed.id}`,
  )
}

/** Clears all stashed entries visible in `scopeKey` with an Undo toast and deferred attachment cleanup. */
export function clearStashedPromptEntriesForScope(scopeKey: string): void {
  const { removed, persisted } = clearStashedPromptsForScope(scopeKey)
  if (!persisted) {
    toast(i18n.t('composer:stash.updateStorageFailed'), undefined, {
      tone: 'warning',
      description: i18n.t('composer:stash.updateStorageFailedHint'),
    })
    return
  }
  if (removed.length === 0) return
  scheduleRemovalUndoToast(
    removed,
    i18n.t('composer:stash.cleared', { count: removed.length }),
    `prompt-stash-undo-clear-${scopeKey}`,
  )
}

/** Permanently cleans up strictly session-owned stashed entries and orphan host attachments on session delete. */
export function removeStashedPromptsForDeletedSession(scopeKey: string): void {
  const { removed } = removeStashedPromptsByScope(scopeKey)
  if (removed.length > 0) {
    releaseUnusedSavedAttachments(removed.flatMap((item) => item.attachments))
  }
}

/**
 * Atomically migrates stashed entries from `fromScope` to `toScope` (e.g. from an empty Bot draft
 * scope to its newly created session ID) and releases any attachments evicted by storage caps.
 */
export function migrateStashedPromptsScope(fromScope: string, toScope: string): number {
  const { migrated, evicted } = migratePromptStashScope(fromScope, toScope)
  if (evicted.length > 0) {
    releaseUnusedSavedAttachments(evicted.flatMap((item) => item.attachments))
  }
  return migrated
}

/** Permanently cleans up a deleted Bot's empty draft stashes, chat stashes, and orphan attachments. */
export function removeStashedPromptsForDeletedBot(
  botId: string,
  sessionIds?: readonly (string | null | undefined)[],
): void {
  const { removed } = removeStashedPromptsForBot(botId, sessionIds)
  if (removed.length > 0) {
    releaseUnusedSavedAttachments(removed.flatMap((item) => item.attachments))
  }
}

interface MountedScopeHandle {
  key: string
  scopeKey: string
  paneId: string | null
  focused: boolean
  disabled: boolean
  restoreEntry: (id: string) => void
  openTray: () => void
}

const mountedScopeHandles = new Map<string, MountedScopeHandle>()

/**
 * Restores a stashed prompt directly into the mounted composer owning `scopeKey`, or opens that
 * composer's stash tray if it is currently disabled. Never touches unrelated split panes.
 */
export function restoreStashedPromptInScope(scopeKey: string, entryId: string): void {
  let match: MountedScopeHandle | null = null
  for (const handle of mountedScopeHandles.values()) {
    if (handle.scopeKey !== scopeKey) continue
    if (!match || (handle.focused && !match.focused)) {
      match = handle
    }
  }
  if (match) {
    if (!match.disabled) match.restoreEntry(entryId)
    else match.openTray()
    return
  }
  emitAppEvent({ kind: 'stash-tray', scopeKey, paneId: null, action: 'open' })
}

export interface PromptStashController {
  scopeKey: string
  items: readonly StashedPrompt[]
  /** What the box holds, for the parts that show whether there is something to stash. */
  draft: StashDraft
  disabled: boolean
  stashCurrent: () => boolean
  toggleTray: () => void
  restoreEntry: (id: string) => void
  removeEntry: (id: string) => void
  clearAll: () => void
}

/**
 * Binds session-scoped Prompt Stash controls (stash, restore/swap, undoable delete/clear, and the
 * dual-purpose `Alt+Shift+S` shortcut) to the active composer box.
 */
export function usePromptStash({
  box,
  hostId,
  disabled = false,
}: {
  box: PromptBoxState
  hostId: string | null
  disabled?: boolean
}): PromptStashController {
  const { t } = useTranslation('composer')
  const handleKey = useId()
  const scopeKey = box.draft
  const allItems = usePromptStashStore((s) => s.items)
  const items = useMemo(
    () => filterStashedPromptsForScope(allItems, scopeKey),
    [allItems, scopeKey],
  )
  const effectiveDisabled = disabled || box.disabled
  const comments = useReplyComments(box.draft)
  const { source, attachments, artifacts, browserAnnotations } = box
  const commented = comments.length > 0
  const draft = useMemo<StashDraft>(
    () => ({
      source,
      holds: (text) => commented || hasMessage(text, attachments, artifacts, browserAnnotations),
    }),
    [source, commented, attachments, artifacts, browserAnnotations],
  )

  const pane = usePane()
  const paneFocused = pane?.focused ?? true
  const paneId = pane?.paneId ?? null
  const focusedRef = useRef(paneFocused)
  useEffect(() => {
    focusedRef.current = paneFocused
  }, [paneFocused])

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Keep cross-tab / multi-window web storage synchronized.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === PROMPT_STASH_STORAGE_KEY) {
        reloadStashedPrompts()
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  /** Reads a complete snapshot of the composer if attachments are settled; returns `'blocked'` otherwise. */
  const readCurrentSnapshot = useCallback((): StashedPromptInput | 'blocked' => {
    const held = draftAttachments(box.draft)
    if (held.some((item) => item.status === 'adding')) {
      box.setError(t('attachments.adding'))
      return 'blocked'
    }
    if (held.some((item) => item.status === 'failed')) {
      box.setError(t('attachments.removeFailed'))
      return 'blocked'
    }
    // The stash keeps no more than a message takes.
    if (held.length > ATTACHMENT_LIMIT) {
      box.setError(attachmentsOverMessage(held.length - ATTACHMENT_LIMIT))
      return 'blocked'
    }
    const text = box.editor.current?.text() ?? box.source.text
    const savedAttachments = savedAttachmentsOf(held)
    const mentions = draftMentions(box.draft)
    const quotes = referencedDraftQuotes(text, draftQuotes(box.draft))
    const sessionMentions = referencedDraftSessionMentions(text, draftSessionMentions(box.draft))
    const modelMentions = referencedModelMentions(text, draftModelMentions(box.draft))
    const hostMentions = referencedHostMentions(text, draftHostMentions(box.draft))
    const artifacts = draftArtifactAttachments(box.draft)
    const browserAnnotations = draftBrowserAnnotations(box.draft)
    const comments = commentsOf(box.draft)
    const delegateTarget = draftDelegateTarget(box.draft)
    return {
      scopeKey: box.draft,
      text,
      attachments: savedAttachments,
      mentions,
      quotes,
      sessionMentions,
      modelMentions,
      hostMentions,
      artifacts,
      browserAnnotations,
      comments,
      delegateTarget,
    }
  }, [box, t])

  const restoreEntry = useCallback(
    (id: string) => {
      if (!mountedRef.current || effectiveDisabled) return
      const current = readCurrentSnapshot()
      if (current === 'blocked') return

      const hadCurrent = hasStashableContent(current)
      let restored: StashedPrompt | null
      let takePersisted = true

      if (hadCurrent) {
        const result = swapStashedPrompt(id, current)
        if (!result.persisted) {
          toast(t('stash.swapStorageFull'), undefined, {
            tone: 'warning',
            description: t('stash.storageFullHint'),
          })
          return
        }
        restored = result.restored
        if (result.evicted.length > 0) {
          releaseUnusedSavedAttachments(result.evicted.flatMap((item) => item.attachments))
        }
      } else {
        const result = takeStashedPrompt(id, scopeKey)
        restored = result.entry
        takePersisted = result.persisted
      }

      if (!restored) return

      // Fill the composer for further editing and focus it; never auto-send.
      const { compatible, otherHost } = partitionAttachmentsForHost(restored.attachments, hostId)
      setDraftQuotes(box.draft, restored.quotes)
      setDraftMentions(box.draft, restored.mentions)
      setDraftSessionMentions(box.draft, restored.sessionMentions)
      setDraftModelMentions(box.draft, restored.modelMentions ?? [])
      setDraftHostMentions(box.draft, restored.hostMentions ?? [])
      setDraftArtifactAttachments(box.draft, restored.artifacts)
      setDraftBrowserAnnotations(box.draft, restored.browserAnnotations)
      setReplyComments(box.draft, resolveRestoredComments(restored, scopeKey))
      setDraftDelegateTarget(box.draft, resolveRestoredDelegateTarget(restored, scopeKey))
      restoreSavedAttachments(box.draft, compatible, hostId)
      box.update(restored.text, restored.text.length)
      box.setError(null)
      flushDraft(box.draft)
      emitAppEvent({ kind: 'stash-tray', scopeKey, paneId, action: 'close' })
      requestAnimationFrame(() => box.focus())

      if (!takePersisted) {
        toast(t('stash.restoreStorageFailed'), undefined, { tone: 'warning' })
      }
      if (otherHost.length > 0) {
        toast(t('stash.skippedOtherHost', { count: otherHost.length }), undefined, {
          tone: 'warning',
        })
      }
    },
    [box, effectiveDisabled, hostId, paneId, readCurrentSnapshot, scopeKey, t],
  )

  const restoreRef = useRef(restoreEntry)
  useEffect(() => {
    restoreRef.current = restoreEntry
  }, [restoreEntry])

  const stashCurrent = useCallback((): boolean => {
    if (!mountedRef.current || effectiveDisabled) return false
    const snapshot = readCurrentSnapshot()
    if (snapshot === 'blocked') return false
    if (!hasStashableContent(snapshot)) return false

    const { entry, evicted, persisted } = stashPrompt(snapshot, Date.now(), {
      requirePersist: true,
    })
    if (!persisted) {
      toast(t('stash.stashStorageFull'), undefined, {
        tone: 'warning',
        description: t('stash.storageFullHint'),
      })
      return false
    }
    if (!entry) return false

    // Clear reply comments before box.take() clears the draft so neither memory nor storage keeps
    // stale copies or schedules a trailing debounced write; host attachments stay held by the stash.
    removeComments(box.draft)
    box.take()
    if (evicted.length > 0) {
      releaseUnusedSavedAttachments(evicted.flatMap((item) => item.attachments))
    }
    requestAnimationFrame(() => box.focus())
    return true
  }, [box, effectiveDisabled, readCurrentSnapshot, t])

  const stableRestoreEntry = useCallback((id: string) => restoreRef.current(id), [])
  const openTray = useCallback(() => {
    emitAppEvent({ kind: 'stash-tray', scopeKey, paneId, action: 'open' })
  }, [paneId, scopeKey])
  const toggleTray = useCallback(() => {
    emitAppEvent({ kind: 'stash-tray', scopeKey, paneId, action: 'toggle' })
  }, [paneId, scopeKey])

  useEffect(() => {
    mountedScopeHandles.set(handleKey, {
      key: handleKey,
      scopeKey,
      paneId,
      focused: paneFocused,
      disabled: effectiveDisabled,
      restoreEntry: stableRestoreEntry,
      openTray,
    })
  }, [handleKey, scopeKey, paneId, paneFocused, effectiveDisabled, stableRestoreEntry, openTray])

  useEffect(
    () => () => {
      mountedScopeHandles.delete(handleKey)
    },
    [handleKey],
  )

  const removeEntry = useCallback((id: string) => {
    removeStashedPromptEntry(id)
  }, [])

  const clearAll = useCallback(() => {
    clearStashedPromptEntriesForScope(scopeKey)
  }, [scopeKey])

  // Single dual-purpose Alt+Shift+S:
  // - non-empty composer -> stash draft, clear, focus;
  // - empty composer -> toggle ONLY this composer's stash tray (including empty state).
  const onShortcut = useEffectEvent(() => {
    if (!focusedRef.current) return
    const text = box.editor.current?.text() ?? box.source.text
    const hasCurrent =
      hasMessage(
        text,
        draftAttachments(box.draft),
        draftArtifactAttachments(box.draft),
        draftBrowserAnnotations(box.draft),
      ) || commentsOf(box.draft).length > 0
    if (hasCurrent) {
      if (!effectiveDisabled) stashCurrent()
      return
    }
    if (effectiveDisabled && stashedPromptsForScope(scopeKey).length === 0) return
    emitAppEvent({ kind: 'stash-tray', scopeKey, paneId, action: 'toggle' })
  })

  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind === 'stash-prompt') onShortcut()
      }),
    [],
  )

  return {
    scopeKey,
    items,
    draft,
    disabled: effectiveDisabled,
    stashCurrent,
    toggleTray,
    restoreEntry,
    removeEntry,
    clearAll,
  }
}
