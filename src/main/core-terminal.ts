// The terminals of `kettu-core` (native/core) as main's `UtilityHost` takes a host's process. The
// program has no MessagePorts, so what the windows and the paired devices say and hear on theirs
// passes through main: as lines of JSON on the way in, and as the frames of
// native/core/internal/terminal/serve/desktop.go on the way out.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { MessagePortMain, UtilityProcess } from 'electron'
import { coreEnv } from '@shared/core-program'
import type { MainToTerminalHost } from '@shared/host-control'
import type { CoreTerminalApp } from '../terminal-host/core-app'

const FRAME_CONTROL = 0
const FRAME_MESSAGE = 1
const FRAME_OUTPUT = 2
const FRAME_CLOSE = 3
const FLAG_PLAIN = 1
const FLAG_REPLAY = 2
const LENGTH_BYTES = 4

/** Calls `frame` with each whole frame, its kind first, however the stream is cut into chunks. */
export function frameReader(frame: (frame: Buffer) => void): (chunk: Buffer) => void {
  let parts: Buffer[] = []
  let have = 0
  let need = LENGTH_BYTES
  return (chunk) => {
    parts.push(chunk)
    have += chunk.length
    if (have < need) return
    const all = parts.length === 1 ? chunk : Buffer.concat(parts, have)
    let at = 0
    for (;;) {
      const left = all.length - at
      need = left < LENGTH_BYTES ? LENGTH_BYTES : LENGTH_BYTES + all.readUInt32LE(at)
      if (left < need) break
      frame(all.subarray(at + LENGTH_BYTES, at + need))
      at += need
    }
    have = all.length - at
    parts = have > 0 ? [all.subarray(at)] : []
  }
}

/** The ports a frame names, and where it goes on behind them. */
function portsAt(frame: Buffer, at: number): { ports: number[]; next: number } {
  const count = frame.readUInt16LE(at)
  const ports = Array.from({ length: count }, (_, i) => frame.readUInt32LE(at + 2 + i * 4))
  return { ports, next: at + 2 + count * 4 }
}

class CoreTerminalProcess extends EventEmitter {
  readonly stdout = null
  private readonly child: ChildProcessWithoutNullStreams
  private readonly ports = new Map<number, { port: MessagePortMain; devicePortId?: number }>()
  private lastPort = 0

  constructor(
    file: string,
    private readonly app: CoreTerminalApp,
  ) {
    super()
    const child = spawn(file, ['terminal'], { stdio: 'pipe', env: coreEnv(), windowsHide: true })
    this.child = child
    child.once('spawn', () => this.emit('spawn'))
    child.on('error', (error) => this.emit('error', error.message, file))
    child.once('close', (code) => {
      for (const number of [...this.ports.keys()]) this.drop(number)
      // A process a signal ended, or that never was one, has no code.
      this.emit('exit', code ?? 1)
    })
    // A write to a program that has ended fails here; its end is reported above.
    child.stdin.on('error', () => {})
    child.stdout.on(
      'data',
      frameReader((frame) => this.receive(frame)),
    )
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  get stderr(): NodeJS.ReadableStream {
    return this.child.stderr
  }

  kill(): boolean {
    return this.child.kill()
  }

  postMessage(message: MainToTerminalHost, transfer?: MessagePortMain[]): void {
    if (message.type !== 'terminal-host:connect') this.send(this.app.toProgram(message))
    else if (transfer?.[0]) this.connect(message, transfer[0])
  }

  private send(message: object): void {
    if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private connect(
    message: Extract<MainToTerminalHost, { type: 'terminal-host:connect' }>,
    port: MessagePortMain,
  ): void {
    const number = ++this.lastPort
    this.ports.set(number, { port, devicePortId: message.devicePortId })
    // A device that is not named validly is refused there, and never served as a window.
    const device = 'device' in message ? { device: message.device ?? null } : {}
    this.send({ type: message.type, port: number, ...device })
    port.on('message', ({ data }) => this.send({ type: 'port', port: number, message: data }))
    port.once('close', () => {
      this.send({ type: 'port-closed', port: number })
      this.drop(number)
    })
    port.start()
  }

  private drop(number: number): void {
    const entry = this.ports.get(number)
    if (!entry) return
    this.ports.delete(number)
    entry.port.removeAllListeners('message')
    entry.port.removeAllListeners('close')
    entry.port.close()
    if (entry.devicePortId !== undefined) {
      const { devicePortId } = entry
      this.emit('message', { type: 'terminal-host:device-port-closed', devicePortId })
    }
  }

  private receive(frame: Buffer): void {
    switch (frame[0]) {
      case FRAME_CONTROL: {
        const message: unknown = JSON.parse(frame.toString('utf8', 1))
        if (!this.app.handle(message, (answer) => this.send(answer))) this.emit('message', message)
        return
      }
      case FRAME_MESSAGE: {
        const { ports, next } = portsAt(frame, 1)
        this.post(ports, JSON.parse(frame.toString('utf8', next)))
        return
      }
      case FRAME_OUTPUT: {
        const flags = frame[1]!
        const { ports, next } = portsAt(frame, 2)
        const from = next + 1 + frame[next]!
        const id = frame.toString('latin1', next + 1, from)
        const text =
          flags & FLAG_PLAIN ? frame.toString('latin1', from) : frame.toString('utf8', from)
        const event =
          flags & FLAG_REPLAY
            ? { type: 'terminal.replay', id, replay: text }
            : { type: 'terminal.data', id, data: text }
        this.post(ports, { type: 'event', event })
        return
      }
      case FRAME_CLOSE:
        for (const number of portsAt(frame, 1).ports) this.drop(number)
    }
  }

  private post(ports: number[], message: unknown): void {
    for (const number of ports) this.ports.get(number)?.port.postMessage(message)
  }
}

/** Starts the program; null once it failed, for the terminals to run in a process of Electron's. */
export function startCoreTerminals(app: CoreTerminalApp): UtilityProcess | null {
  return app.program === null
    ? null
    : (new CoreTerminalProcess(app.program, app) as unknown as UtilityProcess)
}
