import { expect, it, vi } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import type { PluginViewDecl } from '@shared/plugin-views'
import { PluginFrames, type PluginFramesDeps } from './frames'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const own = (id: string): PluginViewDecl => ({ id, kind: 'custom', title: {}, fallback: 'list' })

function setup() {
  const views: Record<string, PluginViewDecl[]> = {
    p1: [own('desk'), { id: 'list', kind: 'list', title: {} }],
    p2: [own('desk')],
  }
  const ports = new Set(['window', 'other'])
  const sent: { to: string[]; event: HostEvent }[] = []
  const ask = vi.fn<PluginFramesDeps['ask']>(async () => ({
    ok: true,
    reply: { answers: [null], errors: [] },
  }))
  const context = vi.fn(async (): Promise<object | null> => null)
  const subject = vi.fn<PluginFramesDeps['subject']>(async () => ({}))
  const frames = new PluginFrames({
    views: (pluginId) => views[pluginId] ?? [],
    ask,
    context,
    subject,
    locale: () => 'en',
    open: (portId) => ports.has(portId),
    send: (to, event) => void sent.push({ to, event }),
  })
  const open = (id: string, pluginId: string, portId = 'window', view = 'desk') =>
    frames.open({ id, portId, pluginId, view, params: { id: '1' }, place: {} })
  return { frames, open, views, ports, sent, ask, context, subject }
}

it('tells the script what a page in a slot is for, read once while the page is open', async () => {
  const { frames, ask, subject } = setup()
  const code = { slot: 'code.fence', id: 'flow', code: { language: 'flow', text: 'a' } } as const
  const about = { kind: 'code', entry: 'flow', language: 'flow', code: 'a' } as const
  const page = { portId: 'window', pluginId: 'p1', view: 'desk', params: {}, place: { about } }
  // Gone, or not this view's to show: the script hears nothing.
  subject.mockResolvedValueOnce(null)
  frames.open({ ...page, id: A })
  expect(await frames.say(A, 'window', '1')).toMatchObject({ error: { code: 'not_found' } })
  expect(ask).not.toHaveBeenCalled()

  subject.mockResolvedValue({ subject: code })
  expect(await frames.say(A, 'window', '2')).toEqual({ ok: true })
  expect(await frames.say(A, 'window', '3')).toEqual({ ok: true })
  expect(ask.mock.calls.map((call) => call[3])).toMatchObject([
    { message: 2, subject: code },
    { message: 3, subject: code },
  ])
  expect(subject.mock.calls).toEqual([
    ['p1', 'desk', { about }],
    ['p1', 'desk', { about }],
  ])
})

it('takes what a page says to the script of its own plugin, as the view it was opened as', async () => {
  const { frames, open, ask } = setup()
  open(A, 'p1')
  // A page that claims to be another only says so in its own message.
  const said = { pluginId: 'p2', view: 'list', frame: B }
  expect(await frames.say(A, 'window', JSON.stringify(said))).toEqual({ ok: true })
  expect(ask.mock.calls).toEqual([
    [
      'p1',
      'view:desk',
      'ui.message',
      { view: 'desk', params: { id: '1' }, locale: 'en', frame: A, message: said },
      'action',
    ],
  ])
})

it('answers no other window for a page, and lets none take its id', async () => {
  const { frames, open, ask } = setup()
  open(A, 'p1')
  expect(await frames.say(A, 'other', '1')).toMatchObject({ error: { code: 'not_found' } })
  expect(frames.pluginOf(A, 'other')).toBeNull()
  expect(() => open(A, 'p2', 'other')).toThrow('taken')
  frames.close(A, 'other')
  expect(await frames.say(A, 'window', '1')).toEqual({ ok: true })
  expect(ask).toHaveBeenCalledTimes(1)
})

it('opens only a view that is a page of the plugin’s own', () => {
  const { open } = setup()
  expect(() => open(A, 'p1', 'window', 'list')).toThrow('no page of p1')
  expect(() => open(A, 'p3')).toThrow('no page of p3')
})

