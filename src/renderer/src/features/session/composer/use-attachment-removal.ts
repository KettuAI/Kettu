import { useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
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
 * Removing attachments with Backspace from an empty box: the first press selects one, the second
 * removes it, and Mod+Z brings it back with its record until the message goes or the box does.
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
  const undo = useStableCallback((depth: number): boolean => {
    for (;;) {
      const last = removals.current.at(-1)
      if (!last || last.depth < depth) return false
      const result = undoRemoval(draft, last.key, last.index)
      if (result === 'full') {
        onError(t('attachments.limit'))
        return true
      }
      removals.current.pop()
      // The tray says what came back, as it says what is added.
      if (result === 'restored') {
        setNotice('')
        return true
      }
    }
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

  return { selected, selectedNow, notice, clear, select, remove, undo }
}
