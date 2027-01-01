import { describe, expect, it } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import type { PortChannel } from '@shared/port-channel'
import type { PortDevice } from '@shared/remote/device'
import { REMOVED_PLUGIN_METHODS } from '@shared/removed-methods'
import type { DiffContent, ToolEntry } from '@shared/thread'
import {
  DEVICE_INTERACTIVE_RUNNING,
  DEVICE_LIVE_RUNNING,
  DEVICE_RUNNING,
  DEVICE_WAITING,
  PortHub,
  type Handlers,
  type Validators,
} from './rpc'

const DEVICE: PortDevice = { id: 'a'.repeat(32), name: 'Phone' }

interface Answer {
  type: string
  id: number
  result?: unknown
  error?: { code: string; message?: string }
}

class FakePort implements PortChannel<unknown> {
  readonly sent: Answer[] = []
  private listener: ((data: unknown) => void) | null = null
  send(message: unknown): void {
    this.sent.push(message as Answer)
  }
  onMessage(listener: (data: unknown) => void): void {
    this.listener = listener
  }
  onClose(): void {}
  close(): void {}
  receive(message: unknown): void {
    this.listener?.(message)
  }
  request(id: number, method: string, params: unknown): void {
    this.receive({ type: 'request', id, method, params })
  }
  answer(id: number): Answer | undefined {
    return this.sent.find((message) => message.id === id)
  }
}

