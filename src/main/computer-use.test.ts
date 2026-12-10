import { beforeEach, describe, expect, it, vi } from 'vitest'

const electronMock = vi.hoisted(() => ({
  app: {
    isPackaged: false,
    getAppPath: vi.fn(() => '/tmp/kettu'),
    getFileIcon: vi.fn(),
  },
  desktopCapturer: {
    getSources: vi.fn<() => Promise<unknown[]>>(),
  },
  nativeImage: {
    createThumbnailFromPath: vi.fn(),
  },
  shell: {
    openExternal: vi.fn<(url: string) => Promise<void>>(),
  },
  systemPreferences: {
    getMediaAccessStatus: vi.fn<(mediaType: string) => string>(),
    isTrustedAccessibilityClient: vi.fn<(prompt: boolean) => boolean>(),
  },
}))

vi.mock('electron', () => electronMock)

const { requestComputerPermission } = await import('./computer-use')

const ACCESSIBILITY_PANE =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
const SCREEN_CAPTURE_PANE =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'

describe('requestComputerPermission', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    electronMock.desktopCapturer.getSources.mockResolvedValue([])
    electronMock.shell.openExternal.mockResolvedValue(undefined)
    electronMock.systemPreferences.getMediaAccessStatus.mockReturnValue('denied')
    electronMock.systemPreferences.isTrustedAccessibilityClient.mockReturnValue(false)
  })

  it('triggers desktopCapturer before opening System Settings when macOS screen status is denied', async () => {
    const order: string[] = []
    electronMock.systemPreferences.getMediaAccessStatus.mockReturnValue('denied')
    electronMock.desktopCapturer.getSources.mockImplementation(async () => {
      order.push('getSources')
      // Electron on macOS rejects getSources() immediately when CGRequestScreenCaptureAccess()
      // returns false after registering Kettu in TCC.
      throw new Error('Failed to get sources.')
    })
    electronMock.shell.openExternal.mockImplementation(async () => {
      order.push('openExternal')
    })

    await requestComputerPermission('screen-recording', { platform: 'darwin' })

    expect(electronMock.systemPreferences.getMediaAccessStatus).toHaveBeenCalledWith('screen')
    expect(electronMock.desktopCapturer.getSources).toHaveBeenCalledWith({
      types: ['screen'],
      thumbnailSize: { width: 0, height: 0 },
    })
    expect(electronMock.shell.openExternal).toHaveBeenCalledWith(SCREEN_CAPTURE_PANE)
    expect(order).toEqual(['getSources', 'openExternal'])
  })

  it.each(['not-determined', 'restricted', 'unknown'] as const)(
    'probes desktopCapturer and opens System Settings when macOS screen status is %s',
    async (status) => {
      electronMock.systemPreferences.getMediaAccessStatus.mockReturnValue(status)
      electronMock.desktopCapturer.getSources.mockRejectedValue(new Error('Failed to get sources.'))

      await requestComputerPermission('screen-recording', { platform: 'darwin' })

      expect(electronMock.desktopCapturer.getSources).toHaveBeenCalledTimes(1)
      expect(electronMock.shell.openExternal).toHaveBeenCalledWith(SCREEN_CAPTURE_PANE)
    },
  )

  it('does not probe or open System Settings when Screen Recording is already granted', async () => {
    electronMock.systemPreferences.getMediaAccessStatus.mockReturnValue('granted')

    await requestComputerPermission('screen-recording', { platform: 'darwin' })

    expect(electronMock.desktopCapturer.getSources).not.toHaveBeenCalled()
    expect(electronMock.shell.openExternal).not.toHaveBeenCalled()
  })

  it('skips opening System Settings when Screen Recording becomes granted during the probe', async () => {
    electronMock.systemPreferences.getMediaAccessStatus
      .mockReturnValueOnce('denied')
      .mockReturnValueOnce('granted')
    electronMock.desktopCapturer.getSources.mockResolvedValue([])

    await requestComputerPermission('screen-recording', { platform: 'darwin' })

    expect(electronMock.desktopCapturer.getSources).toHaveBeenCalledTimes(1)
    expect(electronMock.shell.openExternal).not.toHaveBeenCalled()
  })

  it('propagates shell.openExternal failures after probing Screen Recording', async () => {
    electronMock.systemPreferences.getMediaAccessStatus.mockReturnValue('denied')
    electronMock.desktopCapturer.getSources.mockRejectedValue(new Error('Failed to get sources.'))
    electronMock.shell.openExternal.mockRejectedValue(new Error('Settings unavailable'))

    await expect(
      requestComputerPermission('screen-recording', { platform: 'darwin' }),
    ).rejects.toThrow('Settings unavailable')
    expect(electronMock.desktopCapturer.getSources).toHaveBeenCalledTimes(1)
  })

  it('prompts macOS Accessibility and opens System Settings when not trusted', async () => {
    electronMock.systemPreferences.isTrustedAccessibilityClient.mockReturnValue(false)

    await requestComputerPermission('accessibility', { platform: 'darwin' })

    expect(electronMock.systemPreferences.isTrustedAccessibilityClient).toHaveBeenCalledWith(true)
    expect(electronMock.desktopCapturer.getSources).not.toHaveBeenCalled()
    expect(electronMock.shell.openExternal).toHaveBeenCalledWith(ACCESSIBILITY_PANE)
  })

  it('skips opening System Settings when Accessibility is already trusted', async () => {
    electronMock.systemPreferences.isTrustedAccessibilityClient.mockReturnValue(true)

    await requestComputerPermission('accessibility', { platform: 'darwin' })

    expect(electronMock.systemPreferences.isTrustedAccessibilityClient).toHaveBeenCalledWith(true)
    expect(electronMock.shell.openExternal).not.toHaveBeenCalled()
  })

  it.each(['win32', 'linux'] as const)(
    'is a no-op on %s for both permission kinds',
    async (platform) => {
      await requestComputerPermission('screen-recording', { platform })
      await requestComputerPermission('accessibility', { platform })

      expect(electronMock.systemPreferences.getMediaAccessStatus).not.toHaveBeenCalled()
      expect(electronMock.systemPreferences.isTrustedAccessibilityClient).not.toHaveBeenCalled()
      expect(electronMock.desktopCapturer.getSources).not.toHaveBeenCalled()
      expect(electronMock.shell.openExternal).not.toHaveBeenCalled()
    },
  )
})
