import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteDesktopInputEvent } from '@shared/remote-desktop'
import {
  clipboardParts,
  REMOTE_DESKTOP_CLIPBOARD_CHARS,
  type ClipboardText,
} from '@shared/remote-desktop-clipboard'
import { ClipboardShare, ownClipboard } from './clipboard'

const COPY: RemoteDesktopInputEvent = { kind: 'key', code: 'KeyC', action: 'down' }

class FakeClipboard {
  held: ClipboardText = { kind: 'text', text: 'from before' }
  reads = 0
  written: string[] = []
  read = async (): Promise<ClipboardText> => {
    this.reads += 1
    return this.held
  }
  write = async (text: string): Promise<void> => {
    this.written.push(text)
    this.held = { kind: 'text', text }
  }
}

describe('ClipboardShare', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const setUp = async () => {
    const clipboard = new FakeClipboard()
    const warn = vi.fn()
    const share = new ClipboardShare(clipboard, warn)
    const sent: unknown[] = []
    const peer = { viewerId: 'a', send: (message: unknown) => void sent.push(message) }
    share.follow(peer)
    await vi.advanceTimersByTimeAsync(0)
    return { clipboard, share, sent, peer, warn }
  }

  it('sends what is copied after an input, once, and nothing from before', async () => {
    const { clipboard, share, sent } = await setUp()
    share.noteInput(COPY)
    await vi.advanceTimersByTimeAsync(150)
    expect(sent).toEqual([])
    clipboard.held = { kind: 'text', text: 'copied' }
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toEqual(clipboardParts(0, 'copied'))
    share.noteInput(COPY)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toHaveLength(1)
  })

  it('does not look at the clipboard between inputs, nor for one that copies nothing', async () => {
    const { clipboard, share } = await setUp()
    share.noteInput(COPY)
    await vi.advanceTimersByTimeAsync(5_000)
    const { reads } = clipboard
    share.noteInput({ kind: 'mouseMove', x: 0, y: 0 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(clipboard.reads).toBe(reads)
  })

  it('keeps what is private, and says so of what is too long', async () => {
    const { clipboard, share, sent } = await setUp()
    clipboard.held = { kind: 'private' }
    share.noteInput(COPY)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toEqual([])
    clipboard.held = { kind: 'long' }
    share.noteInput(COPY)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toEqual([{ type: 'clipboard.long' }])
  })

  it('takes what comes without sending it back', async () => {
    const { clipboard, share, sent } = await setUp()
    share.noteInput(COPY)
    const [part] = clipboardParts(0, 'theirs')
    expect(await share.receive(part!, true)).toEqual({ text: 'theirs', kept: true })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(clipboard.written).toEqual(['theirs'])
    expect(sent).toEqual([])
  })

  it('stays away from it while an app pastes, and then goes on', async () => {
    const { clipboard, share, sent } = await setUp()
    share.noteInput(COPY)
    await vi.advanceTimersByTimeAsync(90)
    share.noteInput({ kind: 'key', code: 'KeyV', action: 'press', modifiers: ['ctrl'] })
    const { reads } = clipboard
    await vi.advanceTimersByTimeAsync(150)
    expect(clipboard.reads).toBe(reads)
    clipboard.held = { kind: 'text', text: 'copied' }
    await vi.advanceTimersByTimeAsync(100)
    expect(sent).toEqual(clipboardParts(0, 'copied'))

    share.noteInput(COPY)
    await share.receive(clipboardParts(0, 'theirs')[0]!, true)
    const before = clipboard.reads
    await vi.advanceTimersByTimeAsync(150)
    expect(clipboard.reads).toBe(before)
  })

  it('leaves the clipboard alone when it is not shared or cannot be written', async () => {
    const { clipboard, share, warn } = await setUp()
    const [part] = clipboardParts(0, 'theirs')
    expect(await share.receive(part!, false)).toEqual({ text: 'theirs', kept: false })
    expect(clipboard.written).toEqual([])
    clipboard.write = () => Promise.reject(new Error('busy'))
    expect(await share.receive(part!, true)).toEqual({ text: 'theirs', kept: false })
    expect(warn).toHaveBeenCalledOnce()
  })

  it('stops with the device, and starts anew with the next', async () => {
    const { clipboard, share, sent } = await setUp()
    share.noteInput(COPY)
    share.follow(null)
    clipboard.held = { kind: 'text', text: 'copied here meanwhile' }
    await vi.advanceTimersByTimeAsync(5_000)
    const next: unknown[] = []
    share.follow({ viewerId: 'b', send: (message) => void next.push(message) })
    await vi.advanceTimersByTimeAsync(0)
    share.noteInput(COPY)
    await vi.advanceTimersByTimeAsync(5_000)
    expect([...sent, ...next]).toEqual([])
  })
})

describe('ownClipboard', () => {
  const system = (text: string, marks: string[] = []) => {
    const state = { text }
    return {
      state,
      has: async (format: string) => marks.some((mark) => format.includes(`"${mark}"`)),
      readText: async () => state.text,
      writeText: async (next: string) => {
        state.text = next
      },
    }
  }

  it('has the line ends of its system, and line feeds on the way', async () => {
    const clipboard = system('a\r\nb')
    const windows = ownClipboard(clipboard, 'win32')
    expect(await windows.read()).toEqual({ kind: 'text', text: 'a\nb' })
    await windows.write('c\nd\r\ne')
    expect(clipboard.state.text).toBe('c\r\nd\r\ne')
    await ownClipboard(clipboard, 'darwin').write('c\nd')
    expect(clipboard.state.text).toBe('c\nd')
  })

  it('tells what it does not give', async () => {
    const secret = system('secret', ['org.nspasteboard.ConcealedType'])
    expect(await ownClipboard(secret, 'darwin').read()).toEqual({ kind: 'private' })
    const noted = system('secret', ['CanIncludeInClipboardHistory'])
    expect(await ownClipboard(noted, 'win32').read()).toEqual({ kind: 'private' })
    const long = system('x'.repeat(REMOTE_DESKTOP_CLIPBOARD_CHARS + 1))
    expect(await ownClipboard(long, 'linux').read()).toEqual({ kind: 'long' })
    expect(await ownClipboard(system(''), 'linux').read()).toEqual({ kind: 'none' })
  })
})
