import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import enSettings from '@shared/locales/en/settings.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import {
  DEFAULT_NOTIFICATION_SOUNDS,
  NOTIFICATION_SOUND_SCENARIOS,
} from '@shared/notification-sounds'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import { CATALOG } from '@shared/settings-catalog'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { WebSettings } from '@renderer/web/settings'

const state = vi.hoisted((): { settings: SettingsFile | null } => ({
  settings: null,
}))

const i18nState = vi.hoisted(
  (): { instance: ReturnType<typeof i18next.createInstance> | null } => ({
    instance: null,
  }),
)

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
  isRelayPage: false,
  hasBand: false,
  formatShortcut: (shortcut: string) => shortcut,
  shortcutKeys: (shortcut: string) => shortcut.split(/\+(?=.)/),
}))

vi.mock('@renderer/lib/i18n', () => ({
  get i18n() {
    return i18nState.instance
  },
}))

vi.mock('@renderer/stores/host-scope', () => ({
  useHostScope: () => ({
    useSettingsStore: <T>(selector: (s: { settings: SettingsFile }) => T): T =>
      selector({ settings: state.settings! }),
  }),
}))

vi.mock('./use-apply', () => ({
  useApply: () => [vi.fn(), null] as const,
}))

import { matches, type RowDef } from './model'
import { NotificationSoundRow } from './notification-sound-row'

const testI18n = i18next.createInstance()
i18nState.instance = testI18n
state.settings = structuredClone(DEFAULT_SETTINGS)

beforeAll(async () => {
  await testI18n.init({
    lng: 'en',
    fallbackLng: 'en',
    defaultNS: 'settings',
    ns: ['settings'],
    resources: { en: { settings: enSettings }, 'zh-CN': { settings: zhSettings } },
    interpolation: { escapeValue: false },
  })
})

function renderRow(): string {
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n: testI18n },
      createElement(
        TooltipProvider,
        null,
        createElement(NotificationSoundRow, {
          text: createElement(
            'span',
            { className: 'ui-sg-label' },
            createElement('b', null, 'Play a sound'),
          ),
        }),
      ),
    ),
  )
}

function soundRowDef(): RowDef {
  return {
    id: 'sound',
    setting: 'notifications.sound',
    layout: 'block',
    render: () => null,
  }
}

describe('Settings › Notifications › How › NotificationSoundRow', () => {
  it('stays collapsed when the master sound switch is off and expands all 5 scenarios when on', async () => {
    await testI18n.changeLanguage('en')
    state.settings = structuredClone(DEFAULT_SETTINGS)
    state.settings.notifications.sound = false

    const collapsed = renderRow()
    expect(collapsed).toContain('aria-checked="false"')
    expect(collapsed).not.toContain('k-sound-list')
    expect(collapsed).not.toContain('k-sound-timing')

    state.settings.notifications.sound = true
    const expanded = renderRow()
    expect(expanded).toContain('aria-checked="true"')
    expect(expanded).toContain('k-sound-timing')
    expect(expanded).toContain('Background only')
    expect(expanded).toContain('k-sound-list')

    for (const scenario of NOTIFICATION_SOUND_SCENARIOS) {
      expect(expanded).toContain(`data-sound-scenario="${scenario}"`)
    }
    expect(expanded).toContain('Needs approval / prompts')
    expect(expanded).toContain('Turn finished')
    expect(expanded).toContain('Bot messages &amp; summaries')
    expect(expanded).toContain('Subagent / routine finished')
    expect(expanded).toContain('Errors or interruptions')

    // Subtask defaults to muted ('none'), so its preview button is disabled.
    const subtaskSlice = expanded.slice(expanded.indexOf('data-sound-scenario="subtask"'))
    expect(subtaskSlice).toContain('None (Muted)')
    expect(subtaskSlice).toContain('disabled=""')
  })

  it('registers timing and all 5 scenario entries in settings-catalog and matches search in en and zh-CN', async () => {
    expect(CATALOG['notifications.sound-timing'].get?.(DEFAULT_SETTINGS, null)).toBe('background')
    expect(CATALOG['notifications.sound-timing'].patch?.('always', DEFAULT_SETTINGS, null)).toEqual(
      {
        notifications: { soundTiming: 'always' },
      },
    )

    const scenarioCatalogIds = [
      ['notifications.sound.approval', 'approval'],
      ['notifications.sound.turn-ended', 'turnEnded'],
      ['notifications.sound.bot', 'bot'],
      ['notifications.sound.subtask', 'subtask'],
      ['notifications.sound.error', 'error'],
    ] as const
    for (const [id, scenario] of scenarioCatalogIds) {
      const entry = CATALOG[id]
      expect(entry.section).toBe('notifications')
      expect(entry.row).toBe('sound')
      expect(entry.get?.(DEFAULT_SETTINGS, null)).toBe(DEFAULT_NOTIFICATION_SOUNDS[scenario])
      expect(entry.patch?.('chime', DEFAULT_SETTINGS, null)).toEqual({
        notifications: { sounds: { [scenario]: 'chime' } },
      })
    }

    await testI18n.changeLanguage('en')
    expect(matches(soundRowDef(), 'chime')).toBe(true)
    expect(matches(soundRowDef(), 'preview')).toBe(true)
    expect(matches(soundRowDef(), 'subtask')).toBe(true)

    await testI18n.changeLanguage('zh-CN')
    expect(matches(soundRowDef(), '试听')).toBe(true)
    expect(matches(soundRowDef(), '子任务')).toBe(true)
  })

  it('persists soundTiming and partial scenario updates locally in WebSettings', async () => {
    const backing = new Map<string, string>()
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value)
      },
    }
    const first = new WebSettings(storage)
    expect(first.current().notifications.soundTiming).toBe('background')
    expect(first.current().notifications.sounds).toEqual(DEFAULT_NOTIFICATION_SOUNDS)

    await first.update({
      notifications: { sound: true, soundTiming: 'always', sounds: { approval: 'chime' } },
    })
    await first.update({ notifications: { sounds: { subtask: 'pop' } } })

    const reloaded = new WebSettings(storage)
    expect(reloaded.current().notifications.sound).toBe(true)
    expect(reloaded.current().notifications.soundTiming).toBe('always')
    expect(reloaded.current().notifications.sounds).toEqual({
      ...DEFAULT_NOTIFICATION_SOUNDS,
      approval: 'chime',
      subtask: 'pop',
    })
  })
})