it('sends what a script says to the pages of its plugin alone', () => {
  const { frames, open, ports, sent } = setup()
  open(A, 'p1')
  open(B, 'p2')
  expect(frames.tell('p1', '1', {})).toBe(1)
  expect(frames.tell('p1', '2', { frame: B })).toBe(0)
  expect(frames.tell('p1', '3', { view: 'list' })).toBe(0)
  expect(sent).toEqual([
    { to: ['window'], event: { type: 'plugins.frameTold', frames: [A], message: '1' } },
  ])
  ports.delete('window')
  expect(frames.tell('p1', '4', {})).toBe(0)
})

it('keeps the order of what a page says, however long looking up its session takes', async () => {
  const { frames, open, ask, context } = setup()
  open(A, 'p1')
  context.mockImplementationOnce(
    () => new Promise((resolve) => setTimeout(() => resolve({ session: {} }), 20)),
  )
  await Promise.all(['1', '2', '3'].map((message) => frames.say(A, 'window', message)))
  expect(ask.mock.calls.map(([, , , payload]) => (payload as { message: number }).message)).toEqual(
    [1, 2, 3],
  )
})

it('says when no listener took a message, and stops taking them once too many wait', async () => {
  const { frames, open, ask } = setup()
  open(A, 'p1')
  ask.mockResolvedValueOnce({ ok: true, reply: { answers: [], errors: ['Error: no such row'] } })
  expect(await frames.say(A, 'window', '1')).toEqual({
    ok: false,
    error: { code: 'failed', detail: 'no such row' },
  })
  ask.mockReturnValue(new Promise(() => {}))
  for (let i = 0; i < 100; i += 1) void frames.say(A, 'window', '1')
  expect(await frames.say(A, 'window', '1')).toMatchObject({ error: { code: 'failed' } })
})

it('lets a script say only so much at once', () => {
  const { frames, open } = setup()
  open(A, 'p1')
  const message = JSON.stringify('x'.repeat(1_000_000))
  expect(() => {
    for (let i = 0; i < 20; i += 1) frames.tell('p1', message, {})
  }).toThrow('Too much')
})

it('forgets the pages of a plugin that was turned off, not of one whose script stopped', async () => {
  const { frames, open, views } = setup()
  open(A, 'p1')
  frames.stopped('p1')
  expect(await frames.say(A, 'window', '1')).toEqual({ ok: true })
  views.p1 = []
  expect(await frames.say(A, 'window', '1')).toMatchObject({ error: { code: 'not_found' } })
  frames.stopped('p1')
  views.p1 = [own('desk')]
  expect(await frames.say(A, 'window', '1')).toMatchObject({ error: { code: 'not_found' } })
})

it('waits for one ui.message to finish before delivering the next on the same page', async () => {
  const { frames, open, ask } = setup()
  open(A, 'p1')
  const order: string[] = []
  let releaseFirst: (() => void) | null = null
  ask.mockImplementationOnce(
    (_pluginId, _trigger, _event, payload) =>
      new Promise((resolve) => {
        const msg = (payload as { message: number }).message
        order.push(`start:${msg}`)
        releaseFirst = () => {
          order.push(`end:${msg}`)
          resolve({ ok: true, reply: { answers: [null], errors: [] } })
        }
      }),
  )
  ask.mockImplementationOnce(async (_pluginId, _trigger, _event, payload) => {
    const msg = (payload as { message: number }).message
    order.push(`start:${msg}`)
    order.push(`end:${msg}`)
    return { ok: true, reply: { answers: [null], errors: [] } }
  })

  const first = frames.say(A, 'window', '1')
  const second = frames.say(A, 'window', '2')
  await vi.waitFor(() => expect(releaseFirst).not.toBeNull())
  // Flush microtasks so an unserialized second call would already have reached ask().
  await Promise.resolve()
  await Promise.resolve()
  expect(ask).toHaveBeenCalledTimes(1)
  expect(order).toEqual(['start:1'])

  releaseFirst!()
  expect(await Promise.all([first, second])).toEqual([{ ok: true }, { ok: true }])
  expect(order).toEqual(['start:1', 'end:1', 'start:2', 'end:2'])
})

