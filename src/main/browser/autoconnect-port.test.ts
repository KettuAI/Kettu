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
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await rm(join(chromeDir, 'DevToolsActivePort'))
      await writeFile(join(chromeDir, 'DevToolsActivePort'), '', { mode: 0 })
      await expect(findActivePort(env)).rejects.toThrow('denied access')
    }
  })

  it('discovers Vivaldi, Chrome Beta and Chrome Canary DevToolsActivePort on macOS', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kettu-autoconnect-vivaldi-'))
    dirs.push(home)
    const vivaldiDir = join(home, 'Library', 'Application Support', 'Vivaldi')
    const betaDir = join(home, 'Library', 'Application Support', 'Google', 'Chrome Beta')
    const canaryDir = join(home, 'Library', 'Application Support', 'Google', 'Chrome Canary')
    await mkdir(vivaldiDir, { recursive: true })
    await mkdir(betaDir, { recursive: true })
    await mkdir(canaryDir, { recursive: true })
    await writeFile(join(vivaldiDir, 'DevToolsActivePort'), '51234\n/devtools/browser/vivaldi-1\n')
    await writeFile(join(betaDir, 'DevToolsActivePort'), '51235\n/devtools/browser/beta-1\n')
    await writeFile(join(canaryDir, 'DevToolsActivePort'), '51236\n/devtools/browser/canary-1\n')

    const env = {
      platform: 'darwin' as const,
      home,
      localAppData: null,
      configHome: null,
      programFiles: [],
    }
    expect(await findActivePort(env, 'vivaldi')).toMatchObject({
      browserId: 'vivaldi',
      browserName: 'Vivaldi',
      port: 51234,
      wsUrl: 'ws://127.0.0.1:51234/devtools/browser/vivaldi-1',
    })
    expect(await findActivePort(env, 'chrome-beta')).toMatchObject({
      browserId: 'chrome-beta',
      browserName: 'Google Chrome Beta',
      port: 51235,
    })
    expect(await findActivePort(env, 'chrome-canary')).toMatchObject({
      browserId: 'chrome-canary',
      browserName: 'Google Chrome Canary',
      port: 51236,
    })

    const detected = await detectDesktopBrowsers(env)
    expect(detected.map((entry) => entry.id)).toEqual(
      expect.arrayContaining(['vivaldi', 'chrome-beta', 'chrome-canary']),
    )
    expect(detected.find((entry) => entry.id === 'vivaldi')?.devToolsActivePortFound).toBe(true)
  })

  it('detects Dia on macOS as an installed extension-only browser without enabling auto-connect', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kettu-autoconnect-dia-'))
    dirs.push(home)
    const diaDir = join(home, 'Library', 'Application Support', 'Dia', 'User Data')
    await mkdir(diaDir, { recursive: true })
    await writeFile(join(diaDir, 'DevToolsActivePort'), '51299\n/devtools/browser/dia-1\n')

    const env = {
      platform: 'darwin' as const,
      home,
      localAppData: null,
      configHome: null,
      programFiles: [],
    }
    const detected = await detectDesktopBrowsers(env)
    const dia = detected.find((entry) => entry.id === 'dia')
    expect(dia).toMatchObject({
      id: 'dia',
      name: 'Dia',
      installed: true,
      userDataDir: diaDir,
      supportsAutoConnect: false,
    })
    expect(await findActivePort(env, 'dia')).toBeNull()
  })

  it('discovers Vivaldi DevToolsActivePort on Windows and Linux', async () => {
    const winHome = await mkdtemp(join(tmpdir(), 'kettu-autoconnect-win-'))
    const linuxHome = await mkdtemp(join(tmpdir(), 'kettu-autoconnect-linux-'))
    dirs.push(winHome, linuxHome)

    const winVivaldi = join(winHome, 'AppData', 'Local', 'Vivaldi', 'User Data')
    await mkdir(winVivaldi, { recursive: true })
    await writeFile(join(winVivaldi, 'DevToolsActivePort'), '52222\n/devtools/browser/win-v\n')

    const linuxVivaldi = join(linuxHome, '.config', 'vivaldi')
    await mkdir(linuxVivaldi, { recursive: true })
    await writeFile(join(linuxVivaldi, 'DevToolsActivePort'), '53333\n/devtools/browser/lin-v\n')

    expect(
      await findActivePort({
        platform: 'win32',
        home: winHome,
        localAppData: null,
        configHome: null,
        programFiles: [],
      }),
    ).toMatchObject({
      browserId: 'vivaldi',
      browserName: 'Vivaldi',
      port: 52222,
    })

    expect(
      await findActivePort({
        platform: 'linux',
        home: linuxHome,
        localAppData: null,
        configHome: null,
        programFiles: [],
      }),
    ).toMatchObject({
      browserId: 'vivaldi',
      browserName: 'Vivaldi',
      port: 53333,
    })
  })
})
