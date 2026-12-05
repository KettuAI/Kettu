import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Attachment } from '@shared/thread'
import { restoreQueueIndex } from '../sessions'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { startTestHost, type TestHost } from '../testing/harness'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const PROMPT = 'keep the turn busy'

async function runningSession() {
  const server = new FakeAppServer()
  const started: { threadId?: string; turnId?: string; lastTurnId?: string } = {}
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const input = params.input as { text?: string }[]
    if (input[0]?.text === PROMPT) Object.assign(started, { threadId: params.threadId, turnId })
    if (params.threadId === started.threadId) started.lastTurnId = turnId
    return { turn: turn(turnId) }
  })
  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'codex',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  void window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: PROMPT }],
  })
  await vi.waitFor(() => expect(started.turnId).toBeDefined())
  return { server, host, window, id, started }
}

async function addTextAttachment(
  window: ReturnType<TestHost['connect']>,
  name: string,
  body: string,
): Promise<Attachment> {
  const bytes = new TextEncoder().encode(body)
  return window.request('attachments.add', {
    source: { bytes: bytes.buffer as ArrayBuffer, mimeType: 'text/plain', name },
    thumb: null,
  })
}

describe('restoreQueueIndex', () => {
  it('restores before the former successor even if earlier items were drained', () => {
    expect(
      restoreQueueIndex([{ id: 'a' }, { id: 'c' }], {
        index: 1,
        beforeId: 'c',
        afterId: 'a',
      }),
    ).toBe(1)
    expect(
      restoreQueueIndex([{ id: 'c' }], {
        index: 1,
        beforeId: 'c',
        afterId: 'a',
      }),
    ).toBe(0)
  })

  it('falls back to right after the former predecessor or clamps to original index', () => {
    expect(
      restoreQueueIndex([{ id: 'a' }, { id: 'd' }], {
        index: 1,
        beforeId: null,
        afterId: 'a',
      }),
    ).toBe(1)
    expect(
      restoreQueueIndex([{ id: 'x' }], {
        index: 5,
        beforeId: 'missing',
        afterId: 'also-missing',
      }),
    ).toBe(1)
    expect(
      restoreQueueIndex([], {
        index: 2,
        beforeId: 'c',
        afterId: 'a',
      }),
    ).toBe(0)
  })
})

