import {
  app,
  MessageChannelMain,
  nativeImage,
  type MessagePortMain,
  type WebContents,
} from 'electron'
import {
  DEVICE_CALL_TIMEOUT_MS,
  type DeviceCall,
  type DeviceCallAnswer,
} from '@shared/device-agent'
import type { DeviceHostToMain, MainToDeviceHost } from '@shared/host-control'
import { electronNodeRuntime } from '@shared/node-runtime'
import type { PortDevice } from '@shared/remote/device'
import deviceHostPath from '../device-host/index?modulePath'
import { compressDeviceScreenshotAnswer } from './device-screenshot'
import { locale as currentLocale, t } from './i18n'
import { createLogger } from './log'
import { UtilityHost, type UtilityHostEvent, type UtilityHostState } from './utility-host'

const log = createLogger('device-host')
const DEVICE_HOST_IDLE_MS = 5 * 60 * 1000
const DEVICE_HOST_EXEC_ARGV = ['--max-old-space-size=256']
const MAX_PENDING_ENDED_SESSIONS = 2_000

export interface DeviceHostDeps {
  /** Whether paired devices may use this computer's mobile devices. */
  allowDevices(): boolean
  /** The user handed a device back to the turn of `sessionId` after holding it for `durationMs`. */
  onHandedBack?(sessionId: string, durationMs: number): void
  /**
   * Asks the agent host which persisted lease holder session IDs are archived, deleted, or
   * disconnected; returns null while the agent host is unavailable so reconciliation defers.
   */
  reconcileLeases?(sessionIds: string[]): Promise<string[] | null>
}

/**
 * Main's side of the device host, which starts on the first window's or device's port, or on the
 * first device tool call an agent makes.
 */
export class DeviceHost {
  private readonly host: UtilityHost<MainToDeviceHost, DeviceHostToMain>
  private readonly calls = new Map<number, (answer: DeviceCallAnswer) => void>()
  private readonly pending: { callId: number; call: DeviceCall }[] = []
  private readonly pendingDevicePorts: {
    devicePortId: number
    device: PortDevice
    port: MessagePortMain
  }[] = []
  private readonly activeDevicePorts = new Set<number>()
  private readonly activeAgentLeases = new Map<string, Set<string>>()
  private readonly pendingEndedSessions = new Set<string>()
  private readonly inflightEndedSessions = new Set<string>()
  private readonly deferredReconciles = new Map<
    number,
    { sessionIds: string[]; active: boolean; retry: boolean }
  >()
  private nextDevicePortId = 1
  private nextCall = 1
  private windowsVisible = true

  constructor(private readonly deps: DeviceHostDeps) {
    this.host = new UtilityHost<MainToDeviceHost, DeviceHostToMain>({
      label: 'device-host',
      channel: 'device-host',
      modulePath: deviceHostPath,
      serviceName: 'Kettu Device Host',
      execArgv: DEVICE_HOST_EXEC_ARGV,
      idleTimeoutMs: DEVICE_HOST_IDLE_MS,
      isIdle: () =>
        this.calls.size === 0 &&
        this.pending.length === 0 &&
        this.activeDevicePorts.size === 0 &&
        this.pendingDevicePorts.length === 0 &&
        this.activeAgentLeases.size === 0,
      initMessage: () => {
        const endedSessionIds = [...this.pendingEndedSessions]
        this.inflightEndedSessions.clear()
        for (const sessionId of endedSessionIds) this.inflightEndedSessions.add(sessionId)
        return {
          type: 'device-host:init',
          platform: process.platform,
          appVersion: app.getVersion(),
          locale: currentLocale(),
          nodeRuntime: electronNodeRuntime(),
          dataDir: app.getPath('userData'),
          resourcesPath: app.isPackaged ? process.resourcesPath : null,
          allowDevices: deps.allowDevices(),
          windowsVisible: this.windowsVisible,
          ...(endedSessionIds.length > 0 ? { endedSessionIds } : {}),
          ...(deps.reconcileLeases ? { reconcileLeases: true } : {}),
        }
      },
      connectMessage: (windowId) => ({ type: 'device-host:connect', windowId }),
      shutdownMessage: { type: 'device-host:shutdown' },
      readyType: 'device-host:ready',
      stoppedType: 'device-host:stopped',
      onMessage: (message) => this.receive(message, deps),
      onReady: () => {
        for (const sessionId of this.inflightEndedSessions) {
          this.pendingEndedSessions.delete(sessionId)
        }
        this.inflightEndedSessions.clear()
        this.flushPendingEndedSessions()
        this.flushPending()
      },
      onExit: (_clean, reason) => {
        this.activeAgentLeases.clear()
        this.inflightEndedSessions.clear()
        this.deferredReconciles.clear()
        if (reason === 'idle') {
          const queuedPortIds = new Set(this.pendingDevicePorts.map((item) => item.devicePortId))
          for (const portId of [...this.activeDevicePorts]) {
            if (!queuedPortIds.has(portId)) this.activeDevicePorts.delete(portId)
          }
          const queuedIds = new Set(this.pending.map((item) => item.callId))
          for (const [callId, resolve] of [...this.calls]) {
            if (queuedIds.has(callId)) continue
            this.calls.delete(callId)
            resolve({ error: { code: 'unavailable', message: t('deviceHost.stopped') } })
          }
          return
        }
        this.activeDevicePorts.clear()
        for (const resolve of this.calls.values()) {
          resolve({ error: { code: 'unavailable', message: t('deviceHost.stopped') } })
        }
        this.calls.clear()
        this.pending.length = 0
        for (const entry of this.pendingDevicePorts.splice(0)) entry.port.close()
      },
    })
  }

