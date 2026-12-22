// Entry of the remote host utility process: Electron's parent port adapted to the host's control
// channel, and the ports main hands over as MessagePorts: the agent host's for devices' sessions,
// the terminal host's for their terminals, and its own for the sessions on other hosts. The only
// file of the host that uses Electron.

import { startHostInspector } from '@shared/log/debug-inspector'
import { startHostLog } from '@shared/log/process-log'
import type { MessagePortMain } from 'electron'
import type { MainToRemoteHost, RemoteHostToMain } from '@shared/host-control'
import type { PortChannel } from '@shared/port-channel'
import { InboxAsks } from './inbox-asks'
import { startRemoteHost } from './start'

startHostLog('remote-host')
startHostInspector()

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

const waiting = new Map<number, (port: PortChannel | null) => void>()
let nextRequest = 1

/** Asks main for a port, which its answer under the same request id carries. */
function askPort(request: (requestId: number) => RemoteHostToMain): Promise<PortChannel | null> {
  return new Promise((resolve) => {
    const requestId = nextRequest++
    waiting.set(requestId, resolve)
    parentPort.postMessage(request(requestId))
  })
}

const inboxAsks = new InboxAsks((message) => parentPort.postMessage(message))

const started = startRemoteHost(
  {
    send: (message) => parentPort.postMessage(message),
    onMessage: (listener) =>
      parentPort.on('message', ({ data, ports }) => {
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
      })),
    openRemoteDesktopLanePort: ({ device, via, channel, meta }) =>
      askPort((requestId) => ({
        type: 'remote-host:open-remote-desktop-lane-port',
        requestId,
        device,
        via,
        channel,
        ...(meta !== undefined ? { meta } : {}),
      })) as Promise<PortChannel<
        import('../main/remote-desktop/host-service').RemoteDesktopLanePortMessage
      > | null>,
    confirmInboxOffer: (offer, device, signal) => inboxAsks.confirm(offer, device, signal),
    openMainPort: (hostId) =>
      askPort((requestId) => ({ type: 'remote-host:open-host-port', requestId, hostId })),
  },
)
