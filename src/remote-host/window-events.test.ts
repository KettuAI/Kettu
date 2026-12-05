import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FromHosts } from '@shared/host-sessions'
import type { PortChannel } from '@shared/port-channel'
import { DirectWindowEvents } from './window-events'

function fakePort(): {
  channel: PortChannel<FromHosts>
  sent: FromHosts[]
  triggerClose(): void
} {
  const sent: FromHosts[] = []
  let closeListener: (() => void) | null = null
  return {
    sent,
    triggerClose: () => closeListener?.(),
    channel: {
      send: (message) => sent.push(message),
      onMessage: () => {},
      onClose: (listener) => {
        closeListener = listener
      },
      close: () => closeListener?.(),
    },
  }
}

describe('DirectWindowEvents', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('passes everything to main when direct mode is disabled', () => {
    const events = new DirectWindowEvents()
    const main: unknown[] = []
    const msg = {
      type: 'event',
      event: {
        type: 'session.patches',
        batch: { sessionId: 's1', seq: 1, patches: [] },
      },
    }
    events.dispatch('host-a', msg, (m) => main.push(m))
    expect(main).toEqual([msg])
  })

  it('bypasses main for high-frequency events while keeping main-only and metadata events accurate', () => {
    const events = new DirectWindowEvents()
    events.setEnabled(true)
    const win = fakePort()
    events.connectWindow(1, win.channel)

    const main: unknown[] = []
    const toMain = (m: unknown) => main.push(m)

    // 高频 session.patches 仅直发窗口，彻底跳过主进程。
    const patchMsg = {
      type: 'event',
      event: {
        type: 'session.patches',
        batch: {
          sessionId: 's1',
          seq: 1,
          patches: [{ op: 'entry.appendText', id: 'e:1', text: 'hi' }],
        },
      },
    }
    events.dispatch('host-a', patchMsg, toMain)
    expect(main).toHaveLength(0)
    expect(win.sent).toEqual([{ kind: 'message', hostId: 'host-a', message: patchMsg }])

    // 主进程独占事件（如 attention / browser.call）仅发主进程，绝不下发给窗口。
    const attentionMsg = { type: 'event', event: { type: 'attention', attention: { id: 'a1' } } }
    events.dispatch('host-a', attentionMsg, toMain)
    expect(main).toEqual([attentionMsg])
    expect(win.sent).toHaveLength(1)

    // 轻量元数据（如 session.summary）同时发主进程和直连窗口。
    const summaryMsg = { type: 'event', event: { type: 'session.summary', summary: { id: 's1' } } }
    events.dispatch('host-a', summaryMsg, toMain)
    expect(main).toEqual([attentionMsg, summaryMsg])
    expect(win.sent).toHaveLength(2)
  })

  it('paces remote session.patches independently per window and flushes immediately when visible', () => {
    const events = new DirectWindowEvents()
    events.setEnabled(true)
    const visibleWin = fakePort()
    const hiddenWin = fakePort()
    events.connectWindow(1, visibleWin.channel)
    events.connectWindow(2, hiddenWin.channel)
    events.setWindowPace(2, 2000)

    const main: unknown[] = []
    events.dispatch(
      'host-a',
      {
        type: 'event',
        event: {
          type: 'session.patches',
          batch: {
            sessionId: 's1',
            seq: 1,
            patches: [{ op: 'entry.appendText', id: 'e:1', text: 'A' }],
          },
        },
      },
      (m) => main.push(m),
    )
    events.dispatch(
      'host-a',
      {
        type: 'event',
        event: {
          type: 'session.patches',
          batch: {
            sessionId: 's1',
            seq: 2,
            patches: [{ op: 'entry.appendText', id: 'e:1', text: 'B' }],
          },
        },
      },
      (m) => main.push(m),
    )

    expect(main).toHaveLength(0)
    expect(visibleWin.sent).toHaveLength(2)
    expect(hiddenWin.sent).toHaveLength(0)

    // 隐藏窗口恢复可见时立刻合并冲刷。
    events.setWindowPace(2, 0)
    expect(hiddenWin.sent).toHaveLength(1)
    expect(hiddenWin.sent[0]).toEqual({
      kind: 'message',
      hostId: 'host-a',
      message: {
        type: 'event',
        event: {
          type: 'session.patches',
          batch: {
            sessionId: 's1',
            from: 1,
            seq: 2,
            patches: [{ op: 'entry.appendText', id: 'e:1', text: 'AB' }],
          },
        },
      },
    })
  })
})
