// A simulator's frame from serve-sim's description of Xcode's device chrome: which pictures go
// where, back to front. Layout follows serve-sim's DeviceKitChrome (Apache-2.0, copyright 2026
// Evan Bacon and Expo):
// https://github.com/expo/expo-device-hub/blob/main/packages/serve-sim/packages/serve-sim/src/client/components/device-chrome-frame.tsx

import type { DeviceFrameRect } from '@shared/device-host'

export interface FramePlan {
  /** serve-sim's name for the chrome, which its picture requests take. */
  chrome: string
  width: number
  height: number
  screen: DeviceFrameRect
  radii: [number, number, number, number]
  body: DeviceFrameRect & { radius: number }
  images: Array<DeviceFrameRect & { image: string; button?: FrameButtonPlan }>
  /** Each pressable button's HID page and usage, by name; clients only name the button. */
  hid: Map<string, { page: number; usage: number }>
}

export interface FrameButtonPlan {
  name: string
  /** The picture's name while held. */
  down: string | null
  hover: { x: number; y: number }
}

const MAX_POINTS = 10_000
const MAX_IMAGES = 24
/** Points a body must be too large by to be taken in; less is rounding. */
const MIN_SPARE = 1
const NAME = /^[\w .+-]{1,96}$/

type Raw = Record<string, unknown>

function record(value: unknown): Raw | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Raw)
    : null
}

function points(value: unknown, min = 0): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= MAX_POINTS
    ? value
    : null
}

function rect(value: unknown): DeviceFrameRect | null {
  const raw = record(value)
  if (!raw) return null
  const x = points(raw.x, -MAX_POINTS)
  const y = points(raw.y, -MAX_POINTS)
  const width = points(raw.width)
  const height = points(raw.height)
  return x === null || y === null || width === null || height === null
    ? null
    : { x, y, width, height }
}

function name(value: unknown): string | null {
  return typeof value === 'string' && NAME.test(value) ? value : null
}

function hidCode(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff
    ? value
    : null
}

/** A rollover travel, as a part of the button's own size. */
function travel(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1 ? value : 0
}

/**
 * Takes in a body drawn for a larger screen, as the iPhone Air gets the Pro Max's, so its insets
 * lie evenly around the screen. Null when the body already fits.
 */
function fitBody(
  body: DeviceFrameRect,
  screen: DeviceFrameRect,
  insets: Raw | null,
): { body: DeviceFrameRect; screen: DeviceFrameRect; cut: { x: number; y: number } } | null {
  const left = points(insets?.left)
  const right = points(insets?.right)
  const top = points(insets?.top)
  const bottom = points(insets?.bottom)
  if (left === null || right === null || top === null || bottom === null) return null
  const spareX = body.width - left - right - screen.width
  const spareY = body.height - top - bottom - screen.height
  const cut = { x: spareX >= MIN_SPARE ? spareX : 0, y: spareY >= MIN_SPARE ? spareY : 0 }
  if (cut.x === 0 && cut.y === 0) return null
  return {
    body: { ...body, width: body.width - cut.x, height: body.height - cut.y },
    screen: {
      ...screen,
      x: cut.x > 0 ? body.x + left : screen.x,
      y: cut.y > 0 ? body.y + top : screen.y,
    },
    cut,
  }
}