/** A handler per method that waits until released, counting its calls. */
function hub(): {
  hub: PortHub
  calls: { method: string; params: unknown }[]
  release: (index?: number) => void
} {
  const calls: { method: string; params: unknown }[] = []
  const waiting: (() => void)[] = []
  const handler = (method: string) => (params: unknown) => {
    calls.push({ method, params })
    return new Promise((resolve) =>
      waiting.push(() => resolve({ method, params, n: calls.length })),
    )
  }
  const handlers = new Proxy({} as Handlers, { get: (_, method: string) => handler(method) })
  const validators = new Proxy({} as Validators, { get: () => (params: unknown) => params })
  return {
    hub: new PortHub({ handlers, validators, closed: () => {}, log: () => {} }),
    calls,
    release: (index = 0) => waiting.splice(index, 1)[0]?.(),
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const SUMMARY = { dayStarts: [1, 2, 3], from: 1, to: 4, scope: 'computer' }

describe('a method that managed harness plugins', () => {
  it('answers that Kettu no longer manages them, and runs nothing', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    REMOVED_PLUGIN_METHODS.forEach((method, id) => port.request(id, method, {}))
    await settle()
    expect(calls).toEqual([])
    REMOVED_PLUGIN_METHODS.forEach((_, id) => {
      expect(port.answer(id)).toMatchObject({
        type: 'error',
        error: {
          code: 'unavailable',
          message: expect.stringMatching(/no longer manages .* plugins/) as string,
        },
      })
    })
  })
})

describe("a paired device's requests", () => {
  it('share one answer while the same read with the same params is in flight', async () => {
    const { hub: h, calls, release } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= 25; id++) port.request(id, 'usage.summary', SUMMARY)
    await settle()
    expect(calls).toHaveLength(1)
    release()
    await settle()
    expect(port.sent).toHaveLength(25)
    const first = port.answer(1)!.result
    for (let id = 1; id <= 25; id++) {
      expect(port.answer(id)).toMatchObject({ type: 'response', id, result: first })
    }
    // Once answered, the same read runs again.
    port.request(26, 'usage.summary', SUMMARY)
    await settle()
    expect(calls).toHaveLength(2)
  })

  it('run apart when their params differ, and actions always run', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    port.request(1, 'usage.summary', SUMMARY)
    port.request(2, 'usage.summary', { ...SUMMARY, to: 5 })
    port.request(3, 'sessions.rename', { sessionId: 's', title: 't' })
    port.request(4, 'sessions.rename', { sessionId: 's', title: 't' })
    await settle()
    expect(calls.map((call) => call.method)).toEqual([
      'usage.summary',
      'usage.summary',
      'sessions.rename',
      'sessions.rename',
    ])
  })

  it('run at most a bounded number at once, the rest in the order they came', async () => {
    const { hub: h, calls, release } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_RUNNING + 3; id++) {
      port.request(id, 'usage.summary', { ...SUMMARY, to: 10 + id })
    }
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING)
    release()
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING + 1)
    expect(calls.at(-1)!.params).toMatchObject({ to: 10 + DEVICE_RUNNING + 1 })
    expect(port.answer(1)).toMatchObject({ type: 'response' })
  })

  it('leave long operations out of the bound, so they never hold the rest back', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_RUNNING; id++) {
      port.request(id, 'agents.install', { harnessId: 'codex', id })
    }
    port.request(100, 'usage.summary', SUMMARY)
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING + 1)
    expect(calls.at(-1)!.method).toBe('usage.summary')
  })

  it('are refused as busy past the bound of those waiting, with the code clients know', async () => {
    const { hub: h } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    const total = DEVICE_RUNNING + DEVICE_WAITING + 2
    for (let id = 1; id <= total; id++) port.request(id, 'usage.summary', { ...SUMMARY, to: id })
    await settle()
    const busy = port.sent.filter((message) => message.error?.code === 'busy')
    expect(busy.map((message) => message.id)).toEqual([total - 1, total])
  })

  it("leave a window's requests as they are", async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port)
    for (let id = 1; id <= DEVICE_RUNNING + 5; id++) port.request(id, 'usage.summary', SUMMARY)
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING + 5)
  })

  it('do not hold back another device', async () => {
    const { hub: h, calls } = hub()
    const phone = new FakePort()
    const tablet = new FakePort()
    h.add(phone, DEVICE)
    h.add(tablet, { id: 'b'.repeat(32), name: 'Tablet' })
    for (let id = 1; id <= DEVICE_RUNNING + 2; id++) {
      phone.request(id, 'usage.summary', { ...SUMMARY, to: id })
    }
    tablet.request(1, 'usage.summary', SUMMARY)
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING + 1)
  })

  it('run live requests while slow ones hold every place of the others', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_RUNNING + 2; id++) {
      port.request(id, 'git.issue', { projectPath: '/p', number: id })
    }
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING)
    port.request(100, 'sessions.watch', { sessionId: 's1' })
    port.request(101, 'sessions.show', { sessionIds: ['s1'] })
    port.request(102, 'sessions.unwatch', { sessionId: 's2' })
    port.request(103, 'permissions.respond', { sessionId: 's1', requestId: 'r', optionId: 'o' })
    port.request(104, 'sessions.cancel', { sessionId: 's1' })
    await settle()
    expect(calls.slice(DEVICE_RUNNING).map((call) => call.method)).toEqual([
      'sessions.watch',
      'sessions.show',
      'sessions.unwatch',
      'permissions.respond',
      'sessions.cancel',
    ])
  })

  it('keep live requests out of the places of the others', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_LIVE_RUNNING; id++) {
      port.request(id, 'sessions.watch', { sessionId: `s${id}` })
    }
    port.request(100, 'git.issue', { projectPath: '/p', number: 1 })
    await settle()
    expect(calls).toHaveLength(DEVICE_LIVE_RUNNING + 1)
    expect(calls.at(-1)!.method).toBe('git.issue')
  })

  it('run at most a bounded number of live requests at once, the rest in order', async () => {
    const { hub: h, calls, release } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_LIVE_RUNNING + 2; id++) {
      port.request(id, 'sessions.watch', { sessionId: `s${id}` })
    }
    await settle()
    expect(calls).toHaveLength(DEVICE_LIVE_RUNNING)
    release()
    await settle()
    expect(calls).toHaveLength(DEVICE_LIVE_RUNNING + 1)
    expect(calls.at(-1)!.params).toEqual({ sessionId: `s${DEVICE_LIVE_RUNNING + 1}` })
    expect(port.answer(1)).toMatchObject({ type: 'response' })
  })

  it('run a live request even when the others are as many as may wait', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    const slow = DEVICE_RUNNING + DEVICE_WAITING + 1
    for (let id = 1; id <= slow; id++) port.request(id, 'usage.summary', { ...SUMMARY, to: id })
    port.request(1000, 'permissions.respond', { sessionId: 's', requestId: 'r', optionId: 'o' })
    await settle()
    expect(port.sent.filter((message) => message.error?.code === 'busy')).toHaveLength(1)
    expect(calls.at(-1)!.method).toBe('permissions.respond')
    expect(port.answer(1000)).toBeUndefined()
  })

  it('refuse live requests as busy past the bound of those waiting', async () => {
    const { hub: h } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    const total = DEVICE_LIVE_RUNNING + DEVICE_WAITING + 2
    for (let id = 1; id <= total; id++) port.request(id, 'sessions.watch', { sessionId: `s${id}` })
    await settle()
    const busy = port.sent.filter((message) => message.error?.code === 'busy')
    expect(busy.map((message) => message.id)).toEqual([total - 1, total])
  })

  it('run session reads and interactive prompts while slow normal reads hold every place', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_RUNNING + 2; id++) {
      port.request(id, 'files.list', { projectPath: `/p/${id}` })
    }
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING)
    port.request(100, 'sessions.snapshot', { sessionId: 's1' })
    port.request(101, 'sessions.page', { sessionId: 's1' })
    port.request(102, 'sessions.list', {})
    port.request(103, 'sessions.open', { sessionId: 's1' })
    port.request(104, 'sessions.prompt', { sessionId: 's1', content: [] })
    await settle()
    expect(calls.slice(DEVICE_RUNNING).map((call) => call.method)).toEqual([
      'sessions.snapshot',
      'sessions.page',
      'sessions.list',
      'sessions.open',
      'sessions.prompt',
    ])
  })

  it('let Antigravity check the shared account even when the normal queue is full', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    const total = DEVICE_RUNNING + DEVICE_WAITING + 1
    for (let id = 1; id <= total; id++) {
      port.request(id, 'files.list', { projectPath: `/p/${id}` })
    }
    const params = { agentId: 'antigravity' }
    port.request(total + 1, 'agents.checkSharedAccount', params)
    await settle()
    expect(port.answer(total)?.error?.code).toBe('busy')
    expect(calls.slice(DEVICE_RUNNING)).toEqual([{ method: 'agents.checkSharedAccount', params }])
  })

  it('start a shared account check when a slow session open frees an interactive slot', async () => {
    const { hub: h, calls, release } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_INTERACTIVE_RUNNING; id++) {
      port.request(id, 'sessions.open', { sessionId: `s${id}` })
    }
    const params = { agentId: 'antigravity' }
    const check = DEVICE_INTERACTIVE_RUNNING + 1
    port.request(check, 'agents.checkSharedAccount', params)
    await settle()
    expect(calls).toHaveLength(DEVICE_INTERACTIVE_RUNNING)
    expect(port.answer(check)).toBeUndefined()
    release()
    await settle()
    expect(calls.slice(DEVICE_INTERACTIVE_RUNNING)).toEqual([
      { method: 'agents.checkSharedAccount', params },
    ])
  })

  it('keep live actions available even when shared account checks fill the interactive queue', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    const total = DEVICE_INTERACTIVE_RUNNING + DEVICE_WAITING + 1
    for (let id = 1; id <= total; id++) {
      port.request(id, 'agents.checkSharedAccount', { agentId: 'antigravity' })
    }
    port.request(total + 1, 'sessions.cancel', { sessionId: 's1' })
    port.request(total + 2, 'permissions.respond', {
      sessionId: 's1',
      requestId: 'r',
      optionId: 'o',
    })
    await settle()
    expect(port.sent.map((message) => message.id)).toEqual([total])
    expect(port.answer(total)?.error?.code).toBe('busy')
    expect(calls.slice(DEVICE_INTERACTIVE_RUNNING).map((call) => call.method)).toEqual([
      'sessions.cancel',
      'permissions.respond',
    ])
  })

  it('keep slow interactive session opens from blocking live cancellations or approvals', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_INTERACTIVE_RUNNING + 2; id++) {
      port.request(id, 'sessions.open', { sessionId: `s${id}` })
    }
    await settle()
    expect(calls).toHaveLength(DEVICE_INTERACTIVE_RUNNING)
    port.request(199, 'agents.checkSharedAccount', { agentId: 'antigravity' })
    port.request(200, 'sessions.cancel', { sessionId: 's1' })
    port.request(201, 'permissions.respond', { sessionId: 's1', requestId: 'r', optionId: 'o' })
    await settle()
    expect(calls.slice(DEVICE_INTERACTIVE_RUNNING).map((call) => call.method)).toEqual([
      'sessions.cancel',
      'permissions.respond',
    ])
  })
})

