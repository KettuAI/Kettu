// Cross-platform desktop notification sound playback in the main process: lazily writes tiny
// synthesized 16-bit PCM WAV files to a local cache directory and plays them through each OS's
// native audio utility so background and windowless notifications stay audible.

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app } from 'electron'
import {
  isPlayableNotificationSoundPreset,
  NOTIFICATION_SOUND_VERSION,
  synthesizeNotificationSoundWav,
  type NotificationSoundPreset,
  type PlayableNotificationSoundPreset,
} from '@shared/notification-sounds'
import { createLogger } from './log'

const log = createLogger('notification-sound')

const LIVE_COOLDOWN_MS = 250
const PLAY_TIMEOUT_MS = 5_000
export const WINDOWS_MEDIA_MAX_MS = 15_000
const FILE_PLAY_TIMEOUT_MS = WINDOWS_MEDIA_MAX_MS + 1_000

const WINDOWS_PLAY_SCRIPT = '(New-Object System.Media.SoundPlayer $env:KETTU_SOUND_PATH).PlaySync()'
// Event-driven WPF MediaPlayer playback: waits for MediaEnded/MediaFailed via DispatcherFrame and
// bounds playback by NaturalDuration + 250 ms (capped at 15 s) so longer theme clips are not cut
// short at 1.8 s and stalled/unsupported files exit cleanly without hanging.
export const WINDOWS_MEDIA_PLAY_SCRIPT = [
  'Add-Type -AssemblyName WindowsBase, PresentationCore',
  '$p = New-Object System.Windows.Media.MediaPlayer',
  '$frame = New-Object System.Windows.Threading.DispatcherFrame',
  '$state = @{ failed = $false }',
  '$timer = New-Object System.Windows.Threading.DispatcherTimer',
  `$timer.Interval = [TimeSpan]::FromMilliseconds(${WINDOWS_MEDIA_MAX_MS})`,
  '$timer.add_Tick({ $timer.Stop(); $frame.Continue = $false })',
  '$p.add_MediaEnded({ $frame.Continue = $false })',
  '$p.add_MediaFailed({ $state.failed = $true; $frame.Continue = $false })',
  `$p.add_MediaOpened({ if ($p.NaturalDuration.HasTimeSpan) { $ms = [Math]::Min(${WINDOWS_MEDIA_MAX_MS}, [Math]::Max(200, [int][Math]::Ceiling($p.NaturalDuration.TimeSpan.TotalMilliseconds) + 250)); $timer.Stop(); $timer.Interval = [TimeSpan]::FromMilliseconds($ms); $timer.Start() }; $p.Play() })`,
  '$timer.Start()',
  'try { $p.Open((New-Object System.Uri($env:KETTU_SOUND_PATH))); if ($frame.Continue) { [System.Windows.Threading.Dispatcher]::PushFrame($frame) } } catch { $state.failed = $true } finally { $timer.Stop(); $p.Stop(); $p.Close() }',
  'if ($state.failed) { exit 1 }',
].join('; ')

interface PlayerCommand {
  file: string
  args: string[]
  env?: NodeJS.ProcessEnv
}

type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export interface NotificationSoundPlayerDeps {
  platform?: NodeJS.Platform
  cacheDir?: () => string
  spawn?: SpawnFn
  now?: () => number
  cooldownMs?: number
  timeoutMs?: number
}

interface ActiveChild {
  child: ChildProcess
  timer: ReturnType<typeof setTimeout>
  cancel: () => void
}

function defaultCacheDir(): string {
  try {
    return join(app.getPath('userData'), 'sounds')
  } catch {
    return join(tmpdir(), 'kettu-sounds')
  }
}

export class NotificationSoundPlayer {
  private readonly platform: NodeJS.Platform
  private readonly cacheDir: () => string
  private readonly spawnFn: SpawnFn
  private readonly now: () => number
  private readonly cooldownMs: number
  private readonly timeoutMs: number
  private readonly fileTimeoutMs: number

