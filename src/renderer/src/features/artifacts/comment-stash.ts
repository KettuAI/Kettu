// Per-artifact ephemeral comment draft stash (when cancelling with Esc so typed text awaits in the
// next comment box) and off-screen batch-finished notification handler.
// Kept free of static browser/store imports so store unit tests can import cleanly in Node.

import type { CommentBatch, CommentThread } from '@shared/artifact-comments'

const stashedDrafts = new Map<string, string>()

/** Returns any text stashed after pressing Esc in a new comment box for `artifactId`. */
export function getStashedDraft(artifactId: string): string {
  return stashedDrafts.get(artifactId) ?? ''
}

/** Stashes non-empty text dropped with Esc so the next comment box on `artifactId` starts with it. */
export function stashDraft(artifactId: string, text: string): void {
  const clean = text.trim()
  if (clean) stashedDrafts.set(artifactId, text)
  else stashedDrafts.delete(artifactId)
}

/** Clears the stashed draft for `artifactId` once a comment is saved. */
export function clearStashedDraft(artifactId: string): void {
  stashedDrafts.delete(artifactId)
}

const mountedArtifacts = new Map<string, number>()

const pendingThreadFocus = new Map<string, { threadId: string; expiresAt: number }>()

/** Records a comment thread to focus once `artifactId` mounts or finishes loading threads. */
export function requestArtifactThreadFocus(artifactId: string, threadId: string): void {
  pendingThreadFocus.set(artifactId, { threadId, expiresAt: Date.now() + 8_000 })
}

/** Consumes any unexpired thread focus request for `artifactId`. */
export function consumePendingThreadFocus(artifactId: string): string | null {
  const entry = pendingThreadFocus.get(artifactId)
  if (!entry) return null
  pendingThreadFocus.delete(artifactId)
  return Date.now() <= entry.expiresAt ? entry.threadId : null
}

type CanvasRevealFn = (
  thread: CommentThread,
) => Promise<{ left: number; top: number; right: number; bottom: number } | null>

const canvasRevealHandlers = new Map<string, CanvasRevealFn>()

/** Registers the active canvas overview reveal callback for `artifactId`. */
export function registerCanvasRevealHandler(artifactId: string, fn: CanvasRevealFn | null): void {
  if (fn) canvasRevealHandlers.set(artifactId, fn)
  else canvasRevealHandlers.delete(artifactId)
}

/** Invokes the active canvas overview reveal callback for `artifactId`, if mounted. */
export function invokeCanvasRevealHandler(
  artifactId: string,
  thread: CommentThread,
): Promise<{ left: number; top: number; right: number; bottom: number } | null> {
  const fn = canvasRevealHandlers.get(artifactId)
  return fn ? fn(thread) : Promise.resolve(null)
}

/** Registers an artifact viewer as currently visible so off-screen batch completion toasts skip it. */
export function registerMountedArtifact(id: string): () => void {
  mountedArtifacts.set(id, (mountedArtifacts.get(id) ?? 0) + 1)
  return () => {
    const next = (mountedArtifacts.get(id) ?? 1) - 1
    if (next <= 0) mountedArtifacts.delete(id)
    else mountedArtifacts.set(id, next)
  }
}

const notifiedBatches = new Set<string>()

/** Shows a toast with a "View" button when a comment batch completes for an off-screen artifact. */
export function notifyOffscreenCommentBatch(
  artifactId: string,
  batch: CommentBatch,
  title?: string | null,
): void {
  if (typeof window === 'undefined') return
  if (batch.status !== 'completed') return
  if ((mountedArtifacts.get(artifactId) ?? 0) > 0) return
  if (notifiedBatches.has(batch.id)) return
  const touched = batch.items.filter(
    (item) => item.outcome === 'changed' || item.outcome === 'asked',
  ).length
  if (touched === 0) return
  notifiedBatches.add(batch.id)
  if (notifiedBatches.size > 128) {
    const oldest = notifiedBatches.values().next().value
    if (oldest) notifiedBatches.delete(oldest)
  }
  void Promise.all([
    import('@renderer/components/ui/toast'),
    import('@renderer/lib/i18n'),
    import('@renderer/stores/view'),
  ])
    .then(([{ toast }, { i18n }, { openArtifact }]) => {
      const label = title?.trim() || i18n.t('artifacts:page.title')
      toast(
        i18n.t('artifacts:comments.batchDoneOffscreen', { title: label, count: touched }),
        {
          label: i18n.t('artifacts:comments.viewNow'),
          onClick: () => openArtifact(artifactId),
        },
        { tone: 'info' },
      )
    })
    .catch(() => {})
}