describe('a port that takes only some events', () => {
  it('gets only those, broadcast or sent to it, while the others get every event', () => {
    const { hub: h } = hub()
    const panel = new FakePort()
    const window = new FakePort()
    const panelId = h.add(panel, null, ['agent.status'])
    const windowId = h.add(window)
    h.broadcast({ type: 'session.removed', sessionId: 's' })
    h.broadcast({ type: 'agent.removed', agentId: 'claude-code' })
    h.send([panelId, windowId], { type: 'session.returned', sessionId: 's' })
    h.broadcast({ type: 'agent.status', status: { id: 'claude-code' } } as never)
    const types = (port: FakePort) =>
      port.sent.map((message) => (message as unknown as { event: { type: string } }).event.type)
    expect(types(panel)).toEqual(['agent.status'])
    expect(types(window)).toEqual([
      'session.removed',
      'agent.removed',
      'session.returned',
      'agent.status',
    ])
  })

  it('still gets the answers to its requests', async () => {
    const { hub: h, release } = hub()
    const panel = new FakePort()
    h.add(panel, null, [])
    panel.request(1, 'agents.list', undefined)
    await settle()
    release()
    await settle()
    expect(panel.answer(1)).toMatchObject({ type: 'response' })
  })
})

describe('whether somebody can see a port', () => {
  it('is told for windows and devices, as they open and whenever it changes', () => {
    const told: [string, boolean][] = []
    const h = new PortHub({
      handlers: {} as Handlers,
      validators: {} as Validators,
      closed: () => {},
      hidden: (portId, hidden) => told.push([portId, hidden]),
      log: () => {},
    })
    const window = new FakePort()
    const phone = new FakePort()
    h.setWindowPace(7, 2_000)
    const windowId = h.add(window, null, null, 7)
    const phoneId = h.add(phone, DEVICE)
    h.add(new FakePort(), null, ['agent.status'], 8)
    expect(told.splice(0)).toEqual([
      [windowId, true],
      [phoneId, false],
    ])
    h.setWindowPace(7, 0)
    phone.receive({ type: 'pace', ms: 250 })
    phone.receive({ type: 'pace', ms: 0 })
    // Only main says it of a window.
    window.receive({ type: 'pace', ms: 250 })
    expect(told).toEqual([
      [windowId, false],
      [phoneId, true],
      [phoneId, false],
    ])
  })
})

