import { withOperation } from '@shared/log/process-log'
import { logRequest } from '@shared/log/requests'
import type { PortChannel } from '@shared/port-channel'
import type { FromPort, PortError, ToPort } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import type { TerminalEvent, TerminalMethod } from '@shared/terminal-host'
import { TerminalError } from './terminals'
import { ValidationError, validators } from './validate'

type Port = PortChannel<FromPort<TerminalEvent>>

export type Handlers = {
  [M in TerminalMethod]: (port: string, params: ReturnType<(typeof validators)[M]>) => unknown
}

/**
 * 终端宿主的端口服务端：统一处理本机窗口与已配对设备的请求校验、分发与事件广播。
 */
export class PortServer {
  private readonly ports = new Map<string, Port>()
  /** 记录已配对设备的端口映射 */
  private readonly devices = new Map<string, PortDevice>()
  private readonly devicePortIds = new Map<string, number>()
  private nextPort = 1

  constructor(
    private readonly handlers: Handlers,
    private readonly onClose: (port: string, devicePortId?: number) => void,
    private readonly warn: (message: string) => void,
  ) {}

  /** Serves a window's port, or a paired device's when `device` names it. */
  attach(
    port: Port,
    windowId: number,
    device: PortDevice | null = null,
    devicePortId?: number,
  ): void {
    const id = `${windowId}:${this.nextPort++}`
    this.ports.set(id, port)
    if (device) {
      this.devices.set(id, device)
      if (devicePortId !== undefined) this.devicePortIds.set(id, devicePortId)
    }
    port.onClose(() => this.closed(id))
    port.onMessage((data) => void this.receive(id, data))
  }

  isOpen(portId: string): boolean {
    return this.ports.has(portId)
  }

  isDevice(portId: string): boolean {
    return this.devices.has(portId)
  }

  send(portId: string, event: TerminalEvent): void {
    this.post(this.ports.get(portId), { type: 'event', event })
  }

  broadcast(event: TerminalEvent): void {
    for (const port of this.ports.values()) {
      this.post(port, { type: 'event', event })
    }
  }

  closeAll(): void {
    const ports = [...this.ports.values()]
    this.ports.clear()
    this.devices.clear()
    this.devicePortIds.clear()
    for (const port of ports) port.close()
  }

  private async receive(portId: string, data: unknown): Promise<void> {
    if (!this.ports.has(portId)) return
    const message = data as ToPort
    if (typeof message !== 'object' || message === null) {
      this.warn('Ignored a malformed message')
      return
    }
    const isNotify = message.type === 'notify'
    if (!isNotify && (message.type !== 'request' || !Number.isSafeInteger(message.id))) {
      this.warn('Ignored a malformed message')
      return
    }
    const device = this.devices.get(portId)
    const method = message.method as TerminalMethod
    if (typeof method !== 'string' || !Object.hasOwn(validators, method)) {
      if (!isNotify) {
        this.reply(portId, message.id, {
          code: 'unknown_method',
          message: `Unknown method "${String(method)}"`,
        })
      }
      return
    }
    try {
      const params = validators[method](message.params)
      logRequest(method, params, device?.id ?? null)
      const handler = this.handlers[method] as (port: string, params: unknown) => unknown
      if (isNotify) {
        await handler(portId, params)
        return
      }
      const result = await withOperation(`${portId}.${message.id}`, () => handler(portId, params))
      this.post(this.ports.get(portId), {
        type: 'response',
        id: message.id,
        result: result ?? null,
      })
    } catch (error) {
      if (isNotify) {
        // One-way calls (such as input to an already-exited terminal) drop failures quietly.
        return
      }
      this.reply(portId, message.id, toPortError(error))
    }
  }

  private closed(id: string): void {
    const port = this.ports.get(id)
    if (!port) return
    this.ports.delete(id)
    this.devices.delete(id)
    const devicePortId = this.devicePortIds.get(id)
    this.devicePortIds.delete(id)
    port.close()
    if (devicePortId !== undefined) this.onClose(id, devicePortId)
    else this.onClose(id)
  }

  private reply(portId: string, id: number, error: PortError): void {
    this.post(this.ports.get(portId), { type: 'error', id, error })
  }

  private post(port: Port | undefined, message: FromPort<TerminalEvent>): void {
    port?.send(message)
  }
}

function toPortError(error: unknown): PortError {
  if (error instanceof ValidationError) return { code: 'invalid_params', message: error.message }
  if (error instanceof TerminalError) return { code: error.code, message: error.message }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) }
}