it('does not block another page while one page is waiting on its script', async () => {
  const { frames, open, ask } = setup()
  open(A, 'p1')
  open(B, 'p1')
  let releaseA: (() => void) | null = null
  ask.mockImplementation((_pluginId, _trigger, _event, payload) => {
    const { frame } = payload as { frame: string }
    if (frame === A) {
      return new Promise((resolve) => {
        releaseA = () => resolve({ ok: true, reply: { answers: [null], errors: [] } })
      })
    }
    return Promise.resolve({ ok: true, reply: { answers: [null], errors: [] } })
  })

  const firstA = frames.say(A, 'window', '1')
  await vi.waitFor(() => expect(releaseA).not.toBeNull())
  expect(await frames.say(B, 'window', '2')).toEqual({ ok: true })
  releaseA!()
  expect(await firstA).toEqual({ ok: true })
})

it('continues delivering later messages after an error, rejection, or timeout', async () => {
  const views: Record<string, PluginViewDecl[]> = { p1: [own('desk')] }
  const ask = vi.fn<PluginFramesDeps['ask']>()
  const subject = vi.fn<PluginFramesDeps['subject']>(async () => ({}))
  const frames = new PluginFrames({
    views: (pluginId) => views[pluginId] ?? [],
    ask,
    context: async () => null,
    subject,
    locale: () => 'en',
    open: () => true,
    send: () => {},
    timeoutMs: 30,
  })
  frames.open({ id: A, portId: 'window', pluginId: 'p1', view: 'desk', params: {}, place: {} })

  // A hung first message times out and unblocks the second; a rejection does not block the third.
  ask.mockReturnValueOnce(new Promise(() => {}))
  ask.mockRejectedValueOnce(new Error('boom'))
  ask.mockResolvedValueOnce({ ok: true, reply: { answers: [null], errors: [] } })

  const [r1, r2, r3] = await Promise.allSettled([
    frames.say(A, 'window', '1'),
    frames.say(A, 'window', '2'),
    frames.say(A, 'window', '3'),
  ])

  expect(r1).toEqual({ status: 'fulfilled', value: { ok: false, error: { code: 'timeout' } } })
  expect(r2.status).toBe('rejected')
  expect((r2 as PromiseRejectedResult).reason).toMatchObject({ message: 'boom' })
  expect(r3).toEqual({ status: 'fulfilled', value: { ok: true } })
  expect(ask.mock.calls.map(([, , , payload]) => (payload as { message: number }).message)).toEqual(
    [1, 2, 3],
  )
})

it('clears a stalled subject lookup on timeout so later messages can recover', async () => {
  const views: Record<string, PluginViewDecl[]> = { p1: [own('desk')] }
  const ask = vi.fn<PluginFramesDeps['ask']>(async () => ({
    ok: true,
    reply: { answers: [null], errors: [] },
  }))
  const subject = vi.fn<PluginFramesDeps['subject']>()
  subject.mockReturnValueOnce(new Promise(() => {}))
  subject.mockResolvedValueOnce({})
  const frames = new PluginFrames({
    views: (pluginId) => views[pluginId] ?? [],
    ask,
    context: async () => null,
    subject,
    locale: () => 'en',
    open: () => true,
    send: () => {},
    timeoutMs: 30,
  })
  frames.open({ id: A, portId: 'window', pluginId: 'p1', view: 'desk', params: {}, place: {} })

  const [r1, r2] = await Promise.all([frames.say(A, 'window', '1'), frames.say(A, 'window', '2')])
  expect(r1).toEqual({ ok: false, error: { code: 'timeout' } })
  expect(r2).toEqual({ ok: true })
  expect(subject).toHaveBeenCalledTimes(2)
  expect(ask).toHaveBeenCalledTimes(1)
})

it('skips queued messages if the page closes before their turn', async () => {
  const { frames, open, ask } = setup()
  open(A, 'p1')
  let releaseFirst: (() => void) | null = null
  ask.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releaseFirst = () => resolve({ ok: true, reply: { answers: [null], errors: [] } })
      }),
  )

  const first = frames.say(A, 'window', '1')
  const second = frames.say(A, 'window', '2')
  await vi.waitFor(() => expect(releaseFirst).not.toBeNull())
  frames.close(A, 'window')
  releaseFirst!()

  expect(await first).toEqual({ ok: true })
  expect(await second).toEqual({ ok: false, error: { code: 'not_found' } })
  expect(ask).toHaveBeenCalledTimes(1)
})