describe('market.openConnect on paired devices', () => {
  it('允许已配对设备调用 market.openConnect 而不被 forbiddenToDevices 拒绝', async () => {
    const { hub: h, calls, release } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    const loginId = '0f8fad5b-d9cb-469f-a165-70867728950e'
    port.request(1, 'market.openConnect', { loginId })
    await settle()
    expect(calls).toEqual([{ method: 'market.openConnect', params: { loginId } }])
    release()
    await settle()
    expect(port.answer(1)).toMatchObject({ type: 'response', id: 1 })
  })
})

function hubWithResults(results: Record<string, unknown>): PortHub {
  const handlers = new Proxy({} as Handlers, {
    get: (_, method: string) => () => Promise.resolve(results[method]),
  })
  const validators = new Proxy({} as Validators, { get: () => (params: unknown) => params })
  return new PortHub({ handlers, validators, closed: () => {}, log: () => {} })
}

describe('structured-diff capability negotiation and legacy fallback', () => {
  const SINGLE_HUNK: DiffContent = {
    type: 'diff',
    path: '/repo/single.ts',
    oldText: 'ctx\nold1\nctx\n',
    newText: 'ctx\nnew1\nctx\n',
    oldStart: 40,
    newStart: 40,
    oldLineCount: 200,
    newLineCount: 200,
  }
  const MULTI_HUNK: DiffContent = {
    type: 'diff',
    path: '/repo/multi.ts',
    oldText: '',
    newText: '',
    hunks: [
      { oldStart: 10, newStart: 10, oldText: 'a1\nb1\n', newText: 'a1\nB1\n' },
      { oldStart: 150, newStart: 150, oldText: 'a2\nb2\n', newText: 'a2\nB2\n', atEnd: true },
    ],
    oldLineCount: 151,
    newLineCount: 151,
  }
  const DIGEST_DIFF = {
    type: 'digest' as const,
    of: 'diff' as const,
    path: '/repo/big.ts',
    size: 10_000,
    added: 3,
    removed: 2,
  }
  const BLOB_HASH = 'a'.repeat(64)
  const TOOL_WITH_STRUCTURED: ToolEntry = {
    kind: 'tool',
    id: 't:1',
    title: 'Edit files',
    toolKind: 'edit',
    status: 'completed',
    content: [
      SINGLE_HUNK,
      MULTI_HUNK,
      { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: BLOB_HASH } },
    ],
    locations: [{ path: '/repo/single.ts' }, { path: '/repo/multi.ts' }],
    permission: null,
    permissionResult: null,
  }

  it('keeps structured diffs intact for windows and capable devices, and expands them for legacy devices across RPC reads', async () => {
    const digestedTool = {
      ...TOOL_WITH_STRUCTURED,
      id: 't:digested',
      content: [MULTI_HUNK, DIGEST_DIFF],
    }
    const h = hubWithResults({
      'sessions.open': { entries: [digestedTool] },
      'sessions.snapshot': { entries: [TOOL_WITH_STRUCTURED] },
      'sessions.page': { entries: [TOOL_WITH_STRUCTURED] },
      'sessions.pageWindow': { entries: [TOOL_WITH_STRUCTURED], older: null, newer: 20 },
      'sessions.entry': TOOL_WITH_STRUCTURED,
      'sessions.requests': { entries: [TOOL_WITH_STRUCTURED], askedAt: { 't:1': 1 } },
    })

    const win = new FakePort()
    const modern = new FakePort()
    const legacyWithRefs = new FakePort()
    const legacyNoRefs = new FakePort()
    h.add(win)
    h.add(modern, { id: '1'.repeat(32), name: 'Modern', imageRefs: true, structuredDiff: true })
    h.add(legacyWithRefs, { id: '2'.repeat(32), name: 'LegacyRefs', imageRefs: true })
    h.add(legacyNoRefs, { id: '3'.repeat(32), name: 'LegacyOld' })

    const methods = [
      'sessions.open',
      'sessions.snapshot',
      'sessions.page',
      'sessions.entry',
      'sessions.requests',
      'sessions.pageWindow',
    ] as const
    for (const [idx, method] of methods.entries()) {
      const id = idx + 1
      win.request(id, method, { sessionId: 's1', entryId: 't:1', before: 10, from: 0 })
      modern.request(id, method, { sessionId: 's1', entryId: 't:1', before: 10, from: 0 })
      legacyWithRefs.request(id, method, { sessionId: 's1', entryId: 't:1', before: 10, from: 0 })
      legacyNoRefs.request(id, method, { sessionId: 's1', entryId: 't:1', before: 10, from: 0 })
    }
    await settle()

    // Window and modern device receive structured fields untouched.
    for (const port of [win, modern]) {
      expect(port.answer(1)!.result).toEqual({ entries: [digestedTool] })
      expect(port.answer(4)!.result).toEqual(TOOL_WITH_STRUCTURED)
    }

    // Legacy device with imageRefs gets expanded plain diffs while keeping digest items and blob refs intact.
    expect(legacyWithRefs.answer(1)!.result).toEqual({
      entries: [
        {
          ...digestedTool,
          content: [
            { type: 'diff', path: '/repo/multi.ts', oldText: 'a1\nb1\n', newText: 'a1\nB1\n' },
            { type: 'diff', path: '/repo/multi.ts', oldText: 'a2\nb2\n', newText: 'a2\nB2\n' },
            DIGEST_DIFF,
          ],
        },
      ],
    })

    const expectedLegacyContent = [
      {
        type: 'diff',
        path: '/repo/single.ts',
        oldText: 'ctx\nold1\nctx\n',
        newText: 'ctx\nnew1\nctx\n',
      },
      { type: 'diff', path: '/repo/multi.ts', oldText: 'a1\nb1\n', newText: 'a1\nB1\n' },
      { type: 'diff', path: '/repo/multi.ts', oldText: 'a2\nb2\n', newText: 'a2\nB2\n' },
      { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: BLOB_HASH } },
    ]
    for (const id of [2, 3, 5, 6]) {
      expect(legacyWithRefs.answer(id)!.result).toMatchObject({
        entries: [{ id: 't:1', content: expectedLegacyContent }],
      })
    }
    expect(legacyWithRefs.answer(4)!.result).toMatchObject({
      id: 't:1',
      content: expectedLegacyContent,
    })

    // Very old legacy device without imageRefs gets BOTH expanded plain diffs AND image ref downgrade.
    expect(legacyNoRefs.answer(4)!.result).toMatchObject({
      id: 't:1',
      content: [
        expectedLegacyContent[0],
        expectedLegacyContent[1],
        expectedLegacyContent[2],
        { type: 'ref', ref: { kind: 'unsupported', label: 'image/png' } },
      ],
    })
  })

  it('expands structured diffs in session.patches events for legacy devices only', () => {
    const h = hubWithResults({})
    const win = new FakePort()
    const modern = new FakePort()
    const legacy = new FakePort()
    const winId = h.add(win)
    const modernId = h.add(modern, {
      id: '4'.repeat(32),
      name: 'Modern',
      imageRefs: true,
      structuredDiff: true,
    })
    const legacyId = h.add(legacy, { id: '5'.repeat(32), name: 'Legacy', imageRefs: true })

    h.send([winId, modernId, legacyId], {
      type: 'session.patches',
      batch: {
        sessionId: 's1',
        seq: 1,
        patches: [
          { op: 'entry.add', entry: TOOL_WITH_STRUCTURED },
          { op: 'entry.update', id: 't:1', changes: { content: [MULTI_HUNK] } },
        ],
      },
    })

    const eventOf = (port: FakePort) =>
      (port.sent[0] as unknown as { event: { batch: { patches: unknown[] } } }).event.batch.patches

    expect(eventOf(win)).toEqual([
      { op: 'entry.add', entry: TOOL_WITH_STRUCTURED },
      { op: 'entry.update', id: 't:1', changes: { content: [MULTI_HUNK] } },
    ])
    expect(eventOf(modern)).toEqual(eventOf(win))
    expect(eventOf(legacy)).toEqual([
      {
        op: 'entry.add',
        entry: {
          ...TOOL_WITH_STRUCTURED,
          content: [
            {
              type: 'diff',
              path: '/repo/single.ts',
              oldText: 'ctx\nold1\nctx\n',
              newText: 'ctx\nnew1\nctx\n',
            },
            { type: 'diff', path: '/repo/multi.ts', oldText: 'a1\nb1\n', newText: 'a1\nB1\n' },
            { type: 'diff', path: '/repo/multi.ts', oldText: 'a2\nb2\n', newText: 'a2\nB2\n' },
            { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: BLOB_HASH } },
          ],
        },
      },
      {
        op: 'entry.update',
        id: 't:1',
        changes: {
          content: [
            { type: 'diff', path: '/repo/multi.ts', oldText: 'a1\nb1\n', newText: 'a1\nB1\n' },
            { type: 'diff', path: '/repo/multi.ts', oldText: 'a2\nb2\n', newText: 'a2\nB2\n' },
          ],
        },
      },
    ])
  })
})

