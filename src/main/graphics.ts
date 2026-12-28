// Drawing without the graphics card, for computers where Chromium's graphics process keeps
// crashing. Chromium takes the choice only before the app is ready and quits the app after a few
// crashes in a row, so both live in a small file of their own that is read and written at once.

import { app } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GraphicsStatus } from '@shared/crashes'
import { writeFileAtomic } from './json-file'
import { createLogger } from './log'

const log = createLogger('graphics')

const FILE = 'graphics.json'
const CRASHES = 2
const CRASH_WINDOW_MS = 10 * 60_000

interface Kept {
  acceleration: boolean
  /** When the graphics process last crashed repeatedly, until the user answers the notice. */
  crashedAt: number | null
}

/** What the file holds; the defaults for a missing or damaged one. */
export function parseGraphics(text: string): Kept {
  try {
    const { acceleration, crashedAt } = JSON.parse(text) as Record<string, unknown>
    return {
      acceleration: acceleration !== false,
      crashedAt: typeof crashedAt === 'number' && crashedAt > 0 ? crashedAt : null,
    }
  } catch {
    return { acceleration: true, crashedAt: null }
  }
}

export class Graphics {
  private readonly file: string
  private readonly active: boolean
  private kept: Kept
  private notice: boolean
  private crashes: number[] = []
  private saving: Promise<void> = Promise.resolve()
  /** Set by this run's own crashes, which the next start tells of. */
  private crashedAt: number | null = null

  constructor(folder: string) {
    this.file = join(folder, FILE)
    let text = ''
    try {
      text = readFileSync(this.file, 'utf8')
    } catch {
      // Not written yet.
    }
    this.kept = parseGraphics(text)
    this.active = this.kept.acceleration
    this.notice = this.active && this.kept.crashedAt !== null
  }

  status(): GraphicsStatus {
    return {
      acceleration: this.kept.acceleration,
      active: this.active,
      crashedLastRun: this.notice,
    }
  }

  async setAcceleration(on: boolean): Promise<GraphicsStatus> {
    this.kept.acceleration = on
    log.info(`Hardware acceleration is ${on ? 'on' : 'off'} from the next start`)
    await this.dismissNotice()
    return this.status()
  }

  /** The user has seen the notice; what crashed in this run still shows at the next start. */
  async dismissNotice(): Promise<void> {
    this.notice = false
    this.kept.crashedAt = this.crashedAt
    // One at a time: choosing the notice's action also closes it, and both save.
    const saved = this.saving.then(() => writeFileAtomic(this.file, this.text()))
    this.saving = saved.catch(() => {})
    await saved
  }

  /** The graphics process ended by itself. */
  crashed(now: number): void {
    if (!this.active) return
    this.crashes = [...this.crashes.filter((at) => now - at < CRASH_WINDOW_MS), now]
    if (this.crashes.length < CRASHES) return
    this.crashedAt = this.kept.crashedAt = now
    log.warn('The graphics process keeps crashing; the next start offers to run without it')
    try {
      // Chromium may end the app at the next crash, before an asynchronous write is done.
      writeFileSync(this.file, this.text())
    } catch (error) {
      log.error('Could not note the crashes of the graphics process', error)
    }
  }

  private text(): string {
    return `${JSON.stringify({ version: 1, ...this.kept }, null, 2)}\n`
  }
}

let graphics: Graphics | null = null

/** Applies the choice; call it before the app is ready and once the data folder is set. */
export function startGraphics(): void {
  const started = new Graphics(app.getPath('userData'))
  graphics = started
  if (!started.status().active) {
    app.disableHardwareAcceleration()
    log.info('Drawing without hardware acceleration, as chosen in Settings')
  }
  app.on('child-process-gone', (_event, { type, reason }) => {
    // The system or the user ends it as "killed", such as when the computer shuts down.
    if (type === 'GPU' && reason !== 'clean-exit' && reason !== 'killed') {
      started.crashed(Date.now())
      // Tell open renderer windows immediately so terminals/canvases drop WebGL to DOM rendering
      // instead of creating new WebGL contexts that trigger consecutive GPU crashes (#13187).
      void import('./events')
        .then(({ broadcast }) => broadcast('app:command', { kind: 'gpu-crashed' }))
        .catch(() => {})
    }
  })
}

export function currentGraphics(): Graphics {
  if (!graphics) throw new Error('The graphics choice was not read')
  return graphics
}

/** True unless hardware acceleration was explicitly disabled for this run. */
export function isHardwareAccelerationActive(): boolean {
  return graphics ? graphics.status().active : true
}
