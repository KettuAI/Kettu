import { describe, expect, it, vi } from 'vitest'
import { keptBlink, usualCaretBlink, type CaretSystem } from './caret-blink'

const base: CaretSystem = {
  platform: 'linux',
  env: {},
  macVersion: () => '27.0.1',
  macDefault: () => 0,
  output: async () => '',
}

/** A Mac with these answers: whether the caret stays still, and its times shown and hidden. */
function mac(still: string, on = 0, off = 0, version = '27.0.1'): CaretSystem {
  return {
    ...base,
    platform: 'darwin',
    macVersion: () => version,
    macDefault: (key) => (key.endsWith('On') ? on : off),
    output: async (command) => (command === '/usr/bin/osascript' ? still : ''),
  }
}

function windows(rate: string): CaretSystem {
  const text = `\r\nHKEY_CURRENT_USER\\Control Panel\\Desktop\r\n    CursorBlinkRate    REG_SZ    ${rate}\r\n\r\n`
  return {
    ...base,
    platform: 'win32',
    env: { SystemRoot: 'D:\\Windows' },
    output: async (command) => (command === 'D:\\Windows\\System32\\reg.exe' ? text : ''),
  }
}

function gnome(blinks: boolean, time: number, desktop = 'ubuntu:GNOME'): CaretSystem {
  const schema = 'org.gnome.desktop.interface'
  const text = `${schema} cursor-blink ${blinks}\n${schema} cursor-blink-time ${time}\n${schema} cursor-blink-timeout 10\n`
  return {
    ...base,
    env: { XDG_CURRENT_DESKTOP: desktop },
    output: async (command) => (command === 'gsettings' ? text : ''),
  }
}

describe('usualCaretBlink', () => {
  it('is null when the caret does not blink', async () => {
    expect(await usualCaretBlink(mac('true\n'))).toBeNull()
    expect(await usualCaretBlink(mac('false\n', 1_000_000, 500))).toBeNull()
    expect(await usualCaretBlink(windows('-1'))).toBeNull()
    expect(await usualCaretBlink(gnome(false, 1200))).toBeNull()
  })

  it('is null at another rate', async () => {
    expect(await usualCaretBlink(mac('false\n', 900, 700))).toBeNull()
    expect(await usualCaretBlink(windows('200'))).toBeNull()
    expect(await usualCaretBlink(windows('5300'))).toBeNull()
    expect(await usualCaretBlink(gnome(true, 2400))).toBeNull()
  })

  it("is the system's usual rate", async () => {
    expect(await usualCaretBlink(mac('false\n'))).toBe(500)
    expect(await usualCaretBlink(mac('false\n', 500, 500))).toBe(500)
    expect(await usualCaretBlink(windows('530'))).toBe(530)
    expect(await usualCaretBlink(gnome(true, 1200))).toBe(600)
  })

  it('is null when the system does not tell', async () => {
    expect(await usualCaretBlink(mac(''))).toBeNull()
    expect(await usualCaretBlink({ ...base, platform: 'win32' })).toBeNull()
    expect(await usualCaretBlink({ ...gnome(true, 1200), output: async () => '' })).toBeNull()
    expect(await usualCaretBlink(gnome(true, 1200, 'KDE'))).toBeNull()
    expect(await usualCaretBlink(base)).toBeNull()
  })

  it('asks no macOS before 15 for the setting it does not have', async () => {
    expect(await usualCaretBlink(mac('', 0, 0, '14.6'))).toBe(500)
  })
})

it('answers what it read last, and tells what a later read found', async () => {
  let answer = Promise.withResolvers<number | null>()
  const read = vi.fn(() => answer.promise)
  const changed = vi.fn()
  const blink = keptBlink(read, changed)
  const finish = async (ms: number | null): Promise<void> => {
    const reading = answer
    answer = Promise.withResolvers()
    reading.resolve(ms)
    await new Promise((resolve) => setImmediate(resolve))
  }

  const first = Promise.all([blink(), blink()])
  expect(read).toHaveBeenCalledTimes(1)
  await finish(500)
  expect(await first).toEqual([500, 500])

  // The system is still being read when these are answered.
  expect(await blink()).toBe(500)
  await finish(500)
  expect(changed).not.toHaveBeenCalled()
  expect(await blink()).toBe(500)
  await finish(null)
  expect(changed.mock.calls).toEqual([[null]])
  expect(await blink()).toBeNull()
  expect(read).toHaveBeenCalledTimes(4)
})
