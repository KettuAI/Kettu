import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import type { ToastId } from '@renderer/components/affect/toaster'
import { useMessageScroller } from '@renderer/components/ui/message-scroller'
import { dismissToast, showToast } from '@renderer/components/ui/toast'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { loadForJump, useThreadsStore } from '@renderer/stores/threads'
import type { ThreadJumps } from '../thread'

// A jump shows its spinner only when it waits this long for its pages.
const SPINNER_AFTER_MS = 200
// How many times a jump's scroll is set right before it is left as it is.
const SETTLE_PASSES = 3
// A scroll that sends no scrollend, as one already in place, is taken as ended after this.
const SCROLL_END_MS = 1500

const scrollEnd = (view: HTMLElement): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      view.removeEventListener('scrollend', done)
      resolve()
    }
    const timer = setTimeout(done, SCROLL_END_MS)
    view.addEventListener('scrollend', done)
  })

/** The message a jump goes to; `pos` is null for one the host has not listed yet. */
export interface JumpTarget {
  entryId: string
  pos: number | null
}

export interface JumpOptions {
  /** Called once the target is rendered, before the scroll to it settles. */
  onRevealed?: () => void
  /** Scrolls at once instead of smoothly, as for a thread just opened. */
  instant?: boolean
  /** While paging or reporting an error the target may still be missing. */
  isCurrent?: (allowMissing: boolean) => boolean
}

/**
 * Jumps in a thread to one of its messages: loads the pages back to it, renders it and scrolls it
 * to the top, setting the scroll right again as the items above it take their real height. A
 * newer jump, or the reader's own scroll, ends the one under way. Inside the message scroller.
 */
export function useJumpToMessage(
  sessionId: string,
  viewport: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
  jumps: ThreadJumps,
): {
  /** Resolves with whether the message arrived in its place. */
  jumpTo: (target: JumpTarget, options?: JumpOptions) => Promise<boolean>
  /** The message whose pages a jump has waited for long enough to say so. */
  waiting: string | null
} {
  const { t } = useTranslation(['session', 'common'])
  const { scrollToMessage } = useMessageScroller()
  const [waiting, setWaiting] = useState<string | null>(null)
  const jumping = useRef(0)
  const activeHold = useRef<(() => void) | null>(null)
  const failureToast = useRef<ToastId | null>(null)
  const jumpRef = useRef<(target: JumpTarget, options?: JumpOptions) => Promise<boolean>>(
    async () => false,
  )
  const releaseHold = useCallback(() => {
    const release = activeHold.current
    if (!release) return
    activeHold.current = null
    release()
  }, [])
  const dismissFailure = useCallback(() => {
    if (failureToast.current !== null) {
      dismissToast(failureToast.current)
      failureToast.current = null
    }
  }, [])
  useEffect(
    () => () => {
      jumping.current++
      releaseHold()
      dismissFailure()
    },
    [sessionId, dismissFailure, releaseHold],
  )

  /**
   * Scrolls the target to its place and keeps it there: items above it keep an estimated height
   * until they render, so a long smooth scroll can land off, and is set right once it ends. A
   * scroll of the reader's own ends it.
   */
  const settle = useCallback(
    async (
      view: HTMLElement,
      column: HTMLElement,
      target: string,
      instant: boolean,
      current: () => boolean,
    ): Promise<boolean> => {
      // An item's own top spacing keeps the message under the top fade.
      const place = (behavior: ScrollBehavior): void => {
        scrollToMessage(target, { align: 'start', behavior })
      }
      const off = (): boolean => {
        const element = column.querySelector(`[data-message-id="${CSS.escape(target)}"]`)
        if (!element) return false
        const inset = Number.parseFloat(getComputedStyle(column).paddingTop) || 0
        const top = element.getBoundingClientRect().top - view.getBoundingClientRect().top
        return Math.abs(top - inset) > 1
      }
      let reader = false
      const intent = (): void => {
        reader = true
      }
      const events = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const
      for (const name of events) view.addEventListener(name, intent, { passive: true })
      try {
        place(instant || prefersReducedMotion() ? 'auto' : 'smooth')
        for (let pass = 0; pass < SETTLE_PASSES && off(); pass++) {
          await scrollEnd(view)
          if (reader || !current()) return false
          if (off()) place('auto')
        }
        return !reader && current()
      } finally {
        for (const name of events) view.removeEventListener(name, intent)
      }
    },
    [scrollToMessage],
  )

  const jumpTo = useCallback(
    async (target: JumpTarget, options: JumpOptions = {}): Promise<boolean> => {
      const view = viewport.current
      const column = content.current
      if (!view || !column) return false
      dismissFailure()
      const id = ++jumping.current
      releaseHold()
      const current = (allowMissing = false): boolean =>
        jumping.current === id && (options.isCurrent?.(allowMissing) ?? true)
      const timer = setTimeout(() => {
        if (current(true)) setWaiting(target.entryId)
      }, SPINNER_AFTER_MS)
      let resolvedKey: string | undefined
      try {
        const hasEntry = (): boolean =>
          useThreadsStore.getState().replicas[sessionId]?.state?.byId[target.entryId] !== undefined
        if (!hasEntry()) {
          const loaded = await loadForJump(sessionId, {
            pos: target.pos,
            entryId: target.entryId,
          })
          if (!loaded.ok) {
            if (loaded.error && current(true)) {
              failureToast.current = showToast(
                t('thread.outline.jumpFailed'),
                {
                  label: t('common:actions.retry'),
                  onClick: () => {
                    void jumpRef.current(target, options)
                  },
                },
                { tone: 'warning', description: loaded.error },
              )
            }
            return false
          }
        }
        if (!hasEntry() || !current()) return false
        resolvedKey = (await jumps.reveal(target.entryId)) ?? undefined
      } finally {
        clearTimeout(timer)
        if (jumping.current === id) setWaiting(null)
      }
      if (!current() || !resolvedKey) return false
      options.onRevealed?.()
      if (!current()) return false
      const release = jumps.hold()
      activeHold.current = release
      try {
        return await settle(view, column, resolvedKey, options.instant ?? false, current)
      } finally {
        if (activeHold.current === release) activeHold.current = null
        release()
      }
    },
    [sessionId, viewport, content, jumps, settle, dismissFailure, releaseHold, t],
  )

  useEffect(() => {
    jumpRef.current = jumpTo
  }, [jumpTo])

  return { jumpTo, waiting }
}
