import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runTool } from '../../agent-host/process-tree'
import {
  createChromeSocketVerifier,
  detectDesktopBrowsers,
  findActivePort,
  parseDevToolsActivePort,
} from './autoconnect-port'

vi.mock('../../agent-host/process-tree', () => ({ runTool: vi.fn() }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile) }
})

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

  it('discovers ego lite DevToolsActivePort on Windows', async () => {
    const winHome = await mkdtemp(join(tmpdir(), 'kettu-autoconnect-ego-'))
    dirs.push(winHome)

    const egoDir = join(winHome, 'AppData', 'Local', 'Citro Labs', 'ego lite', 'User Data')
    await mkdir(egoDir, { recursive: true })
    await writeFile(join(egoDir, 'DevToolsActivePort'), '9222\n/devtools/browser/ego-1\n')

    const env = {
      platform: 'win32' as const,
      home: winHome,
      localAppData: null,
      configHome: null,
      programFiles: [],
    }

    expect(await findActivePort(env)).toMatchObject({
      browserId: 'ego-lite',
      browserName: 'ego lite',
      port: 9222,
      wsUrl: 'ws://127.0.0.1:9222/devtools/browser/ego-1',
    })

    const detected = await detectDesktopBrowsers(env)
    expect(detected.find((entry) => entry.id === 'ego-lite')).toMatchObject({
      id: 'ego-lite',
      name: 'ego lite',
      installed: true,
      userDataDir: egoDir,
      devToolsActivePortFound: true,
      supportsAutoConnect: true,
    })
  })

  it('selects the ego lite macOS user data directory that holds DevToolsActivePort', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kettu-autoconnect-ego-mac-'))
    dirs.push(home)
    const egoSupport = join(home, 'Library', 'Application Support', 'Citro Labs', 'ego lite')
    const userDataDir = join(egoSupport, 'User Data')
    await mkdir(userDataDir, { recursive: true })
    await writeFile(join(userDataDir, 'DevToolsActivePort'), '9223\n/devtools/browser/ego-mac\n')

    const env = {
      platform: 'darwin' as const,
      home,
      localAppData: null,
      configHome: null,
      programFiles: [],
    }

    const detected = await detectDesktopBrowsers(env)
    expect(detected.find((entry) => entry.id === 'ego-lite')).toMatchObject({
      id: 'ego-lite',
      installed: true,
      userDataDir,
      devToolsActivePortFound: true,
      supportsAutoConnect: true,
    })
    expect(await findActivePort(env, 'ego-lite')).toMatchObject({
      browserId: 'ego-lite',
      port: 9223,
      portPath: join(userDataDir, 'DevToolsActivePort'),
    })
  })

  it('discovers ego lite DevToolsActivePort at the macOS support root', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kettu-autoconnect-ego-root-'))
    dirs.push(home)
    const egoSupport = join(home, 'Library', 'Application Support', 'Citro Labs', 'ego lite')
    await mkdir(egoSupport, { recursive: true })
    await writeFile(join(egoSupport, 'DevToolsActivePort'), '9224\n/devtools/browser/ego-root\n')

    const env = {
      platform: 'darwin' as const,
      home,
      localAppData: null,
      configHome: null,
      programFiles: [],
    }

    expect(await detectDesktopBrowsers(env)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'ego-lite',
          installed: true,
          userDataDir: egoSupport,
          devToolsActivePortFound: true,
        }),
      ]),
    )
  })

  it('ignores an invalid ego lite DevToolsActivePort when a later candidate is valid', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kettu-autoconnect-ego-stale-'))
    dirs.push(home)
    const egoSupport = join(home, 'Library', 'Application Support', 'Citro Labs', 'ego lite')
    const userDataDir = join(egoSupport, 'User Data')
    await mkdir(userDataDir, { recursive: true })
    await writeFile(join(egoSupport, 'DevToolsActivePort'), 'not-a-port\n')
    await writeFile(join(userDataDir, 'DevToolsActivePort'), '9225\n/devtools/browser/ego-2\n')

    const env = {
      platform: 'darwin' as const,
      home,
      localAppData: null,
      configHome: null,
      programFiles: [],
    }

    const detected = await detectDesktopBrowsers(env)
    expect(detected.find((entry) => entry.id === 'ego-lite')).toMatchObject({
      userDataDir,
      devToolsActivePortFound: true,
    })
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

describe('Chrome approval endpoint', () => {
  const host = { platform: 'darwin' as const, getuid: () => 501 }
  const env = {
    platform: host.platform,
    home: '/fake',
    localAppData: null,
    configHome: null,
    programFiles: [],
  }
  const run = vi.mocked(runTool)
  const file = vi.mocked(readFile)
  const listener = 'p42\nf8\nn127.0.0.1:9222\n'
  const socket = 'p42\nf9\nn127.0.0.1:9222->127.0.0.1:51000\n'
  const verify = createChromeSocketVerifier(host, run)

  afterEach(() => {
    vi.resetAllMocks()
  })

  it.each(['EPERM', 'EACCES'])(
    'checks the signed listener after %s on the Chrome file',
    async (code) => {
      file.mockRejectedValueOnce({ code }).mockRejectedValue({ code: 'ENOENT' })
      run.mockResolvedValueOnce(listener).mockResolvedValueOnce('')
      expect(await findActivePort({ ...env, verifyChromeListener: verify })).toMatchObject({
        browserId: 'chrome',
        port: 9222,
        portPath: null,
        wsUrl: 'ws://127.0.0.1:9222/devtools/browser',
      })
      const [[tool, args], [signer, requirement]] = run.mock.calls
      expect(tool).toBe('/usr/sbin/lsof')
      expect(args).toEqual(
        expect.arrayContaining(['-a', '-u', '501', '-i4TCP:9222', '-sTCP:LISTEN']),
      )
      expect(signer).toBe('/usr/bin/codesign')
      expect(requirement).toEqual([
        '--verify',
        expect.stringMatching(/anchor apple generic.*identifier "com\.google\.Chrome".*EQHXZ8M8AV/),
        '42',
      ])
    },
  )

  it('does not probe the real machine in an isolated environment', async () => {
    file.mockRejectedValue({ code: 'EPERM' })
    expect(await findActivePort(env)).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it('only probes after denied access to stable Chrome with no other readable port', async () => {
    const verifyChromeListener = vi.fn(async () => true)
    const local = { ...env, verifyChromeListener }
    file.mockRejectedValue({ code: 'ENOENT' })
    expect(await findActivePort(local)).toBeNull()
    file.mockRejectedValueOnce({ code: 'EIO' })
    expect(await findActivePort(local)).toBeNull()
    file.mockResolvedValueOnce('9222\n/devtools/browser').mockRejectedValueOnce({ code: 'EPERM' })
    expect(await findActivePort(local)).toBeNull()
    file
      .mockRejectedValueOnce({ code: 'EPERM' })
      .mockResolvedValueOnce('54321\n/devtools/browser/valid')
    expect(await findActivePort(local)).toMatchObject({ browserId: 'chrome-beta', port: 54321 })
    file.mockRejectedValue({ code: 'EACCES' })
    expect(await findActivePort({ ...local, platform: 'linux' })).toBeNull()
    expect(verifyChromeListener).not.toHaveBeenCalled()
  })

  it('rejects an owner that fails signature verification', async () => {
    file.mockRejectedValue({ code: 'EPERM' })
    run.mockResolvedValueOnce(listener).mockRejectedValueOnce(new Error('codesign failed'))
    expect(await findActivePort({ ...env, verifyChromeListener: verify })).toBeNull()
    expect(run).toHaveBeenCalledTimes(2)
  })

  it.each([
    '',
    socket,
    'n127.0.0.1:9222\n',
    listener.replace('42', 'oops'),
    listener.replace('42', '0'),
    listener + listener.replace('42', '43'),
    listener.replace('127.0.0.1', '*'),
  ])('rejects missing, invalid or ambiguous listener records (%j)', async (output) => {
    run.mockResolvedValue(output)
    expect(await verify()).toBe(false)
    expect(run).toHaveBeenCalledOnce()
  })

  it('rejects unsupported hosts, missing UIDs and invalid peers before running tools', async () => {
    for (const platform of ['linux', 'win32'] as const) {
      expect(await createChromeSocketVerifier({ ...host, platform }, run)()).toBe(false)
    }
    expect(await createChromeSocketVerifier({ platform: 'darwin' }, run)()).toBe(false)
    expect(await createChromeSocketVerifier({ ...host, getuid: () => -1 }, run)()).toBe(false)
    for (const port of [0, -1, 1.5, 65_536, Number.NaN]) expect(await verify(port)).toBe(false)
    expect(run).not.toHaveBeenCalled()
  })

  it('waits for Chrome to accept the exact peer before checking the signature', async () => {
    run
      .mockRejectedValueOnce({ code: 1 })
      .mockResolvedValueOnce(socket.replace('51000', '51001'))
      .mockResolvedValueOnce(socket)
      .mockResolvedValueOnce('')
    expect(await verify(51000)).toBe(true)
    expect(run).toHaveBeenCalledTimes(4)
    expect(run.mock.calls[0][1]).toContain('-sTCP:ESTABLISHED')
    expect(run.mock.calls[3][0]).toBe('/usr/bin/codesign')
  })

  it('bounds retries and stops probing when the caller closes', async () => {
    run.mockResolvedValue(listener)
    expect(await verify(51000)).toBe(false)
    expect(run).toHaveBeenCalledTimes(3)
    run.mockClear()
    expect(await verify(51000, () => run.mock.calls.length > 0)).toBe(false)
    expect(run).toHaveBeenCalledOnce()
  })
})
