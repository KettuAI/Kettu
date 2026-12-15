import { describe, expect, it } from 'vitest'
import { isOtherHostMethod } from './host-sessions'
import { describePermission, isPluginPermission } from './plugins'
import {
  avcCodecFromConfig,
  decodeRemoteDesktopVideoFrame,
  encodeRemoteDesktopControlMessage,
  encodeRemoteDesktopVideoFrame,
  fitRemoteDesktopViewport,
  isRemoteDesktopLocalMethod,
  isRemoteDesktopMethod,
  isRemoteDesktopNoticeCode,
  isRemoteDesktopRemoteMethod,
  normalizeRemoteDesktopCoords,
  parseRemoteDesktopViewerControl,
  planRemoteDesktopKeyEvent,
  pluginSupportsRemoteDesktopInputReleaseAll,
  REMOTE_DESKTOP_IPC_PROTOCOL_VERSION,
  REMOTE_DESKTOP_MAX_CONTROL_MESSAGE_BYTES,
  REMOTE_DESKTOP_MAX_TEXT_BYTES,
  REMOTE_DESKTOP_MAX_VIDEO_PAYLOAD_BYTES,
  REMOTE_DESKTOP_PRE_OPEN_BUFFER_LIMIT,
  REMOTE_DESKTOP_VIDEO_HEADER_BYTES,
  REMOTE_DESKTOP_VIDEO_PROTOCOL_VERSION,
  RemoteDesktopControlDecoder,
  RemoteDesktopFrameKindByte,
  RemoteDesktopKeyTracker,
  RemoteDesktopOpenEventBuffer,
  RemoteDesktopVideoStreamDecoder,
  sanitizeRemoteDesktopInputEvent,
  type RemoteDesktopEvent,
  type RemoteDesktopHostStatus,
  type RemoteDesktopVideoPacket,
} from './remote-desktop'

