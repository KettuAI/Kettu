import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import type { PullRequestDiscussionThread } from '@shared/git-discussions'

/**
 * The review threads of a side-by-side diff across its whole width. The diff draws its two sides
 * apart, so a thread on a line of one would have half the room: there, the diff keeps an empty
 * slot of the thread's height under the line, and the thread is drawn over both sides at the
 * slot's place, over what holds the diff. `placeRef` is set to what lays them out now, for the diff
 * to call once it is drawn.
 */
export function SpanningNotes({
  threads,
  renderNote,
  ping,
  placeRef,
}: {
  threads: readonly PullRequestDiscussionThread[]
  renderNote: (thread: PullRequestDiscussionThread) => ReactNode
  ping?: () => void
  placeRef: RefObject<(() => void) | null>
}) {
  const layer = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    // What holds the diff is taken from the layer: a parent's ref is still unset when the effects
    // of children mounted with it run, so a diff and its threads shown at once were never laid out.
    const over = layer.current
    const root = over?.parentElement
    if (!over || !root) return
    let frame = 0
    const layOut = () => {
      if (frame) cancelAnimationFrame(frame)
      frame = 0
      const notes = [...over.children].filter((node) => node instanceof HTMLElement)
      const slots = notes.map((note) =>
        root.querySelector<HTMLElement>(
          `[data-ref-slot="${CSS.escape(note.dataset.refThread ?? '')}"]`,
        ),
      )
      // Reads and writes are kept apart, so a pass lays the page out twice however many threads.
      const heights = notes.map((note) => `${note.offsetHeight}px`)
      slots.forEach((slot, index) => {
        if (slot && slot.style.height !== heights[index]) slot.style.height = heights[index]
      })
      const top = over.getBoundingClientRect().top
      const places = slots.map((slot) =>
        slot?.isConnected && slot.getClientRects().length > 0
          ? Math.round(slot.getBoundingClientRect().top - top)
          : null,
      )
      notes.forEach((note, index) => {
        const place = places[index]
        if (place == null) {
          note.style.visibility = 'hidden'
          return
        }
        note.style.transform = `translateY(${place}px)`
        note.style.visibility = 'visible'
      })
    }
    const later = () => {
      if (!frame) frame = requestAnimationFrame(layOut)
    }
    placeRef.current = layOut
    layOut()
    // The diff growing, a thread folding, and the slots coming or going all move the threads.
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(later)
    sizes?.observe(root)
    for (const note of over.children) sizes?.observe(note)
    const slots = new MutationObserver(later)
    slots.observe(root, { childList: true, subtree: true })
    return () => {
      if (placeRef.current === layOut) placeRef.current = null
      cancelAnimationFrame(frame)
      sizes?.disconnect()
      slots.disconnect()
    }
  }, [threads, placeRef])

  return (
    <div ref={layer} className="kg-ref-over">
      {threads.map((thread) => (
        <div
          key={thread.id}
          className="kg-ref-note kg-ref-note--over"
          data-ref-thread={thread.id}
          ref={ping}
        >
          {renderNote(thread)}
        </div>
      ))}
    </div>
  )
}
