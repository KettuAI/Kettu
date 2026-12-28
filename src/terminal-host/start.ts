// The terminal host's process, whatever runs it: main's messages in over the control channel, the
// host's out, and each client's port as it connects. index.ts runs it in Electron's utility
// process, node-main.ts under Node.js.

import type { MainToTerminalHost, TerminalHostToMain } from '@shared/host-control'
import { setLocale, t } from '@shared/hosts-text'
import { isLocale } from '@shared/locale'
import { writeLog } from '@shared/log/process-log'
import type { ControlChannel, PortChannel } from '@shared/port-channel'
import type { FromPort } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import type { TerminalEvent } from '@shared/terminal-host'
import { readCommandLine } from './command-title'
import { TerminalHostReclaimer } from './idle-reclaim'
import { readTtyModes } from './password'
import { type Canonicalize, ProjectRegistry } from './projects'
import { loadNodePty } from './pty-loader'
import { PortServer } from './server'
import type { Environment, FindOnPath } from './shell'
import { type PtySpawn, TerminalManager } from './terminals'
import { listUnixProcesses } from './unix-busy'
import { disposeWindowsProcessReader, listWindowsProcesses } from './windows-busy'
import { killWindowsProcessTree } from './windows-kill'

export interface StartedTerminalHost {
  /**
   * A client's port, from the window `windowId` names or for the paired device `device` names;
   * closed if the host has not started.
   */
  connect(
    port: PortChannel<FromPort<TerminalEvent>>,
    windowId: number,
    device?: PortDevice | null,
    devicePortId?: number,
  ): void
}

export interface TerminalHostOptions {
  /** Loads node-pty; tests run the host with a fake pty instead. */
  loadPty?: () => Promise<PtySpawn>
  /** Terminates a Windows process tree; tests override this to avoid spawning taskkill.exe. */
  killWindowsTree?: (pid: number) => Promise<void>
  /** Overrides Windows shutdown teardown timeout in milliseconds. */
  windowsDisposeTimeoutMs?: number
  /** Overrides shell PATH lookup for deterministic tests. */
  findOnPath?: FindOnPath
  /** Overrides process environment for deterministic tests. */
  env?: Environment
  /** Overrides project path canonicalization for deterministic tests. */
  canonicalizeProject?: Canonicalize
  /** Overrides process exit; defaults to exiting on the next immediate tick. */
  exit?: (code: number) => void
}

function warn(message: string): void {
  writeLog('warn', 'host', message)
}

function logShell(level: 'info' | 'warn', message: string, data?: Record<string, unknown>): void {
  writeLog(level, 'shell', message, data)
}

