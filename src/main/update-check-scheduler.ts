// Background timer scheduler for desktop app update checks, supporting deferred startup during
// first-run onboarding and immediate catch-up once a mode is selected.

export interface UpdateCheckSchedulerDeps {
  firstCheckMs: number
  intervalMs: number
  stableTryEvery: number
  isAllowed: () => boolean
  isBeta: () => boolean
  isStableUpToDateToday: () => boolean
  shouldCheckStableTick: () => boolean
  runCheck: () => void
}

export class UpdateCheckScheduler {
  private firstTimer: ReturnType<typeof setTimeout> | null = null
  private intervalTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly deps: UpdateCheckSchedulerDeps) {}

  schedule(immediate: boolean): void {
    if (!this.deps.isAllowed() || this.firstTimer || this.intervalTimer) return
    const startInterval = (): void => {
      if (!this.deps.isAllowed() || this.intervalTimer) return
      let looks = 0
      this.intervalTimer = setInterval(() => {
        if (!this.deps.isAllowed()) return
        looks++
        const due =
          this.deps.isBeta() ||
          (looks % this.deps.stableTryEvery === 0 && this.deps.shouldCheckStableTick())
        if (due) this.deps.runCheck()
      }, this.deps.intervalMs)
      this.intervalTimer.unref?.()
    }
    if (immediate) {
      if (!this.deps.isStableUpToDateToday()) this.deps.runCheck()
      startInterval()
      return
    }
    this.firstTimer = setTimeout(() => {
      this.firstTimer = null
      if (!this.deps.isAllowed()) return
      if (!this.deps.isStableUpToDateToday()) this.deps.runCheck()
      startInterval()
    }, this.deps.firstCheckMs)
    this.firstTimer.unref?.()
  }

  clear(): void {
    if (this.firstTimer) {
      clearTimeout(this.firstTimer)
      this.firstTimer = null
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
    }
  }
}
