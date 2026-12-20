// `kettu bridge <port>`: bridges standard input and output to the daemon's loopback listener on
// 127.0.0.1:<port> alone, as `ssh -W` does over SSH, for Windows local WSL 2 connections.

import net, { type Socket } from 'node:net'
import { isPort } from '@shared/remote/address'

const LOOPBACK = '127.0.0.1'

export interface BridgeIo {
  stdin: NodeJS.ReadableStream
  stdout: NodeJS.WritableStream
  stderr: NodeJS.WritableStream
  connect?: (port: number, host: string) => Socket
}

/**
 * Connects to `127.0.0.1:<port>` and pipes raw bytes between `stdin`/`stdout` and the TCP socket
 * until either side ends or errors. Only loopback connections are permitted.
 */
export function runLoopbackBridge(
  port: number,
  io: BridgeIo = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  if (!isPort(port)) {
    io.stderr.write(`kettu bridge: invalid port ${String(port)}\n`)
    return Promise.resolve(2)
  }

  return new Promise((resolve) => {
    const connect =
      io.connect ?? ((p: number, h: string) => net.createConnection({ port: p, host: h }))
    const socket = connect(port, LOOPBACK)
    let connected = false
    let settled = false

    const finish = (code: number): void => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      resolve(code)
    }

    const onSignal = (): void => finish(0)
    const onStdinEnd = (): void => {
      socket.end()
    }
    const onStdinError = (): void => finish(0)
    const onStdoutError = (): void => finish(0)

    const cleanup = (): void => {
      io.stdin.unpipe(socket)
      socket.unpipe(io.stdout)
      io.stdin.off('end', onStdinEnd)
      io.stdin.off('close', onStdinEnd)
      io.stdin.off('error', onStdinError)
      io.stdout.off('error', onStdoutError)
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
    }

    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
    io.stdin.on('error', onStdinError)
    io.stdout.on('error', onStdoutError)

    socket.once('connect', () => {
      connected = true
      socket.setNoDelay(true)
      io.stdin.on('end', onStdinEnd)
      io.stdin.on('close', onStdinEnd)
      io.stdin.pipe(socket, { end: true })
      socket.pipe(io.stdout, { end: true })
    })

    socket.once('error', (error: NodeJS.ErrnoException) => {
      const code = error.code ? `${error.code}: ` : ''
      if (!connected) {
        io.stderr.write(
          `kettu bridge: cannot reach ${LOOPBACK}:${port} (${code}${error.message})\n`,
        )
        finish(1)
        return
      }
      finish(0)
    })

    socket.once('close', () => {
      finish(connected ? 0 : 1)
    })
  })
}

/** Whether the current Linux environment is running inside WSL (WSL 1 or WSL 2). */
export function isWslLinux(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  procVersion?: string,
): boolean {
  if (platform !== 'linux') return false
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true
  if (typeof procVersion === 'string') {
    return /microsoft/i.test(procVersion)
  }
  return false
}
