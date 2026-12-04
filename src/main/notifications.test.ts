import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'

const state = vi.hoisted(() => ({
  focused: false,
  supported: true,
  shown: [] as Array<{ title?: string; body?: string; silent?: boolean }>,
  events: [] as Array<{ channel: string; payload: unknown }>,
  played: [] as string[],
  previewed: [] as string[],
}))

vi.mock('electron', () => ({
  BrowserWindow: {
    getFocusedWindow: () => (state.focused ? { webContents: { id: 1 } } : null),
  },
  Notification: class FakeNotification extends EventEmitter {
    static isSupported = () => state.supported
    constructor(options: { title?: string; body?: string; silent?: boolean }) {
      super()
      state.shown.push(options)
    }
    show(): void {}
    close(): void {}
  },
}))

vi.mock('./events', () => ({
  sendCommand: vi.fn(),
  sendEvent: (_contents: unknown, channel: string, payload: unknown) => {
    state.events.push({ channel, payload })
  },
}))

vi.mock('./i18n', () => ({
  t: (key: string) => key,
}))

vi.mock('./log', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}))

vi.mock('./window', () => ({
  appFocused: () => state.focused,
  currentWindow: () => (state.focused ? { webContents: { id: 1 } } : null),
}))

vi.mock('./notification-sound', () => ({
  notificationSoundPlayer: {
    play: vi.fn(async (preset: string) => {
      state.played.push(preset)
      return true
    }),
    preview: vi.fn(async (preset: string) => {
      state.previewed.push(preset)
      return true
    }),
  },
}))

const { notifyAttention, notifyTest, playAttentionSound, playScenarioSound } =
  await import('./notifications')

function makeSettings(over: Partial<SettingsFile['notifications']> = {}): SettingsFile {
  const next = structuredClone(DEFAULT_SETTINGS)
  next.notifications = {
    ...next.notifications,
    ...over,
    sounds: { ...next.notifications.sounds, ...(over.sounds ?? {}) },
  }
  return next
}

describe('main notifications sound routing and timing', () => {
  beforeEach(() => {
    state.focused = false
    state.supported = true
    state.shown = []
    state.events = []
    state.played = []
    state.previewed = []
  })

  it('plays per-scenario sounds in background and keeps OS Notification silent to avoid double chimes', () => {
    const settings = makeSettings({ sound: true, soundTiming: 'background' })

    notifyAttention(
      {
        type: 'host:attention',
        kind: 'permission',
        sessionId: 's1',
        title: 'Approve',
        body: 'Run',
      },
      settings,
      () => true,
    )
    notifyAttention(
      { type: 'host:attention', kind: 'turn-ended', sessionId: 's2', title: 'Done', body: 'Ok' },
      settings,
      () => true,
    )
    notifyAttention(
      {
        type: 'host:attention',
        kind: 'turn-ended',
        sessionId: 's3',
        soundScenario: 'bot',
        title: 'Bot',
        body: 'Summary',
      },
      settings,
      () => true,
    )
    notifyAttention(
      {
        type: 'host:attention',
        kind: 'routine-ended',
        sessionId: 's4',
        title: 'Routine',
        body: 'Done',
      },
      settings,
      () => true,
    )
    notifyAttention(
      { type: 'host:attention', kind: 'error', sessionId: 's5', title: 'Error', body: 'Failed' },
      settings,
      () => true,
    )

    // Subtask defaults to 'none' (muted), while the other 4 scenarios play their presets.
    expect(state.played).toEqual(['glass', 'pop', 'tink', 'basso'])
    expect(state.shown).toHaveLength(5)
    expect(state.shown.every((n) => n.silent === true)).toBe(true)
  })

  it('respects background-only vs always timing while a window is focused', () => {
    state.focused = true
    const message = {
      type: 'host:attention' as const,
      kind: 'permission' as const,
      sessionId: 's1',
      title: 'Approve',
      body: 'Run',
    }

    notifyAttention(message, makeSettings({ sound: true, soundTiming: 'background' }), () => true)
    expect(state.played).toEqual([])
    expect(state.events).toHaveLength(1)

    notifyAttention(message, makeSettings({ sound: true, soundTiming: 'always' }), () => true)
    expect(state.played).toEqual(['glass'])
    expect(state.events).toHaveLength(2)
  })

  it('suppresses both banner and sound when the category toggle is off', () => {
    const settings = makeSettings({ sound: true, turnEnded: false })
    notifyAttention(
      { type: 'host:attention', kind: 'turn-ended', sessionId: 's1', title: 'Done', body: 'Ok' },
      settings,
      () => true,
    )
    expect(state.played).toEqual([])
    expect(state.shown).toEqual([])

    playAttentionSound(
      { type: 'host:attention', kind: 'turn-ended', sessionId: 's1', title: 'Done', body: 'Ok' },
      settings,
    )
    expect(state.played).toEqual([])
  })

  it('plays sound-only subtask cues only when configured to a playable preset', () => {
    playScenarioSound('subtask', makeSettings({ sound: true }))
    expect(state.played).toEqual([])

    playScenarioSound(
      'subtask',
      makeSettings({
        sound: true,
        sounds: { ...DEFAULT_SETTINGS.notifications.sounds, subtask: 'chime' },
      }),
    )
    expect(state.played).toEqual(['chime'])
  })

  it('plays the configured test sound on notifyTest only when master sound is enabled', () => {
    state.focused = true
    expect(notifyTest(makeSettings({ sound: false }))).toBe(true)
    expect(state.previewed).toEqual([])

    expect(notifyTest(makeSettings({ sound: true, soundTiming: 'background' }))).toBe(true)
    expect(state.previewed).toEqual(['glass'])
    expect(state.shown.every((n) => n.silent === true)).toBe(true)
  })
})
