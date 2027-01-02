import { describe, expect, it, vi } from 'vitest'
import { HostError } from '../errors'
import { AgentInboxStore, emptyAgentInboxFile, type AgentInboxFile } from '../inbox/store'
import { HostInboxController, type HostInboxSessions } from './inbox-controller'

function makeController(overrides: Partial<HostInboxSessions> = {}) {
  let saved: AgentInboxFile = emptyAgentInboxFile()
  let now = 1_000_000
  const broadcast = vi.fn()
  const send = vi.fn()
  const store = new AgentInboxStore({
    file: {
      load: async () => saved,
      save: (data) => {
        saved = structuredClone(data)
      },
      flush: async () => {},
    },
    now: () => (now += 100),
  })
  const deliverInboxAnswer = vi.fn<HostInboxSessions['deliverInboxAnswer']>(async () => true)
  const sessions: HostInboxSessions = {
    has: () => true,
    inboxSessionMeta: () => null,
    beginAutoArchiveBotWork: () => () => {},
    storeSessionBlobs: () => true,
    deliverInboxAnswer,
    isMarkedUnread: () => false,
    markUnread: () => {},
    senderOf: () => null,
    touchSenderSessions: () => {},
    ...overrides,
  }
  const controller = new HostInboxController({
    store,
    hub: () => ({ broadcast, send }),
    sessions: () => sessions,
    bots: () => ({ clearUnread: () => {} }),
    routines: () => ({ markSeen: async () => {} }),
  })
  return { store, controller, deliverInboxAnswer, broadcast }
}

describe('HostInboxController.answer delivery rollback', () => {
  it('restores status, sub-item answers, laterAt, and unread when delivering user answers fails, and allows retrying', async () => {
    const { store, controller, deliverInboxAnswer } = makeController()
    const created = store.add({
      sessionId: 'sess-1',
      kind: 'hand_off',
      title: 'Two decisions',
      taskTitle: 'Triage',
      items: [
        {
          id: 'a',
          title: 'First item',
          choices: [
            { id: 'c1', title: 'Now', recommended: true },
            { id: 'c2', title: 'Later' },
          ],
        },
        {
          id: 'b',
          title: 'Second item',
          choices: [
            { id: 'd1', title: 'Merge' },
            { id: 'd2', title: 'Split' },
          ],
        },
      ],
    })
    const snoozed = store.later(created.id, 9_999_999)
    const unreadSnoozed = store.markRead(snoozed.id, true)
    expect(unreadSnoozed.laterAt).toBe(9_999_999)
    expect(unreadSnoozed.unread).toBe(true)

    deliverInboxAnswer.mockResolvedValueOnce(false)
    await expect(
      controller.answer({
        id: created.id,
        answer: { items: [{ itemId: 'a', choiceId: 'c1' }], text: 'Please start with A' },
      }),
    ).rejects.toMatchObject({ code: 'unavailable' })

    // Message is fully restored to pre-answer state: still open, no answered mark, laterAt & unread intact.
    const afterFail = store.get(created.id)!
    expect(afterFail.status).toBe('open')
    expect(afterFail.done).toBeUndefined()
    expect(afterFail.laterAt).toBe(9_999_999)
    expect(afterFail.unread).toBe(true)
    expect(afterFail.items?.[0]?.answered).toBeUndefined()
    expect(afterFail.items?.[1]?.answered).toBeUndefined()

    // Retrying the exact same partial answer once delivery succeeds works cleanly.
    deliverInboxAnswer.mockResolvedValueOnce(true)
    const partial = await controller.answer({
      id: created.id,
      answer: { items: [{ itemId: 'a', choiceId: 'c1' }], text: 'Please start with A' },
    })
    expect(partial.item.status).toBe('open')
    expect(partial.item.items?.[0]?.answered?.label).toBe('Now')
    expect(partial.item.items?.[1]?.answered).toBeUndefined()

    // If the second batch fails delivery, only the second batch rolls back while the first stays answered.
    deliverInboxAnswer.mockResolvedValueOnce(false)
    await expect(
      controller.answer({
        id: created.id,
        answer: { items: [{ itemId: 'b', choiceId: 'd1' }] },
      }),
    ).rejects.toBeInstanceOf(HostError)

    const afterSecondFail = store.get(created.id)!
    expect(afterSecondFail.status).toBe('open')
    expect(afterSecondFail.done).toBeUndefined()
    expect(afterSecondFail.items?.[0]?.answered?.label).toBe('Now')
    expect(afterSecondFail.items?.[1]?.answered).toBeUndefined()

    // Retrying the second batch completes the message.
    deliverInboxAnswer.mockResolvedValueOnce(true)
    const done = await controller.answer({
      id: created.id,
      answer: { items: [{ itemId: 'b', choiceId: 'd1' }] },
    })
    expect(done.item.status).toBe('done')
  })

  it('rolls back text and option replies when delivery fails, but still completes plain Done when session is gone', async () => {
    const { store, controller, deliverInboxAnswer } = makeController()
    const withOptions = store.add({
      sessionId: 'sess-missing',
      kind: 'hand_off',
      title: 'Pick rollout strategy',
      taskTitle: 'Release',
      options: [
        { id: 'canary', title: 'Canary' },
        { id: 'full', title: 'Full' },
      ],
    })

    // Text reply fails and rolls back to open.
    deliverInboxAnswer.mockResolvedValueOnce(false)
    await expect(
      controller.answer({ id: withOptions.id, answer: { text: 'Hold until Friday' } }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(store.get(withOptions.id)?.status).toBe('open')

    // Option pick fails and rolls back to open.
    deliverInboxAnswer.mockResolvedValueOnce(false)
    await expect(
      controller.answer({ id: withOptions.id, answer: { option: 'canary' } }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(store.get(withOptions.id)?.status).toBe('open')

    // Plain Done / approve still settles even when the session is already gone.
    deliverInboxAnswer.mockResolvedValueOnce(false)
    const completed = await controller.answer({ id: withOptions.id, answer: 'approve' })
    expect(completed.item.status).toBe('done')
    expect(store.get(withOptions.id)?.status).toBe('done')
  })

  it('fails closed when beginAutoArchiveBotWork refuses or is missing (#13808)', async () => {
    const { store, controller } = makeController({
      beginAutoArchiveBotWork: () => {
        throw new HostError('conflict', 'Only idle private Bot work sessions can be auto-archived.')
      },
    })
    const doArchive = vi.fn(async () => {})
    await expect(
      controller.archiveWithBotWorkSummary(
        'sess-private',
        { title: 'Done', context: 'Finished.' },
        doArchive,
      ),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(doArchive).not.toHaveBeenCalled()
    expect(store.list()).toHaveLength(0)

    const missingHook = makeController({
      beginAutoArchiveBotWork: undefined as unknown as HostInboxSessions['beginAutoArchiveBotWork'],
    })
    const doArchiveMissing = vi.fn(async () => {})
    await expect(
      missingHook.controller.archiveWithBotWorkSummary(
        'sess-private',
        { title: 'Done', context: 'Finished.' },
        doArchiveMissing,
      ),
    ).rejects.toThrow(TypeError)
    expect(doArchiveMissing).not.toHaveBeenCalled()
    expect(missingHook.store.list()).toHaveLength(0)
  })
})
