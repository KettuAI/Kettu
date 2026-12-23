// Cells whose text is too long to lay out each time they are selected. Selecting a cell has the
// grid lay its text out in a hidden editor, which takes seconds for tens of thousands of
// characters, so such a cell gives that editor no text until someone opens it.

import {
  CanceledError,
  ICommandService,
  type ICellData,
  type IDisposable,
  type Nullable,
  type Univer,
} from '@univerjs/presets'
import {
  BEFORE_CELL_EDIT,
  DeviceInputEventType,
  IEditorBridgeService,
  KeyCode,
  SetCellEditVisibleOperation,
  SheetInterceptorService,
  type IEditorBridgeServiceVisibleParam,
} from '@univerjs/preset-sheets-core'

/** The longest text laid out as soon as its cell is selected. */
const LAID_OUT_CHARS = 8_192

function isLong(cell: Nullable<ICellData>): boolean {
  if (!cell) return false
  // The editor shows a formula rather than its result.
  if (cell.f || cell.si) return (cell.f?.length ?? 0) > LAID_OUT_CHARS
  const text = cell.p?.body?.dataStream ?? cell.v
  return typeof text === 'string' && text.length > LAID_OUT_CHARS
}

/** Typing over a cell or clearing it starts from an empty editor, whatever the cell held. */
function startsEmpty(params: IEditorBridgeServiceVisibleParam): boolean {
  return params.eventType === DeviceInputEventType.Keyboard && params.keycode !== KeyCode.F2
}

/**
 * Leaves long cells out of the hidden editor until they are opened. `opening` is told when such a
 * cell's text is about to be laid out and when that is done.
 */
export function deferLongCells(
  univer: Univer,
  editable: () => boolean,
  opening: (now: boolean) => void,
): IDisposable {
  const injector = univer.__getInjector()
  const commands = injector.get(ICommandService)
  const editor = injector.get(IEditorBridgeService)
  /** The editor holds no text for the selected cell, though the cell has some. */
  let left = false
  let laying = false
  let frame = 0

  const stopReading = injector
    .get(SheetInterceptorService)
    .writeCellInterceptor.intercept(BEFORE_CELL_EDIT, {
      priority: 1_000,
      handler: (cell, location, next) => {
        left = !laying && isLong(location.origin)
        return left ? { ...cell, v: '', p: null, f: null, si: null } : next(cell)
      },
    })

  const layOut = () => {
    laying = true
    try {
      editor.refreshEditCellState()
    } finally {
      laying = false
    }
  }

  const beforeCommand = commands.beforeCommandExecuted((command) => {
    if (command.id !== SetCellEditVisibleOperation.id || !left || !editable()) return
    const params = command.params as IEditorBridgeServiceVisibleParam
    if (!params.visible || startsEmpty(params)) return
    const at = editor.getEditLocation()
    if (!at) return
    cancelAnimationFrame(frame)
    opening(true)
    // The layout blocks the page, so the notice is painted first.
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        try {
          const now = editor.getEditLocation()
          const same = now?.sheetId === at.sheetId && now.row === at.row && now.column === at.column
          // Someone moved on or began to type while the notice was painted.
          if (!same || !editable() || editor.isVisible().visible) return
          layOut()
          commands.syncExecuteCommand(SetCellEditVisibleOperation.id, params)
        } finally {
          opening(false)
        }
      })
    })
    throw new CanceledError()
  })

  return {
    dispose: () => {
      cancelAnimationFrame(frame)
      stopReading()
      beforeCommand.dispose()
    },
  }
}
