import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import type { MessagePortMain } from 'electron'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { MainToTerminalHost, TerminalHostToMain } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import type { FromPort } from '@shared/port-rpc'
import type { TerminalEvent } from '@shared/terminal-host'
import { tempFolder } from '../agent-host/testing/temp'
import { CoreTerminalApp } from '../terminal-host/core-app'
import { frameReader, startCoreTerminals } from './core-terminal'

it('reads whole frames however the stream is cut', () => {
  const frames = ['a', '', '你好', 'x'.repeat(300)]
  const stream = Buffer.concat(
    frames.flatMap((frame) => {
      const length = Buffer.alloc(4)
      length.writeUInt32LE(Buffer.byteLength(frame))
      return [length, Buffer.from(frame)]
    }),
  )
  for (const step of [1, 3, 4, 5, 7, 100, stream.length]) {
    const read: string[] = []
    const take = frameReader((frame) => read.push(frame.toString()))
    for (let at = 0; at < stream.length; at += step) take(stream.subarray(at, at + step))
    expect(read).toEqual(frames)
  }
})

/** The end of a window's or a device's port that main keeps. */
class FakePort extends EventEmitter {
  readonly heard: FromPort<TerminalEvent>[] = []
  closed = false
  private lastId = 0

  start(): void {}
  close(): void {
    this.closed = true
  }
  postMessage(message: FromPort<TerminalEvent>): void {
    this.heard.push(message)
  }

  async ask(method: string, params: object): Promise<unknown> {
    const id = ++this.lastId
    this.emit('message', { data: { type: 'request', id, method, params } })
    const answer = await vi.waitFor(() => {
      const found = this.heard.find((m) => m.type !== 'event' && m.id === id)
      if (!found) throw new Error(`No answer to ${method}`)
      return found
    }, 20_000)
    if (answer.type === 'error') throw new Error(answer.error.code)
    return answer.type === 'response' ? answer.result : undefined
  }

  /** What a terminal printed since it was attached. */
  output(id: string): string {
    return this.heard
      .map((m) =>
        m.type === 'event' && m.event.type === 'terminal.data' && m.event.id === id
          ? m.event.data
          : '',
      )
      .join('')
  }
}

const FOLDER = process.env.KETTU_TEST_CORE
const platform = process.platform as Platform

// `pnpm test:core`
describe.runIf(FOLDER)('the terminals of kettu-core', () => {
  async function terminals(): Promise<{
    project: string
    said: TerminalHostToMain[]
    connect(device?: unknown): FakePort
    post(message: MainToTerminalHost): void
    ended: Promise<number>
  }> {
    const project = realpathSync.native(await tempFolder('kettu-core-terminals-'))
    const file = path.join(FOLDER!, platform === 'win32' ? 'kettu-core.exe' : 'kettu-core')
    const env = { ...process.env, HOME: project, PS1: '$ ' }
    const program = startCoreTerminals(new CoreTerminalApp(file, platform, '1.0.0', env))!
    const said: TerminalHostToMain[] = []
    program.on('message', (message) => said.push(message))
    const ended = new Promise<number>((resolve) => program.once('exit', resolve))
    onTestFinished(async () => {
      program.postMessage({ type: 'terminal-host:shutdown' })
      await ended
    })
    const post = (message: MainToTerminalHost, ports?: FakePort[]): void =>
      program.postMessage(message, ports as unknown as MessagePortMain[])
    post({
      type: 'terminal-host:init',
      platform,
      appVersion: '1.0.0',
      locale: 'en',
      settings: {
        shellPath: platform === 'win32' ? null : '/bin/sh',
        fontSize: 13,
        allowDevices: true,
      },
      projects: [project],
      authCommands: [],
    })
    return {
      project,
      said,
      post,
      ended,
      connect: (device) => {
        const port = new FakePort()
        const message =
          device === undefined
            ? { type: 'terminal-host:connect', windowId: 1 }
            : { type: 'terminal-host:connect', windowId: -1, devicePortId: 7, device }
        post(message as MainToTerminalHost, [port])
        return port
      },
    }
  }

  const open = async (port: FakePort, projectPath: string): Promise<string> => {
    const size = { cols: 200, rows: 30 }
    const { id } = (await port.ask('terminals.create', { projectPath, ...size })) as { id: string }
    await port.ask('terminals.attach', { id })
    return id
  }

  it('run a shell, pass its output on whole and end it with the app', async () => {
    const { project, connect, post, said, ended } = await terminals()
    const port = connect()
    const id = await open(port, project)
    await port.ask('terminals.input', { id, data: 'echo "<"你好 😀">"\r' })
    await vi.waitFor(() => expect(port.output(id)).toContain('<你好 😀>'), 20_000)
    const long = platform === 'win32' ? '1..3000' : 'seq 1 3000'
    await port.ask('terminals.input', { id, data: `${long}; echo "end"ed\r` })
    await vi.waitFor(() => expect(port.output(id)).toMatch(/3000\s+ended/), 20_000)
    post({ type: 'terminal-host:shutdown' })
    expect(await ended).toBe(0)
    expect(said.at(-1)?.type).toBe('terminal-host:stopped')
    expect(port.closed).toBe(true)
  }, 60_000)

  it('serve a paired device only when it is named as one, and no folder but a project', async () => {
    const { project, connect, said } = await terminals()
    const device = { id: 'a'.repeat(32), name: 'Phone' }
    const good = connect(device)
    expect(await good.ask('terminals.list', { projectPath: project })).toEqual([])
    for (const bad of [null, {}, { ...device, id: 'A'.repeat(32) }, { ...device, name: '' }]) {
      const port = connect(bad)
      await vi.waitFor(() => expect(port.closed).toBe(true), 20_000)
      expect(port.heard).toEqual([])
    }
    expect(said).toContainEqual({ type: 'terminal-host:device-port-closed', devicePortId: 7 })
    const elsewhere = { projectPath: path.dirname(project), cols: 80, rows: 24 }
    await expect(connect().ask('terminals.create', elsewhere)).rejects.toThrow('restricted')
  }, 60_000)
})
