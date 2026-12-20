import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import type { LoginItemContext } from './login-item'

const appState = vi.hoisted(() => ({
  isPackaged: true,
  home: '/tmp/kettu-login-item-default',
  getLoginItemSettings: vi.fn(),
  setLoginItemSettings: vi.fn(),
}))

const logErrorMock = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return appState.isPackaged
    },
    getPath: (name: string) => (name === 'home' ? appState.home : appState.home),
    getLoginItemSettings: (...args: unknown[]) => appState.getLoginItemSettings(...args),
    setLoginItemSettings: (...args: unknown[]) => appState.setLoginItemSettings(...args),
  },
}))

vi.mock('./log', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: (...args: unknown[]) => logErrorMock(...args),
  }),
}))

const { setLocale } = await import('./i18n')
const {
  LoginItemError,
  LoginItemManager,
  OPENED_AT_LOGIN_FLAG,
  autostartEntry,
  autostartPath,
  isLinuxDesktopEntryEnabled,
  isOpenedAtLogin,
  linuxExecPath,
  readLoginItemState,
  startMode,
} = await import('./login-item')
const { answerSettingsCall } = await import('./settings-call')
const { mergeSettings, validateSettingsPatch } = await import('./settings-schema')

const tempDirs: string[] = []

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-login-item-'))
  tempDirs.push(dir)
  return dir
}

function errno(code: string, message = code): NodeJS.ErrnoException {
  const error = new Error(`${code}: ${message}`) as NodeJS.ErrnoException
  error.code = code
  return error
}

function fakeSettingsStore(initialOpenAtLogin = false) {
  let current: SettingsFile = structuredClone(DEFAULT_SETTINGS)
  current.general.openAtLogin = initialOpenAtLogin
  const updates: unknown[] = []
  return {
    updates,
    get: () => current,
    update: (patch: unknown) => {
      updates.push(patch)
      current = mergeSettings(current, validateSettingsPatch(patch))
      return current
    },
  }
}

function linuxContext(home: string, overrides: Partial<LoginItemContext> = {}) {
  return {
    platform: 'linux' as const,
    packaged: true,
    execPath: '/opt/Kettu/kettu',
    appImage: undefined,
    home,
    ...overrides,
  }
}

