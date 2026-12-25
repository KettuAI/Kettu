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

/** How long to wait for a suspended or interrupted AudioContext to resume before skipping playback. */
const RESUME_TIMEOUT_MS = 100

/** Margin added beyond buffer duration before settling an interrupted playback whose onended never fires. */
const PLAYBACK_TIMEOUT_BUFFER_MS = 500

/** Fallback timeout when a decoded buffer does not report a positive finite duration. */
const FALLBACK_PLAYBACK_TIMEOUT_MS = 1_000

interface ActivePlayback {
  stop: () => void
}

let sharedContext: AudioContext | null = null
let activePlayback: ActivePlayback | null = null
const bufferCache = new Map<PlayableNotificationSoundPreset, AudioBuffer>()

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  if (sharedContext && sharedContext.state !== 'closed') return sharedContext
  const Ctor = window.AudioContext ?? (window as WebkitAudioWindow).webkitAudioContext
  if (!Ctor) return null
  try {
    sharedContext = new Ctor()
    bufferCache.clear()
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

function isContextRunning(context: AudioContext): boolean {
  return context.state === 'running'
}

/**
 * Attempts to bring a non-running AudioContext (including WebKit's `interrupted` state) back to
 * `running` within a short window. Returns false when still not running so the caller skips this
 * chime rather than hanging or playing a stale sound once the interruption ends.
 */
async function ensureContextRunning(context: AudioContext): Promise<boolean> {
  if (isContextRunning(context)) return true
  if (context.state === 'closed') return false
  let resumePromise: Promise<void>
  try {
    resumePromise = context.resume()
  } catch {
    return false
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      resumePromise.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RESUME_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  return isContextRunning(context)
}

function playbackTimeoutMs(buffer: AudioBuffer): number {
  const durationSec = buffer.duration
  if (typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0) {
    return Math.ceil(durationSec * 1000) + PLAYBACK_TIMEOUT_BUFFER_MS
  }
  return FALLBACK_PLAYBACK_TIMEOUT_MS
}

function playAudioBuffer(context: AudioContext, buffer: AudioBuffer): Promise<boolean> {
  stopWebNotificationSound()

  const source = context.createBufferSource()
  source.buffer = buffer
  source.connect(context.destination)

  return new Promise<boolean>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const cleanup = (stopSource: boolean): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (typeof context.removeEventListener === 'function') {
        context.removeEventListener('statechange', onStateChange)
      }
      source.onended = null
      if (activePlayback === playback) activePlayback = null
      if (stopSource) {
        try {
          source.stop()
        } catch {
          // Source already stopped or not started.
        }
      }
      try {
        source.disconnect()
      } catch {
        // Source already disconnected.
      }
    }

    const settle = (played: boolean, stopSource: boolean): void => {
      if (settled) return
      settled = true
      cleanup(stopSource)
      resolve(played)
    }

    const onStateChange = (): void => {
      if (context.state !== 'running') {
        settle(false, true)
      }
    }

    const playback: ActivePlayback = {
      stop: () => settle(true, true),
    }
    activePlayback = playback

    source.onended = () => settle(true, false)
    if (typeof context.addEventListener === 'function') {
      context.addEventListener('statechange', onStateChange)
    }
    timer = setTimeout(() => settle(false, true), playbackTimeoutMs(buffer))

    try {
      source.start()
    } catch {
      settle(false, false)
    }
  })
}

/** Stops any currently playing Web Audio notification preview. */
export function stopWebNotificationSound(): void {
  const prev = activePlayback
  activePlayback = null
  prev?.stop()
}

/**
 * Plays a built-in notification sound preset through Web Audio API. Resolves true once playback
 * finishes (or is superseded), and false when muted, interrupted or when Web Audio is unavailable.
 */
export async function playWebNotificationSound(preset: NotificationSoundPreset): Promise<boolean> {
  if (!isPlayableNotificationSoundPreset(preset)) {
    stopWebNotificationSound()
    return false
  }
  const context = getAudioContext()
  if (!context) return false
  if (!(await ensureContextRunning(context))) return false
  return playAudioBuffer(context, getAudioBuffer(context, preset))
}

/**
 * Decodes and plays a short theme package audio clip via Web Audio API.
 * Resolves false when decoding or playback fails so callers can fall back to the built-in chime.
 */
export async function playWebAudioBytes(bytes: Uint8Array): Promise<boolean> {
  const context = getAudioContext()
  if (!context) return false
  if (!(await ensureContextRunning(context))) return false
  let decoded: AudioBuffer
  try {
    decoded = await context.decodeAudioData(bytes.slice().buffer)
  } catch {
    return false
  }
  if (context.state !== 'running') return false
  return playAudioBuffer(context, decoded)
}
