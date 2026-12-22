import { describe, expect, it } from 'vitest'
import { framePlan } from './frame'

const button = (name: string, image: string, x: number, y: number, height: number) => ({
  name,
  image,
  imageDown: `${image} Dn`,
  onTop: false,
  frame: { x, y, width: 16, height },
  hover: { x: x < 100 ? -0.3125 : 0.3125, y: 0 },
  usagePage: 12,
  usage: y,
})

/** serve-sim's answer for the chrome the iPhone Air shares with the Pro Max. */
const phone12 = (screen: { x: number; y: number; width: number; height: number }) => ({
  identifier: 'phone12',
  frame: { width: 492, height: 990 },
  body: { x: 9, y: 0, width: 474, height: 990 },
  screen,
  insets: { top: 18, left: 18, bottom: 18, right: 18 },
  outerCornerRadius: 80,
  screenRadius: 62,
  compositeImage: 'PhoneComposite',
  slice: {
    topLeft: 'Phone TL',
    top: 'Phone Top',
    topRight: 'Phone TR',
    right: 'Phone Right',
    bottomRight: 'Phone BR',
    bottom: 'Phone Base',
    bottomLeft: 'Phone BL',
    left: 'Phone Left',
  },
  corner: { width: 110, height: 110 },
  buttons: [
    button('action', 'Mute BTN', 4, 180, 34),
    button('volume-up', 'Vol BTN', 4, 268, 64),
    button('power', 'X_Power BTN', 470, 293, 101),
  ],
})

const air = phone12({ x: 36, y: 39, width: 420, height: 912 })
const proMax = phone12({ x: 26, y: 17, width: 440, height: 956 })

const area = (plan: ReturnType<typeof framePlan>, image: string) => {
  const found = plan?.images.find((each) => each.image === image)
  return found && { x: found.x, y: found.y, width: found.width, height: found.height }
}

describe('framePlan', () => {
  it('fits a body drawn for a larger screen evenly around the iPhone Air', () => {
    const plan = framePlan(air)!
    expect(plan.body).toEqual({ x: 9, y: 0, width: 456, height: 948, radius: 80 })
    expect(plan.screen).toEqual({ x: 27, y: 18, width: 420, height: 912 })
    expect({ width: plan.width, height: plan.height }).toEqual({ width: 474, height: 948 })
    // The right-hand button moves with its edge; the left-hand ones stay.
    expect(area(plan, 'X_Power BTN')).toEqual({ x: 452, y: 293, width: 16, height: 101 })
    expect(area(plan, 'Mute BTN')).toEqual({ x: 4, y: 180, width: 16, height: 34 })
    // Drawn from the slices, so the corners keep their shape.
    expect(area(plan, 'PhoneComposite')).toBeUndefined()
    expect(area(plan, 'Phone BR')).toEqual({ x: 355, y: 838, width: 110, height: 110 })
  })

  it('stretches the whole picture when the chrome has no slices', () => {
    const plan = framePlan({ ...air, slice: undefined, corner: null })
    expect(area(plan, 'PhoneComposite')).toEqual({ x: 9, y: 0, width: 456, height: 948 })
  })

  it('leaves a Pro Max as serve-sim describes it', () => {
    const plan = framePlan(proMax)!
    expect(plan.body).toEqual({ ...proMax.body, radius: 80 })
    expect(plan.screen).toEqual(proMax.screen)
    expect({ width: plan.width, height: plan.height }).toEqual(proMax.frame)
    expect(plan.images.map(({ image }) => image)).toEqual([
      'Mute BTN',
      'Vol BTN',
      'X_Power BTN',
      'PhoneComposite',
    ])
    expect(area(plan, 'X_Power BTN')).toEqual({ x: 470, y: 293, width: 16, height: 101 })
    expect(area(plan, 'PhoneComposite')).toEqual(proMax.body)
  })

  it('leaves an iPhone 17e, whose sliced body already fits, as it is', () => {
    const plain = {
      ...proMax,
      identifier: 'phone13',
      frame: { width: 452, height: 888 },
      body: { x: 9, y: 0, width: 434, height: 888 },
      screen: { x: 31, y: 22, width: 390, height: 844 },
      insets: { top: 22, left: 22, bottom: 22, right: 22 },
      outerCornerRadius: 68,
      compositeImage: null,
      buttons: [button('power', 'X_Power BTN', 430, 262, 101)],
    }
    const plan = framePlan(plain)!
    expect(plan.body).toEqual({ ...plain.body, radius: 68 })
    expect(plan.screen).toEqual(plain.screen)
    expect({ width: plan.width, height: plan.height }).toEqual(plain.frame)
    expect(area(plan, 'X_Power BTN')).toEqual({ x: 430, y: 262, width: 16, height: 101 })
    expect(area(plan, 'Phone BR')).toEqual({ x: 333, y: 778, width: 110, height: 110 })
  })
})
