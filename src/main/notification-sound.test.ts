import { EventEmitter } from 'node:events'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
}))

const { NotificationSoundPlayer, WINDOWS_MEDIA_MAX_MS, WINDOWS_MEDIA_PLAY_SCRIPT } =
  await import('./notification-sound')

interface SpawnCall {
  command: string
  args: readonly string[]
  options: SpawnOptions
}

function fakeSpawn(exitCode: number | null = 0) {
  const calls: SpawnCall[] = []
  const spawn = (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
    calls.push({ command, args, options })
    const emitter = new EventEmitter() as ChildProcess
    emitter.kill = vi.fn(() => true) as unknown as ChildProcess['kill']
    queueMicrotask(() => {
      if (exitCode !== null) emitter.emit('close', exitCode)
    })
    return emitter
  }
  return { spawn, calls }
}

describe('NotificationSoundPlayer (Windows non-WAV playback)', () => {
  it('waits on MediaPlayer events / NaturalDuration with a 15s max cap instead of a 1.8s sleep', async () => {
    const { spawn, calls } = fakeSpawn(0)
    const player = new NotificationSoundPlayer({ platform: 'win32', spawn })

    const ok = await player.playFile('C:\\themes\\arcade\\assets\\alert.mp3', { preview: true })

    expect(ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('powershell.exe')
    const script = calls[0]!.args[calls[0]!.args.indexOf('-Command') + 1]
    expect(script).toBe(WINDOWS_MEDIA_PLAY_SCRIPT)
    expect(script).not.toContain('Start-Sleep')
    expect(script).toContain('MediaPlayer')
    expect(script).toContain('add_MediaEnded')
    expect(script).toContain('add_MediaFailed')
    expect(script).toContain('NaturalDuration')
    expect(script).toContain('DispatcherFrame')
    expect(script).toContain(String(WINDOWS_MEDIA_MAX_MS))
    expect(WINDOWS_MEDIA_MAX_MS).toBe(15_000)
    expect(calls[0]!.options.env?.KETTU_SOUND_PATH).toBe('C:\\themes\\arcade\\assets\\alert.mp3')
  })

  it('keeps SoundPlayer PlaySync for .wav files on Windows', async () => {
    const { spawn, calls } = fakeSpawn(0)
    const player = new NotificationSoundPlayer({ platform: 'win32', spawn })

    const ok = await player.playFile('C:\\themes\\arcade\\assets\\alert.wav', { preview: true })

    expect(ok).toBe(true)
    expect(calls).toHaveLength(1)
    const script = calls[0]!.args[calls[0]!.args.indexOf('-Command') + 1]
    expect(script).toContain('System.Media.SoundPlayer')
    expect(script).toContain('PlaySync()')
  })

  it('returns false when MediaPlayer exits non-zero so callers fall back to built-in audio', async () => {
    const { spawn } = fakeSpawn(1)
    const player = new NotificationSoundPlayer({ platform: 'win32', spawn })

    const ok = await player.playFile('C:\\themes\\broken\\assets\\bad.ogg', { preview: true })

    expect(ok).toBe(false)
  })
})
