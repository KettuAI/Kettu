// 输入框提示词暂存与草稿箱（Prompt Stash）交互 Hook：
// 绑定当前 Composer 的暂存、一键恢复（含非空自动互换，绝不自动发送）、单条删除、清空、
// 活跃输入框桥接注册（供右侧悬浮抽屉调用）以及 `Alt+Shift+S` 快速暂存事件。

import { useCallback, useEffect, useEffectEvent, useId, useRef } from 'react'
import { Archive02Icon, ArrowTurnBackwardIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { onAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { usePane } from '@renderer/features/split/pane-context'
import { draftAttachments } from '@renderer/stores/attachments'
import {
  clearStashedPrompts,
  hasStashableContent,
  partitionAttachmentsForHost,
  PROMPT_STASH_STORAGE_KEY,
  registerPromptStashTarget,
  reloadStashedPrompts,
  removeStashedPrompt,
  setPromptStashDrawerOpen,
  stashPrompt,
  swapStashedPrompt,
  takeStashedPrompt,
  togglePromptStashDrawer,
  unregisterPromptStashTarget,
  usePromptStashStore,
  type StashedPrompt,
  type StashedPromptInput,
} from '@renderer/stores/prompt-stash'
import { draftArtifactAttachments, setDraftArtifactAttachments } from './artifact-attachments'
import {
  releaseUnusedSavedAttachments,
  restoreSavedAttachments,
  savedAttachmentsOf,
} from './attachments'
import { draftBrowserAnnotations, setDraftBrowserAnnotations } from './browser-annotations'
import { draftQuotes, referencedDraftQuotes, setDraftQuotes } from './draft-quotes'
import { flushDraft, hasMessage } from './drafts'
import { draftMentions, setDraftMentions } from './plugin-mentions'
import { useBoxText, type PromptBoxState } from './use-prompt-box'

/** 单条删除指定暂存条目并清理不再被引用的宿主机附件。 */
export function removeStashedPromptEntry(id: string): void {
  const { removed } = removeStashedPrompt(id)
  if (!removed) return
  releaseUnusedSavedAttachments(removed.attachments)
}

/** 清空全部暂存条目并清理不再被引用的宿主机附件。 */
export function clearAllStashedPromptEntries(): void {
  const { removed } = clearStashedPrompts()
  if (removed.length > 0) {
    releaseUnusedSavedAttachments(removed.flatMap((item) => item.attachments))
  }
}

export interface PromptStashController {
  items: readonly StashedPrompt[]
  canStash: boolean
  disabled: boolean
  open: boolean
  setOpen: (open: boolean) => void
  stashCurrent: () => boolean
  restoreEntry: (id: string) => void
  removeEntry: (id: string) => void
  clearAll: () => void
}

/** 绑定当前 Composer 的暂存、恢复、删除逻辑、活跃桥接句柄以及 `Alt+Shift+S` 快速暂存事件。 */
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
  const targetKey = useId()
  const items = usePromptStashStore((s) => s.items)
  const open = usePromptStashStore((s) => s.drawerOpen)
  const effectiveDisabled = disabled || box.disabled
  const canStash = useBoxText(box, (text) =>
    hasMessage(text, box.attachments, box.artifacts, box.browserAnnotations),
  )

  const paneFocused = usePane()?.focused ?? true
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

  // Web 多标签页同步 localStorage 中的暂存列表变化。
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === PROMPT_STASH_STORAGE_KEY) {
        reloadStashedPrompts()
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  /** 检查输入框附件是否处于不可快照状态，若正常则返回当前输入框完整快照。 */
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
    const text = box.editor.current?.text() ?? box.source.text
    const savedAttachments = savedAttachmentsOf(held)
    const mentions = draftMentions(box.draft)
    const quotes = referencedDraftQuotes(text, draftQuotes(box.draft))
    const artifacts = draftArtifactAttachments(box.draft)
    const browserAnnotations = draftBrowserAnnotations(box.draft)
    return {
      text,
      attachments: savedAttachments,
      mentions,
      quotes,
      artifacts,
      browserAnnotations,
    }
  }, [box, t])

  const restoreEntry = useCallback(
    (id: string) => {
      if (!mountedRef.current || effectiveDisabled) return
      const current = readCurrentSnapshot()
      if (current === 'blocked') return

      const hadCurrent = hasStashableContent(current)
      let restored: StashedPrompt | null
      let swapped = false

      if (hadCurrent) {
        const result = swapStashedPrompt(id, current)
        restored = result.restored
        swapped = result.stashed !== null
        if (result.evicted.length > 0) {
          releaseUnusedSavedAttachments(result.evicted.flatMap((item) => item.attachments))
        }
      } else {
        restored = takeStashedPrompt(id).entry
      }

      if (!restored) return

      // 仅将内容恢复填入输入框并聚焦编辑，绝不自动发送。
      const { compatible, otherHost } = partitionAttachmentsForHost(restored.attachments, hostId)
      setDraftQuotes(box.draft, restored.quotes)
      setDraftMentions(box.draft, restored.mentions)
      setDraftArtifactAttachments(box.draft, restored.artifacts)
      setDraftBrowserAnnotations(box.draft, restored.browserAnnotations)
      restoreSavedAttachments(box.draft, compatible, hostId)
      box.update(restored.text, restored.text.length)
      box.setError(null)
      flushDraft(box.draft)
      setPromptStashDrawerOpen(false)
      requestAnimationFrame(() => box.focus())

      if (otherHost.length > 0) {
        toast(t('stash.skippedOtherHost', { count: otherHost.length }), undefined, {
          tone: 'warning',
        })
      } else if (swapped) {
        toast(t('stash.restoredSwapped'), undefined, { icon: Archive02Icon })
      }
    },
    [box, effectiveDisabled, hostId, readCurrentSnapshot, t],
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

    const { entry, evicted, persisted } = stashPrompt(snapshot)
    if (!entry) return false

    // 清空当前输入框与草稿（保留 host 端附件记录由暂存条目继续持有）。
    box.take()
    if (evicted.length > 0) {
      releaseUnusedSavedAttachments(evicted.flatMap((item) => item.attachments))
    }
    requestAnimationFrame(() => box.focus())

    const entryId = entry.id
    toast(
      persisted ? t('stash.stashed') : t('stash.stashedMemoryOnly'),
      {
        label: t('stash.restore'),
        icon: ArrowTurnBackwardIcon,
        onClick: () => restoreRef.current(entryId),
      },
      persisted ? { icon: Archive02Icon } : { tone: 'warning' },
    )
    return true
  }, [box, effectiveDisabled, readCurrentSnapshot, t])

  const stashCurrentRef = useRef(stashCurrent)
  useEffect(() => {
    stashCurrentRef.current = stashCurrent
  }, [stashCurrent])

  const stableStashCurrent = useCallback(() => stashCurrentRef.current(), [])
  const stableRestoreEntry = useCallback((id: string) => restoreRef.current(id), [])

  useEffect(() => {
    registerPromptStashTarget(
      {
        key: targetKey,
        canStash,
        disabled: effectiveDisabled,
        stashCurrent: stableStashCurrent,
        restoreEntry: stableRestoreEntry,
      },
      paneFocused,
    )
  }, [targetKey, canStash, effectiveDisabled, paneFocused, stableStashCurrent, stableRestoreEntry])

  useEffect(() => () => unregisterPromptStashTarget(targetKey), [targetKey])

  const removeEntry = useCallback((id: string) => {
    removeStashedPromptEntry(id)
  }, [])

  const clearAll = useCallback(() => {
    clearAllStashedPromptEntries()
  }, [])

  const onShortcut = useEffectEvent(() => {
    if (!focusedRef.current || effectiveDisabled) return
    const text = box.editor.current?.text() ?? box.source.text
    const hasCurrent = hasMessage(
      text,
      draftAttachments(box.draft),
      draftArtifactAttachments(box.draft),
      draftBrowserAnnotations(box.draft),
    )
    if (hasCurrent) {
      stashCurrent()
      return
    }
    togglePromptStashDrawer()
  })

  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind === 'stash-prompt') onShortcut()
      }),
    [],
  )

  return {
    items,
    canStash,
    disabled: effectiveDisabled,
    open,
    setOpen: setPromptStashDrawerOpen,
    stashCurrent,
    restoreEntry,
    removeEntry,
    clearAll,
  }
}
