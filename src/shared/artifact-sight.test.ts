import { describe, expect, it } from 'vitest'
import { bringIntoSight, type Box, type Sight } from './artifact-sight'

const VIEW = { width: 1158, height: 820 }
const CLEAR = { left: 0, right: 0, top: 0 }
const HISTORY = { left: 0, right: 332, top: 0 }
/** Seven phone frames in a row, wider than the view. */
const FRAMES = Array.from({ length: 7 }, (_, i): Box => ({
  x: i * 477,
  y: 0,
  width: 390,
  height: 700,
}))

/** The row fitted to a view: its outer frames end 48 px from the view's edges. */
function fit(width: number): Sight {
  return { camera: { x: 48, y: 96, z: (width - 96) / (6 * 477 + 390) }, fitted: true }
}
const fitted = fit(VIEW.width)

describe('bringing a frame into sight', () => {
  it('keeps the fit when the frame shows already, at every width', () => {
    for (let width = 750; width <= 1500; width++) {
      const at = fit(width)
      for (const frame of FRAMES) {
        expect(bringIntoSight(at, frame, { ...VIEW, width }, CLEAR)).toBe(at)
      }
    }
  })

  it('leaves a view the user moved as it is, too', () => {
    const moved = { ...fitted, fitted: false }
    expect(bringIntoSight(moved, FRAMES[3]!, VIEW, CLEAR)).toBe(moved)
  })

  it('moves to a frame under a card, which lets go of the fit', () => {
    const last = FRAMES.at(-1)!
    const next = bringIntoSight(fitted, last, VIEW, HISTORY)
    expect(next.fitted).toBe(false)
    expect(next.camera.z).toBe(fitted.camera.z)
    const right = (last.x + last.width) * next.camera.z + next.camera.x
    expect(right).toBeCloseTo(VIEW.width - HISTORY.right - 48)
  })

  it('moves to a frame out of sight, which lets go of the fit', () => {
    const below = { ...FRAMES[0]!, y: 4000 }
    const next = bringIntoSight(fitted, below, VIEW, CLEAR)
    expect(next.fitted).toBe(false)
    expect(next.camera.y).toBeLessThan(fitted.camera.y)
  })
})