  private readonly wavPaths = new Map<PlayableNotificationSoundPreset, Promise<string>>()
  private linuxPlayer: 'paplay' | 'pw-play' | 'aplay' | null = null
  private readonly missingCommands = new Set<string>()
  private lastLiveAt = -Infinity
  private activeLive: ActiveChild | null = null
  private activePreview: ActiveChild | null = null

  constructor(deps: NotificationSoundPlayerDeps = {}) {
    this.platform = deps.platform ?? process.platform
    this.cacheDir = deps.cacheDir ?? defaultCacheDir
    this.spawnFn = deps.spawn ?? spawn
    this.now = deps.now ?? Date.now
    this.cooldownMs = deps.cooldownMs ?? LIVE_COOLDOWN_MS
    this.timeoutMs = deps.timeoutMs ?? PLAY_TIMEOUT_MS
    this.fileTimeoutMs = deps.timeoutMs ?? FILE_PLAY_TIMEOUT_MS
  }

  /** Plays a live notification sound, coalescing rapid bursts within the cooldown window. */
  async play(preset: NotificationSoundPreset): Promise<boolean> {
    if (!isPlayableNotificationSoundPreset(preset)) return false
    const now = this.now()
    if (now - this.lastLiveAt < this.cooldownMs) return false
    this.lastLiveAt = now
    return this.playPreset(preset, 'live')
  }

  /** Plays a validated theme audio file with the same live cooldown window; returns false on failure. */
  async playFile(filePath: string, options: { preview?: boolean } = {}): Promise<boolean> {
    if (!filePath) return false
    const slot = options.preview ? 'preview' : 'live'
    if (slot === 'live') {
      const now = this.now()
      if (now - this.lastLiveAt < this.cooldownMs) return true
      this.lastLiveAt = now
    }
    return this.runAudioPath(filePath, slot, this.fileTimeoutMs)
  }

  /** Plays an immediate Settings preview sound, stopping any previous preview cleanly. */
  async preview(preset: NotificationSoundPreset): Promise<boolean> {
    if (!isPlayableNotificationSoundPreset(preset)) {
      this.stopSlot('preview')
      return false
    }
    return this.playPreset(preset, 'preview')
  }

  /** Stops any in-flight sound playback processes on shutdown. */
  dispose(): void {
    this.stopSlot('live')
    this.stopSlot('preview')
  }

  private async playPreset(
    preset: PlayableNotificationSoundPreset,
    slot: 'live' | 'preview',
  ): Promise<boolean> {
    let wavPath: string
    try {
      wavPath = await this.ensureWavFile(preset)
    } catch (error) {
      log.warn(`Could not prepare notification sound "${preset}": ${(error as Error).message}`)
      return false
    }

    return this.runAudioPath(wavPath, slot, this.timeoutMs)
  }

  private async runAudioPath(
    audioPath: string,
    slot: 'live' | 'preview',
    timeoutMs: number,
  ): Promise<boolean> {
    const candidates = this.commandsFor(audioPath)
    for (const candidate of candidates) {
      if (this.missingCommands.has(candidate.file)) continue
      const outcome = await this.runCommand(candidate, slot, timeoutMs)
      if (outcome === 'ok' || outcome === 'cancelled') {
        if (this.platform === 'linux' && audioPath.toLowerCase().endsWith('.wav')) {
          this.linuxPlayer = candidate.file as 'paplay' | 'pw-play' | 'aplay'
        }
        return true
      }
      if (outcome === 'enoent') {
        this.missingCommands.add(candidate.file)
        continue
      }
      if (this.platform === 'linux') continue
      return false
    }
    return false
  }

