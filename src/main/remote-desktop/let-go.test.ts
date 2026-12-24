import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import {
  decodeOpenPayload,
  encodeAckPayload,
  encodeBusFrame,
  PluginStreamFrameDecoder,
  PluginStreamFrameType,
} from '@shared/plugin-stream-bus'
import {
  REMOTE_DESKTOP_VIDEO_CHANNEL,
  RemoteDesktopControlDecoder,
  type RemoteDesktopHostToPluginControl,
} from '@shared/remote-desktop'
import type { ManagedNativeProcess } from '../native-plugins/host'
import { LocalRemoteDesktopPluginBridge } from './plugin-bridge'

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/**
 * A program that takes a while for what comes over its socket, but does at once what comes over its
 * standard input, and what it did in that order. It enters nothing once everyone is disconnected.
 */
async function program({ answers = true } = {}): Promise<{
  bridge: LocalRemoteDesktopPluginBridge
  did: string[]
}> {
  const did: string[] = []
  const socketDir = await mkdtemp(join(tmpdir(), 'krd-'))
  cleanups.push(() => rm(socketDir, { recursive: true, force: true }))

  const spawnProcess = async (): Promise<ManagedNativeProcess> => {
    const stdout: ((chunk: Uint8Array) => void)[] = []
    const exit: ((code: number | null, signal: string | null) => void)[] = []
    const frames = new PluginStreamFrameDecoder()
    const control = new RemoteDesktopControlDecoder()
    let socket: net.Socket | null = null
    let video = 0
    let connected = true
    const send = (
      type: PluginStreamFrameType,
      streamId: number,
      payload: Uint8Array = new Uint8Array(),
    ) => socket?.write(encodeBusFrame({ type, streamId, payload }))

    const take = (frame: {
      type: PluginStreamFrameType
      streamId: number
      payload: Uint8Array
    }) => {
      if (frame.type === PluginStreamFrameType.OPEN) {
        if (decodeOpenPayload(frame.payload)?.channel === REMOTE_DESKTOP_VIDEO_CHANNEL) {
          video = frame.streamId
        }
        send(
          PluginStreamFrameType.ACK,
          frame.streamId,
          encodeAckPayload({ ok: true, initWindow: 262_144 }),
        )
      } else if (frame.type === PluginStreamFrameType.DATA) {
        const decoded = control.push(frame.payload)
        for (const raw of decoded.ok ? decoded.messages : []) {
          const message = raw as RemoteDesktopHostToPluginControl
          if (message.type !== 'input' || !connected) continue
          const { event } = message
          if (event.kind === 'key') did.push(`${event.code} ${event.action}`)
          if (event.kind === 'mouseButton') did.push(`${event.button} ${event.action}`)
        }
      } else if (frame.type === PluginStreamFrameType.END && frame.streamId !== video && answers) {
        send(PluginStreamFrameType.END, video)
      }
    }

    return {
      write: (line) => {
        const message = JSON.parse(line) as {
          type: string
          streamBus?: { socketPath: string; tokenHex: string }
        }
        if (message.type === 'kettu.handshake' && message.streamBus) {
          const { socketPath, tokenHex } = message.streamBus
          const opened = net.createConnection(socketPath, () => {
            opened.write(Buffer.from(tokenHex, 'hex'))
            const ready = {
              type: 'rd.ready',
              version: '1.0.0',
              platform: 'darwin',
              hardwareEncoder: true,
              permissions: { screenRecording: true, accessibility: true },
              displays: [],
            }
            for (const listener of stdout) listener(Buffer.from(`${JSON.stringify(ready)}\n`))
          })
          socket = opened
          opened.on('data', (chunk: Buffer) => {
            const decoded = frames.push(chunk)
            if (!decoded.ok) return
            const opens = decoded.frames.some(({ type }) => type === PluginStreamFrameType.OPEN)
            void delay(opens ? 0 : 60).then(() => decoded.frames.forEach(take))
          })
        } else if (message.type === 'rd.disconnectAll') {
          connected = false
          did.push('disconnected')
        } else if (message.type === 'quit') {
          socket?.destroy()
          for (const listener of exit) listener(0, null)
        }
      },
      onStdout: (listener) => stdout.push(listener),
      onStderr: () => {},
      onExit: (listener) => exit.push(listener),
      kill: () => {
        socket?.destroy()
        for (const listener of exit) listener(null, 'SIGKILL')
      },
    }
  }

  const bridge = new LocalRemoteDesktopPluginBridge({ platform: 'darwin', socketDir, spawnProcess })
  cleanups.push(() => bridge.dispose())
  await bridge.ensureStarted('/mock/bin')
  return { bridge, did }
}

const viewer = {
  viewerId: 'v',
  peerDeviceId: '55555555555555555555555555555555',
  peerDeviceName: 'Phone',
  via: 'direct',
} as const

describe('a device that leaves a Mac', () => {
  it('has everything let go of before the program is told to disconnect', async () => {
    const { bridge, did } = await program()
    const streams = await bridge.openViewerStreams(viewer)
    await streams.sendControl({
      type: 'input',
      event: { kind: 'key', code: 'ShiftLeft', action: 'down', modifiers: ['shift'] },
    })
    await streams.sendControl({
      type: 'input',
      event: { kind: 'mouseButton', button: 'left', action: 'down', modifiers: ['shift'] },
    })

    await streams.close()
    await bridge.disconnectAll()

    expect(did).toEqual(['ShiftLeft down', 'left down', 'left up', 'ShiftLeft up', 'disconnected'])
  })

  it('does not wait forever for a program that hangs', async () => {
    const { bridge } = await program({ answers: false })
    const streams = await bridge.openViewerStreams(viewer)
    await streams.sendControl({
      type: 'input',
      event: { kind: 'key', code: 'KeyA', action: 'down', modifiers: [] },
    })

    const started = performance.now()
    await streams.close()
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})
