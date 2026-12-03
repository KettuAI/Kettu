// The small bar over a table while the caret is in it: add and remove rows and columns, and align
// the column the caret is in, which Markdown keeps for the whole column.

import { useEffect, useState } from 'react'
import type { Editor } from '@tiptap/react'
import {
  Delete02Icon,
  DeleteColumnIcon,
  DeleteRowIcon,
  InsertColumnLeftIcon,
  InsertColumnRightIcon,
  InsertRowDownIcon,
  InsertRowUpIcon,
  TextAlignCenterIcon,
  TextAlignLeftIcon,
  TextAlignRightIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { CellSelection } from '@tiptap/pm/tables'

type Align = 'left' | 'center' | 'right'
type TableAction =
  | 'rowAbove'
  | 'rowBelow'
  | 'columnLeft'
  | 'columnRight'
  | 'alignLeft'
  | 'alignCenter'
  | 'alignRight'
  | 'deleteRow'
  | 'deleteColumn'
  | 'deleteTable'

/** Every cell of the caret's column aligned the same, as Markdown writes it. */
function alignColumn(editor: Editor, align: Align): void {
  const { state } = editor
  const $cell = state.selection.$from
  let depth = $cell.depth
  while (depth > 0 && !['tableCell', 'tableHeader'].includes($cell.node(depth).type.name)) depth--
  if (depth <= 0) return
  const column = $cell.index(depth - 1)
  const table = $cell.node(depth - 2)
  const tableStart = $cell.start(depth - 2)
  const tr = state.tr
  table.forEach((row, rowOffset) => {
    let cellOffset = 0
    row.forEach((cell, _o, index) => {
      if (index === column) {
        const pos = tableStart + rowOffset + 1 + cellOffset
        tr.setNodeMarkup(pos, undefined, { ...cell.attrs, align })
      }
      cellOffset += cell.nodeSize
    })
  })
  editor.view.dispatch(tr)
  editor.view.focus()
}

export function TableBar({ editor }: { editor: Editor }) {
  const { t } = useTranslation('viewers')
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null)
  useEffect(() => {
    let frame = 0
    const read = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (!editor.isEditable || !editor.isActive('table')) return setPlace(null)
        const { $from } = editor.state.selection
        let depth = $from.depth
        while (depth > 0 && $from.node(depth).type.name !== 'table') depth--
        const dom = depth > 0 ? editor.view.nodeDOM($from.before(depth)) : null
        if (!(dom instanceof HTMLElement)) return setPlace(null)
        const rect = dom.getBoundingClientRect()
        setPlace({ top: rect.top + window.scrollY - 42, left: rect.left + window.scrollX })
      })
    }
    editor.on('selectionUpdate', read)
    editor.on('transaction', read)
    return () => {
      cancelAnimationFrame(frame)
      editor.off('selectionUpdate', read)
      editor.off('transaction', read)
    }
  }, [editor])
  if (!place) return null
  const run = (go: (chain: ReturnType<Editor['chain']>) => ReturnType<Editor['chain']>) =>
    go(editor.chain().focus()).run()
  const button = (key: TableAction, icon: IconSvgElement, onClick: () => void) => (
    <button
      key={key}
      type="button"
      className="kd-tbar__btn"
      title={t(`document.table.${key}`)}
      aria-label={t(`document.table.${key}`)}
      onClick={onClick}
    >
      <HugeiconsIcon icon={icon} size={16} strokeWidth={1.9} />
    </button>
  )
  // A whole table selected keeps its alignment buttons to the caret's column.
  const cells = editor.state.selection instanceof CellSelection
  return (
    <div
      role="toolbar"
      aria-label={t('document.table.label')}
      className="kd-tbar"
      style={{ top: Math.max(4, place.top), left: place.left }}
      onMouseDown={(event) => event.preventDefault()}
    >
      {button('rowAbove', InsertRowUpIcon, () => run((c) => c.addRowBefore()))}
      {button('rowBelow', InsertRowDownIcon, () => run((c) => c.addRowAfter()))}
      {button('columnLeft', InsertColumnLeftIcon, () => run((c) => c.addColumnBefore()))}
      {button('columnRight', InsertColumnRightIcon, () => run((c) => c.addColumnAfter()))}
      <span className="kd-vsep" aria-hidden />
      {!cells && (
        <>
          {button('alignLeft', TextAlignLeftIcon, () => alignColumn(editor, 'left'))}
          {button('alignCenter', TextAlignCenterIcon, () => alignColumn(editor, 'center'))}
          {button('alignRight', TextAlignRightIcon, () => alignColumn(editor, 'right'))}
          <span className="kd-vsep" aria-hidden />
        </>
      )}
      {button('deleteRow', DeleteRowIcon, () => run((c) => c.deleteRow()))}
      {button('deleteColumn', DeleteColumnIcon, () => run((c) => c.deleteColumn()))}
      {button('deleteTable', Delete02Icon, () => run((c) => c.deleteTable()))}
    </div>
  )
}