  private commandsFor(audioPath: string): PlayerCommand[] {
    const isWav = audioPath.toLowerCase().endsWith('.wav')
    if (this.platform === 'darwin') {
      return [{ file: 'afplay', args: [audioPath] }]
    }
    if (this.platform === 'win32') {
      return [
        {
          file: 'powershell.exe',
          args: [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-Command',
            isWav ? WINDOWS_PLAY_SCRIPT : WINDOWS_MEDIA_PLAY_SCRIPT,
          ],
          env: { ...process.env, KETTU_SOUND_PATH: audioPath },
        },
      ]
    }
    if (this.platform === 'linux') {
      const defaults: readonly ('paplay' | 'pw-play' | 'aplay')[] = isWav
        ? ['paplay', 'pw-play', 'aplay']
        : ['pw-play', 'paplay']
      const order =
        this.linuxPlayer && (isWav || this.linuxPlayer !== 'aplay')
          ? [this.linuxPlayer, ...defaults.filter((item) => item !== this.linuxPlayer)]
          : defaults
      return order.map((file) => ({
        file,
        args: file === 'aplay' ? ['-q', audioPath] : [audioPath],
      }))
    }
    return []
  }

  private ensureWavFile(preset: PlayableNotificationSoundPreset): Promise<string> {
    const cached = this.wavPaths.get(preset)
    if (cached) return cached
    const pending = this.writeWavFile(preset).catch((error) => {
      this.wavPaths.delete(preset)
      throw error
    })
    this.wavPaths.set(preset, pending)
    return pending
  }

  private async writeWavFile(preset: PlayableNotificationSoundPreset): Promise<string> {
    const dir = this.cacheDir()
    await mkdir(dir, { recursive: true })
    const filePath = join(dir, `kettu-sound-${preset}-v${NOTIFICATION_SOUND_VERSION}.wav`)
    try {
      const info = await stat(filePath)
      if (info.isFile() && info.size > 44) return filePath
    } catch {
      // Missing or unreadable cache file: synthesize and write fresh bytes below.
    }
    const bytes = synthesizeNotificationSoundWav(preset)
    await writeFile(filePath, bytes)
    return filePath
  }

  private stopSlot(slot: 'live' | 'preview'): void {
    const current = slot === 'preview' ? this.activePreview : this.activeLive
    if (!current) return
    if (slot === 'preview') this.activePreview = null
    else this.activeLive = null
    current.cancel()
  }

  private runCommand(
    command: PlayerCommand,
    slot: 'live' | 'preview',
    timeoutMs: number,
  ): Promise<'ok' | 'cancelled' | 'enoent' | 'failed'> {
    this.stopSlot(slot)
    return new Promise((resolve) => {
      let settled = false
      let child: ChildProcess
      try {
        child = this.spawnFn(command.file, command.args, {
          stdio: 'ignore',
          windowsHide: true,
          shell: false,
          ...(command.env ? { env: command.env } : {}),
        })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        resolve(code === 'ENOENT' ? 'enoent' : 'failed')
        return
      }

      const finish = (outcome: 'ok' | 'cancelled' | 'enoent' | 'failed'): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (slot === 'preview' && this.activePreview?.child === child) this.activePreview = null
        if (slot === 'live' && this.activeLive?.child === child) this.activeLive = null
        resolve(outcome)
      }

      const cancel = (): void => {
        try {
          child.kill()
        } catch {
          // Child already exited.
        }
        finish('cancelled')
      }

      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // Child already exited.
        }
        finish('failed')
      }, timeoutMs)
      timer.unref?.()

      const entry: ActiveChild = { child, timer, cancel }
      if (slot === 'preview') this.activePreview = entry
      else this.activeLive = entry

      child.once('error', (error: NodeJS.ErrnoException) => {
        finish(error.code === 'ENOENT' ? 'enoent' : 'failed')
      })
      child.once('close', (code) => {
        finish(code === 0 ? 'ok' : 'failed')
      })
    })
  }
}

export const notificationSoundPlayer = new NotificationSoundPlayer()
