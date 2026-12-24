import { describe, expect, it } from 'vitest'
import {
  BOT_SETTINGS_PAGES,
  botGrantAskPage,
  resolveBotSettingsPage,
} from './bot-settings-sections'

describe('bot settings pages', () => {
  it('lists the fourteen pages in nav order', () => {
    expect(BOT_SETTINGS_PAGES).toEqual([
      'role',
      'agent',
      'tools',
      'projects',
      'ssh',
      'space',
      'channels',
      'webhooks',
      'routines',
      'bots',
      'notifications',
      'limits',
      'computer',
      'lifecycle',
    ])
  })

  it('puts a pending SSH request on SSH servers and any other on Projects & computers', () => {
    expect(botGrantAskPage({ ssh: { alias: 'web', level: 'exec' } })).toBe('ssh')
    expect(botGrantAskPage({})).toBe('projects')
  })

  it('maps current and older page keys to the page they open', () => {
    expect(resolveBotSettingsPage('brain')).toBe('role')
    expect(resolveBotSettingsPage('role')).toBe('role')
    expect(resolveBotSettingsPage('model')).toBe('agent')
    expect(resolveBotSettingsPage('access')).toBe('projects')
    expect(resolveBotSettingsPage('resources')).toBe('projects')
    expect(resolveBotSettingsPage('ssh')).toBe('ssh')
    expect(resolveBotSettingsPage('triggers')).toBe('channels')
    expect(resolveBotSettingsPage('entries')).toBe('channels')
    expect(resolveBotSettingsPage('callers')).toBe('channels')
    expect(resolveBotSettingsPage('fences')).toBe('channels')
    expect(resolveBotSettingsPage('collab')).toBe('bots')
    expect(resolveBotSettingsPage('notifications')).toBe('notifications')
    expect(resolveBotSettingsPage('system')).toBe('computer')
    expect(resolveBotSettingsPage('advanced')).toBe('computer')
    expect(resolveBotSettingsPage('lifecycle')).toBe('lifecycle')
    expect(resolveBotSettingsPage(undefined)).toBe('role')
    expect(resolveBotSettingsPage('unknown')).toBe('role')
  })
})
