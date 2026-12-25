import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { holdWhole } from './markdown/chunk-window'

/** The agent message of an entry in a thread's column, while it is drawn. */
export function messageOf(column: HTMLElement, entryId: string): HTMLElement | null {
  return column.querySelector<HTMLElement>(
    `[data-agent-message][data-entry-id="${CSS.escape(entryId)}"]`,
  )
}

/**
 * Calls `place` on the next frame, and again whenever the text of the column `layer` lies over
 * moved or was replaced, as by streaming, a page rendered or a reflow. `find` gives a message whole,
 * since a passage is found by its offsets in all of its text.
 */
export function followColumn(
  layer: HTMLElement,
  place: (find: (entryId: string) => HTMLElement | null, origin: DOMRect) => void,
): () => void {
  const column = layer.parentElement
  if (!column) return () => {}
  let frame = 0
  const held = new Map<HTMLElement, () => void>()
  const find = (entryId: string): HTMLElement | null => {
    const message = messageOf(column, entryId)
    if (message && !held.has(message)) held.set(message, holdWhole(message))
    return message
  }
  const run = (): void => {
    frame = 0
    for (const [message, release] of held) {
      if (message.isConnected) continue
      release()
      held.delete(message)
    }
    place(find, column.getBoundingClientRect())
  }
  const schedule = (): void => {
    if (!frame) frame = requestAnimationFrame(run)
  }
  schedule()
  const mutations = new MutationObserver((records) => {
    // What lies over the text, such as a passage's number, moves nothing in it.
    if (records.some(({ target }) => !isMark(target))) schedule()
  })
  mutations.observe(column, { childList: true, subtree: true, characterData: true })
  const resizeDefer = createShellResizeDeferrer(column, schedule)
  const sizes = new ResizeObserver(() => {
    if (!resizeDefer.defer()) schedule()
  })
  sizes.observe(column)
  return () => {
    cancelAnimationFrame(frame)
    for (const release of held.values()) release()
    resizeDefer.dispose()
    mutations.disconnect()
    sizes.disconnect()
  }
}

const isMark = (target: Node): boolean =>
  (target instanceof Element ? target : target.parentElement)?.closest('.ks-reply-marks') != null
