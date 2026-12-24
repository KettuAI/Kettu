// How a canvas or a diagram brings something into sight: the smallest move that does, and none when
// it shows already.

/** Screen = canvas * z + (x, y), in CSS pixels of the view. */
export interface Camera {
  x: number
  y: number
  z: number
}

export interface Size {
  width: number
  height: number
}

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

/** The smallest move that brings `box` into view with `margin` screen pixels around it. */
export function reveal(camera: Camera, box: Box, view: Size, margin = 48): Camera {
  const left = box.x * camera.z + camera.x
  const top = box.y * camera.z + camera.y
  const right = left + box.width * camera.z
  const bottom = top + box.height * camera.z
  const shift = (start: number, end: number, size: number): number => {
    if (end - start > size - 2 * margin) return margin - start
    if (start < margin) return margin - start
    if (end > size - margin) return size - margin - end
    return 0
  }
  return {
    z: camera.z,
    x: camera.x + shift(left, right, view.width),
    y: camera.y + shift(top, bottom, view.height),
  }
}

/** Where the view is, and whether it still shows its page as it was fitted. */
export interface Sight {
  camera: Camera
  fitted: boolean
}

/**
 * `box` brought into the part of the view that `covered` leaves clear. A box in sight already moves
 * nothing: `sight` itself comes back, fitted or not. Any move lets go of the fit.
 */
export function bringIntoSight(
  sight: Sight,
  box: Box,
  view: Size,
  covered: { left: number; right: number; top: number },
): Sight {
  const { left, right, top } = covered
  const { x, y, z } = sight.camera
  const room = {
    width: Math.max(1, view.width - left - right),
    height: Math.max(1, view.height - top),
  }
  const from = { x: x - left, y: y - top, z }
  const to = reveal(from, box, room)
  // A fit's outer frames end at the very margin, give or take what rounding leaves.
  if (Math.abs(to.x - from.x) < 0.5 && Math.abs(to.y - from.y) < 0.5) return sight
  return { camera: { x: to.x + left, y: to.y + top, z }, fitted: false }
}