  get state(): UtilityHostState {
    return this.host.state
  }

  history(): UtilityHostEvent[] {
    return this.host.history()
  }

  connect(webContents: WebContents): void {
    this.host.connect(webContents)
  }

  revoke(webContents: WebContents): void {
    this.host.revoke(webContents)
  }

  /** A port for a paired device, starting the host if it has not run yet; null while it cannot run. */
  connectDevice(device: PortDevice): MessagePortMain | null {
    this.host.touch()
    this.host.start()
    const { port1, port2 } = new MessageChannelMain()
    const devicePortId = this.nextDevicePortId++
    if (
      this.host.post({ type: 'device-host:connect', windowId: -1, device, devicePortId }, [port1])
    ) {
      this.activeDevicePorts.add(devicePortId)
      return port2
    }
    if (this.host.state === 'stopping') {
      this.activeDevicePorts.add(devicePortId)
      this.pendingDevicePorts.push({ devicePortId, device, port: port1 })
      return port2
    }
    port1.close()
    port2.close()
    return null
  }

  restart(): void {
    this.host.restart()
  }

  setAllowDevices(allowed: boolean): void {
    if (!allowed) {
      this.activeDevicePorts.clear()
      for (const entry of this.pendingDevicePorts.splice(0)) entry.port.close()
      this.host.touch()
    }
    this.host.post({ type: 'device-host:allow-devices', allowed })
  }

  /** Whether a desktop window shows, which the host lists devices again for while it does. */
  setWindowsVisible(visible: boolean): void {
    if (visible === this.windowsVisible) return
    this.windowsVisible = visible
    this.host.post({ type: 'device-host:windows-visible', visible })
  }

  /** Tells the process the interface language changed, for the text it writes. */
  localeChanged(): void {
    this.host.post({ type: 'device-host:locale', locale: currentLocale() })
  }

  endSessions(sessionIds: string[]): void {
    if (sessionIds.length === 0) return
    for (const sessionId of sessionIds) this.activeAgentLeases.delete(sessionId)
    const state = this.host.state
    if (state === 'ready' && this.host.post({ type: 'device-host:sessions-ended', sessionIds })) {
      return
    }
    if (
      state === 'starting' &&
      this.host.post({ type: 'device-host:sessions-ended', sessionIds })
    ) {
      // Sent in FIFO order ahead of later calls, and retained until ready in case startup crashes.
      for (const sessionId of sessionIds) {
        this.queueEndedSession(sessionId)
        this.inflightEndedSessions.add(sessionId)
      }
      return
    }
    // Host is idle, stopping, or restarting; buffer until startup delivers them reliably.
    for (const sessionId of sessionIds) this.queueEndedSession(sessionId)
  }

  /** Retries any startup lease reconciliation that arrived while the agent host was still starting. */
  flushDeferredReconcile(): void {
    if (this.deferredReconciles.size === 0) return
    for (const [requestId, entry] of [...this.deferredReconciles.entries()]) {
      if (entry.active) {
        entry.retry = true
      } else {
        this.runReconcile(requestId, entry.sessionIds)
      }
    }
  }

  /** The turn of a session whose agent acted on devices ended; null: every turn of the host. */
  turnEnded(sessionId: string | null): void {
    this.host.post({ type: 'device-host:turn-ended', sessionId })
  }

