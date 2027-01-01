import { release } from 'node:os'
import { app, MessageChannelMain, type MessagePortMain, type WebContents } from 'electron'
import type { BusyTerminal, MainToTerminalHost, TerminalHostToMain } from '@shared/host-control'
import type { ProjectFolderMove } from '@shared/project-move'
import type { PortDevice } from '@shared/remote/device'
import type { ProxySettings, TerminalSettings } from '@shared/settings'
import {
  TERMINAL_CALL_TIMEOUT_MS,
  type TerminalCall,
  type TerminalCallAnswer,
} from '@shared/terminal-agent'
import { CoreTerminalApp } from '../terminal-host/core-app'
import terminalHostPath from '../terminal-host/index?modulePath'
import { corePath } from './core-path'
import { startCoreTerminals } from './core-terminal'
import { locale as currentLocale, t } from './i18n'
import { createLogger } from './log'
import {
  queryUtilityHostBusy,
  UtilityHost,
  type BusyQueryResult,
  type UtilityHostEvent,
  type UtilityHostState,
} from './utility-host'

const log = createLogger('terminal-host')
const TERMINAL_HOST_IDLE_MS = 5 * 60 * 1000
const IDLE_PROBE_TIMEOUT_MS = 2_000
/** The first build of Windows whose own pseudo-consoles work, which kettu-core needs. */
const CONPTY_BUILD = 18309

export interface TerminalHostDeps {
  settings(): TerminalSettings
  proxy?(): ProxySettings
  onReady?(): void
  /** The user handed back a terminal an agent's turn uses, after holding it for `durationMs`. */
  onHandedBack?(sessionId: string, durationMs: number): void
}

function windowsBuild(): number {
  return Number(release().split('.')[2])
}

function isBusyTerminal(value: unknown): value is BusyTerminal {
  if (typeof value !== 'object' || value === null) return false
  const { id, projectPath, title, pid, background } = value as Record<string, unknown>
  if (typeof id !== 'string' || typeof projectPath !== 'string' || typeof title !== 'string') {
    return false
  }
  if (pid !== undefined && (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0)) {
    return false
  }
  if (background !== undefined && typeof background !== 'boolean') return false
  return true
}

/** Main's side of the terminal host, which starts on the first window's or device's port. */
export class TerminalHost {
  private readonly host: UtilityHost<MainToTerminalHost, TerminalHostToMain>
  private projects: string[] = []
  private authCommands: string[] = []
  private readonly busyRequests = new Map<number, (result: BusyQueryResult<BusyTerminal>) => void>()
  private nextBusyId = 1
  private readonly idleChecks = new Map<number, (idle: boolean) => void>()
  private nextIdleCheckId = 1
  private readonly calls = new Map<number, (answer: TerminalCallAnswer) => void>()
  private readonly pending: { callId: number; call: TerminalCall }[] = []
  private readonly pendingDevicePorts: {
    devicePortId: number
    device: PortDevice
    port: MessagePortMain
  }[] = []
  private readonly activeDevicePorts = new Set<number>()
  private activeTerminals = 0
  private nextDevicePortId = 1
  private nextCall = 1

