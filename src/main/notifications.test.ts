import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'

const mockNotificationShow = vi.fn()
const mockNotificationOn = vi.fn()
const mockPlayFile = vi.fn<(...args: unknown[]) => Promise<boolean>>()
const mockPreview = vi.fn<(...args: unknown[]) => Promise<boolean>>()
const mockPlay = vi.fn<(...args: unknown[]) => Promise<boolean>>()

class FakeNotification {
  static isSupported = () => true
  on = mockNotificationOn
  show = mockNotificationShow
  close = vi.fn()
}

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  BrowserWindow: { getFocusedWindow: () => null },
  Notification: FakeNotification,
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

vi.mock('./notification-sound', () => ({
  notificationSoundPlayer: {
    play: (...args: unknown[]) => mockPlay(...args),
    playFile: (...args: unknown[]) => mockPlayFile(...args),
    preview: (...args: unknown[]) => mockPreview(...args),
    dispose: vi.fn(),
  },
}))

const { configureThemeSoundResolver, notifyTest, previewNotificationSound } =
  await import('./notifications')

function settingsWith(overrides: Partial<SettingsFile['notifications']> = {}): SettingsFile {
  return {
    ...DEFAULT_SETTINGS,
    notifications: {
      ...DEFAULT_SETTINGS.notifications,
      ...overrides,
    },
  }
}

afterEach(() => {
  configureThemeSoundResolver(null)
  mockNotificationShow.mockReset()
  mockNotificationOn.mockReset()
  mockPlayFile.mockReset()
  mockPreview.mockReset()
  mockPlay.mockReset()
})

describe('previewNotificationSound and notifyTest theme audio integration', () => {
  it('plays the resolved theme sound in preview mode when configured for the scenario', async () => {
    const resolver = vi.fn(async () => '/themes/retro/assets/approval.mp3')
    configureThemeSoundResolver(resolver)
    mockPlayFile.mockResolvedValue(true)

    const ok = await previewNotificationSound('glass', 'approval')

    expect(ok).toBe(true)
    expect(resolver).toHaveBeenCalledWith('approval')
    expect(mockPlayFile).toHaveBeenCalledWith('/themes/retro/assets/approval.mp3', {
      preview: true,
    })
    expect(mockPreview).not.toHaveBeenCalled()
  })

  it('falls back to the built-in preset when the theme has no sound or playback fails', async () => {
    configureThemeSoundResolver(async () => null)
    mockPreview.mockResolvedValue(true)
    expect(await previewNotificationSound('pop', 'turnEnded')).toBe(true)
    expect(mockPreview).toHaveBeenCalledWith('pop')

    mockPreview.mockClear()
    configureThemeSoundResolver(async () => '/themes/retro/assets/bad.ogg')
    mockPlayFile.mockResolvedValue(false)
    expect(await previewNotificationSound('chime', 'bot')).toBe(true)
    expect(mockPlayFile).toHaveBeenCalledWith('/themes/retro/assets/bad.ogg', { preview: true })
    expect(mockPreview).toHaveBeenCalledWith('chime')
  })

  it('keeps muted preset silent without consulting themeSoundResolver', async () => {
    const resolver = vi.fn(async () => '/themes/retro/assets/approval.mp3')
    configureThemeSoundResolver(resolver)
    mockPreview.mockResolvedValue(false)

    expect(await previewNotificationSound('none', 'approval')).toBe(false)
    expect(resolver).not.toHaveBeenCalled()
    expect(mockPreview).toHaveBeenCalledWith('none')
  })

  it('routes notifyTest through themeSoundResolver for the first unmuted scenario', async () => {
    const resolver = vi.fn(async (scenario: string) => `/themes/retro/assets/${scenario}.mp3`)
    configureThemeSoundResolver(resolver)
    mockPlayFile.mockResolvedValue(true)

    const shown = notifyTest(
      settingsWith({
        sound: true,
        sounds: {
          ...DEFAULT_SETTINGS.notifications.sounds,
          approval: 'none',
          turnEnded: 'pop',
        },
      }),
    )

    expect(shown).toBe(true)
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(resolver).toHaveBeenCalledWith('turnEnded')
      expect(mockPlayFile).toHaveBeenCalledWith('/themes/retro/assets/turnEnded.mp3', {
        preview: true,
      })
    })
    expect(mockPreview).not.toHaveBeenCalled()
  })
})