describe('queued prompt removal undo lifecycle', () => {
  it('holds attachments across unqueue and restores the item in its original queue position', async () => {
    const { window, id } = await runningSession()
    const att = await addTextAttachment(window, 'spec.txt', 'important long context')
    const first = await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'first' }],
    })
    const second = await window.request('sessions.queue', {
      sessionId: id,
      content: [
        { type: 'text', text: 'second with file' },
        { type: 'ref', ref: { kind: 'attachment', attachment: att } },
      ],
    })
    const third = await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'third' }],
    })

    await window.request('sessions.unqueue', {
      sessionId: id,
      itemId: second.itemId!,
      holdForUndo: true,
    })

    await vi.waitFor(() =>
      expect(window.thread(id).session.queue.map((q) => q.id)).toEqual([
        first.itemId,
        third.itemId,
      ]),
    )
    // Attachment stays held while the undo window is open.
    expect(await window.request('attachments.held', { ids: [att.id] })).toEqual([att.id])

    const restored = await window.request('sessions.restoreUnqueued', {
      sessionId: id,
      itemId: second.itemId!,
    })
    expect(restored).toEqual({ restored: true })
    await vi.waitFor(() =>
      expect(window.thread(id).session.queue.map((q) => q.id)).toEqual([
        first.itemId,
        second.itemId,
        third.itemId,
      ]),
    )
    expect(window.thread(id).session.queuePaused).toBe(false)
    expect(await window.request('attachments.held', { ids: [att.id] })).toEqual([att.id])
  })

  it('keeps the queue paused when restoring after the active turn has already finished', async () => {
    const { server, window, id, started } = await runningSession()
    const att = await addTextAttachment(window, 'notes.txt', 'keep me safe')
    const queued = await window.request('sessions.queue', {
      sessionId: id,
      content: [
        { type: 'text', text: 'follow-up after turn' },
        { type: 'ref', ref: { kind: 'attachment', attachment: att } },
      ],
    })

    await window.request('sessions.unqueue', {
      sessionId: id,
      itemId: queued.itemId!,
      holdForUndo: true,
    })
    await vi.waitFor(() => expect(window.thread(id).session.queue).toHaveLength(0))

    // The active turn ends while the undo window is still open.
    server.notify('turn/completed', {
      threadId: started.threadId,
      turn: turn(started.turnId!, 'completed'),
    })
    await window.untilStatus(id, 'ready')

    const sessionTurns = () =>
      server.sent('turn/start').filter((params) => params.threadId === started.threadId)
    const turnsBeforeRestore = sessionTurns().length
    const restored = await window.request('sessions.restoreUnqueued', {
      sessionId: id,
      itemId: queued.itemId!,
    })
    expect(restored).toEqual({ restored: true })
    await vi.waitFor(() =>
      expect(window.thread(id).session.queue.map((q) => q.id)).toEqual([queued.itemId]),
    )
    expect(window.thread(id).session.queuePaused).toBe(true)
    // Restoring does not fire the prompt unexpectedly once the turn ended.
    expect(sessionTurns()).toHaveLength(turnsBeforeRestore)
    expect(await window.request('attachments.held', { ids: [att.id] })).toEqual([att.id])

    // Resuming the paused queue sends the restored prompt with its attachment intact.
    await window.request('sessions.resumeQueue', { sessionId: id })
    await vi.waitFor(() => expect(sessionTurns()).toHaveLength(turnsBeforeRestore + 1))
    const resumedInput = JSON.stringify(sessionTurns().at(-1)?.input)
    expect(resumedInput).toContain('follow-up after turn')
    expect(resumedInput).toContain('keep me safe')

    server.notify('turn/completed', {
      threadId: started.threadId,
      turn: turn(started.lastTurnId!, 'completed'),
    })
    await window.untilStatus(id, 'ready')
    await vi.waitFor(async () => {
      expect(await window.request('attachments.held', { ids: [att.id] })).toEqual([])
    })
  })

  it('releases attachments when superseded by a newer removal or explicitly discarded', async () => {
    const { window, id } = await runningSession()
    const att1 = await addTextAttachment(window, 'one.txt', 'first attachment')
    const att2 = await addTextAttachment(window, 'two.txt', 'second attachment')
    const q1 = await window.request('sessions.queue', {
      sessionId: id,
      content: [
        { type: 'text', text: 'first' },
        { type: 'ref', ref: { kind: 'attachment', attachment: att1 } },
      ],
    })
    const q2 = await window.request('sessions.queue', {
      sessionId: id,
      content: [
        { type: 'text', text: 'second' },
        { type: 'ref', ref: { kind: 'attachment', attachment: att2 } },
      ],
    })

    await window.request('sessions.unqueue', {
      sessionId: id,
      itemId: q1.itemId!,
      holdForUndo: true,
    })
    expect(await window.request('attachments.held', { ids: [att1.id] })).toEqual([att1.id])

    // Removing another queued item supersedes and releases the earlier held attachment.
    await window.request('sessions.unqueue', {
      sessionId: id,
      itemId: q2.itemId!,
      holdForUndo: true,
    })
    await vi.waitFor(async () => {
      expect(await window.request('attachments.held', { ids: [att1.id, att2.id] })).toEqual([
        att2.id,
      ])
    })
    expect(
      await window.request('sessions.restoreUnqueued', { sessionId: id, itemId: q1.itemId! }),
    ).toEqual({ restored: false })

    // Closing the undo window discards the active held item and frees its attachment.
    await window.request('sessions.discardUnqueued', { sessionId: id, itemId: q2.itemId! })
    expect(await window.request('attachments.held', { ids: [att2.id] })).toEqual([])
    expect(
      await window.request('sessions.restoreUnqueued', { sessionId: id, itemId: q2.itemId! }),
    ).toEqual({ restored: false })
  })
})