export function startTerminalHost(
  control: ControlChannel<MainToTerminalHost, TerminalHostToMain>,
  options: TerminalHostOptions = {},
): StartedTerminalHost {
  const env = options.env ?? process.env
  const exit =
    options.exit ??
    ((code: number) => {
      // Lets terminal-host:stopped leave before the process ends.
      setImmediate(() => process.exit(code))
    })
  const send = (message: TerminalHostToMain): void => control.send(message)
  let manager: TerminalManager | null = null
  let server: PortServer | null = null
  let projects: ProjectRegistry | null = null
  const reclaimer = new TerminalHostReclaimer({ warn })
  let shuttingDown = false

  function init(message: Extract<MainToTerminalHost, { type: 'terminal-host:init' }>): void {
    if (isLocale(message.locale)) setLocale(message.locale)
    projects = new ProjectRegistry(message.platform, options.canonicalizeProject)
    projects.set(message.projects)
    const terminals = new TerminalManager({
      platform: message.platform,
      appVersion: message.appVersion,
      env,
      projects,
      loadPty: options.loadPty ?? (() => loadNodePty(message.platform)),
      findOnPath: options.findOnPath,
      windowsProcesses:
        message.platform === 'win32'
          ? (timeoutMs) => {
              reclaimer.noteChurn(1)
              return listWindowsProcesses(env, timeoutMs)
            }
          : undefined,
      unixProcesses:
        message.platform !== 'win32' ? () => listUnixProcesses(message.platform) : undefined,
      killWindowsTree:
        message.platform === 'win32'
          ? (options.killWindowsTree ?? ((pid) => killWindowsProcessTree(pid, env)))
          : undefined,
      windowsDisposeTimeoutMs: options.windowsDisposeTimeoutMs,
      warn,
      log: logShell,
      isDevicePort: (port) => server?.isDevice(port) ?? false,
      isPortOpen: (port) => server?.isOpen(port) ?? false,
      handedBack: (sessionId, durationMs) => {
        if (!shuttingDown) {
          send({ type: 'terminal-host:handed-back', sessionId, durationMs: Math.round(durationMs) })
        }
      },
      onCountChange: (activeCount) => {
        reclaimer.noteChurn(2)
        if (!shuttingDown) send({ type: 'terminal-host:activity', activeCount })
      },
      commandLine: (pty) => readCommandLine(message.platform, pty.pid, pty.ptsName),
      ttyModes: (pty) =>
        pty.ptsName ? readTtyModes(message.platform, pty.ptsName) : Promise.resolve(null),
      sink: {
        data: (id, data, ports) => {
          for (const port of ports) server?.send(port, { type: 'terminal.data', id, data })
        },
        replay: (id, port, replay) => server?.send(port, { type: 'terminal.replay', id, replay }),
        info: (info) => server?.broadcast({ type: 'terminal.info', info }),
        removed: (id) => server?.broadcast({ type: 'terminal.removed', id }),
      },
    })
    terminals.setShellPath(message.settings.shellPath)
    if (message.proxy) terminals.setProxy(message.proxy)
    terminals.setAuthCommands(message.authCommands)
    manager = terminals
    server = new PortServer(
      {
        'terminals.create': (port, params) => terminals.create(port, params),
        'terminals.signIn': (port, params) => terminals.signIn(port, params),
        'terminals.list': (_, params) => terminals.list(params.projectPath),
        'terminals.assign': (_, params) => terminals.assign(params.projectPath, params.sessionId),
        'terminals.attach': (port, params) => terminals.attach(port, params.id),
        'terminals.detach': (port, params) => terminals.detachTerminal(port, params.id),
        'terminals.input': (_, params) => terminals.input(params.id, params.data),
        'terminals.resize': (_, params) => terminals.resize(params.id, params.cols, params.rows),
        'terminals.ack': (port, params) => terminals.ack(port, params.id, params.chars),
        'terminals.kill': (_, params) => terminals.kill(params.id),
        'terminals.restart': (_, params) => terminals.restart(params.id),
        'terminals.rename': (_, params) => terminals.rename(params.id, params.name),
        'terminals.takeOver': (_, params) => terminals.takeOver(params.id),
        'terminals.handBack': (_, params) => terminals.handBack(params.id),
      },
      (port, devicePortId) => {
        terminals.detach(port)
        reclaimer.noteChurn(2)
        if (!shuttingDown && devicePortId !== undefined) {
          send({ type: 'terminal-host:device-port-closed', devicePortId })
        }
      },
      warn,
    )
    send({ type: 'terminal-host:ready' })
    // The host starts with the first terminal anyway, so loading node-pty now costs nothing and
    // reports a broken native module before anyone types.
    void terminals.warmUp().then((error) => {
      if (shuttingDown) return
      if (error) console.error(error)
      else console.log('node-pty loaded')
    })
  }

  async function shutdown(): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true
    server?.closeAll()
    try {
      await manager?.dispose()
    } catch (error) {
      warn(`Terminal manager dispose failed: ${(error as Error).message}`)
    } finally {
      reclaimer.stop()
      disposeWindowsProcessReader()
      try {
        send({ type: 'terminal-host:stopped' })
      } catch {
        // The parent control channel may already be closed (e.g. IPC disconnect).
      }
      exit(0)
    }
  }

  control.onMessage((message) => {
    if (shuttingDown) return
    switch (message?.type) {
      case 'terminal-host:init':
        if (!manager) init(message)
        break
      case 'terminal-host:locale':
        if (isLocale(message.locale)) setLocale(message.locale)
        break
      case 'terminal-host:settings':
        manager?.setShellPath(message.settings.shellPath)
        break
      case 'terminal-host:proxy':
        manager?.setProxy(message.proxy)
        break
      case 'terminal-host:projects':
        projects?.set(message.paths)
        break
      case 'terminal-host:project-moves':
        manager?.projectsMoved(message.moves)
        break
      case 'terminal-host:sessions-ended':
        manager?.endSessions(message.sessionIds)
        break
      case 'terminal-host:auth-commands':
        manager?.setAuthCommands(message.commands)
        break
      case 'terminal-host:busy-request':
        void (
          manager?.busy(
            Array.isArray(message.excludePids) ? { excludePids: message.excludePids } : undefined,
          ) ?? Promise.resolve([])
        ).then((terminals) => {
          if (!shuttingDown) {
            send({ type: 'terminal-host:busy', requestId: message.requestId, terminals })
          }
        })
        break
      case 'terminal-host:call': {
        const { callId, call } = message
        void (
          manager?.agentCall(call) ??
          Promise.resolve({
            error: { code: 'unavailable' as const, message: t('terminal.starting') },
          })
        ).then((answer) => {
          if (!shuttingDown) send({ type: 'terminal-host:answer', callId, answer })
        })
        break
      }
      case 'terminal-host:turn-ended':
        manager?.turnEnded(message.sessionId)
        break
      case 'terminal-host:alive':
        send({ type: 'terminal-host:alive' })
        break
      case 'terminal-host:idle-check':
        void (manager?.list() ?? Promise.resolve([]))
          .then((list) => {
            if (!shuttingDown) {
              send({
                type: 'terminal-host:idle-status',
                requestId: message.requestId,
                idle: list.length === 0,
              })
            }
          })
          .catch(() => {
            if (!shuttingDown) {
              send({
                type: 'terminal-host:idle-status',
                requestId: message.requestId,
                idle: false,
              })
            }
          })
        break
      case 'terminal-host:shutdown':
        void shutdown()
        break
    }
  })

  return {
    connect: (port, windowId, device = null, devicePortId) => {
      if (!shuttingDown && server) {
        server.attach(port, windowId, device, devicePortId)
        return
      }
      port.close()
      if (!shuttingDown && devicePortId !== undefined) {
        send({ type: 'terminal-host:device-port-closed', devicePortId })
      }
    },
  }
}
