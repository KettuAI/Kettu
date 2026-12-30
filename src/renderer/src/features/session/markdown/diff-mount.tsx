import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useFindStore } from '@renderer/stores/find'
import { useLinkSessionId } from '../open-link'
import type { DiffProps } from './index'

const MARGIN = 700

const lines = (text: string | null): number =>
  text ? text.split('\n').length - Number(text.endsWith('\n')) : 0

/** Keep the expensive diff subtree out of distant thread entries until it is needed. */
export function DiffMount({ children, ...diff }: DiffProps & { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [mounted, setMounted] = useState(false)
  const sessionId = useLinkSessionId()
  const finding = useFindStore((s) => sessionId !== null && !!s.shown[sessionId])
  const rows = useMemo(
    () =>
      Math.max(
        1,
        diff.hunks
          ? diff.hunks.reduce((sum, hunk) => sum + lines(hunk.oldText) + lines(hunk.newText), 0)
          : lines(diff.oldText) + lines(diff.newText),
      ),
    [diff.hunks, diff.oldText, diff.newText],
  )

  useLayoutEffect(() => {
    const element = ref.current
    if (!element || mounted) return
    const root = element.closest('[data-slot="message-scroller-viewport"]')
    // Other Diff consumers keep mounting eagerly; only the thread defers them.
    if (finding || !root || typeof IntersectionObserver === 'undefined') {
      setMounted(true)
      return
    }
    const box = element.getBoundingClientRect()
    const view = root.getBoundingClientRect()
    // Before paint, rather than waiting for the observer's first asynchronous delivery.
    if (box.bottom >= view.top - MARGIN && box.top <= view.bottom + MARGIN) {
      setMounted(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setMounted(true)
          observer.disconnect()
        }
      },
      { root, rootMargin: `${MARGIN}px 0px` },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [mounted, finding])

  const draw = mounted || finding
  return (
    <div
      ref={ref}
      data-diff-placeholder={draw ? undefined : ''}
      style={draw ? undefined : { height: `calc(${rows} * var(--code-line-height))` }}
    >
      {draw ? children : null}
    </div>
  )
}
