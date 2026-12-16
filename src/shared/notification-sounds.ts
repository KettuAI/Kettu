// Per-scenario notification sound presets, trigger timing, selection helpers, and pure PCM/WAV
// synthesis shared by desktop main playback and browser Web Audio playback.

export const NOTIFICATION_SOUND_SCENARIOS = [
  'approval',
  'turnEnded',
  'bot',
  'subtask',
  'error',
] as const

export type NotificationSoundScenario = (typeof NOTIFICATION_SOUND_SCENARIOS)[number]

export const PLAYABLE_NOTIFICATION_SOUND_PRESETS = [
  'glass',
  'pop',
  'tink',
  'chime',
  'basso',
] as const

export type PlayableNotificationSoundPreset = (typeof PLAYABLE_NOTIFICATION_SOUND_PRESETS)[number]

export const NOTIFICATION_SOUND_PRESETS = ['none', ...PLAYABLE_NOTIFICATION_SOUND_PRESETS] as const

export type NotificationSoundPreset = (typeof NOTIFICATION_SOUND_PRESETS)[number]

export const NOTIFICATION_SOUND_TIMINGS = ['background', 'always'] as const

export type NotificationSoundTiming = (typeof NOTIFICATION_SOUND_TIMINGS)[number]

export type NotificationSoundMap = Record<NotificationSoundScenario, NotificationSoundPreset>

export const DEFAULT_NOTIFICATION_SOUNDS: NotificationSoundMap = {
  approval: 'glass',
  turnEnded: 'pop',
  bot: 'tink',
  subtask: 'none',
  error: 'basso',
}

export const DEFAULT_NOTIFICATION_SOUND_TIMING: NotificationSoundTiming = 'background'

/** Sample rate shared by desktop WAV files and renderer Web Audio playback. */
export const NOTIFICATION_SOUND_SAMPLE_RATE = 44_100

/** Synthesis revision used in cached desktop WAV file names so updates regenerate cleanly. */
export const NOTIFICATION_SOUND_VERSION = 1

export const NOTIFICATION_SOUND_DURATION_MS: Record<PlayableNotificationSoundPreset, number> = {
  glass: 320,
  pop: 155,
  tink: 215,
  chime: 340,
  basso: 295,
}

export function isNotificationSoundScenario(value: unknown): value is NotificationSoundScenario {
  return (
    typeof value === 'string' && (NOTIFICATION_SOUND_SCENARIOS as readonly string[]).includes(value)
  )
}

export function isPlayableNotificationSoundPreset(
  value: unknown,
): value is PlayableNotificationSoundPreset {
  return (
    typeof value === 'string' &&
    (PLAYABLE_NOTIFICATION_SOUND_PRESETS as readonly string[]).includes(value)
  )
}

export function isNotificationSoundPreset(value: unknown): value is NotificationSoundPreset {
  return (
    typeof value === 'string' && (NOTIFICATION_SOUND_PRESETS as readonly string[]).includes(value)
  )
}

export function isNotificationSoundTiming(value: unknown): value is NotificationSoundTiming {
  return (
    typeof value === 'string' && (NOTIFICATION_SOUND_TIMINGS as readonly string[]).includes(value)
  )
}

/** Merges any valid scenario sound entries over the defaults so partial or older files load safely. */
export function normalizeNotificationSounds(raw: unknown): NotificationSoundMap {
  const next: NotificationSoundMap = { ...DEFAULT_NOTIFICATION_SOUNDS }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return next
  const record = raw as Record<string, unknown>
  for (const scenario of NOTIFICATION_SOUND_SCENARIOS) {
    const value = record[scenario]
    if (isNotificationSoundPreset(value)) next[scenario] = value
  }
  return next
}

export interface NotificationSoundConfig {
  sound: boolean
  soundTiming: NotificationSoundTiming
  sounds: NotificationSoundMap
}

/**
 * Picks the playable sound preset for a scenario given the current notification sound settings
 * and window focus state, or null when the event should stay silent.
 */
export function resolveNotificationSound(
  settings: NotificationSoundConfig,
  scenario: NotificationSoundScenario,
  options: { focused: boolean; bypassTiming?: boolean },
): PlayableNotificationSoundPreset | null {
  if (!settings.sound) return null
  if (!options.bypassTiming && settings.soundTiming === 'background' && options.focused) {
    return null
  }
  const preset = settings.sounds[scenario]
  return isPlayableNotificationSoundPreset(preset) ? preset : null
}