describe('the agents plugins added, for clients from before there were any', () => {
  const ADDED = 'plugin~p0123456789ab-helper'
  const plain = { id: 's1', agentId: ADDED, title: 'One' }
  const onAdded = { ...plain, folders: ['/a', '/b'] }
  const onCodex = { id: 's2', agentId: 'codex', title: 'Two', folders: ['/a', '/b'] }

  function ports(results: Record<string, unknown>) {
    const h = hubWithResults(results)
    const win = new FakePort()
    const current = new FakePort()
    const older = new FakePort()
    h.add(win)
    h.add(current, { id: '1'.repeat(32), name: 'Current', pluginAgents: true })
    h.add(older, { id: '2'.repeat(32), name: 'Older' })
    return { h, win, current, older }
  }

  it('leaves them out of the lists, and the folders of their sessions, wherever one is sent', async () => {
    const results = {
      'agents.list': [{ id: 'codex' }, { id: ADDED }],
      'sessions.list': [onAdded, onCodex],
      'sessions.summary': { summary: onAdded, related: [onCodex] },
      'sessions.listArchived': { items: [{ summary: onAdded }], total: 1 },
      'sessions.create': onAdded,
    }
    const { win, current, older } = ports(results)
    const methods = Object.keys(results) as (keyof typeof results)[]
    methods.forEach((method, id) => {
      for (const port of [win, current, older]) port.request(id, method, {})
    })
    await settle()
    for (const port of [win, current]) {
      expect(methods.map((_, id) => port.answer(id)!.result)).toEqual(Object.values(results))
    }
    expect(methods.map((_, id) => older.answer(id)!.result)).toEqual([
      [{ id: 'codex' }],
      [plain, onCodex],
      { summary: plain, related: [onCodex] },
      { items: [{ summary: plain }], total: 1 },
      plain,
    ])
  })

  it('tells of neither as they change', () => {
    const { h, win, current, older } = ports({})
    const events = [
      { type: 'agent.status', status: { id: ADDED } },
      { type: 'agent.status', status: { id: 'codex' } },
      { type: 'session.summary', summary: onAdded, rev: 3 },
    ] as unknown as HostEvent[]
    for (const event of events) h.broadcast(event)
    const heard = (port: FakePort) =>
      port.sent.map((message) => (message as unknown as { event: unknown }).event)
    expect(heard(win)).toEqual(events)
    expect(heard(current)).toEqual(events)
    expect(heard(older)).toEqual([events[1], { type: 'session.summary', summary: plain, rev: 3 }])
  })
})

describe('PortHub.viewers deviceKind forwarding', () => {
  it('forwards optional deviceKind on device viewers while staying compatible with older devices', () => {
    const { hub: h } = hub()
    const hostPort = h.add(new FakePort())
    const phonePort = h.add(new FakePort(), {
      id: '1'.repeat(32),
      name: 'iPhone',
      kind: 'ios',
    })
    const legacyPort = h.add(new FakePort(), {
      id: '2'.repeat(32),
      name: 'Old Device',
    })
    expect(h.viewers([hostPort, phonePort, legacyPort], hostPort)).toEqual([
      { kind: 'device', id: '1'.repeat(32), name: 'iPhone', deviceKind: 'ios' },
      { kind: 'device', id: '2'.repeat(32), name: 'Old Device' },
    ])
    expect(h.viewers([hostPort, phonePort], phonePort)).toEqual([{ kind: 'host' }])
  })
})
