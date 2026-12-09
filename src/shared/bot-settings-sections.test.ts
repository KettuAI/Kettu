import { describe, expect, it } from 'vitest'
import {
  BOT_SETTINGS_SECTIONS,
  pickActiveSettingsSection,
  resolveBotSettingsSection,
} from './bot-settings-sections'

describe('bot settings sections (#4661)', () => {
  it('defines the 8 user-oriented sections in A3 order', () => {
    expect(BOT_SETTINGS_SECTIONS).toEqual([
      'role',
      'model',
      'access',
      'callers',
      'notifications',
      'limits',
      'computer',
      'lifecycle',
    ])
  })

  it('maps current and legacy BotManagePage keys to the matching section', () => {
    expect(resolveBotSettingsSection('brain')).toBe('role')
    expect(resolveBotSettingsSection('role')).toBe('role')
    expect(resolveBotSettingsSection('model')).toBe('model')
    expect(resolveBotSettingsSection('access')).toBe('access')
    expect(resolveBotSettingsSection('resources')).toBe('access')
    expect(resolveBotSettingsSection('triggers')).toBe('callers')
    expect(resolveBotSettingsSection('entries')).toBe('callers')
    expect(resolveBotSettingsSection('collab')).toBe('callers')
    expect(resolveBotSettingsSection('callers')).toBe('callers')
    expect(resolveBotSettingsSection('notifications')).toBe('notifications')
    expect(resolveBotSettingsSection('limits')).toBe('limits')
    expect(resolveBotSettingsSection('system')).toBe('computer')
    expect(resolveBotSettingsSection('advanced')).toBe('computer')
    expect(resolveBotSettingsSection('computer')).toBe('computer')
    expect(resolveBotSettingsSection('lifecycle')).toBe('lifecycle')
    expect(resolveBotSettingsSection(undefined)).toBe('role')
    expect(resolveBotSettingsSection('unknown')).toBe('role')
  })

  it('tracks active section deterministically across scroll positions', () => {
    const offsets = [
      { id: 'role' as const, top: -320 },
      { id: 'model' as const, top: -40 },
      { id: 'access' as const, top: 84 },
      { id: 'callers' as const, top: 460 },
      { id: 'lifecycle' as const, top: 1200 },
    ]
    expect(pickActiveSettingsSection(offsets, { anchorOffset: 96 })).toBe('access')
    expect(pickActiveSettingsSection(offsets, { anchorOffset: 40 })).toBe('model')
    expect(pickActiveSettingsSection(offsets, { anchorOffset: 96, atBottom: true })).toBe(
      'lifecycle',
    )
    expect(pickActiveSettingsSection([])).toBe('role')
  })
})