afterEach(async () => {
  setLocale('en')
  logErrorMock.mockReset()
  appState.isPackaged = true
  appState.getLoginItemSettings.mockReset()
  appState.setLoginItemSettings.mockReset()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('login-item helpers', () => {
  it('computes start mode and login launch detection per platform', () => {
    expect(startMode('linux', false, false)).toBe('window')
    expect(startMode('linux', true, false)).toBe('minimized')
    expect(startMode('linux', true, true)).toBe('hidden')
    expect(startMode('darwin', true, false)).toBe('hidden')

    expect(isOpenedAtLogin('darwin', [], true)).toBe(true)
    expect(isOpenedAtLogin('darwin', [OPENED_AT_LOGIN_FLAG], false)).toBe(false)
    expect(isOpenedAtLogin('linux', ['kettu', OPENED_AT_LOGIN_FLAG], false)).toBe(true)
    expect(isOpenedAtLogin('win32', ['kettu'], true)).toBe(false)
  })

  it('formats Linux autostart paths, AppImage exec path, and escaped desktop entries', () => {
    expect(autostartPath('/home/alice')).toBe('/home/alice/.config/autostart/kettu.desktop')
    expect(linuxExecPath('/usr/bin/kettu', undefined)).toBe('/usr/bin/kettu')
    expect(linuxExecPath('/usr/bin/kettu', '/home/alice/Kettu.AppImage')).toBe(
      '/home/alice/Kettu.AppImage',
    )
    const entry = autostartEntry('/opt/Kettu $100%/kettu')
    expect(entry).toContain('[Desktop Entry]')
    expect(entry).toContain(`Exec="/opt/Kettu \\$100%%/kettu" ${OPENED_AT_LOGIN_FLAG}`)
    expect(entry).toContain('X-GNOME-Autostart-enabled=true')
  })

  it('parses XDG desktop entry active flags accurately', () => {
    expect(isLinuxDesktopEntryEnabled(autostartEntry('/opt/Kettu/kettu'))).toBe(true)
    expect(isLinuxDesktopEntryEnabled('')).toBe(false)
    expect(isLinuxDesktopEntryEnabled('   \n\t  ')).toBe(false)
    expect(
      isLinuxDesktopEntryEnabled('[Desktop Entry]\nType=Application\nHidden=true\nExec=kettu\n'),
    ).toBe(false)
    expect(
      isLinuxDesktopEntryEnabled(
        '[Desktop Entry]\nType=Application\nX-GNOME-Autostart-enabled=false\n',
      ),
    ).toBe(false)
    expect(
      isLinuxDesktopEntryEnabled(
        '[Desktop Entry]\nType=Application\nExec=kettu\n[Desktop Action Quit]\nHidden=true\n',
      ),
    ).toBe(true)
  })
})

describe('Linux autostart toggle and real OS state', () => {
  it('enables and disables autostart on disk and reports actual OS state', async () => {
    const home = await makeTempHome()
    const ctx = linuxContext(home, { appImage: '/home/user/Kettu.AppImage' })
    const desktopFile = autostartPath(home)
    const manager = new LoginItemManager(() => ctx)
    const settings = fakeSettingsStore(false)

    expect(await manager.status()).toEqual({
      available: true,
      enabled: false,
      requiresApproval: false,
      error: null,
    })

    const enabledStatus = await manager.applySettingsChange(true, settings)
    settings.update({ general: { openAtLogin: true } })
    expect(enabledStatus).toEqual({
      available: true,
      enabled: true,
      requiresApproval: false,
      error: null,
    })
    const written = await readFile(desktopFile, 'utf8')
    expect(written).toContain('Exec="/home/user/Kettu.AppImage" --opened-at-login')
    expect(await manager.status()).toEqual(enabledStatus)

    const disabledStatus = await manager.applySettingsChange(false, settings)
    settings.update({ general: { openAtLogin: false } })
    expect(disabledStatus).toEqual({
      available: true,
      enabled: false,
      requiresApproval: false,
      error: null,
    })
    await expect(stat(desktopFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await manager.status()).toEqual(disabledStatus)
  })

  it('surfaces enable failure when writing kettu.desktop fails and keeps state off', async () => {
    const home = await makeTempHome()
    const ctx = linuxContext(home)
    const settings = fakeSettingsStore(false)

    for (const [code, enReason, zhReason] of [
      ['EACCES', 'permission denied', '权限不足'],
      ['EROFS', 'read-only file system', '文件系统为只读'],
      ['ENOSPC', 'no space left on device', '磁盘空间不足'],
    ] as const) {
      const manager = new LoginItemManager(() => ctx, {
        fs: {
          mkdir: async () => undefined,
          writeFile: async () => {
            throw errno(code)
          },
        },
      })

      setLocale('en')
      await expect(manager.applySettingsChange(true, settings)).rejects.toThrow(
        new RegExp(`Could not turn on Open at login \\(${enReason}\\)\\.`),
      )
      expect(settings.get().general.openAtLogin).toBe(false)
      expect(await manager.status()).toEqual({
        available: true,
        enabled: false,
        requiresApproval: false,
        error: `Could not turn on Open at login (${enReason}).`,
      })

      // Changing the locale immediately re-localizes the tracked failure message.
      setLocale('zh-CN')
      expect(await manager.status()).toEqual({
        available: true,
        enabled: false,
        requiresApproval: false,
        error: `无法开启开机自启动（${zhReason}）。`,
      })
    }
  })

  it('treats a directory at kettu.desktop as disabled and fails enable cleanly with EISDIR', async () => {
    const home = await makeTempHome()
    const ctx = linuxContext(home)
    const desktopPath = autostartPath(home)
    await mkdir(desktopPath, { recursive: true })

    const manager = new LoginItemManager(() => ctx)
    const settings = fakeSettingsStore(false)

    expect(await readLoginItemState(ctx)).toEqual({
      available: true,
      enabled: false,
      requiresApproval: false,
    })

    await expect(manager.applySettingsChange(true, settings)).rejects.toThrow(
      'Could not turn on Open at login (path is a directory).',
    )
    expect(settings.get().general.openAtLogin).toBe(false)
    expect(await manager.status()).toEqual({
      available: true,
      enabled: false,
      requiresApproval: false,
      error: 'Could not turn on Open at login (path is a directory).',
    })
  })

  it('treats a truncated zero-byte desktop file after ENOSPC as disabled', async () => {
    const home = await makeTempHome()
    const ctx = linuxContext(home)
    const desktopPath = autostartPath(home)

    const manager = new LoginItemManager(() => ctx, {
      fs: {
        writeFile: async (filePath) => {
          await writeFile(filePath, '', 'utf8')
          throw errno('ENOSPC')
        },
      },
    })

    const result = await manager.sync(true)
    expect(result.ok).toBe(false)
    expect((await stat(desktopPath)).size).toBe(0)
    expect(result.status).toEqual({
      available: true,
      enabled: false,
      requiresApproval: false,
      error: 'Could not turn on Open at login (no space left on device).',
    })
  })

  it('keeps enabled state visible and warns when disabling cannot remove existing kettu.desktop', async () => {
    const home = await makeTempHome()
    const ctx = linuxContext(home)
    const desktopPath = autostartPath(home)
    await mkdir(dirname(desktopPath), { recursive: true })
    await writeFile(desktopPath, autostartEntry(ctx.execPath), 'utf8')

    let blockUnlink = true
    const manager = new LoginItemManager(() => ctx, {
      fs: {
        rm: async (target, options) => {
          if (blockUnlink) throw errno('EACCES')
          await rm(target, options)
        },
      },
    })
    const settings = fakeSettingsStore(true)

    await expect(manager.applySettingsChange(false, settings)).rejects.toThrow(
      'Could not turn off Open at login; Kettu is still set to start at login (permission denied).',
    )
    expect(settings.get().general.openAtLogin).toBe(true)
    expect((await stat(desktopPath)).isFile()).toBe(true)
    expect(await manager.status()).toEqual({
      available: true,
      enabled: true,
      requiresApproval: false,
      error:
        'Could not turn off Open at login; Kettu is still set to start at login (permission denied).',
    })

    setLocale('zh-CN')
    expect(await manager.status()).toEqual({
      available: true,
      enabled: true,
      requiresApproval: false,
      error: '无法关闭开机自启动，Kettu 仍会在下次登录时启动（权限不足）。',
    })

    // Once permissions are fixed, retrying disable removes the entry and clears the error.
    blockUnlink = false
    const next = await manager.applySettingsChange(false, settings)
    settings.update({ general: { openAtLogin: false } })
    expect(next).toEqual({
      available: true,
      enabled: false,
      requiresApproval: false,
      error: null,
    })
    await expect(stat(desktopPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('clears a stale disable failure once the desktop file is removed externally', async () => {
    const home = await makeTempHome()
    const ctx = linuxContext(home)
    const desktopPath = autostartPath(home)
    await mkdir(dirname(desktopPath), { recursive: true })
    await writeFile(desktopPath, autostartEntry(ctx.execPath), 'utf8')

    const manager = new LoginItemManager(() => ctx, {
      fs: {
        rm: async () => {
          throw errno('EROFS')
        },
      },
    })

    const failed = await manager.sync(false)
    expect(failed.ok).toBe(false)
    expect(failed.status.enabled).toBe(true)
    expect(failed.status.error).toContain('read-only file system')

    await rm(desktopPath, { force: true })
    expect(await manager.status()).toEqual({
      available: true,
      enabled: false,
      requiresApproval: false,
      error: null,
    })
  })

  it('does not fail disabling when no kettu.desktop exists even on a read-only filesystem', async () => {
    const home = await makeTempHome()
    const ctx = linuxContext(home)
    const rmSpy = vi.fn(async () => {
      throw errno('EROFS')
    })
    const manager = new LoginItemManager(() => ctx, {
      fs: { rm: rmSpy },
    })

    const result = await manager.sync(false)
    expect(result).toEqual({
      ok: true,
      status: {
        available: true,
        enabled: false,
        requiresApproval: false,
        error: null,
      },
      error: null,
      failure: null,
    })
    expect(rmSpy).not.toHaveBeenCalled()
  })

  it('reconciles persisted settings on startup when applying fails and OS state disagrees', async () => {
    const home1 = await makeTempHome()
    const enableSettings = fakeSettingsStore(true)
    const enableManager = new LoginItemManager(() => linuxContext(home1), {
      fs: {
        writeFile: async () => {
          throw errno('EACCES')
        },
      },
    })

    const enableResult = await enableManager.syncOnStartup(enableSettings)
    expect(enableResult.ok).toBe(false)
    expect(enableResult.status.enabled).toBe(false)
    expect(enableSettings.get().general.openAtLogin).toBe(false)

    const home2 = await makeTempHome()
    const existingPath = autostartPath(home2)
    await mkdir(dirname(existingPath), { recursive: true })
    await writeFile(existingPath, autostartEntry('/opt/Kettu/kettu'), 'utf8')

    const disableSettings = fakeSettingsStore(false)
    const disableManager = new LoginItemManager(() => linuxContext(home2), {
      fs: {
        rm: async () => {
          throw errno('EROFS')
        },
      },
    })

    const disableResult = await disableManager.syncOnStartup(disableSettings)
    expect(disableResult.ok).toBe(false)
    expect(disableResult.status.enabled).toBe(true)
    expect(disableSettings.get().general.openAtLogin).toBe(true)
    expect(disableResult.error).toBe(
      'Could not turn off Open at login; Kettu is still set to start at login (read-only file system).',
    )
  })

  it('reconciles drifted settings when an explicit toggle fails', async () => {
    const home = await makeTempHome()
    const existingPath = autostartPath(home)
    await mkdir(dirname(existingPath), { recursive: true })
    await writeFile(existingPath, autostartEntry('/opt/Kettu/kettu'), 'utf8')

    // Saved preference drifted to false while kettu.desktop still exists on disk.
    const settings = fakeSettingsStore(false)
    const manager = new LoginItemManager(() => linuxContext(home), {
      fs: {
        rm: async () => {
          throw errno('EPERM')
        },
      },
    })

    await expect(manager.applySettingsChange(false, settings)).rejects.toBeInstanceOf(
      LoginItemError,
    )
    expect(settings.get().general.openAtLogin).toBe(true)
  })

  it('serializes concurrent toggles and waits for in-flight sync before reading status', async () => {
    const home = await makeTempHome()
    const ctx = linuxContext(home)
    let releaseWrite!: () => void
    const writeStarted = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })
    let allowWriteFinish!: () => void
    const writeGate = new Promise<void>((resolve) => {
      allowWriteFinish = resolve
    })

    const manager = new LoginItemManager(() => ctx, {
      fs: {
        writeFile: async (target, content, encoding) => {
          releaseWrite()
          await writeGate
          await writeFile(target, content, encoding)
        },
      },
    })

    const enablePromise = manager.sync(true)
    await writeStarted
    const disablePromise = manager.sync(false)
    const statusPromise = manager.status()

    allowWriteFinish()
    const [enableResult, disableResult, finalStatus] = await Promise.all([
      enablePromise,
      disablePromise,
      statusPromise,
    ])

    expect(enableResult.ok).toBe(true)
    expect(disableResult.ok).toBe(true)
    expect(finalStatus).toEqual({
      available: true,
      enabled: false,
      requiresApproval: false,
      error: null,
    })
    await expect(stat(autostartPath(home))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('macOS, Windows, and unpackaged desktop login items', () => {
  it('supports macOS requires-approval and detects silent or thrown OS rejections', async () => {
    let status: Electron.LoginItemSettings['status'] = 'not-registered'
    let openAtLogin = false
    let rejectNext: Error | null = null
    let ignoreMutation = false

    const macCtx = {
      platform: 'darwin' as const,
      packaged: true,
      execPath: '/Applications/Kettu.app/Contents/MacOS/Kettu',
      appImage: undefined,
      home: '/Users/alice',
    }
    const manager = new LoginItemManager(() => macCtx, {
      app: {
        getLoginItemSettings: () => ({ openAtLogin, status }),
        setLoginItemSettings: (next) => {
          if (rejectNext) {
            const err = rejectNext
            rejectNext = null
            throw err
          }
          if (ignoreMutation) return
          if (next.openAtLogin) {
            openAtLogin = false
            status = 'requires-approval'
          } else {
            openAtLogin = false
            status = 'not-registered'
          }
        },
      },
    })
    const settings = fakeSettingsStore(false)

    // macOS approval flow succeeds while flagging requiresApproval.
    const approvalStatus = await manager.applySettingsChange(true, settings)
    settings.update({ general: { openAtLogin: true } })
    expect(approvalStatus).toEqual({
      available: true,
      enabled: true,
      requiresApproval: true,
      error: null,
    })

    // Silent OS rejection on disable keeps state enabled and surfaces an error.
    ignoreMutation = true
    await expect(manager.applySettingsChange(false, settings)).rejects.toThrow(
      'Could not turn off Open at login; Kettu is still set to start at login.',
    )
    expect(settings.get().general.openAtLogin).toBe(true)

    // Unregistering succeeds once the OS allows it.
    ignoreMutation = false
    const disabledStatus = await manager.applySettingsChange(false, settings)
    settings.update({ general: { openAtLogin: false } })
    expect(disabledStatus).toEqual({
      available: true,
      enabled: false,
      requiresApproval: false,
      error: null,
    })

    // Thrown error from setLoginItemSettings surfaces clearly.
    rejectNext = new Error('SMAppService denied')
    await expect(manager.applySettingsChange(true, settings)).rejects.toThrow(
      'Could not turn on Open at login (SMAppService denied).',
    )
    expect(settings.get().general.openAtLogin).toBe(false)
  })

  it('checks Windows login-item state with the login flag and detects failures', async () => {
    let winEnabled = false
    let failWrites = false
    const getSpy = vi.fn(() => ({ openAtLogin: winEnabled }))
    const setSpy = vi.fn((next: Electron.Settings) => {
      if (failWrites) return
      winEnabled = next.openAtLogin === true
    })

    const winCtx = {
      platform: 'win32' as const,
      packaged: true,
      execPath: 'C:\\Program Files\\Kettu\\Kettu.exe',
      appImage: undefined,
      home: 'C:\\Users\\alice',
    }
    const manager = new LoginItemManager(() => winCtx, {
      app: {
        getLoginItemSettings: getSpy,
        setLoginItemSettings: setSpy,
      },
    })
    const settings = fakeSettingsStore(false)

    expect(await manager.applySettingsChange(true, settings)).toEqual({
      available: true,
      enabled: true,
      requiresApproval: false,
      error: null,
    })
    expect(setSpy).toHaveBeenCalledWith({ openAtLogin: true, args: [OPENED_AT_LOGIN_FLAG] })
    expect(getSpy).toHaveBeenCalledWith({ args: [OPENED_AT_LOGIN_FLAG] })
    settings.update({ general: { openAtLogin: true } })

    failWrites = true
    await expect(manager.applySettingsChange(false, settings)).rejects.toThrow(
      'Could not turn off Open at login; Kettu is still set to start at login.',
    )
    expect(settings.get().general.openAtLogin).toBe(true)
  })

  it('reports unavailable and does not touch the OS in unpackaged development builds', async () => {
    const home = await makeTempHome()
    const writeSpy = vi.fn()
    const ctx = linuxContext(home, { packaged: false })
    const manager = new LoginItemManager(() => ctx, {
      fs: { writeFile: writeSpy },
    })
    const settings = fakeSettingsStore(false)

    expect(await manager.applySettingsChange(true, settings)).toEqual({
      available: false,
      enabled: null,
      requiresApproval: false,
      error: null,
    })
    expect(writeSpy).not.toHaveBeenCalled()
  })
})

describe('answerSettingsCall login-item integration', () => {
  it('aborts persisting openAtLogin and returns an error when applying fails', async () => {
    const home = await makeTempHome()
    const ctx = linuxContext(home)
    const settings = fakeSettingsStore(false)
    let blockWrite = true

    const manager = new LoginItemManager(() => ctx, {
      fs: {
        writeFile: async (target, content, encoding) => {
          if (blockWrite) throw errno('EACCES')
          await writeFile(target, content, encoding)
        },
      },
    })

    const owner = {
      settings,
      desktop: true,
      facts: () => ({}),
      beforeChange: async (patch: unknown, options: { plugins: boolean }) => {
        const validated = validateSettingsPatch(patch)
        mergeSettings(settings.get(), validated, options)
        if (validated.general?.openAtLogin !== undefined) {
          await manager.applySettingsChange(validated.general.openAtLogin, settings)
        }
      },
    }

    const failed = await answerSettingsCall(
      { kind: 'change', patch: { general: { openAtLogin: true } } },
      owner,
    )
    expect(failed).toEqual({
      error: 'Could not turn on Open at login (permission denied).',
    })
    expect(settings.get().general.openAtLogin).toBe(false)

    blockWrite = false
    const succeeded = await answerSettingsCall(
      { kind: 'change', patch: { general: { openAtLogin: true } } },
      owner,
    )
    expect('result' in succeeded && succeeded.result.file.general.openAtLogin).toBe(true)
    expect(await manager.status()).toEqual({
      available: true,
      enabled: true,
      requiresApproval: false,
      error: null,
    })
  })
})
