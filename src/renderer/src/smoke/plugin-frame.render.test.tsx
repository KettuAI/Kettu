// The window's side of a plugin's own page, with a page that only pretends to be in a frame.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FRAME_PORT, FRAME_READY } from '@shared/plugin-frame/protocol'
import { connectFrame, type FrameStop } from '@renderer/lib/plugin-frame/connect'
import { keepFocus } from '@renderer/lib/plugin-frame/keep-focus'

beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout'] }))
afterEach(() => {
  vi.useRealTimers()
  document.body.replaceChildren()
})

/** Once what was posted has arrived, which takes the port a few turns. */
async function settled(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done))
}

function page() {
  const sent: Array<{ data: unknown; ports: MessagePort[] }> = []
  const contentWindow = {
    postMessage: (data: unknown, _to: string, ports: MessagePort[] = []) =>
      void sent.push({ data, ports }),
  }
  const said: unknown[] = []
  const stops: FrameStop[] = []
  const link = connectFrame({ contentWindow } as unknown as HTMLIFrameElement, null, {
    live: () => {},
    said: (one) => said.push(one),
    stopped: (why) => stops.push(why),
  })
  const speak = (data: unknown, source: unknown = contentWindow): void => {
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: source })
    window.dispatchEvent(event)
  }
  return { sent, said, stops, link, speak }
}

it('gives its port to the page in its own frame, once', () => {
  const { sent, speak, link } = page()
  speak({ t: FRAME_READY }, window)
  speak({ t: FRAME_READY }, { postMessage: () => {} })
  expect(sent).toEqual([])
  speak({ t: FRAME_READY })
  speak({ t: FRAME_READY })
  expect(sent.map((one) => one.data)).toEqual([{ t: FRAME_PORT }])
  link.close()
})

it('hears only what a page may say, and stops one that leaves or says too much', async () => {
  const left = page()
  left.speak({ t: FRAME_READY })
  const [port] = left.sent[0]!.ports
  port!.postMessage({ t: 'message', json: '{"a":1}', view: 'other', pluginId: 'other' })
  port!.postMessage({ t: 'call', name: 'secrets.get' })
  await settled()
  expect(left.said).toEqual([{ t: 'message', json: '{"a":1}' }])
  port!.postMessage({ t: 'left' })
  port!.postMessage({ t: 'message', json: '2' })
  await settled()
  expect(left.stops).toEqual(['left'])
  expect(left.said).toHaveLength(1)

  const loud = page()
  loud.speak({ t: FRAME_READY })
  for (let i = 0; i < 300; i++) loud.sent[0]!.ports[0]!.postMessage({ t: 'message', json: '1' })
  await settled()
  expect(loud.stops).toEqual(['flood'])
  expect(loud.said.length).toBeLessThan(220)
})

it('stops a page that never starts, and one that no longer answers', () => {
  const never = page()
  vi.advanceTimersByTime(15_000)
  expect(never.stops).toEqual(['failed'])
  const hung = page()
  hung.speak({ t: FRAME_READY })
  vi.advanceTimersByTime(20_000)
  expect(hung.stops).toEqual(['hung'])
})

it('gives the keyboard back to the field a page took it from, unless the user went there', () => {
  document.body.innerHTML = '<input><button></button><div tabindex="0"></div>'
  const [field, , frame] = document.body.children as unknown as HTMLElement[]
  const taken = vi.fn()
  const focus = keepFocus(frame as unknown as HTMLIFrameElement, taken)
  const goThere = (): void => {
    // An iframe that takes the focus is no `focusin` of the document around it.
    const active = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(frame!)
    window.dispatchEvent(new Event('blur'))
    field!.addEventListener('focusin', () => active.mockRestore(), { once: true, capture: true })
    vi.advanceTimersByTime(60)
    active.mockRestore()
  }
  const back = vi.spyOn(field!, 'focus')
  field!.focus()
  back.mockClear()

  goThere()
  expect(back).toHaveBeenCalledTimes(1)
  expect(focus.given()).toBe(false)

  focus.pressed()
  goThere()
  expect(back).toHaveBeenCalledTimes(1)
  expect(focus.given()).toBe(true)

  // Typing somewhere else is where the user is.
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
  expect(focus.given()).toBe(false)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))
  goThere()
  expect(back).toHaveBeenCalledTimes(1)
  expect(focus.given()).toBe(true)

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
  goThere()
  expect(taken).not.toHaveBeenCalled()
  goThere()
  expect(taken).toHaveBeenCalledTimes(1)
  focus.stop()
})
