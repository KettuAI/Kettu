// Dragging one of Kettu's own windows on Windows from another device.
//
// Once the pointer starts to move a window, Windows holds that window's thread until the pointer
// has gone a few pixels further or half a second is over. The pointer of the device in control
// comes through this very thread, and so does its picture: both stood still. The program that
// captures the screen runs in a process of its own, so a push of the pointer from there ends the
// wait at once, and the pointer goes back to its place before anyone sees it.

import type { BrowserWindow } from 'electron'
import type { RemoteDesktopInputEvent } from '@shared/remote-desktop'

const WM_SYSCOMMAND = 0x0112
const WM_ENTERSIZEMOVE = 0x0231
/** The commands by which the pointer sizes a window, one for each edge, and moves it. */
const SC_SIZE_FIRST = 0xf001
const SC_SIZE_LAST = 0xf008
const SC_MOVE_BY_POINTER = 0xf012
/** Further than the pointer may tremble before Windows takes it for a drag, on a scaled screen too. */
const PUSH_PX = 16

/** The drag of the device in control, as far as its input tells. */
export class RemoteDrag {
  private held = false
  private at: { x: number; y: number } | null = null
  private pushed = 0

  constructor(private readonly send: (event: RemoteDesktopInputEvent) => void) {}

  noteInput(event: RemoteDesktopInputEvent): void {
    if (event.kind === 'mouseMoveRel') this.at = null
    if (event.kind !== 'mouseMove' && event.kind !== 'mouseButton') return
    if (event.x !== undefined && event.y !== undefined) this.at = { x: event.x, y: event.y }
    if (event.kind === 'mouseButton' && event.button === 'left') this.held = event.action === 'down'
  }

  /** A window of this process is about to follow the pointer. */
  start(): void {
    if (!this.held) return
    this.pushed = this.at && this.at.x > 0.5 ? -PUSH_PX : PUSH_PX
    this.send({ kind: 'mouseMoveRel', dx: this.pushed, dy: 0 })
  }

  /** It follows now. */
  settle(): void {
    if (this.pushed === 0) return
    this.send(
      this.at
        ? { kind: 'mouseMove', ...this.at }
        : { kind: 'mouseMoveRel', dx: -this.pushed, dy: 0 },
    )
    this.pushed = 0
  }
}

/** Tells `drag` when Windows starts to move or size `window` with the pointer. */
export function watchWindowDrag(
  window: Pick<BrowserWindow, 'hookWindowMessage'>,
  drag: Pick<RemoteDrag, 'start' | 'settle'>,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'win32') return
  window.hookWindowMessage(WM_SYSCOMMAND, (wParam) => {
    const command = wParam.readUInt32LE()
    const sizes = command >= SC_SIZE_FIRST && command <= SC_SIZE_LAST
    if (sizes || command === SC_MOVE_BY_POINTER) drag.start()
  })
  window.hookWindowMessage(WM_ENTERSIZEMOVE, () => drag.settle())
}
