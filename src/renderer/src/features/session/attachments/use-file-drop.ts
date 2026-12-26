import { useRef, useState, type DragEvent } from 'react'
import { emitAppEvent } from '@renderer/app/events'
import { droppedFiles } from '@renderer/features/files/upload'
import { addPictureTo, draggedPicture } from '../media/picture-source'

/** Whether the pointer is over a composer: its box, or the cards and notices on top of it. */
const overComposer = (event: DragEvent) =>
  event.target instanceof Element && !!event.target.closest('.kettu-composer, .ui-ccc')

/** Whether a drag carries files, so dragging text into the box works as before. */
const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files')

/**
 * Files and folders dropped anywhere on a column go to the composer of `draft`, a session's or New
 * session's; null takes no drop. When `options.disabled` is true, file drops are refused without
 * showing the drop overlay (and default navigation on web is still prevented). Drag events fire on
 * each element the pointer crosses, so a count of entries tells when it has left.
 *
 * A picture dragged out of a message is taken over the composer only: it starts inside the column,
 * where a drag let go too soon must do nothing.
 */
export function useFileDrop(
  draft: string | null,
  starting: boolean,
  options?: { disabled?: boolean; onRejected?: () => void },
) {
  const [over, setOver] = useState(false)
  const depth = useRef(0)
  const leave = () => {
    depth.current = 0
    setOver(false)
  }
  if (!draft) return { over: false, handlers: {} }
  /** Handles the drag of a message's picture; false for any other drag. */
  const movePicture = (event: DragEvent): boolean => {
    if (!draggedPicture(event.dataTransfer)) return false
    const taken = overComposer(event)
    setOver(taken && !options?.disabled)
    if (taken) {
      event.preventDefault()
      event.dataTransfer.dropEffect = starting ? 'none' : 'copy'
    }
    return true
  }
  const dropPicture = (event: DragEvent): boolean => {
    const picture = draggedPicture(event.dataTransfer)
    if (!picture) return false
    leave()
    if (!overComposer(event)) return true
    event.preventDefault()
    if (options?.disabled) options.onRejected?.()
    else if (!starting) addPictureTo(draft, picture)
    return true
  }
  if (options?.disabled) {
    return {
      over: false,
      handlers: {
        onDragEnter: (event: DragEvent) => {
          if (movePicture(event)) return
          if (!carriesFiles(event)) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'none'
        },
        onDragOver: (event: DragEvent) => {
          if (movePicture(event)) return
          if (!carriesFiles(event)) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'none'
        },
        onDrop: (event: DragEvent) => {
          if (dropPicture(event)) return
          if (!carriesFiles(event)) return
          event.preventDefault()
          leave()
          options.onRejected?.()
        },
      },
    }
  }
  return {
    over,
    handlers: {
      onDragEnter: (event: DragEvent) => {
        if (movePicture(event)) return
        if (!carriesFiles(event)) return
        event.preventDefault()
        depth.current += 1
        setOver(true)
      },
      onDragOver: (event: DragEvent) => {
        if (movePicture(event)) return
        if (!carriesFiles(event)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = starting ? 'none' : 'copy'
      },
      onDragLeave: (event: DragEvent) => {
        if (draggedPicture(event.dataTransfer)) {
          const to = event.relatedTarget
          if (!(to instanceof Node && event.currentTarget.contains(to))) setOver(false)
          return
        }
        if (!carriesFiles(event)) return
        depth.current = Math.max(0, depth.current - 1)
        if (depth.current === 0) setOver(false)
      },
      onDrop: (event: DragEvent) => {
        if (dropPicture(event)) return
        if (!carriesFiles(event)) return
        event.preventDefault()
        leave()
        if (starting) return
        // Read FileSystemEntry flags synchronously inside drop before the DataTransfer expires.
        const items = droppedFiles(event.dataTransfer)
        emitAppEvent({
          kind: 'drop-attachments',
          draft,
          files: items.map((item) => item.file),
          items,
        })
      },
    },
  }
}
