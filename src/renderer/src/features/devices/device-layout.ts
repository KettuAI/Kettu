import type { DeviceFrame as Frame, DeviceOrientation } from '@shared/device-host'

export type Size = { width: number; height: number }
export type Rect = Size & { x: number; y: number }
export type Body = Rect & { radius: number }

/** Bezel and screen corner of the plain frame, as parts of the screen's shorter side. */
const PLAIN_BEZEL = 0.045
const PLAIN_CORNER = 0.09

interface Layout {
  /** The upright device, in its own units. */
  width: number
  height: number
  screen: Rect
  radii: [number, number, number, number]
  /** Clockwise degrees the device is turned on screen. */
  turn: number
  /** The device without the buttons that stick out past it: what the light goes around. */
  body: Body
  /** No frame pictures: Kettu draws the body itself. */
  plain: boolean
}

/**
 * How far the device turns: a simulator's picture stays portrait when it rotates, as Simulator
 * shows it, while an Android picture already arrives turned.
 */
function turnOf(orientation: DeviceOrientation, picture: Size): number {
  if (picture.width > picture.height) return 0
  switch (orientation) {
    case 'landscape_left':
      return 90
    case 'landscape_right':
      return -90
    case 'portrait_upside_down':
      return 180
    default:
      return 0
  }
}

export function layoutOf(
  frame: Frame | null,
  picture: Size,
  orientation: DeviceOrientation,
): Layout {
  const turn = turnOf(orientation, picture)
  if (frame) {
    return {
      width: frame.width,
      height: frame.height,
      screen: frame.screen,
      radii: frame.radii,
      turn,
      // A host from before the body leaves the whole frame as the body.
      body: frame.body ?? {
        x: 0,
        y: 0,
        width: frame.width,
        height: frame.height,
        radius: frame.radii[0] + frame.screen.x,
      },
      plain: false,
    }
  }
  const short = Math.min(picture.width, picture.height)
  const bezel = short * PLAIN_BEZEL
  const corner = short * PLAIN_CORNER
  const width = picture.width + bezel * 2
  const height = picture.height + bezel * 2
  return {
    width,
    height,
    screen: { x: bezel, y: bezel, ...picture },
    radii: [corner, corner, corner, corner],
    turn,
    body: { x: 0, y: 0, width, height, radius: corner + bezel },
    plain: true,
  }
}

export function turned({ turn, width, height }: Layout): Size {
  return Math.abs(turn) === 90 ? { width: height, height: width } : { width, height }
}

/** The room the device takes as it is shown, in units of its own. */
export function shownSize(
  frame: Frame | null,
  picture: Size,
  orientation: DeviceOrientation,
): Size {
  return turned(layoutOf(frame, picture, orientation))
}
