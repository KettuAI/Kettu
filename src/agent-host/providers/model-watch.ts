// Keeps the providers' models up to date in the background, so that a model a provider adds shows
// up without anyone opening Settings.

const FIRST_DELAY_MS = 20_000
const CHECK_EVERY_MS = 5 * 60_000
/** A proxy on this computer changes with the accounts in it, and asking it costs nothing. */
const LOCAL_EVERY_MS = 5 * 60_000
const REMOTE_EVERY_MS = 15 * 60_000

export interface ModelWatchDeps {
  refreshDueModels(localMs: number, remoteMs: number): Promise<void>
}

export class ProviderModelWatch {
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false

  constructor(private readonly deps: ModelWatchDeps) {}

  start(delayMs = FIRST_DELAY_MS): void {
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.deps
        .refreshDueModels(LOCAL_EVERY_MS, REMOTE_EVERY_MS)
        .catch(() => {})
        .then(() => this.start(CHECK_EVERY_MS))
    }, delayMs)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}
