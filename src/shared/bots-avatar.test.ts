import { describe, expect, it } from 'vitest'
import { botAvatarPreset, normalizeBotAvatar } from './bots'

describe('Bot avatar presets', () => {
  it('reads the ids from before the animals as their closest animal', () => {
    expect(botAvatarPreset('architect')).toBe('fox')
    expect(botAvatarPreset('sentinel')).toBe('penguin')
    expect(botAvatarPreset('scribe')).toBe('bear')
    expect(botAvatarPreset('courier')).toBe('rabbit')
    expect(botAvatarPreset('compass')).toBe('lion')
    expect(botAvatarPreset('anvil')).toBe('elephant')
    expect(botAvatarPreset('spark')).toBe('whale')
    expect(botAvatarPreset('owl')).toBe('owl')
    expect(botAvatarPreset('turtle')).toBe('turtle')
  })

  it('refuses ids that are neither, including inherited keys', () => {
    expect(botAvatarPreset('shiba')).toBeNull()
    expect(botAvatarPreset('constructor')).toBeNull()
    expect(botAvatarPreset('toString')).toBeNull()
    expect(botAvatarPreset(3)).toBeNull()
  })

  it('normalizes a stored preset avatar and keeps the other kinds as they are', () => {
    expect(normalizeBotAvatar({ kind: 'preset', preset: 'architect', palette: 'sage' })).toEqual({
      kind: 'preset',
      preset: 'fox',
      palette: 'sage',
    })
    expect(
      normalizeBotAvatar({ kind: 'preset', preset: 'lamb', palette: 'cyan', extra: 1 }),
    ).toEqual({ kind: 'preset', preset: 'lamb', palette: 'cyan' })
    expect(normalizeBotAvatar({ kind: 'monogram', text: 'Dv', palette: 'fox' })).toEqual({
      kind: 'monogram',
      text: 'Dv',
      palette: 'fox',
    })
    expect(normalizeBotAvatar({ kind: 'image', file: 'avatar.webp' })).toEqual({
      kind: 'image',
      file: 'avatar.webp',
    })
  })

  it('rejects broken avatars', () => {
    expect(normalizeBotAvatar({ kind: 'preset', preset: 'architect', palette: 'neon' })).toBeNull()
    expect(normalizeBotAvatar({ kind: 'preset', preset: 'dragon', palette: 'fox' })).toBeNull()
    expect(normalizeBotAvatar(null)).toBeNull()
    expect(normalizeBotAvatar('fox')).toBeNull()
  })
})
