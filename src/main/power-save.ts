// Coordinates a single Electron `prevent-app-suspension` power save blocker across all reasons
// that need the computer to stay awake during idle/lock (running routines, Bot work and remote
// access).
// Holding one shared assertion prevents independent features from releasing each other's lock.

import { powerSaveBlocker } from 'electron'
import type { RemotePreventSleep } from '@shared/settings'

export interface PowerSaveBackend {
  start(type: 'prevent-app-suspension'): number
  stop(id: number): void
  isStarted?(id: number): boolean
}

export interface IdleSleepBlockerOptions {
  backend?: PowerSaveBackend
  routinesWorking?: boolean
  botWorkWorking?: boolean
  remoteEnabled?: boolean
  remotePreventSleep?: RemotePreventSleep
  onBattery?: boolean
}

/**
 * Manages a single `prevent-app-suspension` assertion shared by running routines and remote access.
 *
 * Remote access holds the assertion only when `remoteEnabled` is true and either:
 * - `remotePreventSleep === 'always'`, or
 * - `remotePreventSleep === 'ac'` and the computer is not running on battery power.
 *
 * Turning off remote access, switching to battery in `'ac'` mode, or disposing on app quit
 * releases the assertion once no other reason still needs it.
 */
export class IdleSleepBlocker {
  private readonly backend: PowerSaveBackend
  private blocker: number | null = null
  private routinesWorking: boolean
  private botWorkWorking: boolean
  private remoteEnabled: boolean
  private remotePreventSleep: RemotePreventSleep
  private onBattery: boolean
  private disposed = false

  constructor(options: IdleSleepBlockerOptions = {}) {
    this.backend = options.backend ?? powerSaveBlocker
    this.routinesWorking = options.routinesWorking ?? false
    this.botWorkWorking = options.botWorkWorking ?? false
    this.remoteEnabled = options.remoteEnabled ?? false
    this.remotePreventSleep = options.remotePreventSleep ?? 'off'
    this.onBattery = options.onBattery ?? false
    this.reconcile()
  }

  /** Whether the shared power save blocker assertion is currently held. */
  isBlocking(): boolean {
    return this.blocker !== null
  }

  setRoutinesWorking(working: boolean): void {
    if (this.routinesWorking === working) return
    this.routinesWorking = working
    this.reconcile()
  }

  setBotWorkWorking(working: boolean): void {
    if (this.botWorkWorking === working) return
    this.botWorkWorking = working
    this.reconcile()
  }

  setRemote(enabled: boolean, mode: RemotePreventSleep): void {
    if (this.remoteEnabled === enabled && this.remotePreventSleep === mode) return
    this.remoteEnabled = enabled
    this.remotePreventSleep = mode
    this.reconcile()
  }

  setOnBattery(onBattery: boolean): void {
    if (this.onBattery === onBattery) return
    this.onBattery = onBattery
    this.reconcile()
  }

  /** Releases any held assertion and prevents future updates from reacquiring it during quit. */
  dispose(): void {
    this.disposed = true
    this.release()
  }

  private remoteNeedsAwake(): boolean {
    if (!this.remoteEnabled) return false
    if (this.remotePreventSleep === 'always') return true
    if (this.remotePreventSleep === 'ac') return !this.onBattery
    return false
  }

  private reconcile(): void {
    const shouldBlock =
      !this.disposed && (this.routinesWorking || this.botWorkWorking || this.remoteNeedsAwake())
    if (shouldBlock) {
      if (this.blocker === null) {
        this.blocker = this.backend.start('prevent-app-suspension')
      }
    } else {
      this.release()
    }
  }

  private release(): void {
    if (this.blocker === null) return
    const id = this.blocker
    this.blocker = null
    if (!this.backend.isStarted || this.backend.isStarted(id)) {
      this.backend.stop(id)
    }
  }
}
