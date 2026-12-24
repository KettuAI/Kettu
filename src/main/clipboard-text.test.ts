import { setTimeout as delay } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { readOpenText, writeOpenText } from './clipboard-text'

/**
 * Electron's clipboard on Windows. While a program has it open, it takes its time and gives nothing;
 * a program that is done with it by then leaves it a text without what is not ASCII.
 */
function windows(text: string, { mark = false, openFor = 0 } = {}) {
  const state = { text, mark, openUntil: performance.now() + openFor, writes: 0 }
  const inUse = async () => {
    if (performance.now() >= state.openUntil) return false
    await delay(30)
    return true
  }
  return {
    state,
    has: async (format: string) =>
      !(await inUse()) && state.mark && format.includes('ExcludeClipboardContent'),
    readText: async () => {
      if (!(await inUse())) return state.text
      return (await inUse()) ? '' : state.text.replaceAll(/[^\x20-\x7e]/g, '?')
    },
    writeText: async (next: string) => {
      state.writes += 1
      if (!(await inUse())) state.text = next
    },
  }
}

describe('readOpenText', () => {
  it('never takes a private text for an open one while a program has the clipboard', async () => {
    for (const openFor of [0, 20, 60, 100, 160, 250]) {
      expect(await readOpenText('win32', windows('secret', { mark: true, openFor }))).toBeNull()
    }
  })

  it('waits for a text until the program is done with it, and gives up on one that is not', async () => {
    for (const openFor of [10, 20, 200]) {
      expect(await readOpenText('win32', windows('héllo 文字', { openFor }))).toBe('héllo 文字')
    }
    expect(await readOpenText('win32', windows(''))).toBe('')
    await expect(readOpenText('win32', windows('hello', { openFor: 5_000 }))).rejects.toThrow()
  })

  it('keeps a private text that is copied between the look at the marks and the text', async () => {
    const clipboard = windows('hello')
    const { readText } = clipboard
    clipboard.readText = () => {
      Object.assign(clipboard.state, { text: 'secret', mark: true })
      return readText()
    }
    expect(await readOpenText('win32', clipboard)).toBeNull()
  })
})

describe('writeOpenText', () => {
  it('writes again what a program kept out', async () => {
    const clipboard = windows('from before', { openFor: 150 })
    await writeOpenText('win32', clipboard, 'hello')
    expect(clipboard.state).toMatchObject({ text: 'hello', writes: 2 })
  })

  it.each([35, 150])('waits for a program that opens it for %i ms when it changes', async (ms) => {
    const clipboard = windows('from before')
    const { writeText } = clipboard
    clipboard.writeText = async (text) => {
      await writeText(text)
      clipboard.state.openUntil = performance.now() + ms
    }
    await writeOpenText('win32', clipboard, 'héllo 文字')
    expect(performance.now()).toBeGreaterThanOrEqual(clipboard.state.openUntil)
    expect(clipboard.state).toMatchObject({ text: 'héllo 文字', writes: 1 })
  })

  it('stops trying at once when a newer text is to be written', async () => {
    const taken = windows('from before', { openFor: 60_000 })
    const newer = new AbortController()
    const writing = writeOpenText('win32', taken, 'first', newer.signal)
    await delay(60)
    newer.abort()
    // Not the error of having tried for too long.
    await expect(writing).rejects.toMatchObject({ name: 'AbortError' })
    expect(taken.state.writes).toBe(1)
    taken.state.openUntil = performance.now()
    await writeOpenText('win32', taken, 'second')
    expect(taken.state.text).toBe('second')
    await expect(writeOpenText('win32', taken, 'first', newer.signal)).rejects.toThrow()
    expect(taken.state.text).toBe('second')
  })

  it('says so when it cannot, and asks nothing back where one program cannot keep others out', async () => {
    const taken = windows('from before', { openFor: 5_000 })
    await expect(writeOpenText('win32', taken, 'hello')).rejects.toThrow()
    const mac = windows('from before')
    mac.readText = () => Promise.reject(new Error('not asked for'))
    await writeOpenText('darwin', mac, 'hello')
    expect(mac.state).toMatchObject({ text: 'hello', writes: 1 })
  })
})
