import { type ChildProcess, fork } from 'node:child_process'
import { once } from 'node:events'
import { connect, type Socket } from 'node:net'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { Platform } from '@shared/platform'
import { tempFolder } from '../agent-host/testing/temp'
import { CoreTerminalApp } from '../terminal-host/core-app'

const FOLDER = process.env.KETTU_TEST_CORE

// `pnpm test:core`. On Windows the daemon's terminals stay in Node.js.
describe.runIf(FOLDER && process.platform !== 'win32')("the daemon's terminals", () => {
  async function socketOf(): Promise<{ child: ChildProcess; client(...parts: Buffer[]): Socket }> {
    const folder = await tempFolder('kt-')
    const app = new CoreTerminalApp(
      path.join(FOLDER!, 'kettu-core'),
      process.platform as Platform,
      '1.0.0',
      process.env,
    )
    const child = fork('terminal', [], {
      execPath: app.program!,
      execArgv: [],
      stdio: ['ignore', 2, 2, 'ipc'],
    })
    const ended = once(child, 'exit')
    onTestFinished(async () => {
      if (child.connected) child.disconnect() // As when the daemon is gone.
      expect((await ended)[0]).toBe(0)
    })
    const socketPath = path.join(folder, 't')
    child.send(
      app.toProgram({
        type: 'terminal-host:init',
        platform: process.platform as Platform,
        appVersion: '1.0.0',
        locale: 'en',
        settings: { shellPath: '/bin/sh', fontSize: 13, allowDevices: true },
        projects: [folder],
        authCommands: [],
        socketPath,
      }),
    )
    await once(child, 'message')
    return {
      child,
      client: (...parts) => {
        const socket = connect(socketPath)
        onTestFinished(() => void socket.destroy())
        socket.write(Buffer.concat(parts))
        return socket
      },
    }
  }

  const sized = (length: number, text = ''): Buffer => {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(length)
    return Buffer.concat([head, Buffer.from(text)])
  }
  const message = (value: unknown): Buffer => {
    const text = JSON.stringify(value)
    return sized(Buffer.byteLength(text), text)
  }
  const list = { type: 'request', id: 1, method: 'terminals.list', params: { projectPath: '/' } }

  it('hang up on a client that does not speak their language or a device without a name', async () => {
    const { client } = await socketOf()
    const device = { id: 'a'.repeat(32), name: ' ' }
    for (const bad of [
      sized(0xffff_ffff),
      sized(300 << 20),
      sized(3, '{x}'),
      message({ type: 'terminal-host:connect', windowId: -1, device }),
    ]) {
      const socket = client(bad, message(list))
      const heard: Buffer[] = []
      socket.on('data', (data) => heard.push(data)).on('error', () => {})
      await once(socket, 'close')
      expect(Buffer.concat(heard).toString()).toBe('')
    }
    const [answer] = (await once(client(message(list)), 'data')) as [Buffer]
    expect(answer.readUInt32BE(0)).toBe(answer.length - 4)
    expect(JSON.parse(answer.toString('utf8', 4))).toMatchObject({ id: 1 })
  }, 30_000)
})