/** The frame serve-sim describes, or null when it describes none or one this host cannot draw. */
export function framePlan(value: unknown): FramePlan | null {
  const chrome = record(value)
  if (!chrome) return null
  const id = name(chrome.identifier)
  const size = record(chrome.frame)
  const width = points(size?.width, 1)
  const height = points(size?.height, 1)
  const drawnBody = rect(chrome.body)
  const drawnScreen = rect(chrome.screen)
  if (!id || width === null || height === null || !drawnBody || !drawnScreen) return null
  const fitted = fitBody(drawnBody, drawnScreen, record(chrome.insets))
  const { body, screen, cut } = fitted ?? {
    body: drawnBody,
    screen: drawnScreen,
    cut: { x: 0, y: 0 },
  }

  const corners = record(chrome.screenCornerRadii)
  const radius = points(chrome.screenRadius) ?? 0
  const radii: [number, number, number, number] = corners
    ? [
        points(corners.topLeft) ?? radius,
        points(corners.topRight) ?? radius,
        points(corners.bottomRight) ?? radius,
        points(corners.bottomLeft) ?? radius,
      ]
    : [radius, radius, radius, radius]
  // Without its own radius, the body's corner follows the screen's around the bezel.
  const bodyRadius = points(chrome.outerCornerRadius) ?? radii[0] + screen.x - body.x

  const hid: FramePlan['hid'] = new Map()
  const buttons = (Array.isArray(chrome.buttons) ? chrome.buttons : []).flatMap((value) => {
    const button = record(value)
    const image = name(button?.image)
    const frame = rect(button?.frame)
    if (!button || !image || !frame) return []
    const picture: FramePlan['images'][number] = { ...frame, image }
    // A button past the right or bottom edge moves with that edge.
    if (frame.x + frame.width > drawnBody.x + drawnBody.width) picture.x -= cut.x
    if (frame.y + frame.height > drawnBody.y + drawnBody.height) picture.y -= cut.y
    // Only a button with a HID code can be pressed; Xcode draws the others still too.
    const buttonName = name(button.name)
    const page = hidCode(button.usagePage)
    const usage = hidCode(button.usage)
    if (buttonName && page !== null && usage !== null && !hid.has(buttonName)) {
      hid.set(buttonName, { page, usage })
      const hover = record(button.hover)
      picture.button = {
        name: buttonName,
        down: name(button.imageDown),
        hover: { x: travel(hover?.x), y: travel(hover?.y) },
      }
    }
    return [{ picture, onTop: button.onTop === true }]
  })

  // Buttons behind the body show only where they stick out past its edge.
  const images: FramePlan['images'] = buttons
    .filter((button) => !button.onTop)
    .map((button) => button.picture)
  const composite = name(chrome.compositeImage)
  const slice = record(chrome.slice)
  const corner = record(chrome.corner)
  // The slices keep the corners' shape at another size, which the whole picture would stretch.
  if (composite && !(fitted && slice && corner)) {
    images.push({ ...body, image: composite })
  } else if (slice && corner) {
    const cw = points(corner.width)
    const ch = points(corner.height)
    if (cw === null || ch === null) return null
    const midWidth = Math.max(body.width - cw * 2, 0)
    const midHeight = Math.max(body.height - ch * 2, 0)
    const right = body.x + body.width - cw
    const bottom = body.y + body.height - ch
    const pieces: Array<[unknown, DeviceFrameRect]> = [
      [slice.topLeft, { x: body.x, y: body.y, width: cw, height: ch }],
      [slice.topRight, { x: right, y: body.y, width: cw, height: ch }],
      [slice.bottomLeft, { x: body.x, y: bottom, width: cw, height: ch }],
      [slice.bottomRight, { x: right, y: bottom, width: cw, height: ch }],
      [slice.top, { x: body.x + cw, y: body.y, width: midWidth, height: ch }],
      [slice.bottom, { x: body.x + cw, y: bottom, width: midWidth, height: ch }],
      [slice.left, { x: body.x, y: body.y + ch, width: cw, height: midHeight }],
      [slice.right, { x: right, y: body.y + ch, width: cw, height: midHeight }],
    ]
    for (const [piece, area] of pieces) {
      const image = name(piece)
      if (!image) return null
      if (area.width > 0 && area.height > 0) images.push({ ...area, image })
    }
  } else {
    return null
  }
  for (const button of buttons) if (button.onTop) images.push(button.picture)
  if (images.length > MAX_IMAGES) return null
  return {
    chrome: id,
    width: width - cut.x,
    height: height - cut.y,
    screen,
    radii,
    body: { ...body, radius: bodyRadius },
    images,
    hid,
  }
}
