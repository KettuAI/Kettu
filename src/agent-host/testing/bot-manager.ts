import { BotManager } from '../bots/manager'

/**
 * A Bot manager that is quiet once disposed. It starts work nobody awaits, which `dispose` leaves
 * running: loading it sweeps its Bots' temporary folders, which makes those folders again, and a
 * session's events can open a main chat, which writes the session index. A test that removes the
 * data folder has to wait for all of it.
 */
export class QuietBotManager extends BotManager {
  private readonly running = new Set<Promise<unknown>>()

  override sweepTempFolders(): Promise<void> {
    return this.track(super.sweepTempFolders())
  }

  override onLocalSessionUpdate(
    ...args: Parameters<BotManager['onLocalSessionUpdate']>
  ): ReturnType<BotManager['onLocalSessionUpdate']> {
    return this.track(super.onLocalSessionUpdate(...args))
  }

  override onWorkPermissionRequested(
    ...args: Parameters<BotManager['onWorkPermissionRequested']>
  ): ReturnType<BotManager['onWorkPermissionRequested']> {
    return this.track(super.onWorkPermissionRequested(...args))
  }

  override onWorkPermissionSettled(
    ...args: Parameters<BotManager['onWorkPermissionSettled']>
  ): ReturnType<BotManager['onWorkPermissionSettled']> {
    return this.track(super.onWorkPermissionSettled(...args))
  }

  override async dispose(): Promise<void> {
    await super.dispose()
    while (this.running.size > 0) await Promise.allSettled(this.running)
  }

  /** Keeps `work` until it settles; a failure stays its caller's to see. */
  private track<T>(work: Promise<T>): Promise<T> {
    const done = (): void => void this.running.delete(work)
    this.running.add(work)
    work.then(done, done)
    return work
  }
}
