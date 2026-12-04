import { describe, expect, it } from 'vitest'
import {
  DEFAULT_NOTIFICATION_SOUND_TIMING,
  DEFAULT_NOTIFICATION_SOUNDS,
  encodeWavPcm16,
  isNotificationSoundPreset,
  isNotificationSoundScenario,
  isNotificationSoundTiming,
  isPlayableNotificationSoundPreset,
  normalizeNotificationSounds,
  NOTIFICATION_SOUND_DURATION_MS,
  NOTIFICATION_SOUND_PRESETS,
  NOTIFICATION_SOUND_SAMPLE_RATE,
  NOTIFICATION_SOUND_SCENARIOS,
  PLAYABLE_NOTIFICATION_SOUND_PRESETS,
  resolveNotificationSound,
  resolveTestNotificationSound,
  synthesizeNotificationSoundPcm,
  synthesizeNotificationSoundWav,
} from './notification-sounds'

describe('notification-sounds helpers', () => {
  it('defines defaults covering all 5 core scenarios with subtask muted by default', () => {
    expect(NOTIFICATION_SOUND_SCENARIOS).toEqual([
      'approval',
      'turnEnded',
      'bot',
      'subtask',
      'error',
    ])
    expect(DEFAULT_NOTIFICATION_SOUND_TIMING).toBe('background')
    expect(DEFAULT_NOTIFICATION_SOUNDS).toEqual({
      approval: 'glass',
      turnEnded: 'pop',
      bot: 'tink',
      subtask: 'none',
      error: 'basso',
    })
  })

  it('validates scenarios, presets, playable presets, and timings strictly', () => {
    for (const s of NOTIFICATION_SOUND_SCENARIOS) expect(isNotificationSoundScenario(s)).toBe(true)
    expect(isNotificationSoundScenario('unknown')).toBe(false)
    expect(isNotificationSoundScenario(null)).toBe(false)

    for (const p of NOTIFICATION_SOUND_PRESETS) expect(isNotificationSoundPreset(p)).toBe(true)
    expect(isNotificationSoundPreset('beep')).toBe(false)
    expect(isNotificationSoundPreset(123)).toBe(false)

    expect(isPlayableNotificationSoundPreset('none')).toBe(false)
    for (const p of PLAYABLE_NOTIFICATION_SOUND_PRESETS) {
      expect(isPlayableNotificationSoundPreset(p)).toBe(true)
    }

    expect(isNotificationSoundTiming('background')).toBe(true)
    expect(isNotificationSoundTiming('always')).toBe(true)
    expect(isNotificationSoundTiming('never')).toBe(false)
  })

  it('normalizes partial or malformed sound maps safely over defaults', () => {
    expect(normalizeNotificationSounds(undefined)).toEqual(DEFAULT_NOTIFICATION_SOUNDS)
    expect(normalizeNotificationSounds(null)).toEqual(DEFAULT_NOTIFICATION_SOUNDS)
    expect(normalizeNotificationSounds(['glass'])).toEqual(DEFAULT_NOTIFICATION_SOUNDS)
    expect(
      normalizeNotificationSounds({
        approval: 'chime',
        subtask: 'pop',
        error: 'bogus',
        unknown: 'glass',
      }),
    ).toEqual({
      ...DEFAULT_NOTIFICATION_SOUNDS,
      approval: 'chime',
      subtask: 'pop',
    })
  })

  it('resolves sounds according to master switch, trigger timing, focus, and muted scenarios', () => {
    const base = {
      sound: true,
      soundTiming: 'background' as const,
      sounds: { ...DEFAULT_NOTIFICATION_SOUNDS },
    }

    // Master switch off stays silent regardless of focus or timing.
    expect(
      resolveNotificationSound({ ...base, sound: false }, 'approval', { focused: false }),
    ).toBeNull()
    expect(
      resolveNotificationSound({ ...base, sound: false, soundTiming: 'always' }, 'approval', {
        focused: false,
      }),
    ).toBeNull()

    // Background-only plays unfocused, stays silent when focused unless bypassed.
    expect(resolveNotificationSound(base, 'approval', { focused: false })).toBe('glass')
    expect(resolveNotificationSound(base, 'approval', { focused: true })).toBeNull()
    expect(resolveNotificationSound(base, 'approval', { focused: true, bypassTiming: true })).toBe(
      'glass',
    )

    // Always timing plays both focused and unfocused.
    const always = { ...base, soundTiming: 'always' as const }
    expect(resolveNotificationSound(always, 'turnEnded', { focused: true })).toBe('pop')
    expect(resolveNotificationSound(always, 'bot', { focused: false })).toBe('tink')
    expect(resolveNotificationSound(always, 'error', { focused: true })).toBe('basso')

    // Muted ('none') scenarios remain silent even when always-on.
    expect(resolveNotificationSound(always, 'subtask', { focused: false })).toBeNull()
  })

  it('picks a non-muted preset for test notifications when master sound is enabled', () => {
    expect(
      resolveTestNotificationSound({
        sound: false,
        soundTiming: 'background',
        sounds: { ...DEFAULT_NOTIFICATION_SOUNDS },
      }),
    ).toBeNull()

    expect(
      resolveTestNotificationSound({
        sound: true,
        soundTiming: 'background',
        sounds: { ...DEFAULT_NOTIFICATION_SOUNDS },
      }),
    ).toBe('glass')

    expect(
      resolveTestNotificationSound({
        sound: true,
        soundTiming: 'background',
        sounds: {
          approval: 'none',
          turnEnded: 'none',
          bot: 'chime',
          subtask: 'none',
          error: 'basso',
        },
      }),
    ).toBe('chime')

    expect(
      resolveTestNotificationSound({
        sound: true,
        soundTiming: 'always',
        sounds: {
          approval: 'none',
          turnEnded: 'none',
          bot: 'none',
          subtask: 'none',
          error: 'none',
        },
      }),
    ).toBeNull()
  })
})

