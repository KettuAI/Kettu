import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectDesktopBrowsers, findActivePort, parseDevToolsActivePort } from './autoconnect-port'

describe('parseDevToolsActivePort', () => {
  it('parses a valid Chrome DevToolsActivePort file into a loopback WebSocket URL', () => {
    const parsed = parseDevToolsActivePort('54321\n/devtools/browser/a1b2c3-d4e5_6789\n')
    expect(parsed).toEqual({
      port: 54321,
      wsPath: '/devtools/browser/a1b2c3-d4e5_6789',
      wsUrl: 'ws://127.0.0.1:54321/devtools/browser/a1b2c3-d4e5_6789',
    })
  })

  it('rejects out-of-range ports, path traversal, host injection and non-browser paths', () => {
    expect(parseDevToolsActivePort('0\n/devtools/browser/abc\n')).toBeNull()
    expect(parseDevToolsActivePort('65536\n/devtools/browser/abc\n')).toBeNull()
    expect(parseDevToolsActivePort('abc\n/devtools/browser/abc\n')).toBeNull()
    expect(parseDevToolsActivePort('9222\n/devtools/page/abc\n')).toBeNull()
    expect(parseDevToolsActivePort('9222\n/devtools/browser/../secret\n')).toBeNull()
    expect(parseDevToolsActivePort('9222\n/devtools/browser/abc?x=1\n')).toBeNull()
    expect(parseDevToolsActivePort('9222\n@evil.com/devtools/browser/abc\n')).toBeNull()
    expect(parseDevToolsActivePort('9222\n')).toBeNull()
  })
})

describe('findActivePort and detectDesktopBrowsers', () => {
  const dirs: string[] = []

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('discovers Chrome DevToolsActivePort asynchronously on macOS user data paths', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kettu-autoconnect-'))
    dirs.push(home)
    const chromeDir = join(home, 'Library', 'Application Support', 'Google', 'Chrome')
    await mkdir(chromeDir, { recursive: true })
    await writeFile(join(chromeDir, 'DevToolsActivePort'), '49812\n/devtools/browser/uuid-42\n')

    const env = {
      platform: 'darwin' as const,
      home,
      localAppData: null,
      configHome: null,
      programFiles: [],
    }
    const found = await findActivePort(env)
    expect(found).toMatchObject({
      browserId: 'chrome',
      browserName: 'Google Chrome',
      port: 49812,
      wsUrl: 'ws://127.0.0.1:49812/devtools/browser/uuid-42',
    })

    const detected = await detectDesktopBrowsers(env)
    const chrome = detected.find((entry) => entry.id === 'chrome')
    expect(chrome).toBeDefined()
    expect(chrome?.installed).toBe(true)
    expect(chrome?.devToolsActivePortFound).toBe(true)
  })
})
