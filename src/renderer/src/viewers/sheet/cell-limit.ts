// A cell holds only so much text. What is typed past that stays in its open editor instead of being
// entered, and cells pasted with more are not written, so nothing is cut when the workbook is saved.

import {
  CanceledError,
  DOCS_NORMAL_EDITOR_UNIT_ID_KEY,
  ICommandService,
  IUniverInstanceService,
  UniverInstanceType,
  type DocumentDataModel,
  type ICellData,
  type IDisposable,
  type Nullable,
  type Univer,
} from '@univerjs/presets'
import {
  IEditorBridgeService,
  ISheetClipboardService,
  KeyCode,
  PREDEFINED_HOOK_NAME_PASTE,
  SetCellEditVisibleOperation,
  type IEditorBridgeServiceVisibleParam,
} from '@univerjs/preset-sheets-core'
import { cellName } from '@shared/artifact-sheet'
import { overCell, type OverCell } from '@shared/cell-edit'
import { richText } from './univer-data'

/** Text too long for a cell: open in the cell's editor, or pasted and not written. */
export interface Overlong extends OverCell {
  cell: string
  pasted: boolean
}

/** Pastes that leave the cells' text alone. */
const LOOKS_ONLY: readonly string[] = [
  PREDEFINED_HOOK_NAME_PASTE.SPECIAL_PASTE_FORMAT,
  PREDEFINED_HOOK_NAME_PASTE.SPECIAL_PASTE_COL_WIDTH,
]

/** What is typed in the open cell, when it is more than the cell holds. */
export function overlongTyping(univer: Univer): Overlong | null {
  const injector = univer.__getInjector()
  const editor = injector.get(IEditorBridgeService)
  const at = editor.getEditLocation()
  if (!at || !editor.isVisible().visible) return null
  const body = injector
    .get(IUniverInstanceService)
    .getUnit<DocumentDataModel>(DOCS_NORMAL_EDITOR_UNIT_ID_KEY, UniverInstanceType.UNIVER_DOC)
    ?.getBody()
  // An apostrophe typed first marks the rest as text and is not part of it.
  const typed = (richText({ p: { body } as ICellData['p'] }) ?? '').replace(/^'/, '')
  const over = overCell(typed)
  return over && { ...over, cell: cellName({ row: at.row, col: at.column }), pasted: false }
}

/**
 * Keeps text longer than a cell holds out of the cells; `tell` is given each that was kept out.
 * While `held`, the open cell stays open even once its text fits.
 */
export function limitCells(
  univer: Univer,
  held: () => boolean,
  tell: (over: Overlong) => void,
): IDisposable {
  const injector = univer.__getInjector()

  const closing = injector.get(ICommandService).beforeCommandExecuted((command) => {
    if (command.id !== SetCellEditVisibleOperation.id) return
    const params = command.params as IEditorBridgeServiceVisibleParam
    if (params.visible || params.keycode === KeyCode.ESC) return
    const over = overlongTyping(univer)
    if (!over && !held()) return
    if (over) tell(over)
    throw new CanceledError()
  })

  // The grid gathers what every hook writes before it writes any, so this stops the whole paste.
  const refuse = (row: number | undefined, col: number | undefined, text: string) => {
    const over = overCell(text)
    if (!over || row === undefined || col === undefined) return
    tell({ ...over, cell: cellName({ row, col }), pasted: true })
    throw new CanceledError()
  }
  const pasting = injector.get(ISheetClipboardService).addClipboardHook({
    id: 'kettu-cell-limit',
    onPastePlainText: ({ range }, text) => {
      refuse(range.rows[0], range.cols[0], text)
      return { redos: [], undos: [] }
    },
    onPasteCells: (_from, { range }, cells, { pasteType }) => {
      if (!LOOKS_ONLY.includes(pasteType)) {
        cells.forValue((row, col, cell: Nullable<ICellData>) => {
          refuse(
            range.rows[row],
            range.cols[col],
            cell?.f || (richText(cell || null) ?? `${cell?.v ?? ''}`),
          )
        })
      }
      return { redos: [], undos: [] }
    },
  })

  return {
    dispose: () => {
      closing.dispose()
      pasting.dispose()
    },
  }
}
