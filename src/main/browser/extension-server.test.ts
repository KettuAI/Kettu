import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ExtensionServer } from './extension-server'

const STALE_TOKEN = 'ab'.repeat(32)

describe('ExtensionServer stale connect file (#9265)', () => {
  const cleanups: (() => Promise<void> | void)[] = []
  let connectFilePath: string

  beforeEach(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    connectFilePath = join(dir, 'browser-host.txt')
  })

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  function kettu(probeTimeoutMs?: number): ExtensionServer {
    const server = new ExtensionServer({
      appVersion: '1.0.0',
      transport: 'tcp',
      connectFilePath,
      probeTimeoutMs,
    })
    cleanups.push(() => server.close())
    return server
  }

  /** Another program on a random port, recording every byte it is sent. */
  async function otherProgram(onData?: (socket: Socket) => void) {
    const sockets = new Set<Socket>()
    const received: Buffer[] = []
    const server: Server = createServer((socket) => {
      sockets.add(socket)
      socket.on('error', () => {})
      socket.on('data', (chunk) => {
        received.push(chunk)
        onData?.(socket)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    return {
      port: (server.address() as AddressInfo).port,
      text: () => Buffer.concat(received).toString('latin1'),
    }
  }

  function descriptor(port: number, token = STALE_TOKEN): string {
    return `kettu-browser-host 1\nport=${port}\ntoken=${token}\n`
  }

  async function expectOwnsConnectFile(server: ExtensionServer): Promise<void> {
    expect(server.isListening).toBe(true)
    expect(await readFile(connectFilePath, 'utf8')).toBe(
      descriptor(server.port!, server.authToken!),
    )
    if (process.platform !== 'win32') {
      expect((await stat(connectFilePath)).mode & 0o777).toBe(0o600)
    }
  }

  it('starts over a file whose port refuses connections', async () => {
    const gone = createServer()
    await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve))
    const { port } = gone.address() as AddressInfo
    await new Promise<void>((resolve) => gone.close(() => resolve()))
    await writeFile(connectFilePath, descriptor(port), { mode: 0o600 })

    const server = kettu()
    await server.start()
    await expectOwnsConnectFile(server)
  })

  it('starts on another port when the old one never answers', async () => {
    const silent = await otherProgram()
    await writeFile(connectFilePath, descriptor(silent.port), { mode: 0o600 })

    const server = kettu(200)
    await server.start()
    expect(server.port).not.toBe(silent.port)
    await expectOwnsConnectFile(server)
    expect(silent.text()).not.toContain(STALE_TOKEN)
  })

  it.each([
    ['another protocol', 'HTTP/1.1 400 Bad Request\r\n\r\n'],
    ['a malformed frame', Buffer.from([3, 0, 0, 0, 0x7b, 0x7b, 0x7b])],
    [
      'a forged proof',
      (() => {
        const body = Buffer.from(JSON.stringify({ type: 'probeReply', proof: '0'.repeat(64) }))
        const head = Buffer.alloc(4)
        head.writeUInt32LE(body.length)
        return Buffer.concat([head, body])
      })(),
    ],
  ])('never takes a program that answers with %s for Kettu', async (_name, answer) => {
    const other = await otherProgram((socket) => socket.write(answer))
    await writeFile(connectFilePath, descriptor(other.port), { mode: 0o600 })

    const server = kettu()
    await server.start()
    await expectOwnsConnectFile(server)
    expect(other.text()).not.toContain(STALE_TOKEN)
  })

  it('leaves a running Kettu its connect file', async () => {
    const first = kettu()
    await first.start()
    const second = kettu()
    await expect(second.start()).rejects.toMatchObject({ code: 'EADDRINUSE' })
    expect(second.isListening).toBe(false)
    expect(second.authToken).toBeNull()
    await second.close()
    await expectOwnsConnectFile(first)
  })

  it('does not vouch for itself to a prober with the wrong token', async () => {
    const first = kettu()
    await first.start()
    await writeFile(connectFilePath, descriptor(first.port!), { mode: 0o600 })

    const second = kettu()
    await second.start()
    await expectOwnsConnectFile(second)
  })

  it.each([
    ['empty', ''],
    ['binary', '\u0000\u0001garbage'],
    ['without a token', 'kettu-browser-host 1\nport=1\n'],
    ['with an invalid port', `kettu-browser-host 1\nport=99999\ntoken=${STALE_TOKEN}\n`],
  ])('replaces a damaged file: %s', async (_name, content) => {
    await writeFile(connectFilePath, content, { mode: 0o600 })
    const server = kettu()
    await server.start()
    await expectOwnsConnectFile(server)
  })

  it('leaves a working connect file when two start at once', async () => {
    await writeFile(connectFilePath, descriptor(1), { mode: 0o600 })
    const servers = [kettu(), kettu()]
    const results = await Promise.allSettled(servers.map((server) => server.start()))

    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'EADDRINUSE' })
    }
    const content = await readFile(connectFilePath, 'utf8')
    const owner = servers.find((server) => content.includes(`token=${server.authToken}`))
    expect(owner).toBeDefined()
    await expectOwnsConnectFile(owner!)

    await expect(kettu().start()).rejects.toMatchObject({ code: 'EADDRINUSE' })
    await expectOwnsConnectFile(owner!)
  })
})