  /** Runs an agent's device call, starting the host when it is not running. */
  call(call: DeviceCall): Promise<DeviceCallAnswer> {
    this.host.touch()
    this.host.start()
    const callId = this.nextCall++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.calls.delete(callId)
        this.host.touch()
        resolve({ error: { code: 'failed', message: t('deviceHost.silent') } })
      }, DEVICE_CALL_TIMEOUT_MS)
      this.calls.set(callId, (answer) => {
        clearTimeout(timer)
        this.trackLease(call, answer)
        this.host.touch()
        resolve(compressDeviceScreenshotAnswer(call, answer, nativeImage))
      })
      if (!this.host.post({ type: 'device-host:call', callId, call })) {
        // The host is still starting; the post is retried once it reports ready.
        this.pending.push({ callId, call })
      }
    })
  }

  private trackLease(call: DeviceCall, answer: DeviceCallAnswer): void {
    if (call.kind === 'open' && 'result' in answer) {
      const value = answer.result.value as
        { device?: { id?: unknown }; reclaimedFrom?: unknown } | undefined
      const openedId = typeof value?.device?.id === 'string' ? value.device.id : call.deviceId
      if (typeof value?.reclaimedFrom === 'string') {
        const previous = this.activeAgentLeases.get(value.reclaimedFrom)
        if (previous) {
          previous.delete(openedId)
          previous.delete(call.deviceId)
          if (previous.size === 0) this.activeAgentLeases.delete(value.reclaimedFrom)
        }
      }
      let set = this.activeAgentLeases.get(call.sessionId)
      if (!set) {
        set = new Set()
        this.activeAgentLeases.set(call.sessionId, set)
      }
      set.add(openedId)
      return
    }
    if (call.kind === 'close') {
      const set = this.activeAgentLeases.get(call.sessionId)
      if (!set) return
      set.delete(call.deviceId)
      if (set.size === 0) this.activeAgentLeases.delete(call.sessionId)
      return
    }
    if (call.kind === 'reclaim_ended') {
      for (const sessionId of call.sessionIds) this.activeAgentLeases.delete(sessionId)
    }
  }

  private queueEndedSession(sessionId: string): void {
    this.inflightEndedSessions.delete(sessionId)
    this.pendingEndedSessions.delete(sessionId)
    this.pendingEndedSessions.add(sessionId)
    while (this.pendingEndedSessions.size > MAX_PENDING_ENDED_SESSIONS) {
      const oldest = this.pendingEndedSessions.values().next().value
      if (oldest === undefined) break
      this.pendingEndedSessions.delete(oldest)
    }
  }

  private flushPendingEndedSessions(): void {
    if (this.pendingEndedSessions.size === 0) return
    const sessionIds = [...this.pendingEndedSessions]
    this.pendingEndedSessions.clear()
    if (!this.host.post({ type: 'device-host:sessions-ended', sessionIds })) {
      for (const sessionId of sessionIds) this.queueEndedSession(sessionId)
    }
  }

  private runReconcile(requestId: number, sessionIds: string[]): void {
    const reconcile = this.deps.reconcileLeases
    if (!reconcile || sessionIds.length === 0) {
      this.deferredReconciles.delete(requestId)
      this.host.post({
        type: 'device-host:reconcile-leases-result',
        requestId,
        endedSessionIds: [],
      })
      return
    }
    const entry = { sessionIds, active: true, retry: false }
    this.deferredReconciles.set(requestId, entry)
    void reconcile(sessionIds)
      .catch(() => null)
      .then((endedSessionIds) => {
        if (this.deferredReconciles.get(requestId) !== entry) return
        if (endedSessionIds === null) {
          entry.active = false
          if (this.host.state !== 'starting' && this.host.state !== 'ready') {
            this.deferredReconciles.delete(requestId)
            return
          }
          if (entry.retry) {
            this.runReconcile(requestId, sessionIds)
          }
          return
        }
        this.deferredReconciles.delete(requestId)
        for (const sessionId of endedSessionIds) this.activeAgentLeases.delete(sessionId)
        const posted = this.host.post({
          type: 'device-host:reconcile-leases-result',
          requestId,
          endedSessionIds,
        })
        if (!posted && endedSessionIds.length > 0) {
          for (const sessionId of endedSessionIds) this.queueEndedSession(sessionId)
        }
      })
  }

  flushPending(): void {
    for (const entry of this.pendingDevicePorts.splice(0)) {
      if (
        this.host.post(
          {
            type: 'device-host:connect',
            windowId: -1,
            device: entry.device,
            devicePortId: entry.devicePortId,
          },
          [entry.port],
        )
      ) {
        this.activeDevicePorts.add(entry.devicePortId)
      } else {
        this.activeDevicePorts.delete(entry.devicePortId)
        entry.port.close()
      }
    }
    for (const { callId, call } of this.pending.splice(0)) {
      if (!this.host.post({ type: 'device-host:call', callId, call }))
        this.pending.push({ callId, call })
    }
  }

  stop(): Promise<void> {
    return this.host.stop()
  }

  private receive(message: DeviceHostToMain, deps: DeviceHostDeps): void {
    if (message.type === 'device-host:handed-back') {
      const { sessionId, durationMs } = message
      if (typeof sessionId === 'string' && Number.isSafeInteger(durationMs) && durationMs >= 0) {
        deps.onHandedBack?.(sessionId, durationMs)
      }
      return
    }
    if (message.type === 'device-host:reconcile-leases') {
      const { requestId, sessionIds } = message
      if (
        Number.isSafeInteger(requestId) &&
        Array.isArray(sessionIds) &&
        sessionIds.every((id) => typeof id === 'string')
      ) {
        this.runReconcile(requestId, sessionIds)
      }
      return
    }
    if (message.type === 'device-host:device-port-closed') {
      if (
        Number.isSafeInteger(message.devicePortId) &&
        this.activeDevicePorts.delete(message.devicePortId) &&
        this.activeDevicePorts.size === 0
      ) {
        this.host.touch()
      }
      return
    }
    if (message.type !== 'device-host:answer') {
      log.warn(`Ignored unknown message "${message.type}"`)
      return
    }
    const resolve = this.calls.get(message.callId)
    if (!resolve) return
    this.calls.delete(message.callId)
    resolve(message.answer)
  }
}
