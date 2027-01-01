// Entry of the agent host utility process: Electron's parent port and MessagePorts adapted to the
// host's channels. The only file of the host that uses Electron.

import v8 from 'node:v8'
import { exposeGc } from '@shared/expose-gc'
import { startHostInspector } from '@shared/log/debug-inspector'
import { startHostLog } from '@shared/log/process-log'
import type { MessagePortMain } from 'electron'
import type { HostToMain, MainToHost } from '@shared/host-control'
import { PacedPort } from '@shared/paced-port'
import type { PortChannel } from '@shared/port-channel'
import { parsePortDevice } from '@shared/remote/device'
import { mainStateKey } from './main-states'
import { startAgentHost } from './start'

startHostLog('agent-host')
startHostInspector()
exposeGc()
// Collects garbage once it is half the size of what is in use. With Electron's heap limit of 4 GB,
// V8 otherwise lets it grow to more than that while agents work.
v8.setFlagsFromString('--heap-growing-percent=50')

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

/** The events a window's port takes, when main names them; every event without a list. */
function portEvents(message: { events?: unknown }): string[] | null {
  const { events } = message
  if (!Array.isArray(events)) return null
  return events.filter((type): type is string => typeof type === 'string')
}

const paced = new PacedPort((message) => parentPort.postMessage(message))
const main = paced.lane((message) => parentPort.postMessage(message), {
  key: mainStateKey,
  last: (message) => (message as HostToMain).type === 'host:stopped',
})

const host = startAgentHost({
  send: (message) => main.send(message),
  onMessage: (listener) =>
    parentPort.on('message', ({ data, ports }) => {
      if (paced.take(data)) return
      const message = data as MainToHost
      if (message.type === 'host:plugin-port') {
        if (ports[0]) host.connectPluginHost(channel(ports[0]))
        return
      }
      if (message.type !== 'host:connect') return listener(message)
      const port = ports[0]
      if (!port) return
      if (!('device' in message)) {
        const windowId = typeof message.windowId === 'number' ? message.windowId : null
        const early = message.early === true
        return host.connect(channel(port), null, portEvents(message), windowId, early)
      }
      // A device's port that does not name one validly is never served as a window's.
      const device = parsePortDevice(message.device)
      if (device) host.connect(channel(port), device)
      else port.close()
    }),
})