  constructor(deps: TerminalHostDeps) {
    const program = corePath()
    const core =
      program && (process.platform !== 'win32' || windowsBuild() >= CONPTY_BUILD)
        ? new CoreTerminalApp(program, process.platform, app.getVersion(), process.env)
        : null
    this.host = new UtilityHost<MainToTerminalHost, TerminalHostToMain>({
      label: 'terminal-host',
      channel: 'terminal-host',
      modulePath: terminalHostPath,
      program: () => core && startCoreTerminals(core),
      serviceName: 'Kettu Terminal Host',
      idleTimeoutMs: TERMINAL_HOST_IDLE_MS,
      allowIdleWithClients: true,
      isIdle: () => this.canIdleStop(),
      initMessage: () => ({
        type: 'terminal-host:init',
        platform: process.platform,
        appVersion: app.getVersion(),
        locale: currentLocale(),
        settings: deps.settings(),
        ...(deps.proxy ? { proxy: deps.proxy() } : {}),
        projects: this.projects,
        authCommands: this.authCommands,
      }),
      connectMessage: (windowId) => ({ type: 'terminal-host:connect', windowId }),
      shutdownMessage: { type: 'terminal-host:shutdown' },
      readyType: 'terminal-host:ready',
      stoppedType: 'terminal-host:stopped',
      alive: { ask: { type: 'terminal-host:alive' }, answer: 'terminal-host:alive' },
      onMessage: (message) => this.receive(message, deps),
      onReady: () => {
        this.flushPending()
        deps.onReady?.()
      },
      onExit: (clean, reason) => {
        if (!clean) core?.failed()
        this.activeTerminals = 0
        for (const resolve of this.busyRequests.values()) {
          resolve({ ok: false, reason: 'unavailable' })
        }
        this.busyRequests.clear()
        for (const resolve of this.idleChecks.values()) resolve(false)
        this.idleChecks.clear()
        if (reason === 'idle') {
          const queuedPortIds = new Set(this.pendingDevicePorts.map((item) => item.devicePortId))
          for (const portId of [...this.activeDevicePorts]) {
            if (!queuedPortIds.has(portId)) this.activeDevicePorts.delete(portId)
          }
          const queuedIds = new Set(this.pending.map((item) => item.callId))
          for (const [callId, resolve] of [...this.calls]) {
            if (queuedIds.has(callId)) continue
            this.calls.delete(callId)
            resolve({ error: { code: 'unavailable', message: t('terminalHost.stopped') } })
          }
          return
        }
        this.activeDevicePorts.clear()
        for (const resolve of this.calls.values()) {
          resolve({ error: { code: 'unavailable', message: t('terminalHost.stopped') } })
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

  /** Whether it may hold terminals: started and not stopped or crashed since. */
  get running(): boolean {
    return this.host.state === 'starting' || this.host.state === 'ready'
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

  /**
   * A port for a paired device's terminals, starting the host if it has not run yet; null while it
   * cannot run.
   */
  connectDevice(device: PortDevice): MessagePortMain | null {
    this.host.touch()
    this.host.start()
    const { port1, port2 } = new MessageChannelMain()
    const devicePortId = this.nextDevicePortId++
    if (
      this.host.post({ type: 'terminal-host:connect', windowId: -1, device, devicePortId }, [port1])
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

  pushSettings(settings: TerminalSettings): void {
    this.host.post({ type: 'terminal-host:settings', settings })
  }

  /** 将最新代理设置同步给终端宿主，供 Agent 登录终端使用。 */
  pushProxy(proxy: ProxySettings): void {
    this.host.post({ type: 'terminal-host:proxy', proxy })
  }

  /** Tells the process the interface language changed, for the text it writes. */
  localeChanged(): void {
    this.host.post({ type: 'terminal-host:locale', locale: currentLocale() })
  }

  setProjects(paths: string[]): void {
    this.projects = paths
    this.host.post({ type: 'terminal-host:projects', paths })
  }

  projectsMoved(moves: ProjectFolderMove[]): void {
    this.host.post({ type: 'terminal-host:project-moves', moves })
  }

  endSessions(sessionIds: string[]): void {
    this.host.post({ type: 'terminal-host:sessions-ended', sessionIds })
  }

  setAuthCommands(commands: string[]): void {
    this.authCommands = commands
    this.host.post({ type: 'terminal-host:auth-commands', commands })
  }

  /** The turn of a session whose agent used a terminal ended; null: every turn of the host. */
  turnEnded(sessionId: string | null): void {
    this.host.post({ type: 'terminal-host:turn-ended', sessionId })
  }

  /** Runs an agent's terminal call, starting the host when it is not running. */
  call(call: TerminalCall): Promise<TerminalCallAnswer> {
    this.host.touch()
    this.host.start()
    const callId = this.nextCall++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.calls.delete(callId)
        // Its caller has the failure, so a call still queued must not run once the host is ready.
        const queued = this.pending.findIndex((entry) => entry.callId === callId)
        if (queued !== -1) this.pending.splice(queued, 1)
        this.host.touch()
        resolve({ error: { code: 'failed', message: t('terminalHost.silent') } })
      }, TERMINAL_CALL_TIMEOUT_MS)
      this.calls.set(callId, (answer) => {
        clearTimeout(timer)
        this.host.touch()
        resolve(answer)
      })
      // While the host still starts, the call waits for it to report ready.
      if (!this.host.post({ type: 'terminal-host:call', callId, call })) {
        this.pending.push({ callId, call })
      }
    })
  }

  private flushPending(): void {
    for (const entry of this.pendingDevicePorts.splice(0)) {
      if (
        this.host.post(
          {
            type: 'terminal-host:connect',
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
      if (!this.host.post({ type: 'terminal-host:call', callId, call })) {
        this.pending.push({ callId, call })
      }
    }
  }

  /** Checks that zero live terminals (busy or idle) remain before allowing idle shutdown. */
  private canIdleStop(): Promise<boolean> {
    if (
      this.activeTerminals > 0 ||
      this.calls.size > 0 ||
      this.pending.length > 0 ||
      this.busyRequests.size > 0 ||
      this.activeDevicePorts.size > 0 ||
      this.pendingDevicePorts.length > 0 ||
      this.host.state !== 'ready'
    ) {
      return Promise.resolve(false)
    }
    // Query idle state over the existing parent control channel instead of allocating a fresh
    // MessageChannelMain pair (avoids native MessagePortMain / ExternalEntityTable churn).
    const requestId = this.nextIdleCheckId++
    return new Promise((resolve) => {
      const finish = (idle: boolean): void => {
        if (!this.idleChecks.delete(requestId)) return
        clearTimeout(timer)
        resolve(idle)
      }
      const timer = setTimeout(() => finish(false), IDLE_PROBE_TIMEOUT_MS)
      timer.unref?.()
      this.idleChecks.set(requestId, finish)
      if (!this.host.postSilent({ type: 'terminal-host:idle-check', requestId })) {
        finish(false)
      }
    })
  }

  /**
   * Queries terminals running a command, preserving whether the host explicitly confirmed the
   * result (`ok: true`) or timed out / was unavailable (`ok: false`).
   */
  queryBusy(timeoutMs: number): Promise<BusyQueryResult<BusyTerminal>> {
    return queryUtilityHostBusy({
      state: this.host.state,
      timeoutMs,
      nextRequestId: () => this.nextBusyId++,
      pending: this.busyRequests,
      post: (requestId) => this.host.post({ type: 'terminal-host:busy-request', requestId }),
      onTimeout: (ms) => log.warn(`No busy answer within ${ms} ms`),
    })
  }

  /** Terminals running a command, or none when the host is not running or does not answer. */
  async busy(timeoutMs: number): Promise<BusyTerminal[]> {
    const result = await this.queryBusy(timeoutMs)
    return result.ok ? result.items : []
  }

  stop(): Promise<void> {
    return this.host.stop()
  }

  private receive(message: TerminalHostToMain, deps: TerminalHostDeps): void {
    if (message.type === 'terminal-host:answer') {
      const resolve = this.calls.get(message.callId)
      if (!resolve) return
      this.calls.delete(message.callId)
      resolve(message.answer)
      return
    }
    if (message.type === 'terminal-host:handed-back') {
      const { sessionId, durationMs } = message
      if (typeof sessionId === 'string' && Number.isSafeInteger(durationMs) && durationMs >= 0) {
        deps.onHandedBack?.(sessionId, durationMs)
      }
      return
    }
    if (message.type === 'terminal-host:idle-status') {
      const resolve = this.idleChecks.get(message.requestId)
      if (resolve) resolve(message.idle === true)
      return
    }
    if (message.type === 'terminal-host:activity') {
      if (Number.isSafeInteger(message.activeCount) && message.activeCount >= 0) {
        this.activeTerminals = message.activeCount
        this.host.touch()
      }
      return
    }
    if (message.type === 'terminal-host:device-port-closed') {
      if (
        Number.isSafeInteger(message.devicePortId) &&
        this.activeDevicePorts.delete(message.devicePortId) &&
        this.activeDevicePorts.size === 0
      ) {
        this.host.touch()
      }
      return
    }
    if (message.type !== 'terminal-host:busy') {
      log.warn(`Ignored unknown message "${message.type}"`)
      return
    }
    const resolve = this.busyRequests.get(message.requestId)
    if (!resolve) return
    this.busyRequests.delete(message.requestId)
    resolve({
      ok: true,
      items: Array.isArray(message.terminals) ? message.terminals.filter(isBusyTerminal) : [],
    })
  }
}
