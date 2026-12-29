// Entry of the device host utility process: Electron's parent port and MessagePorts adapted to
// the host's channels. The only file of the host that uses Electron.

import { startHostInspector } from '@shared/log/debug-inspector'
import { startNodePerfMonitor } from '@shared/log/perf-node'
import { startHostLog } from '@shared/log/process-log'
import type { MessagePortMain } from 'electron'
import type { MainToDeviceHost } from '@shared/host-control'
import type { PortChannel } from '@shared/port-channel'
import { parsePortDevice } from '@shared/remote/device'
import { startDeviceHost } from './start'

startHostLog('device-host')
startHostInspector()
startNodePerfMonitor({ name: 'device-host' })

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

const host = startDeviceHost({
  send: (message) => parentPort.postMessage(message),
  onMessage: (listener) =>
    parentPort.on('message', ({ data, ports }) => {
      const message = data as MainToDeviceHost
      if (message?.type !== 'device-host:connect') return listener(message)
      const devicePortId =
        typeof message.devicePortId === 'number' && Number.isSafeInteger(message.devicePortId)
          ? message.devicePortId
          : undefined
      const port = ports[0]
      if (!port) {
        if (devicePortId !== undefined) {
          parentPort.postMessage({ type: 'device-host:device-port-closed', devicePortId })
        }
        return
      }
      if (!('device' in message)) return host.connect(channel(port), message.windowId)
      // A device's port that does not name one validly is never served as a window's.
      const device = parsePortDevice(message.device)
      if (device) host.connect(channel(port), message.windowId, device, devicePortId)
      else {
        port.close()
        if (devicePortId !== undefined) {
          parentPort.postMessage({ type: 'device-host:device-port-closed', devicePortId })
        }
      }
    }),
})