/**
 * Picks the scenario and preset used by "Send a test notification": approval first (matching the
 * Settings preview card), or the first unmuted scenario if approval is muted.
 */
export function resolveTestNotificationSoundTarget(settings: NotificationSoundConfig): {
  scenario: NotificationSoundScenario
  preset: PlayableNotificationSoundPreset
} | null {
  if (!settings.sound) return null
  for (const scenario of NOTIFICATION_SOUND_SCENARIOS) {
    const preset = settings.sounds[scenario]
    if (isPlayableNotificationSoundPreset(preset)) return { scenario, preset }
  }
  return null
}

/**
 * Picks the sound used by the "Send a test notification" button: the approval preset (matching
 * the Settings preview card), or the first unmuted scenario preset if approval is muted.
 */
export function resolveTestNotificationSound(
  settings: NotificationSoundConfig,
): PlayableNotificationSoundPreset | null {
  return resolveTestNotificationSoundTarget(settings)?.preset ?? null
}

interface ToneSpec {
  startSec: number
  durationSec: number
  freqStart: number
  freqEnd?: number
  attackSec: number
  decayRate: number
  gain: number
  harmonics?: readonly { ratio: number; gain: number }[]
}

const PRESET_TONES: Record<PlayableNotificationSoundPreset, readonly ToneSpec[]> = {
  // Crisp crystalline two-note chime for approvals and confirmation prompts.
  glass: [
    {
      startSec: 0,
      durationSec: 0.21,
      freqStart: 1046.5,
      attackSec: 0.006,
      decayRate: 15,
      gain: 0.24,
      harmonics: [
        { ratio: 2, gain: 0.3 },
        { ratio: 3, gain: 0.08 },
      ],
    },
    {
      startSec: 0.072,
      durationSec: 0.24,
      freqStart: 1318.5,
      attackSec: 0.006,
      decayRate: 13,
      gain: 0.25,
      harmonics: [
        { ratio: 2, gain: 0.26 },
        { ratio: 3, gain: 0.06 },
      ],
    },
  ],
  // Soft rounded upward droplet for completed turns.
  pop: [
    {
      startSec: 0,
      durationSec: 0.145,
      freqStart: 440,
      freqEnd: 740,
      attackSec: 0.005,
      decayRate: 24,
      gain: 0.3,
      harmonics: [{ ratio: 2, gain: 0.14 }],
    },
  ],
  // Short delicate double-tink for Bot messages and summaries.
  tink: [
    {
      startSec: 0,
      durationSec: 0.085,
      freqStart: 1567.98,
      attackSec: 0.004,
      decayRate: 34,
      gain: 0.22,
      harmonics: [{ ratio: 2.756, gain: 0.11 }],
    },
    {
      startSec: 0.078,
      durationSec: 0.125,
      freqStart: 1975.53,
      attackSec: 0.004,
      decayRate: 26,
      gain: 0.23,
      harmonics: [{ ratio: 2.756, gain: 0.09 }],
    },
  ],
  // Warm subtle ascending triad for users who prefer a gentle bell chime.
  chime: [
    {
      startSec: 0,
      durationSec: 0.16,
      freqStart: 659.25,
      attackSec: 0.006,
      decayRate: 18,
      gain: 0.2,
      harmonics: [{ ratio: 2, gain: 0.18 }],
    },
    {
      startSec: 0.065,
      durationSec: 0.18,
      freqStart: 783.99,
      attackSec: 0.006,
      decayRate: 16,
      gain: 0.21,
      harmonics: [{ ratio: 2, gain: 0.18 }],
    },
    {
      startSec: 0.13,
      durationSec: 0.205,
      freqStart: 987.77,
      attackSec: 0.006,
      decayRate: 14,
      gain: 0.22,
      harmonics: [{ ratio: 2, gain: 0.16 }],
    },
  ],
  // Restrained low descending two-tone cue for errors and interruptions.
  basso: [
    {
      startSec: 0,
      durationSec: 0.14,
      freqStart: 261.63,
      attackSec: 0.008,
      decayRate: 17,
      gain: 0.27,
      harmonics: [
        { ratio: 2, gain: 0.22 },
        { ratio: 3, gain: 0.06 },
      ],
    },
    {
      startSec: 0.105,
      durationSec: 0.185,
      freqStart: 196,
      attackSec: 0.008,
      decayRate: 14,
      gain: 0.29,
      harmonics: [{ ratio: 2, gain: 0.2 }],
    },
  ],
}

const TWO_PI = Math.PI * 2
const TAIL_FADE_SEC = 0.008

