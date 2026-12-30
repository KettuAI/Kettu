// Entry of the remote host utility process: Electron's parent port adapted to the host's control
// channel, and the ports main hands over as MessagePorts: the agent host's for devices' sessions,
// the terminal host's for their terminals, and its own for the sessions on other hosts. The only
// file of the host that uses Electron.

import { startHostInspector } from '@shared/log/debug-inspector'
import { startNodePerfMonitor } from '@shared/log/perf-node'
import { startHostLog } from '@shared/log/process-log'
import type { MessagePortMain } from 'electron'
import type { MainToRemoteHost, RemoteHostToMain } from '@shared/host-control'
import { PacedPort, type LaneRules } from '@shared/paced-port'
import type { PortChannel } from '@shared/port-channel'
import { InboxAsks } from './inbox-asks'
import { CONTROL_RULES, HOST_PORT_RULES } from './main-states'
import { startRemoteHost } from './start'

startHostLog('remote-host')
startHostInspector()
startNodePerfMonitor({ name: 'remote-host' })

const parentPort = process.parentPort

function channel(port: MessagePortMain): PortChannel {
  return {
    send: (message) => port.postMessage(message),
    // The port queues what arrives until it starts, so nothing is lost before the listener.
    onMessage: (listener) => {
      port.on('message', (event) => listener(event.data))
      port.start()
    },
    onClose: (listener) => port.on('close', listener),
    close: () => port.close(),
  }
}

const paced = new PacedPort((message) => parentPort.postMessage(message))
const main = paced.lane((message) => parentPort.postMessage(message), CONTROL_RULES)

/** A port whose other end main keeps, so what goes there waits as the rest for main does. */
function mainChannel(port: PortChannel | null, rules?: LaneRules): PortChannel | null {
  if (!port) return null
  const lane = paced.lane((message) => port.send(message), rules)
  port.onClose(() => lane.close())
  return {
    ...port,
    send: (message) => lane.send(message),
    close: () => {
      lane.close()
      port.close()
    },
  }
}

const waiting = new Map<number, (port: PortChannel | null) => void>()
let nextRequest = 1

/** Asks main for a port, which its answer under the same request id carries. */
function askPort(request: (requestId: number) => RemoteHostToMain): Promise<PortChannel | null> {
  return new Promise((resolve) => {
    const requestId = nextRequest++
    waiting.set(requestId, resolve)
    main.send(request(requestId))
  })
}

const inboxAsks = new InboxAsks((message) => main.send(message))

const started = startRemoteHost(
  {
    send: (message) => main.send(message),
    onMessage: (listener) =>
      parentPort.on('message', ({ data, ports }) => {
        if (paced.take(data)) return
        const message = data as MainToRemoteHost
        if (message?.type === 'remote-host:connect-window') {
          const port = ports[0]
          if (port && Number.isSafeInteger(message.windowId)) {
            started.connectWindow(message.windowId, channel(port))
          } else {
            port?.close()
          }
          return
        }
        if (message?.type === 'remote-host:open-rd-viewer') {
          const port = ports[0]
          if (port && typeof message.hostId === 'string' && message.hostId.length > 0) {
            started.openRemoteDesktopViewer(message.hostId, message.params, channel(port))
          } else {
            port?.close()
          }
          return
        }
        if (message?.type === 'remote-host:inbox-answer') {
          inboxAsks.answer(message.askId, message.receive === true)
          return
        }
        if (message?.type !== 'remote-host:port' && message?.type !== 'remote-host:host-port') {
          return listener(message)
        }
        const resolve = waiting.get(message.requestId)
        waiting.delete(message.requestId)
        const port = ports[0]
        if (resolve) resolve(port ? channel(port) : null)
        else port?.close()
      }),
  },
  {
    openAgentPort: (device) =>
      askPort((requestId) => ({ type: 'remote-host:open-port', requestId, device })),
    openTerminalPort: (device) =>
      askPort((requestId) => ({ type: 'remote-host:open-terminal-port', requestId, device })),
    openDevicePort: (device) =>
      askPort((requestId) => ({ type: 'remote-host:open-device-port', requestId, device })),
    openRemoteDesktopPort: (device, via) =>
      askPort((requestId) => ({
        type: 'remote-host:open-remote-desktop-port',
        requestId,
        device,
        via,
      })).then((port) => mainChannel(port)),
    openRemoteDesktopLanePort: ({ device, via, channel, meta }) =>
      askPort((requestId) => ({
        type: 'remote-host:open-remote-desktop-lane-port',
        requestId,
        device,
        via,
        channel,
        ...(meta !== undefined ? { meta } : {}),
      })).then((port) => mainChannel(port)) as Promise<PortChannel<
        import('../main/remote-desktop/host-service').RemoteDesktopLanePortMessage
      > | null>,
    confirmInboxOffer: (offer, device, signal) => inboxAsks.confirm(offer, device, signal),
    openMainPort: (hostId) =>
      askPort((requestId) => ({ type: 'remote-host:open-host-port', requestId, hostId })).then(
        (port) => mainChannel(port, HOST_PORT_RULES),
      ),
  },
)
