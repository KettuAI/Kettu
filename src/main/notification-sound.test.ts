import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
}))

const { NotificationSoundPlayer } = await import('./notification-sound')

class FakeChild extends EventEmitter {
  killed = false
  kill(): boolean {
    this.killed = true
    return true
  }
}

interface SpawnCall {
  command: string
  args: readonly string[]
  options: SpawnOptions
  child: FakeChild
}

describe('NotificationSoundPlayer', () => {
  let cacheDir: string

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), 'kettu-sound-test-'))
  })

  afterEach(async () => {
    await rm(cacheDir, { recursive: true, force: true })
  })

  it('writes a cached WAV file and runs afplay on macOS', async () => {
    const calls: SpawnCall[] = []
    const player = new NotificationSoundPlayer({
      platform: 'darwin',
      cacheDir: () => cacheDir,
      spawn: (command, args, options) => {
        const child = new FakeChild()
        calls.push({ command, args, options, child })
        queueMicrotask(() => child.emit('close', 0))
        return child as unknown as ChildProcess
      },
    })

    expect(await player.preview('none')).toBe(false)
    expect(calls).toHaveLength(0)

    expect(await player.preview('glass')).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('afplay')
    expect(calls[0]!.args).toHaveLength(1)
    expect(calls[0]!.options.shell).toBe(false)

    const wav = await readFile(calls[0]!.args[0]!)
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE')
  })

  it('passes WAV path through env var with windowsHide on Windows', async () => {
    const calls: SpawnCall[] = []
    const player = new NotificationSoundPlayer({
      platform: 'win32',
      cacheDir: () => cacheDir,
      spawn: (command, args, options) => {
        const child = new FakeChild()
        calls.push({ command, args, options, child })
        queueMicrotask(() => child.emit('close', 0))
        return child as unknown as ChildProcess
      },
    })

    expect(await player.preview('pop')).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('powershell.exe')
    expect(calls[0]!.options.windowsHide).toBe(true)
    expect(calls[0]!.options.shell).toBe(false)
    expect(calls[0]!.options.env?.KETTU_SOUND_PATH).toContain('kettu-sound-pop-')
  })

  it('falls back across paplay, pw-play, and aplay on Linux and caches the working binary', async () => {
    const seen: string[] = []
    const player = new NotificationSoundPlayer({
      platform: 'linux',
      cacheDir: () => cacheDir,
      spawn: (command) => {
        seen.push(command)
        const child = new FakeChild()
        queueMicrotask(() => {
          if (command === 'paplay') {
            const err = Object.assign(new Error('missing'), { code: 'ENOENT' })
            child.emit('error', err)
          } else {
            child.emit('close', 0)
          }
        })
        return child as unknown as ChildProcess
      },
    })

    expect(await player.preview('tink')).toBe(true)
    expect(seen).toEqual(['paplay', 'pw-play'])

    // Subsequent calls go straight to the discovered player.
    expect(await player.preview('basso')).toBe(true)
    expect(seen).toEqual(['paplay', 'pw-play', 'pw-play'])
  })

  it('coalesces rapid live notifications within cooldown while keeping previews immediate', async () => {
    let clock = 1_000
    const spawned: FakeChild[] = []
    const player = new NotificationSoundPlayer({
      platform: 'darwin',
      cacheDir: () => cacheDir,
      now: () => clock,
      cooldownMs: 250,
      spawn: () => {
        const child = new FakeChild()
        spawned.push(child)
        queueMicrotask(() => child.emit('close', 0))
        return child as unknown as ChildProcess
      },
    })

    expect(await player.play('pop')).toBe(true)
    clock += 100
    expect(await player.play('tink')).toBe(false)
    clock += 200
    expect(await player.play('basso')).toBe(true)
    expect(spawned).toHaveLength(2)

    // Previews ignore live cooldown.
    expect(await player.preview('glass')).toBe(true)
    expect(await player.preview('chime')).toBe(true)
    expect(spawned).toHaveLength(4)
  })

  it('cancels an in-flight preview when a new preview starts or on dispose', async () => {
    const children: FakeChild[] = []
    const player = new NotificationSoundPlayer({
      platform: 'darwin',
      cacheDir: () => cacheDir,
      spawn: () => {
        const child = new FakeChild()
        children.push(child)
        return child as unknown as ChildProcess
      },
    })

    const first = player.preview('glass')
    await vi.waitFor(() => expect(children).toHaveLength(1))

    const second = player.preview('basso')
    await vi.waitFor(() => expect(children).toHaveLength(2))
    expect(children[0]!.killed).toBe(true)
    expect(await first).toBe(true)

    player.dispose()
    expect(children[1]!.killed).toBe(true)
    expect(await second).toBe(true)
  })
})