describe('notification sound PCM & WAV synthesis', () => {
  it.each(PLAYABLE_NOTIFICATION_SOUND_PRESETS)(
    'synthesizes bounded, non-silent PCM samples and valid RIFF/WAVE bytes for %s',
    (preset) => {
      const pcm = synthesizeNotificationSoundPcm(preset)
      const expectedSamples = Math.round(
        (NOTIFICATION_SOUND_DURATION_MS[preset] / 1000) * NOTIFICATION_SOUND_SAMPLE_RATE,
      )
      expect(pcm.length).toBe(expectedSamples)

      let peak = 0
      for (let i = 0; i < pcm.length; i++) {
        const sample = pcm[i]!
        expect(Number.isFinite(sample)).toBe(true)
        peak = Math.max(peak, Math.abs(sample))
      }
      expect(peak).toBeGreaterThan(0.05)
      expect(peak).toBeLessThanOrEqual(0.95)

      const wav = synthesizeNotificationSoundWav(preset)
      expect(wav.byteLength).toBe(44 + pcm.length * 2)
      const ascii = (start: number, len: number) =>
        String.fromCharCode(...wav.slice(start, start + len))
      expect(ascii(0, 4)).toBe('RIFF')
      expect(ascii(8, 4)).toBe('WAVE')
      expect(ascii(12, 4)).toBe('fmt ')
      expect(ascii(36, 4)).toBe('data')

      const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
      expect(view.getUint16(20, true)).toBe(1) // PCM
      expect(view.getUint16(22, true)).toBe(1) // Mono
      expect(view.getUint32(24, true)).toBe(NOTIFICATION_SOUND_SAMPLE_RATE)
      expect(view.getUint16(34, true)).toBe(16) // 16-bit
      expect(view.getUint32(40, true)).toBe(pcm.length * 2)
    },
  )

  it('clamps out-of-range float samples safely when encoding PCM16 WAV', () => {
    const wav = encodeWavPcm16(new Float32Array([-2, -1, 0, 1, 2]), 8000)
    const view = new DataView(wav.buffer)
    expect(view.getInt16(44, true)).toBe(-32768)
    expect(view.getInt16(46, true)).toBe(-32768)
    expect(view.getInt16(48, true)).toBe(0)
    expect(view.getInt16(50, true)).toBe(32767)
    expect(view.getInt16(52, true)).toBe(32767)
  })
})
