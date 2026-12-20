import net from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { isWslLinux, runLoopbackBridge } from './bridge'

describe('daemon loopback bridge', () => {
  const servers: net.Server[] = []

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()!
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('rejects out-of-range ports without connecting', async () => {
    const stderr = new PassThrough()
    let errText = ''
    stderr.on('data', (chunk) => {
      errText += chunk.toString('utf8')
    })
    const code = await runLoopbackBridge(0, {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr,
    })
    expect(code).toBe(2)
    expect(errText).toContain('invalid port')
  })

  it('returns exit code 1 with ECONNREFUSED detail when loopback port is closed', async () => {
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => server.close(() => resolve()))

    const stderr = new PassThrough()
    let errText = ''
    stderr.on('data', (chunk) => {
      errText += chunk.toString('utf8')
    })

    const code = await runLoopbackBridge(port, {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr,
    })
    expect(code).toBe(1)
    expect(errText).toContain(`127.0.0.1:${port}`)
  })

  it('relays binary payloads bidirectionally between stdio and 127.0.0.1:<port>', async () => {
    const receivedOnServer: Buffer[] = []
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        receivedOnServer.push(chunk)
        socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as net.AddressInfo).port

    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const receivedOnStdout: Buffer[] = []
    stdout.on('data', (chunk: Buffer) => receivedOnStdout.push(chunk))

    const runPromise = runLoopbackBridge(port, { stdin, stdout, stderr })
    const payload = Buffer.from([0x00, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f])
    stdin.write(payload)

    await new Promise<void>((resolve) => {
      stdout.once('data', () => resolve())
    })
    stdin.end()

    const code = await runPromise
    expect(code).toBe(0)
    expect(Buffer.concat(receivedOnServer)).toEqual(payload)
    expect(Buffer.concat(receivedOnStdout)).toEqual(Buffer.concat([Buffer.from('echo:'), payload]))
  })

  it('detects WSL Linux environments from env vars or /proc/version', () => {
    expect(isWslLinux('darwin', { WSL_DISTRO_NAME: 'Ubuntu' })).toBe(false)
    expect(isWslLinux('linux', { WSL_DISTRO_NAME: 'Ubuntu' })).toBe(true)
    expect(isWslLinux('linux', { WSL_INTEROP: '/run/WSL/123_interop' })).toBe(true)
    expect(isWslLinux('linux', {}, 'Linux version 6.6.36.3-microsoft-standard-WSL2')).toBe(true)
    expect(isWslLinux('linux', {}, 'Linux version 6.8.0-generic')).toBe(false)
  })
})
