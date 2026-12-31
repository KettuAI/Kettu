import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { holdBeat } from '@renderer/lib/beat'
import { followCaret } from '@renderer/lib/caret-beat'

const usualBlink = vi.fn<() => Promise<number | null>>()
let tellChange: (ms: number | null) => void = () => {}
const onUsualBlinkChanged = (listener: typeof tellChange): (() => void) => {
  tellChange = listener
  return () => {}
}
/** What the app animates of the focused field, by property. */
const animated: string[] = []
let release: (() => void) | undefined
let following = false

// happy-dom does not know the property.
Object.defineProperty(globalThis, 'CSS', { value: { supports: () => true } })

beforeEach(() => {
  Object.assign(window.kettu, { caret: { usualBlink, onUsualBlinkChanged } })
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  const field = document.createElement('input')
  field.animate = (frames) => {
    animated.push(...Object.keys(frames ?? {}))
    return { cancel: () => animated.splice(0) } as unknown as Animation
  }
  document.body.append(field)
  field.focus()
  if (!following) followCaret()
  following = true
})

afterEach(() => {
  release?.()
  document.body.replaceChildren()
  animated.length = 0
  vi.restoreAllMocks()
})

const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 20))

// Main answers null both for a caret that does not blink and for one at another rate, which
// src/main/caret-blink.test.ts tells apart.
it("leaves the browser's caret alone unless the system blinks it as usual", async () => {
  usualBlink.mockResolvedValue(null)
  release = holdBeat()
  await settle()
  expect(animated).toEqual([])
  expect(usualBlink).toHaveBeenCalled()
})

it('blinks the caret on the beat at the usual rate', async () => {
  usualBlink.mockResolvedValue(500)
  release = holdBeat()
  await settle()
  expect(animated).toEqual(['caretAnimation'])
  await vi.waitFor(() => expect(animated).toContain('caretColor'), { timeout: 5_000 })
})

it('follows a change of the setting when the window gets the focus back', async () => {
  usualBlink.mockResolvedValue(500)
  release = holdBeat()
  await settle()
  expect(animated).toEqual(['caretAnimation'])
  usualBlink.mockResolvedValue(null)
  window.dispatchEvent(new Event('focus'))
  await settle()
  expect(animated).toEqual([])
  usualBlink.mockResolvedValue(500)
  window.dispatchEvent(new Event('focus'))
  await settle()
  expect(animated).toEqual(['caretAnimation'])
})

it('follows a change main finds after it answered, for as long as something runs', async () => {
  usualBlink.mockResolvedValue(500)
  release = holdBeat()
  await settle()
  tellChange(null)
  expect(animated).toEqual([])
  tellChange(500)
  expect(animated).toEqual(['caretAnimation'])
  release()
  expect(animated).toEqual([])
  tellChange(500)
  expect(animated).toEqual([])
})
