// Per-artifact ephemeral comment draft stash (when cancelling with Esc so typed text awaits in the
// next comment box) and off-screen batch-finished notification handler.

import type { CommentBatch } from '@shared/artifact-comments'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { openArtifact } from '@renderer/stores/view'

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
export function notifyOffscreenCommentBatch(artifactId: string, batch: CommentBatch): void {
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
  const title =
    useArtifactsStore.getState().list?.find((a) => a.id === artifactId)?.title ??
    i18n.t('artifacts:page.title')
  toast(
    i18n.t('artifacts:comments.batchDoneOffscreen', { title, count: touched }),
    {
      label: i18n.t('artifacts:comments.viewNow'),
      onClick: () => openArtifact(artifactId),
    },
    { tone: 'info' },
  )
}