/** Synthesizes normalized mono PCM float samples in [-1, 1] for a built-in sound preset. */
export function synthesizeNotificationSoundPcm(
  preset: PlayableNotificationSoundPreset,
  sampleRate = NOTIFICATION_SOUND_SAMPLE_RATE,
): Float32Array {
  const durationSec = NOTIFICATION_SOUND_DURATION_MS[preset] / 1000
  const length = Math.max(1, Math.round(durationSec * sampleRate))
  const buffer = new Float32Array(length)
  const tones = PRESET_TONES[preset]

  for (const tone of tones) {
    const startSample = Math.max(0, Math.floor(tone.startSec * sampleRate))
    const endSample = Math.min(length, Math.ceil((tone.startSec + tone.durationSec) * sampleRate))
    const freqEnd = tone.freqEnd ?? tone.freqStart
    let phase = 0

    for (let i = startSample; i < endSample; i++) {
      const localSec = (i - startSample) / sampleRate
      const progress = Math.min(1, localSec / Math.max(tone.durationSec, 1e-6))
      // Smooth exponential glide when a tone sweeps pitch (e.g. droplet pop).
      const freq =
        freqEnd === tone.freqStart
          ? tone.freqStart
          : tone.freqStart * Math.pow(freqEnd / tone.freqStart, Math.min(1, progress * 2.2))
      phase += (TWO_PI * freq) / sampleRate

      const attack =
        localSec < tone.attackSec ? 0.5 - 0.5 * Math.cos((Math.PI * localSec) / tone.attackSec) : 1
      const decay = Math.exp(-tone.decayRate * localSec)
      const tailRemain = tone.durationSec - localSec
      const release =
        tailRemain < TAIL_FADE_SEC
          ? Math.max(0, 0.5 - 0.5 * Math.cos((Math.PI * tailRemain) / TAIL_FADE_SEC))
          : 1
      const env = attack * decay * release * tone.gain

      let sample = Math.sin(phase)
      if (tone.harmonics) {
        for (const harmonic of tone.harmonics) {
          sample += Math.sin(phase * harmonic.ratio) * harmonic.gain
        }
      }
      buffer[i] = buffer[i]! + sample * env
    }
  }

  // Final fade and soft clamp so output never clips or pops at the buffer edge.
  const fadeSamples = Math.min(length, Math.round(TAIL_FADE_SEC * sampleRate))
  for (let i = 0; i < fadeSamples; i++) {
    const idx = length - 1 - i
    const scale = 0.5 - 0.5 * Math.cos((Math.PI * i) / Math.max(1, fadeSamples))
    buffer[idx] = buffer[idx]! * scale
  }
  for (let i = 0; i < length; i++) {
    const v = buffer[i]!
    if (v > 0.95) buffer[i] = 0.95
    else if (v < -0.95) buffer[i] = -0.95
  }
  return buffer
}

/** Encodes mono float PCM samples as a standard 16-bit little-endian RIFF/WAVE buffer. */
export function encodeWavPcm16(
  samples: Float32Array,
  sampleRate = NOTIFICATION_SOUND_SAMPLE_RATE,
): Uint8Array {
  const channels = 1
  const bitsPerSample = 16
  const bytesPerSample = bitsPerSample / 8
  const dataSize = samples.length * bytesPerSample
  const bytes = new Uint8Array(44 + dataSize)
  const view = new DataView(bytes.buffer)

  writeAscii(bytes, 0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeAscii(bytes, 8, 'WAVE')
  writeAscii(bytes, 12, 'fmt ')
  view.setUint32(16, 16, true) // PCM format chunk size
  view.setUint16(20, 1, true) // Linear PCM
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * bytesPerSample, true)
  view.setUint16(32, channels * bytesPerSample, true)
  view.setUint16(34, bitsPerSample, true)
  writeAscii(bytes, 36, 'data')
  view.setUint32(40, dataSize, true)

  let offset = 44
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!))
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
    view.setInt16(offset, int16, true)
    offset += 2
  }
  return bytes
}

function writeAscii(target: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    target[offset + i] = text.charCodeAt(i)
  }
}

/** Generates a complete 16-bit PCM WAV buffer for a built-in notification sound preset. */
export function synthesizeNotificationSoundWav(
  preset: PlayableNotificationSoundPreset,
  sampleRate = NOTIFICATION_SOUND_SAMPLE_RATE,
): Uint8Array {
  return encodeWavPcm16(synthesizeNotificationSoundPcm(preset, sampleRate), sampleRate)
}
