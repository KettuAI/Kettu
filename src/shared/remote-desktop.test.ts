import { describe, expect, it } from 'vitest'
import { describePermission, isPluginPermission } from './plugins'
import {
  avcCodecFromConfig,
  decodeRemoteDesktopVideoFrame,
  encodeRemoteDesktopControlMessage,
  encodeRemoteDesktopVideoFrame,
  REMOTE_DESKTOP_IPC_PROTOCOL_VERSION,
  REMOTE_DESKTOP_MAX_CONTROL_MESSAGE_BYTES,
  REMOTE_DESKTOP_MAX_TEXT_BYTES,
  REMOTE_DESKTOP_MAX_VIDEO_PAYLOAD_BYTES,
  REMOTE_DESKTOP_VIDEO_HEADER_BYTES,
  REMOTE_DESKTOP_VIDEO_PROTOCOL_VERSION,
  RemoteDesktopControlDecoder,
  RemoteDesktopFrameKindByte,
  RemoteDesktopVideoStreamDecoder,
  sanitizeRemoteDesktopInputEvent,
  type RemoteDesktopVideoPacket,
} from './remote-desktop'

describe('remote-desktop protocol codecs & validators', () => {
  it('separates Tier 3 IPC protocol version (4) from rd/video frame header version (1)', () => {
    expect(REMOTE_DESKTOP_IPC_PROTOCOL_VERSION).toBe(4)
    expect(REMOTE_DESKTOP_VIDEO_PROTOCOL_VERSION).toBe(1)
  })

  it('declares desktop.control as a high-risk plugin permission', () => {
    expect(isPluginPermission('desktop.control')).toBe(true)
    expect(describePermission('desktop.control')).toEqual({
      permission: 'desktop.control',
      risk: 'high',
      nameKey: 'plugin.permission.desktopControl.name',
      descriptionKey: 'plugin.permission.desktopControl.description',
      params: {},
    })
  })

  it('round-trips 24-byte Big-Endian rd/video packets for all 4 frame kinds and large timestamps', () => {
    const kinds: RemoteDesktopVideoPacket['kind'][] = ['config', 'key', 'delta', 'jpeg']
    for (let i = 0; i < kinds.length; i++) {
      const kind = kinds[i]!
      const payload = new Uint8Array([0x01, 0x64, 0x00, 0x28, i, 0xde, 0xad, 0xbe, 0xef])
      const encoded = encodeRemoteDesktopVideoFrame({
        kind,
        displayIndex: i,
        cursorIncluded: i % 2 === 0,
        hardwareEncoded: i % 2 === 1,
        seq: 100 + i,
        timestampUs: 1_750_000_000_123_456 + i,
        width: 2560,
        height: 1440,
        payload,
      })

      expect(encoded.byteLength).toBe(REMOTE_DESKTOP_VIDEO_HEADER_BYTES + payload.byteLength)
      expect(encoded[0]).toBe(1)

      const decoded = decodeRemoteDesktopVideoFrame(encoded)
      expect(decoded).not.toBeNull()
      if (!decoded) continue
      expect(decoded.kind).toBe(kind)
      expect(decoded.displayIndex).toBe(i)
      expect(decoded.cursorIncluded).toBe(i % 2 === 0)
      expect(decoded.hardwareEncoded).toBe(i % 2 === 1)
      expect(decoded.seq).toBe(100 + i)
      expect(decoded.timestampUs).toBe(1_750_000_000_123_456 + i)
      expect(decoded.width).toBe(2560)
      expect(decoded.height).toBe(1440)
      expect(Array.from(decoded.payload)).toEqual(Array.from(payload))
    }
  })

  it('reassembles split and coalesced rd/video byte streams across arbitrary chunk boundaries', () => {
    const p1 = encodeRemoteDesktopVideoFrame({
      kind: 'config',
      displayIndex: 0,
      cursorIncluded: false,
      hardwareEncoded: true,
      seq: 1,
      timestampUs: 1000,
      width: 1920,
      height: 1080,
      payload: new Uint8Array([0x01, 0x64, 0x00, 0x2a, 0xff]),
    })
    const p2 = encodeRemoteDesktopVideoFrame({
      kind: 'key',
      displayIndex: 1,
      cursorIncluded: true,
      hardwareEncoded: true,
      seq: 2,
      timestampUs: 17667,
      width: 1920,
      height: 1080,
      payload: new Uint8Array([0, 0, 0, 3, 0x65, 0x88, 0x84]),
    })
    const combined = new Uint8Array(p1.byteLength + p2.byteLength)
    combined.set(p1, 0)
    combined.set(p2, p1.byteLength)

    const decoder = new RemoteDesktopVideoStreamDecoder()
    const collected: RemoteDesktopVideoPacket[] = []
    // Push 3 bytes at a time to stress header and payload boundary splitting.
    for (let offset = 0; offset < combined.byteLength; offset += 3) {
      const res = decoder.push(combined.subarray(offset, offset + 3))
      expect(res.ok).toBe(true)
      if (res.ok) collected.push(...res.packets)
    }

    expect(decoder.hasTrailingBytes()).toBe(false)
    expect(collected).toHaveLength(2)
    expect(collected[0]!.kind).toBe('config')
    expect(collected[1]!.kind).toBe('key')
    expect(collected[1]!.seq).toBe(2)
    expect(collected[1]!.displayIndex).toBe(1)
  })

  it('rejects malformed rd/video headers (bad version, unknown frameKind, bad displayIndex, oversized payload)', () => {
    const makeHeader = (overrides: {
      version?: number
      kindByte?: number
      displayIndex?: number
      payloadLength?: number
    }): Uint8Array => {
      const buf = new Uint8Array(REMOTE_DESKTOP_VIDEO_HEADER_BYTES)
      const view = new DataView(buf.buffer)
      view.setUint8(0, overrides.version ?? 1)
      view.setUint8(1, overrides.kindByte ?? RemoteDesktopFrameKindByte.H264_KEY)
      view.setUint8(2, overrides.displayIndex ?? 0)
      view.setUint32(20, overrides.payloadLength ?? 0, false)
      return buf
    }

    expect(new RemoteDesktopVideoStreamDecoder().push(makeHeader({ version: 2 })).ok).toBe(false)
    expect(new RemoteDesktopVideoStreamDecoder().push(makeHeader({ kindByte: 0x99 })).ok).toBe(
      false,
    )
    expect(new RemoteDesktopVideoStreamDecoder().push(makeHeader({ displayIndex: 16 })).ok).toBe(
      false,
    )
    expect(
      new RemoteDesktopVideoStreamDecoder().push(
        makeHeader({ payloadLength: REMOTE_DESKTOP_MAX_VIDEO_PAYLOAD_BYTES + 1 }),
      ).ok,
    ).toBe(false)
  })

  it('round-trips 4-byte BE UTF-8 JSON rd/control messages and rejects invalid frames', () => {
    const m1 = { type: 'session.start', viewerId: 'v1', mode: 'control', quality: 'auto' }
    const m2 = { type: 'input', event: { kind: 'text', text: '你好世界 🚀' } }
    const b1 = encodeRemoteDesktopControlMessage(m1)
    const b2 = encodeRemoteDesktopControlMessage(m2)
    const combined = new Uint8Array(b1.byteLength + b2.byteLength)
    combined.set(b1, 0)
    combined.set(b2, b1.byteLength)

    const decoder = new RemoteDesktopControlDecoder()
    const out: unknown[] = []
    for (let i = 0; i < combined.byteLength; i += 5) {
      const res = decoder.push(combined.subarray(i, i + 5))
      expect(res.ok).toBe(true)
      if (res.ok) out.push(...res.messages)
    }
    expect(out).toEqual([m1, m2])

    // Zero-length frame rejected.
    expect(new RemoteDesktopControlDecoder().push(new Uint8Array([0, 0, 0, 0])).ok).toBe(false)

    // Oversized frame (> 64 KiB) rejected.
    const tooBig = new Uint8Array(4)
    new DataView(tooBig.buffer).setUint32(0, REMOTE_DESKTOP_MAX_CONTROL_MESSAGE_BYTES + 1, false)
    expect(new RemoteDesktopControlDecoder().push(tooBig).ok).toBe(false)

    // Invalid JSON rejected.
    const badJson = new Uint8Array([0, 0, 0, 3, 0x7b, 0x62, 0x61]) // "{ba"
    expect(new RemoteDesktopControlDecoder().push(badJson).ok).toBe(false)
  })

  it('derives WebCodecs avc1 codec string from avcC config bytes', () => {
    expect(avcCodecFromConfig(new Uint8Array([0x01, 0x64, 0x00, 0x28]))).toBe('avc1.640028')
    expect(avcCodecFromConfig(new Uint8Array([0x01, 0x42, 0xe0, 0x1f]))).toBe('avc1.42e01f')
    expect(avcCodecFromConfig(new Uint8Array([0x01, 0x64]))).toBe('avc1.42e01e')
  })

  it('validates and clamps RemoteDesktopInputEvent variants strictly', () => {
    expect(sanitizeRemoteDesktopInputEvent({ kind: 'mouseMove', x: 1.5, y: -0.2 })).toEqual({
      kind: 'mouseMove',
      x: 1,
      y: 0,
    })
    expect(sanitizeRemoteDesktopInputEvent({ kind: 'mouseMove', x: Number.NaN, y: 0.5 })).toBeNull()

    expect(sanitizeRemoteDesktopInputEvent({ kind: 'mouseMoveRel', dx: 12.5, dy: -4 })).toEqual({
      kind: 'mouseMoveRel',
      dx: 12.5,
      dy: -4,
    })

    expect(
      sanitizeRemoteDesktopInputEvent({
        kind: 'mouseButton',
        button: 'left',
        action: 'doubleClick',
        x: 0.5,
        y: 0.25,
        modifiers: ['meta', 'shift', 'meta'],
      }),
    ).toEqual({
      kind: 'mouseButton',
      button: 'left',
      action: 'doubleClick',
      x: 0.5,
      y: 0.25,
      modifiers: ['meta', 'shift'],
    })

    expect(
      sanitizeRemoteDesktopInputEvent({ kind: 'mouseButton', button: 'invalid', action: 'down' }),
    ).toBeNull()

    expect(
      sanitizeRemoteDesktopInputEvent({
        kind: 'key',
        code: 'KeyC',
        action: 'down',
        modifiers: ['ctrl'],
      }),
    ).toEqual({
      kind: 'key',
      code: 'KeyC',
      action: 'down',
      modifiers: ['ctrl'],
    })
    expect(sanitizeRemoteDesktopInputEvent({ kind: 'key', code: '', action: 'down' })).toBeNull()

    expect(sanitizeRemoteDesktopInputEvent({ kind: 'text', text: 'hello 中文' })).toEqual({
      kind: 'text',
      text: 'hello 中文',
    })
    expect(
      sanitizeRemoteDesktopInputEvent({
        kind: 'text',
        text: 'a'.repeat(REMOTE_DESKTOP_MAX_TEXT_BYTES + 1),
      }),
    ).toBeNull()
  })
})
