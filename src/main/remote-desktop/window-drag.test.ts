import { describe, expect, it } from 'vitest'
import type { RemoteDesktopInputEvent } from '@shared/remote-desktop'
import { RemoteDrag, watchWindowDrag } from './window-drag'

const press = { kind: 'mouseButton', button: 'left', action: 'down' } as const

function setUp(platform: NodeJS.Platform = 'win32') {
  const sent: RemoteDesktopInputEvent[] = []
  const drag = new RemoteDrag((event) => void sent.push(event))
  const hooks = new Map<number, (wParam: Buffer, lParam: Buffer) => void>()
  watchWindowDrag(
    { hookWindowMessage: (message, callback) => void hooks.set(message, callback) },
    drag,
    platform,
  )
  const message = (id: number, wParam = 0): void => {
    const buffer = Buffer.alloc(8)
    buffer.writeUInt32LE(wParam)
    hooks.get(id)?.(buffer, Buffer.alloc(8))
  }
  return { sent, drag, hooks, message }
}

describe('dragging a window of this process from another device', () => {
  it('pushes the pointer as the drag starts, and puts it back', () => {
    const { sent, drag, message } = setUp()
    drag.noteInput({ ...press, x: 0.2, y: 0.1 })
    drag.noteInput({ kind: 'mouseMove', x: 0.21, y: 0.1 })
    message(0x0112, 0xf012)
    message(0x0231)
    message(0x0231)
    expect(sent).toEqual([
      { kind: 'mouseMoveRel', dx: 16, dy: 0 },
      { kind: 'mouseMove', x: 0.21, y: 0.1 },
    ])
  })

  it('pushes away from the edge, and back by as much without a position', () => {
    const { sent, drag, message } = setUp()
    drag.noteInput({ ...press, x: 0.99, y: 0.1 })
    message(0x0112, 0xf002)
    message(0x0231)
    drag.noteInput({ kind: 'mouseMoveRel', dx: 3, dy: 0 })
    message(0x0112, 0xf012)
    message(0x0231)
    expect(sent.map((event) => ('dx' in event ? event.dx : event.kind))).toEqual([
      -16,
      'mouseMove',
      16,
      -16,
    ])
  })

  it('leaves alone what this computer’s own user does, and other commands', () => {
    const { sent, drag, message } = setUp()
    message(0x0112, 0xf012)
    message(0x0231)
    drag.noteInput(press)
    message(0x0112, 0xf030)
    drag.noteInput({ ...press, action: 'up' })
    message(0x0112, 0xf012)
    expect(sent).toEqual([])
    expect(setUp('darwin').hooks.size).toBe(0)
  })
})
