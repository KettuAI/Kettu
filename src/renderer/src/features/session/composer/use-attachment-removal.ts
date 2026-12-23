import { useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { AttachmentRemovalKey } from '@shared/composer-attachments'
import { formatShortcut } from '@renderer/lib/platform'
import type { DraftAttachment } from '@renderer/stores/attachments'
import { commitRemovals, removeAttachmentForUndo, undoRemoval } from './attachments'
import type { ComposerEditorHandle } from './editor'
import { useStableCallback } from './use-stable-callback'

interface Removal {
  key: string
  index: number
  /** How many text edits could be undone when it was removed, so undo takes both newest first. */
  depth: number
}

/**
 * Removing attachments, from their row or with Backspace from an empty box, where the first press
 * selects one and the second removes it. Mod+Z brings it back with its record until the message
 * goes or the box does.
 */
export function useAttachmentRemoval(
  draft: string,
  editor: RefObject<ComposerEditorHandle | null>,
  onError: (message: string) => void,
) {
  const { t } = useTranslation('composer')
  const [selected, setSelected] = useState<string | null>(null)
  // The same, for a key pressed before the last one has rendered.
  const picked = useRef<string | null>(null)
  const pick = (key: string | null) => {
    picked.current = key
    setSelected(key)
  }
  /** What a screen reader is told of the last press. */
  const [notice, setNotice] = useState('')
  const removals = useRef<Removal[]>([])
  const [removalKey] = useState(() => new AttachmentRemovalKey())

  const clear = useStableCallback(() => {
    if (picked.current === null) return
    pick(null)
    setNotice('')
  })
  const select = useStableCallback((item: DraftAttachment) => {
    pick(item.key)
    setNotice(t('attachments.announceSelected', { name: item.name }))
  })
  const remove = useStableCallback((item: DraftAttachment) => {
    pick(null)
    const index = removeAttachmentForUndo(draft, item.key)
    if (index === null) return
    removals.current.push({ key: item.key, index, depth: editor.current?.undoMark() ?? 0 })
    setNotice(
      t('attachments.announceRemovedUndo', { name: item.name, keys: formatShortcut('Mod+Z') }),
    )
  })
  /** The key of what came back, `full` when there is no room for it, or null with none to undo. */
  const takeBack = (depth: number): { key: string } | 'full' | null => {
    for (;;) {
      const last = removals.current.at(-1)
      if (!last || last.depth < depth) return null
      const result = undoRemoval(draft, last.key, last.index)
      if (result === 'full') {
        onError(t('attachments.limit'))
        return 'full'
      }
      removals.current.pop()
      // The tray says what came back, as it says what is added.
      if (result === 'restored') {
        setNotice('')
        return { key: last.key }
      }
    }
  }
  const undo = useStableCallback((depth: number): boolean => takeBack(depth) !== null)
  /** Undoes the newest removal whatever was typed since, for Mod+Z in the row of attachments. */
  const undoLast = useStableCallback((): string | null => {
    const back = takeBack(0)
    return back === null || back === 'full' ? null : back.key
  })

  useEffect(
    () => () => {
      removals.current = []
      commitRemovals(draft)
    },
    [draft],
  )

  // A press anywhere else, or leaving the window, drops the selection.
  useEffect(() => {
    if (selected === null) return
    document.addEventListener('pointerdown', clear, true)
    window.addEventListener('blur', clear)
    return () => {
      document.removeEventListener('pointerdown', clear, true)
      window.removeEventListener('blur', clear)
    }
  }, [selected, clear])

  const selectedNow = useStableCallback(() => picked.current)

  return { selected, selectedNow, notice, removalKey, clear, select, remove, undo, undoLast }
}
