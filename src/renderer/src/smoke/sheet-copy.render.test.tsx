// A sheet's frame may not write the clipboard, so the window writes what the user copies in it, and
// nothing the frame asks for by itself.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { copyFromSheet } from '@renderer/features/artifacts/sheet-copy'

const TSV = 'a\tb\n1\t2'
const TABLE = '<table><tr><td>a</td><td>b</td></tr></table>'

let written: Record<string, Blob>[] = []
let frame: HTMLIFrameElement
let pressed = true

class Item {
  constructor(readonly types: Record<string, Blob>) {}
}

beforeEach(() => {
  written = []
  pressed = true
  Object.defineProperty(globalThis, 'ClipboardItem', { value: Item, configurable: true })
  Object.defineProperty(navigator, 'clipboard', {
    value: { write: async (items: Item[]) => void written.push(...items.map((i) => i.types)) },
    configurable: true,
  })
  Object.defineProperty(navigator, 'userActivation', {
    get: () => ({ isActive: pressed }),
    configurable: true,
  })
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  // Never in the page: the simulated DOM loads no frames.
  frame = document.createElement('iframe')
  vi.spyOn(document, 'activeElement', 'get').mockReturnValue(frame)
})

afterEach(() => vi.restoreAllMocks())

it('writes the cells a user copied as text and as a table', async () => {
  await copyFromSheet(frame, { text: TSV, html: TABLE })
  expect(written).toHaveLength(1)
  expect(Object.keys(written[0]!)).toEqual(['text/plain', 'text/html'])
  expect(await written[0]!['text/plain']!.text()).toBe(TSV)
  expect(await written[0]!['text/html']!.text()).toBe(TABLE)
})

it('writes nothing for a frame the user pressed nothing in', async () => {
  pressed = false
  await copyFromSheet(frame, { text: TSV, html: TABLE })
  expect(written).toEqual([])
})

it('writes nothing for a frame that does not have the keyboard', async () => {
  vi.spyOn(document, 'activeElement', 'get').mockReturnValue(document.body)
  await copyFromSheet(frame, { text: TSV, html: TABLE })
  await copyFromSheet(null, { text: TSV, html: TABLE })
  expect(written).toEqual([])
})

it('writes nothing while another window is in front', async () => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(false)
  await copyFromSheet(frame, { text: TSV, html: TABLE })
  expect(written).toEqual([])
})
