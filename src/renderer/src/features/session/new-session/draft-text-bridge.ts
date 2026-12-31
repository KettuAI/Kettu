// Whether New session's composer holds something to send, followed without re-rendering the page.

import { useSyncExternalStore } from 'react'
import { useDraftArtifactAttachments } from '@renderer/features/session/composer/artifact-attachments'
import { useDraftBrowserAnnotations } from '@renderer/features/session/composer/browser-annotations'
import {
  hasMessage,
  readDraft,
  readDraftArtifacts,
  readDraftAttachments,
  readDraftBrowserAnnotations,
} from '@renderer/features/session/composer/drafts'
import type { BoxText } from '@renderer/features/session/composer/use-prompt-box'
import { draftAttachments, selectDraft, useAttachmentsStore } from '@renderer/stores/attachments'

function draftHoldsMessage(key: string): boolean {
  const live = draftAttachments(key)
  return hasMessage(
    readDraft(key),
    live.length > 0 ? live : readDraftAttachments(key),
    readDraftArtifacts(key),
    readDraftBrowserAnnotations(key),
  )
}

/**
 * Bridges live `BoxText` updates from `DraftComposer` to sibling/child `holdsMessage` consumers
 * (`StartList`, `StarLine`, `StartGlow`) in the same synchronous commit without re-rendering `NewSessionView`.
 */
export class DraftTextBridge {
  private draftKey: string | null = null
  private source: BoxText | null = null
  private submitting = false
  private detach: (() => void) | null = null
  private readonly listeners = new Set<() => void>()

  attach(draftKey: string | null, source: BoxText | null): void {
    if (this.draftKey === draftKey && this.source === source) return
    this.detach?.()
    this.detach = null
    this.draftKey = draftKey
    this.source = source
    if (source) {
      this.detach = source.subscribe(() => this.emit())
    }
    this.emit()
  }

  /** Keeps start-screen lists hidden while a submit hands off to another view (e.g. Bot chat). */
  setSubmitting(value: boolean): void {
    if (this.submitting === value) return
    this.submitting = value
    this.emit()
  }

  isSubmitting(): boolean {
    return this.submitting
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  liveText(draftKey: string): string | null {
    return this.draftKey === draftKey && this.source ? this.source.text : null
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }
}

export function useDraftHoldsMessage(bridge: DraftTextBridge, draftKey: string): boolean {
  const attachments = useAttachmentsStore(selectDraft(draftKey))
  const artifacts = useDraftArtifactAttachments(draftKey)
  const browserAnnotations = useDraftBrowserAnnotations(draftKey)
  const read = () => {
    if (bridge.isSubmitting()) return true
    const live = bridge.liveText(draftKey)
    if (live === null) return draftHoldsMessage(draftKey)
    return hasMessage(live, attachments, artifacts, browserAnnotations)
  }
  return useSyncExternalStore(bridge.subscribe, read, read)
}