describe('remote-desktop protocol codecs & validators', () => {
  it('separates Tier 3 IPC protocol version (4) from rd/video frame header version (1)', () => {
    expect(REMOTE_DESKTOP_IPC_PROTOCOL_VERSION).toBe(4)
    expect(REMOTE_DESKTOP_VIDEO_PROTOCOL_VERSION).toBe(1)
  })

  it('validates display_asleep and no_active_display notice codes alongside permission_lost', () => {
    expect(isRemoteDesktopNoticeCode('permission_lost')).toBe(true)
    expect(isRemoteDesktopNoticeCode('display_asleep')).toBe(true)
    expect(isRemoteDesktopNoticeCode('no_active_display')).toBe(true)
    expect(isRemoteDesktopNoticeCode('uipi_blocked')).toBe(true)
    expect(isRemoteDesktopNoticeCode('encoder_fallback')).toBe(true)
    expect(isRemoteDesktopNoticeCode('unknown_notice')).toBe(false)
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

  it('exposes remoteDesktop.requestKeyframe and remoteDesktop.releaseAll as paired remote methods (not local-only)', () => {
    for (const method of ['remoteDesktop.requestKeyframe', 'remoteDesktop.releaseAll']) {
      expect(isRemoteDesktopRemoteMethod(method)).toBe(true)
      expect(isRemoteDesktopMethod(method)).toBe(true)
      expect(isRemoteDesktopLocalMethod(method)).toBe(false)
      expect(isOtherHostMethod(method)).toBe(true)
    }
  })

  it('parses viewer-to-host rd/control messages including input.releaseAll and gates legacy plugin versions', () => {
    expect(parseRemoteDesktopViewerControl({ type: 'input.releaseAll' })).toEqual({
      type: 'input.releaseAll',
    })
    expect(
      parseRemoteDesktopViewerControl({
        type: 'input',
        event: { kind: 'key', code: 'KeyA', action: 'down', modifiers: [] },
      }),
    ).toEqual({
      type: 'input',
      event: { kind: 'key', code: 'KeyA', action: 'down', modifiers: [] },
    })
    expect(
      parseRemoteDesktopViewerControl({ type: 'input', event: { kind: 'key', code: '' } }),
    ).toBeNull()
    expect(parseRemoteDesktopViewerControl({ type: 'unknown.control' })).toBeNull()
    expect(parseRemoteDesktopViewerControl(null)).toBeNull()
    expect(
      parseRemoteDesktopViewerControl({
        type: 'video.ack',
        seq: 7,
        recvAtUs: 1234,
        bytes: 512,
        decodeMs: 2.5,
      }),
    ).toEqual({
      type: 'video.ack',
      seq: 7,
      recvAtUs: 1234,
      bytes: 512,
      decodeMs: 2.5,
    })
    expect(parseRemoteDesktopViewerControl({ type: 'video.ack', seq: -1 })).toBeNull()

    // Older plugin binaries (<= 1.1.0) reject unknown control variants and cancel the stream.
    expect(pluginSupportsRemoteDesktopInputReleaseAll(null)).toBe(false)
    expect(pluginSupportsRemoteDesktopInputReleaseAll(undefined)).toBe(false)
    expect(pluginSupportsRemoteDesktopInputReleaseAll('')).toBe(false)
    expect(pluginSupportsRemoteDesktopInputReleaseAll('dev')).toBe(false)
    expect(pluginSupportsRemoteDesktopInputReleaseAll('1.0.0')).toBe(false)
    expect(pluginSupportsRemoteDesktopInputReleaseAll('1.0.1')).toBe(false)
    expect(pluginSupportsRemoteDesktopInputReleaseAll('1.1.0')).toBe(false)
    expect(pluginSupportsRemoteDesktopInputReleaseAll('1.1.0-rc.1')).toBe(false)
    expect(pluginSupportsRemoteDesktopInputReleaseAll('1.1.1-rc.1')).toBe(true)
    expect(pluginSupportsRemoteDesktopInputReleaseAll('1.1.1')).toBe(true)
    expect(pluginSupportsRemoteDesktopInputReleaseAll('1.2.0')).toBe(true)
    expect(pluginSupportsRemoteDesktopInputReleaseAll('2.0.0')).toBe(true)
  })

  it('buffers pre-open H.264 config and key frames arriving before open resolves and replays matching events in order', () => {
    const buffer = new RemoteDesktopOpenEventBuffer()
    const dispatched: RemoteDesktopEvent[] = []
    const dispatch = (event: RemoteDesktopEvent): void => {
      dispatched.push(event)
    }

    const hostStatus: RemoteDesktopHostStatus = {
      supported: true,
      installed: true,
      enabled: true,
      permissions: { screenRecording: true, accessibility: true },
      permissionsReady: true,
      hardwareEncoder: true,
      displays: [],
      activeController: null,
      viewerCount: 1,
      agentOperator: null,
    }

    const makeFrame = (
      viewerId: string,
      kind: 'config' | 'key' | 'delta',
      seq: number,
    ): Extract<RemoteDesktopEvent, { type: 'remoteDesktop.frame' }> => ({
      type: 'remoteDesktop.frame',
      viewerId,
      kind,
      displayIndex: 0,
      seq,
      timestampUs: seq * 16_667,
      width: 1920,
      height: 1080,
      cursorIncluded: true,
      hardwareEncoded: true,
      data: new Uint8Array([seq]),
    })

    // Host-scoped status always applies immediately even before open settles.
    buffer.push({ type: 'remoteDesktop.status', status: hostStatus }, dispatch)
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]!.type).toBe('remoteDesktop.status')

    // Fast-path H264_CONFIG + H264_KEY arrive before remoteDesktop.open resolves.
    buffer.push(makeFrame('rd_target', 'config', 1), dispatch)
    buffer.push(makeFrame('rd_other', 'config', 1), dispatch)
    buffer.push(makeFrame('rd_target', 'key', 2), dispatch)
    buffer.push(
      {
        type: 'remoteDesktop.cursor',
        viewerId: 'rd_target',
        x: 0.4,
        y: 0.6,
        visible: true,
        shape: 'arrow',
      },
      dispatch,
    )
    expect(dispatched).toHaveLength(1)
    expect(buffer.pendingCount).toBe(4)

    // Once open resolves, only events matching rd_target replay synchronously in arrival order.
    const replayed = buffer.resolve('rd_target', dispatch)
    expect(replayed).toBe(3)
    expect(buffer.pendingCount).toBe(0)
    expect(
      dispatched
        .slice(1)
        .map((e) => (e.type === 'remoteDesktop.frame' ? `${e.kind}:${e.seq}` : e.type)),
    ).toEqual(['config:1', 'key:2', 'remoteDesktop.cursor'])

    // Post-open events route directly and filter non-matching viewerIds.
    buffer.push(makeFrame('rd_other', 'delta', 3), dispatch)
    buffer.push(makeFrame('rd_target', 'delta', 3), dispatch)
    expect(dispatched.at(-1)).toMatchObject({
      type: 'remoteDesktop.frame',
      viewerId: 'rd_target',
      kind: 'delta',
      seq: 3,
    })
  })

  it('caps pre-open buffering at 64 events preserving initial config/key and stops replay when cleared', () => {
    const buffer = new RemoteDesktopOpenEventBuffer()
    const dispatched: RemoteDesktopEvent[] = []

    for (let i = 0; i < REMOTE_DESKTOP_PRE_OPEN_BUFFER_LIMIT + 10; i++) {
      buffer.push(
        {
          type: 'remoteDesktop.frame',
          viewerId: 'rd_cap',
          kind: i === 0 ? 'config' : i === 1 ? 'key' : 'delta',
          displayIndex: 0,
          seq: i + 1,
          timestampUs: (i + 1) * 16_667,
          width: 1280,
          height: 720,
          cursorIncluded: true,
          hardwareEncoded: true,
          data: new Uint8Array([i & 0xff]),
        },
        (e) => dispatched.push(e),
      )
    }
    expect(buffer.pendingCount).toBe(REMOTE_DESKTOP_PRE_OPEN_BUFFER_LIMIT)

    const replayed = buffer.resolve('rd_cap', (e) => dispatched.push(e))
    expect(replayed).toBe(REMOTE_DESKTOP_PRE_OPEN_BUFFER_LIMIT)
    expect(dispatched[0]).toMatchObject({ type: 'remoteDesktop.frame', kind: 'config', seq: 1 })
    expect(dispatched[1]).toMatchObject({ type: 'remoteDesktop.frame', kind: 'key', seq: 2 })
    expect(dispatched.at(-1)).toMatchObject({
      type: 'remoteDesktop.frame',
      kind: 'delta',
      seq: REMOTE_DESKTOP_PRE_OPEN_BUFFER_LIMIT,
    })

    // Clearing on failed or cancelled open drops buffered frames and ignores later events.
    const failedBuffer = new RemoteDesktopOpenEventBuffer()
    const afterClear: RemoteDesktopEvent[] = []
    failedBuffer.push(
      {
        type: 'remoteDesktop.closed',
        viewerId: 'rd_fail',
        reason: 'plugin_stopped',
      },
      (e) => afterClear.push(e),
    )
    failedBuffer.clear()
    expect(failedBuffer.pendingCount).toBe(0)
    failedBuffer.push(
      {
        type: 'remoteDesktop.closed',
        viewerId: 'rd_fail',
        reason: 'plugin_stopped',
      },
      (e) => afterClear.push(e),
    )
    expect(afterClear).toHaveLength(0)

    // Calling clear() mid-replay (e.g. buffered remoteDesktop.closed) halts remaining queued events.
    const closedMidReplay = new RemoteDesktopOpenEventBuffer()
    const seen: string[] = []
    closedMidReplay.push(
      { type: 'remoteDesktop.closed', viewerId: 'rd_end', reason: 'disabled' },
      () => {},
    )
    closedMidReplay.push(
      {
        type: 'remoteDesktop.notice',
        viewerId: 'rd_end',
        code: 'permission_lost',
        message: 'lost',
      },
      () => {},
    )
    closedMidReplay.resolve('rd_end', (e) => {
      seen.push(e.type)
      if (e.type === 'remoteDesktop.closed') closedMidReplay.clear()
    })
    expect(seen).toEqual(['remoteDesktop.closed'])
  })

  it('plans viewer keydown/keyup forwarding with shortcut capture, paste/window bypass, and IME guards', () => {
    const plainKey = {
      code: 'KeyA',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 65,
    }

    // Ordinary key press without captureShortcuts forwards once without intercepting default handling.
    expect(
      planRemoteDesktopKeyEvent('down', plainKey, { mode: 'control', captureShortcuts: false }),
    ).toEqual({
      event: { kind: 'key', code: 'KeyA', action: 'down', modifiers: [] },
      intercept: false,
    })
    expect(planRemoteDesktopKeyEvent('up', plainKey, { mode: 'control' })).toEqual({
      event: { kind: 'key', code: 'KeyA', action: 'up', modifiers: [] },
      intercept: false,
    })

    // With captureShortcuts enabled, keydown intercepts default/propagation while still forwarding key.
    expect(
      planRemoteDesktopKeyEvent('down', plainKey, { mode: 'control', captureShortcuts: true }),
    ).toEqual({
      event: { kind: 'key', code: 'KeyA', action: 'down', modifiers: [] },
      intercept: true,
    })

    // Cmd+W / Cmd+Q / Cmd+V bypass forwarding when captureShortcuts is off, but forward when on.
    const cmdV = { ...plainKey, code: 'KeyV', metaKey: true, keyCode: 86 }
    expect(
      planRemoteDesktopKeyEvent('down', cmdV, { mode: 'control', captureShortcuts: false }),
    ).toEqual({ event: null, intercept: false })
    expect(
      planRemoteDesktopKeyEvent('down', cmdV, { mode: 'control', captureShortcuts: true }),
    ).toEqual({
      event: { kind: 'key', code: 'KeyV', action: 'down', modifiers: ['meta'] },
      intercept: true,
    })

    const cmdW = { ...plainKey, code: 'KeyW', metaKey: true, keyCode: 87 }
    expect(
      planRemoteDesktopKeyEvent('down', cmdW, { mode: 'control', captureShortcuts: false }),
    ).toEqual({ event: null, intercept: false })

    // Bypass keys (e.g. Tab) and other system modifiers (e.g. Cmd+C) always intercept on keydown.
    expect(
      planRemoteDesktopKeyEvent(
        'down',
        { ...plainKey, code: 'Tab', keyCode: 9 },
        { mode: 'control', captureShortcuts: false },
      ),
    ).toEqual({
      event: { kind: 'key', code: 'Tab', action: 'down', modifiers: [] },
      intercept: true,
    })
    expect(
      planRemoteDesktopKeyEvent(
        'down',
        { ...plainKey, code: 'KeyC', metaKey: true, keyCode: 67 },
        { mode: 'control', captureShortcuts: false },
      ),
    ).toEqual({
      event: { kind: 'key', code: 'KeyC', action: 'down', modifiers: ['meta'] },
      intercept: true,
    })

    // IME composition and read-only view mode never forward key events.
    expect(
      planRemoteDesktopKeyEvent(
        'down',
        { ...plainKey, isComposing: true },
        { mode: 'control', captureShortcuts: true },
      ),
    ).toEqual({ event: null, intercept: false })
    expect(
      planRemoteDesktopKeyEvent('up', { ...plainKey, keyCode: 229 }, { mode: 'control' }),
    ).toEqual({ event: null, intercept: false })
    expect(
      planRemoteDesktopKeyEvent('down', plainKey, { mode: 'view', captureShortcuts: true }),
    ).toEqual({ event: null, intercept: false })
  })

  it('does not leak standalone Control/Meta/Alt modifiers or OS switch combos when captureShortcuts is false while preserving Shift and typing', () => {
    const base = {
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
    }

    // Standalone OS-shortcut modifiers are ignored (not intercepted or forwarded) when captureShortcuts is off.
    const uncapturedMods = [
      { code: 'ControlLeft', ctrlKey: true },
      { code: 'ControlRight', ctrlKey: true },
      { code: 'MetaLeft', metaKey: true },
      { code: 'MetaRight', metaKey: true },
      { code: 'OSLeft', metaKey: true },
      { code: 'OSRight', metaKey: true },
      { code: 'AltLeft', altKey: true },
      { code: 'AltRight', altKey: true },
    ]
    for (const mod of uncapturedMods) {
      expect(
        planRemoteDesktopKeyEvent(
          'down',
          { ...base, ...mod },
          { mode: 'control', captureShortcuts: false },
        ),
      ).toEqual({ event: null, intercept: false })
      expect(
        planRemoteDesktopKeyEvent(
          'up',
          { ...base, code: mod.code },
          { mode: 'control', captureShortcuts: false },
        ),
      ).toEqual({ event: null, intercept: false })

      // Explicit captureShortcuts=true forwards and intercepts standalone system modifiers normally.
      expect(
        planRemoteDesktopKeyEvent(
          'down',
          { ...base, ...mod },
          { mode: 'control', captureShortcuts: true },
        ),
      ).toMatchObject({
        event: { kind: 'key', code: mod.code, action: 'down' },
        intercept: true,
      })
      expect(
        planRemoteDesktopKeyEvent(
          'up',
          { ...base, code: mod.code },
          { mode: 'control', captureShortcuts: true },
        ),
      ).toEqual({
        event: { kind: 'key', code: mod.code, action: 'up', modifiers: [] },
        intercept: false,
      })
    }

    // Alt+Tab and Cmd+Tab bypass forwarding when captureShortcuts is off, but forward when on.
    expect(
      planRemoteDesktopKeyEvent(
        'down',
        { ...base, code: 'Tab', altKey: true },
        { mode: 'control', captureShortcuts: false },
      ),
    ).toEqual({ event: null, intercept: false })
    expect(
      planRemoteDesktopKeyEvent(
        'down',
        { ...base, code: 'Tab', metaKey: true },
        { mode: 'control', captureShortcuts: false },
      ),
    ).toEqual({ event: null, intercept: false })
    expect(
      planRemoteDesktopKeyEvent(
        'down',
        { ...base, code: 'Tab', altKey: true },
        { mode: 'control', captureShortcuts: true },
      ),
    ).toEqual({
      event: { kind: 'key', code: 'Tab', action: 'down', modifiers: ['alt'] },
      intercept: true,
    })

    // Shift typing and standalone Shift (used for IME toggle on Windows) still forward cleanly.
    expect(
      planRemoteDesktopKeyEvent(
        'down',
        { ...base, code: 'ShiftLeft', shiftKey: true },
        { mode: 'control', captureShortcuts: false },
      ),
    ).toEqual({
      event: { kind: 'key', code: 'ShiftLeft', action: 'down', modifiers: ['shift'] },
      intercept: false,
    })
    expect(
      planRemoteDesktopKeyEvent(
        'down',
        { ...base, code: 'KeyA', shiftKey: true },
        { mode: 'control', captureShortcuts: false },
      ),
    ).toEqual({
      event: { kind: 'key', code: 'KeyA', action: 'down', modifiers: ['shift'] },
      intercept: false,
    })
    expect(
      planRemoteDesktopKeyEvent(
        'up',
        { ...base, code: 'ShiftLeft', shiftKey: false },
        { mode: 'control', captureShortcuts: false },
      ),
    ).toEqual({
      event: { kind: 'key', code: 'ShiftLeft', action: 'up', modifiers: [] },
      intercept: false,
    })
  })

  it('tracks pressed keys, suppresses orphan keyups, heals swallowed modifier keyups, and releases in reverse order', () => {
    const tracker = new RemoteDesktopKeyTracker()
    const base = {
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
    }

    // 1. Uncaptured Cmd+V: neither MetaLeft nor KeyV is sent on down, nor leaked on up even if Meta lifts first.
    expect(
      tracker.plan(
        'down',
        { ...base, code: 'MetaLeft', metaKey: true },
        { mode: 'control', captureShortcuts: false },
      ),
    ).toEqual({ events: [], intercept: false })
    expect(
      tracker.plan(
        'down',
        { ...base, code: 'KeyV', metaKey: true },
        { mode: 'control', captureShortcuts: false },
      ),
    ).toEqual({ events: [], intercept: false })
    expect(
      tracker.plan(
        'up',
        { ...base, code: 'MetaLeft', metaKey: false },
        { mode: 'control', captureShortcuts: false },
      ),
    ).toEqual({ events: [], intercept: false })
    expect(
      tracker.plan(
        'up',
        { ...base, code: 'KeyV', metaKey: false },
        { mode: 'control', captureShortcuts: false },
      ),
    ).toEqual({ events: [], intercept: false })
    expect(tracker.size).toBe(0)

    // 2. Captured MetaLeft + KeyC: repeat MetaLeft down is deduplicated, regular key repeat still emits.
    expect(
      tracker.plan(
        'down',
        { ...base, code: 'MetaLeft', metaKey: true },
        { mode: 'control', captureShortcuts: true },
      ),
    ).toEqual({
      events: [{ kind: 'key', code: 'MetaLeft', action: 'down', modifiers: ['meta'] }],
      intercept: true,
    })
    expect(
      tracker.plan(
        'down',
        { ...base, code: 'MetaLeft', metaKey: true },
        { mode: 'control', captureShortcuts: true },
      ),
    ).toEqual({ events: [], intercept: true })
    expect(
      tracker.plan('down', { ...base, code: 'KeyA' }, { mode: 'control', captureShortcuts: true }),
    ).toEqual({
      // Because metaKey became false on KeyA down (swallowed MetaLeft keyup), tracker heals MetaLeft first!
      events: [
        { kind: 'key', code: 'MetaLeft', action: 'up', modifiers: [] },
        { kind: 'key', code: 'KeyA', action: 'down', modifiers: [] },
      ],
      intercept: true,
    })
    // Auto-repeat on regular key still forwards.
    expect(
      tracker.plan('down', { ...base, code: 'KeyA' }, { mode: 'control', captureShortcuts: true }),
    ).toEqual({
      events: [{ kind: 'key', code: 'KeyA', action: 'down', modifiers: [] }],
      intercept: true,
    })

    // 3. Releasing a key whose captureShortcuts toggled off mid-hold still emits its matching up.
    expect(
      tracker.plan(
        'down',
        { ...base, code: 'ControlLeft', ctrlKey: true },
        { mode: 'control', captureShortcuts: true },
      ),
    ).toEqual({
      events: [{ kind: 'key', code: 'ControlLeft', action: 'down', modifiers: ['ctrl'] }],
      intercept: true,
    })
    expect(
      tracker.plan(
        'up',
        { ...base, code: 'ControlLeft', ctrlKey: false },
        { mode: 'control', captureShortcuts: false },
      ),
    ).toEqual({
      events: [{ kind: 'key', code: 'ControlLeft', action: 'up', modifiers: [] }],
      intercept: false,
    })

    // 4. Pointer modifier reconciliation heals a stale ShiftLeft whose keyup was dropped.
    tracker.plan(
      'down',
      { ...base, code: 'ShiftLeft', shiftKey: true },
      { mode: 'control', captureShortcuts: false },
    )
    expect(tracker.reconcileModifiers({ ...base, shiftKey: false })).toEqual([
      { kind: 'key', code: 'ShiftLeft', action: 'up', modifiers: [] },
    ])

    // 5. releaseAll drains remaining keys in reverse press order and is idempotent.
    tracker.plan(
      'down',
      { ...base, code: 'ShiftLeft', shiftKey: true },
      { mode: 'control', captureShortcuts: false },
    )
    tracker.plan(
      'down',
      { ...base, code: 'KeyB', shiftKey: true },
      { mode: 'control', captureShortcuts: false },
    )
    expect(tracker.releaseAll()).toEqual([
      { kind: 'key', code: 'KeyB', action: 'up', modifiers: [] },
      { kind: 'key', code: 'ShiftLeft', action: 'up', modifiers: [] },
      { kind: 'key', code: 'KeyA', action: 'up', modifiers: [] },
    ])
    expect(tracker.releaseAll()).toEqual([])
    expect(tracker.size).toBe(0)
  })

  it('scales viewport proportionally via contain for both upscaled smooth frames and downscaled native frames', () => {
    // Low-resolution smooth frame (960x540) upscales to fill a larger 16:10 stage on the width axis.
    const upscaledWidthConstrained = fitRemoteDesktopViewport(
      { width: 1440, height: 900 },
      { width: 960, height: 540 },
    )
    expect(upscaledWidthConstrained).not.toBeNull()
    expect(upscaledWidthConstrained!.width).toBe(1440)
    expect(upscaledWidthConstrained!.height).toBeCloseTo(810, 6)

    // Low-resolution smooth frame upscales to fill a wide stage on the height axis.
    const upscaledHeightConstrained = fitRemoteDesktopViewport(
      { width: 1920, height: 720 },
      { width: 960, height: 540 },
    )
    expect(upscaledHeightConstrained).not.toBeNull()
    expect(upscaledHeightConstrained!.width).toBeCloseTo(1280, 6)
    expect(upscaledHeightConstrained!.height).toBe(720)

    // High-DPI native frame (3840x2160) downscales cleanly into a smaller stage without overflow.
    const downscaled = fitRemoteDesktopViewport(
      { width: 1200, height: 800 },
      { width: 3840, height: 2160 },
    )
    expect(downscaled).not.toBeNull()
    expect(downscaled!.width).toBe(1200)
    expect(downscaled!.height).toBeCloseTo(675, 6)

    // Portrait and ultrawide frames preserve exact aspect ratio inside landscape stages.
    const portrait = fitRemoteDesktopViewport(
      { width: 1200, height: 800 },
      { width: 1080, height: 1920 },
    )
    expect(portrait).toEqual({ width: 450, height: 800 })

    const ultrawide = fitRemoteDesktopViewport(
      { width: 1200, height: 800 },
      { width: 3440, height: 1440 },
    )
    expect(ultrawide).not.toBeNull()
    expect(ultrawide!.width).toBe(1200)
    expect(ultrawide!.height).toBeCloseTo((1200 * 1440) / 3440, 6)

    // Exact aspect match fills both axes identically.
    expect(
      fitRemoteDesktopViewport({ width: 1600, height: 900 }, { width: 800, height: 450 }),
    ).toEqual({ width: 1600, height: 900 })

    // Invalid or zero-sized dimensions fail closed to null.
    expect(fitRemoteDesktopViewport(null, { width: 1920, height: 1080 })).toBeNull()
    expect(fitRemoteDesktopViewport({ width: 1200, height: 800 }, null)).toBeNull()
    expect(
      fitRemoteDesktopViewport({ width: 0, height: 800 }, { width: 960, height: 540 }),
    ).toBeNull()
    expect(
      fitRemoteDesktopViewport({ width: 1200, height: -10 }, { width: 960, height: 540 }),
    ).toBeNull()
    expect(
      fitRemoteDesktopViewport({ width: 1200, height: 800 }, { width: Number.NaN, height: 540 }),
    ).toBeNull()
    expect(
      fitRemoteDesktopViewport(
        { width: Number.POSITIVE_INFINITY, height: 800 },
        { width: 960, height: 540 },
      ),
    ).toBeNull()
  })

  it('normalizes pointer coordinates with clamping and keeps local cursor aligned across quality switches', () => {
    const stage = { width: 1440, height: 900 }
    const stageOffset = { left: 260, top: 52 }

    // Across native (3840x2160), auto (1920x1080), and smooth (960x540), the fitted viewport rect
    // stays identical and maps pointer client coordinates with zero local cursor offset.
    for (const frame of [
      { width: 3840, height: 2160 },
      { width: 1920, height: 1080 },
      { width: 960, height: 540 },
    ]) {
      const fitted = fitRemoteDesktopViewport(stage, frame)!
      const rect = {
        left: stageOffset.left + (stage.width - fitted.width) / 2,
        top: stageOffset.top + (stage.height - fitted.height) / 2,
        width: fitted.width,
        height: fitted.height,
      }
      const clientX = rect.left + fitted.width * 0.37
      const clientY = rect.top + fitted.height * 0.64
      const coords = normalizeRemoteDesktopCoords(rect, clientX, clientY)
      expect(coords.x).toBeCloseTo(0.37, 8)
      expect(coords.y).toBeCloseTo(0.64, 8)
      // Local cursor overlay uses `left: ${x * 100}%`, `top: ${y * 100}%` relative to `.k-rd-viewport`.
      expect(rect.left + coords.x * rect.width).toBeCloseTo(clientX, 8)
      expect(rect.top + coords.y * rect.height).toBeCloseTo(clientY, 8)
    }

    // Boundary and out-of-bounds clamping.
    const rect = { left: 100, top: 50, width: 800, height: 450 }
    expect(normalizeRemoteDesktopCoords(rect, 100, 50)).toEqual({ x: 0, y: 0 })
    expect(normalizeRemoteDesktopCoords(rect, 900, 500)).toEqual({ x: 1, y: 1 })
    expect(normalizeRemoteDesktopCoords(rect, -50, 9999)).toEqual({ x: 0, y: 1 })
    expect(normalizeRemoteDesktopCoords(rect, 9999, -10)).toEqual({ x: 1, y: 0 })

    // Degenerate rects and non-finite coordinates fail closed to 0.
    expect(
      normalizeRemoteDesktopCoords({ left: 0, top: 0, width: 0, height: 450 }, 50, 50),
    ).toEqual({ x: 0, y: 0 })
    expect(
      normalizeRemoteDesktopCoords({ left: 0, top: 0, width: 800, height: -1 }, 50, 50),
    ).toEqual({ x: 0, y: 0 })
    expect(normalizeRemoteDesktopCoords(rect, Number.NaN, Number.POSITIVE_INFINITY)).toEqual({
      x: 0,
      y: 0,
    })
  })
})
