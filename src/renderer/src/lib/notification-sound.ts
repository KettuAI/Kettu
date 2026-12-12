// Browser and renderer fallback audio playback for built-in notification sound presets using the
// Web Audio API and the shared PCM synthesizer.

import {
  isPlayableNotificationSoundPreset,
  NOTIFICATION_SOUND_SAMPLE_RATE,
  synthesizeNotificationSoundPcm,
  type NotificationSoundPreset,
  type PlayableNotificationSoundPreset,
} from '@shared/notification-sounds'

type WebkitAudioWindow = Window & { webkitAudioContext?: typeof AudioContext }

let sharedContext: AudioContext | null = null
let activeSource: AudioBufferSourceNode | null = null
const bufferCache = new Map<PlayableNotificationSoundPreset, AudioBuffer>()

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  if (sharedContext && sharedContext.state !== 'closed') return sharedContext
  const Ctor = window.AudioContext ?? (window as WebkitAudioWindow).webkitAudioContext
  if (!Ctor) return null
  try {
    sharedContext = new Ctor()
    return sharedContext
  } catch {
    return null
  }
}

function getAudioBuffer(
  context: AudioContext,
  preset: PlayableNotificationSoundPreset,
): AudioBuffer {
  const cached = bufferCache.get(preset)
  if (cached && cached.sampleRate === NOTIFICATION_SOUND_SAMPLE_RATE) return cached
  const samples = synthesizeNotificationSoundPcm(preset, NOTIFICATION_SOUND_SAMPLE_RATE)
  const buffer = context.createBuffer(1, samples.length, NOTIFICATION_SOUND_SAMPLE_RATE)
  buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0)
  bufferCache.set(preset, buffer)
  return buffer
}

/** Stops any currently playing Web Audio notification preview. */
export function stopWebNotificationSound(): void {
  if (!activeSource) return
  const prev = activeSource
  activeSource = null
  try {
    prev.stop()
  } catch {
    // Source already finished.
  }
  prev.disconnect()
}

/**
 * Plays a built-in notification sound preset through Web Audio API. Resolves true once playback
 * finishes (or is superseded), and false when muted or when Web Audio is unavailable.
 */
export async function playWebNotificationSound(preset: NotificationSoundPreset): Promise<boolean> {
  if (!isPlayableNotificationSoundPreset(preset)) {
    stopWebNotificationSound()
    return false
  }
  const context = getAudioContext()
  if (!context) return false
  try {
    if (context.state === 'suspended') await context.resume()
  } catch {
    return false
  }
  stopWebNotificationSound()

  const source = context.createBufferSource()
  source.buffer = getAudioBuffer(context, preset)
  source.connect(context.destination)
  activeSource = source

  return new Promise<boolean>((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      if (activeSource === source) activeSource = null
      source.disconnect()
      resolve(true)
    }
    source.onended = done
    try {
      source.start()
    } catch {
      if (activeSource === source) activeSource = null
      source.disconnect()
      resolve(false)
    }
  })
}

/**
 * Decodes and plays a short theme package audio clip via Web Audio API.
 * Resolves false when decoding or playback fails so callers can fall back to the built-in chime.
 */
export async function playWebAudioBytes(bytes: Uint8Array): Promise<boolean> {
  const context = getAudioContext()
  if (!context) return false
  try {
    if (context.state === 'suspended') await context.resume()
  } catch {
    return false
  }
  let decoded: AudioBuffer
  try {
    decoded = await context.decodeAudioData(bytes.slice().buffer)
  } catch {
    return false
  }
  stopWebNotificationSound()

  const source = context.createBufferSource()
  source.buffer = decoded
  source.connect(context.destination)
  activeSource = source

  return new Promise<boolean>((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      if (activeSource === source) activeSource = null
      source.disconnect()
      resolve(true)
    }
    source.onended = done
    try {
      source.start()
    } catch {
      if (activeSource === source) activeSource = null
      source.disconnect()
      resolve(false)
    }
  })
}
