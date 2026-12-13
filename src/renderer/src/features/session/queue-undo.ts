import { ArrowTurnBackwardIcon } from '@hugeicons/core-free-icons'
import { portErrorCode } from '@shared/port-rpc'
import type { Attachment, QueuedPrompt } from '@shared/thread'
import { dismissToast, toast, undoToast } from '@renderer/components/ui/toast'
import { eventOriginTarget } from '@renderer/lib/affect-popover'
import { errorMessage, host, hostAt } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { isMac } from '@renderer/lib/platform'

export const QUEUE_UNDO_WINDOW_MS = 8_000
const QUEUE_UNDO_SECONDS = QUEUE_UNDO_WINDOW_MS / 1000
const QUEUE_UNDO_TOAST_ID = 'queue-remove-undo'

interface PendingQueueUndo {
  token: number
  sessionId: string
  hostId: string | null
  item: QueuedPrompt
  settled: boolean
}

let nextToken = 1
let pending: PendingQueueUndo | null = null
let listenersAttached = false

/** Attachment refs carried by a queued prompt. */
export function queuedAttachments(item: QueuedPrompt): Attachment[] {
  return item.content.flatMap((c) =>
    c.type === 'ref' && c.ref.kind === 'attachment' ? [c.ref.attachment] : [],
  )
}

function isEditable(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      !!target.closest('input, textarea, select, [role="textbox"], .cm-editor, .xterm'))
  )
}

function onKeyDown(event: KeyboardEvent): void {
  if (!pending || pending.settled) return
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
  if (event.repeat || event.shiftKey || event.altKey) return
  const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  if (!mod || event.key.toLowerCase() !== 'z') return
  if (isEditable(eventOriginTarget(event))) return
  event.preventDefault()
  void restoreEntry(pending)
}

function onBeforeUnload(): void {
  if (!pending || pending.settled) return
  finalizeEntry(pending)
}

function ensureListeners(): void {
  if (listenersAttached || typeof window === 'undefined') return
  listenersAttached = true
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('beforeunload', onBeforeUnload)
}

function detachListeners(): void {
  if (!listenersAttached || typeof window === 'undefined') return
  listenersAttached = false
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('beforeunload', onBeforeUnload)
}

function discardOnHost(entry: PendingQueueUndo): void {
  void host('sessions.discardUnqueued', {
    sessionId: entry.sessionId,
    itemId: entry.item.id,
  }).catch((error: unknown) => {
    // Older remote hosts do not know sessions.discardUnqueued; fall back to direct removal.
    if (portErrorCode(error) !== 'unknown_method') return
    const ids = queuedAttachments(entry.item).map((attachment) => attachment.id)
    if (ids.length === 0) return
    const remove = (id: string) =>
      entry.hostId === null
        ? host('attachments.remove', { id })
        : hostAt(entry.hostId, 'attachments.remove', { id })
    void Promise.allSettled(ids.map(remove))
  })
}

function finalizeEntry(entry: PendingQueueUndo): void {
  if (entry.settled) return
  entry.settled = true
  if (pending?.token === entry.token) {
    pending = null
    detachListeners()
  }
  discardOnHost(entry)
}

async function restoreEntry(entry: PendingQueueUndo): Promise<boolean> {
  if (entry.settled) return false
  entry.settled = true
  if (pending?.token === entry.token) {
    pending = null
    detachListeners()
  }
  dismissToast(QUEUE_UNDO_TOAST_ID)
  try {
    const result = await host('sessions.restoreUnqueued', {
      sessionId: entry.sessionId,
      itemId: entry.item.id,
    })
    return result.restored
  } catch (error: unknown) {
    // Older remote hosts do not support in-place restore; re-queue with original attachments intact.
    if (portErrorCode(error) === 'unknown_method') {
      try {
        await host('sessions.queue', {
          sessionId: entry.sessionId,
          content: entry.item.content,
          ...(entry.item.comments ? { comments: entry.item.comments } : {}),
        })
        return true
      } catch (fallbackError: unknown) {
        toast(errorMessage(fallbackError), undefined, { tone: 'warning' })
        return false
      }
    }
    toast(errorMessage(error), undefined, { tone: 'warning' })
    return false
  }
}

function onToastDismiss(token: number): void {
  if (!pending || pending.token !== token || pending.settled) return
  finalizeEntry(pending)
}

/**
 * Removes one queued message while holding its content and attachments for an 8-second undo window.
 * Superseding an earlier pending removal commits its attachment cleanup immediately.
 */
export async function removeQueuedWithUndo(
  sessionId: string,
  item: QueuedPrompt,
  hostId: string | null,
): Promise<void> {
  await host('sessions.unqueue', { sessionId, itemId: item.id, holdForUndo: true })
  if (pending && !pending.settled) finalizeEntry(pending)
  const entry: PendingQueueUndo = {
    token: nextToken++,
    sessionId,
    hostId,
    item,
    settled: false,
  }
  pending = entry
  ensureListeners()
  const attachmentCount = queuedAttachments(item).length
  undoToast(
    {
      title: i18n.t('session:queue.removedToast'),
      ...(attachmentCount > 0
        ? {
            description: i18n.t('session:queue.removedWithAttachments', {
              count: attachmentCount,
              seconds: QUEUE_UNDO_SECONDS,
            }),
          }
        : {}),
    },
    {
      label: i18n.t('session:queue.undo'),
      icon: ArrowTurnBackwardIcon,
      onClick: () => {
        void restoreEntry(entry)
      },
    },
    {
      id: QUEUE_UNDO_TOAST_ID,
      duration: QUEUE_UNDO_WINDOW_MS,
      onDismiss: () => onToastDismiss(entry.token),
    },
  )
}

/** Triggers undo for the active removed-queue toast when invoked via shortcut; true if handled. */
export function undoQueuedRemoval(): boolean {
  if (!pending || pending.settled) return false
  void restoreEntry(pending)
  return true
}

/**
 * Commits any pending queued-message removal (for `sessionId` when given) and dismisses its toast,
 * cleaning up held attachments right away.
 */
export function commitPendingQueueUndo(sessionId?: string): void {
  if (!pending || pending.settled) return
  if (sessionId !== undefined && pending.sessionId !== sessionId) return
  finalizeEntry(pending)
  dismissToast(QUEUE_UNDO_TOAST_ID)
}
