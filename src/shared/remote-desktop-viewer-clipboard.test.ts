import { describe, expect, it, vi } from 'vitest'
import type { RemoteDesktopInputEvent } from './remote-desktop'
import {
  clipboardParts,
  REMOTE_DESKTOP_CLIPBOARD_CHARS,
  type ClipboardText,
  type RemoteDesktopClipboardPart,
} from './remote-desktop-clipboard'
import { ViewerClipboard, type ClipboardNotice } from './remote-desktop-viewer-clipboard'

function setUp(held: ClipboardText = { kind: 'none' }) {
  const state: { held: ClipboardText | null } = { held }
  const written: string[] = []
  const sent: RemoteDesktopClipboardPart[] = []
  const typed: RemoteDesktopInputEvent[] = []
  const said: (ClipboardNotice | null)[] = []
  const write = vi.fn(async (text: string) => void written.push(text))
  const clipboard = new ViewerClipboard({
    own: { read: async () => state.held ?? Promise.reject(new Error('in use')), write },
    send: (part) => void sent.push(part),
    type: (event) => void typed.push(event),
    say: (notice) => void said.push(notice),
  })
  return { state, clipboard, written, sent, typed, said, write }
}

describe('ViewerClipboard', () => {
  it('pastes through the clipboard of a computer that shares it', async () => {
    const { clipboard, sent, typed } = setUp()
    await clipboard.paste('hello', true)
    expect(sent).toEqual(clipboardParts(0, 'hello', true))
    expect(typed).toEqual([])
  })

  it('types out what is private, and everything for a computer that does not share', async () => {
    const { state, clipboard, sent, typed } = setUp()
    await clipboard.paste('hello', false)
    state.held = { kind: 'private' }
    await clipboard.paste('secret', true)
    state.held = null
    await clipboard.paste('perhaps secret', true)
    expect(sent).toEqual([])
    expect(typed).toEqual([
      { kind: 'text', text: 'hello' },
      { kind: 'text', text: 'secret' },
      { kind: 'text', text: 'perhaps secret' },
    ])
  })

  it('goes before the input that follows it', async () => {
    const { clipboard, sent } = setUp()
    const order: string[] = []
    const pastes = [clipboard.paste('one', true), clipboard.paste('two', true)]
    void clipboard.pending!.then(() => order.push(`Enter after ${sent.length}`))
    await Promise.all(pastes)
    expect(order).toEqual(['Enter after 2'])
    expect(sent.map((part) => part.text)).toEqual(['one', 'two'])
    expect(clipboard.pending).toBeNull()
  })

  it('says that a text is too long', async () => {
    const { clipboard, sent, typed, said } = setUp()
    await clipboard.paste('x'.repeat(REMOTE_DESKTOP_CLIPBOARD_CHARS + 1), true)
    expect([...sent, ...typed]).toEqual([])
    expect(said).toEqual([{ kind: 'long' }])
  })

  it('offers what was copied here once, never what is private or came from there', async () => {
    const { state, clipboard, sent, written } = setUp({ kind: 'private' })
    await clipboard.offer()
    state.held = { kind: 'text', text: 'mine' }
    await clipboard.offer()
    await clipboard.offer()
    expect(sent).toEqual(clipboardParts(0, 'mine'))
    for (const part of clipboardParts(0, 'theirs')) await clipboard.receive(part)
    expect(written).toEqual(['theirs'])
    state.held = { kind: 'text', text: 'theirs' }
    await clipboard.offer()
    expect(sent).toHaveLength(1)
    clipboard.reset()
    await clipboard.offer()
    expect(sent).toHaveLength(2)
  })

  it('leaves a text for the user to copy when it may not write', async () => {
    const { clipboard, write, said } = setUp()
    write.mockRejectedValueOnce(new Error('not focused'))
    await clipboard.receive(clipboardParts(0, 'theirs')[0]!)
    expect(said).toEqual([{ kind: 'blocked', text: 'theirs' }])
    await clipboard.write('theirs')
    expect(said.at(-1)).toBeNull()
  })
})
