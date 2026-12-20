import { describe, expect, it, vi } from 'vitest'
import {
  canCloseBotChatRenameDialog,
  INITIAL_BOT_CHAT_RENAME_STATE,
  resolveBotChatRenameSubmission,
  saveBotChatRename,
  submitBotChatRenameDialog,
  syncBotChatRenameTarget,
  type BotChatRenameDialogState,
} from './bot-chat-rename'

interface FakeChat {
  id: string
  title: string | null
}

function createHarness(initialTarget: FakeChat | null, initialTitle = '') {
  let target = initialTarget
  let state: BotChatRenameDialogState = syncBotChatRenameTarget(
    INITIAL_BOT_CHAT_RENAME_STATE,
    initialTarget,
    initialTitle,
  )
  let open = initialTarget !== null
  const closeCalls: number[] = []
  const unhandledErrors: unknown[] = []
  let generation = 0

  return {
    getState: () => state,
    isOpen: () => open,
    closeCount: () => closeCalls.length,
    unhandledErrors: () => unhandledErrors,
    setTarget(nextTarget: FakeChat | null, nextTitle = '') {
      const prevId = target?.id ?? null
      target = nextTarget
      open = nextTarget !== null
      state = syncBotChatRenameTarget(state, nextTarget, nextTitle)
      if ((nextTarget?.id ?? null) !== prevId) {
        generation += 1
      }
    },
    editDraft(nextDraft: string) {
      state = { ...state, draft: nextDraft }
    },
    tryClose() {
      if (!canCloseBotChatRenameDialog(state.saving)) return false
      closeCalls.push(1)
      this.setTarget(null)
      return true
    },
    submit(onSave: (chat: FakeChat, nextTitle: string) => Promise<boolean>) {
      const activeGeneration = generation
      return submitBotChatRenameDialog({
        target,
        draft: state.draft,
        saving: state.saving,
        onSave,
        onClose: () => {
          closeCalls.push(1)
          this.setTarget(null)
        },
        onSavingChange: (saving) => {
          state = { ...state, saving }
        },
        onUnhandledError: (error) => {
          unhandledErrors.push(error)
        },
        isCurrentAttempt: () => generation === activeGeneration,
      })
    },
  }
}

describe('bot-chat-rename', () => {
  it('syncs draft when target ID changes and preserves edited draft for the same target ID', () => {
    const opened = syncBotChatRenameTarget(
      INITIAL_BOT_CHAT_RENAME_STATE,
      { id: 'chat-1' },
      'Original title',
    )
    expect(opened).toEqual({
      targetId: 'chat-1',
      draft: 'Original title',
      saving: false,
    })

    const edited: BotChatRenameDialogState = { ...opened, draft: 'My edited draft' }
    // Same target ID (e.g. store refresh or re-render after failed save) preserves user draft.
    expect(syncBotChatRenameTarget(edited, { id: 'chat-1' }, 'Original title')).toBe(edited)

    // Switching directly to another target resets draft and saving state.
    expect(
      syncBotChatRenameTarget({ ...edited, saving: true }, { id: 'chat-2' }, 'Second'),
    ).toEqual({
      targetId: 'chat-2',
      draft: 'Second',
      saving: false,
    })

    // Closing clears targetId while reopening the same target later reloads initialTitle.
    const closed = syncBotChatRenameTarget(edited, null, '')
    expect(closed.targetId).toBeNull()
    expect(closed.saving).toBe(false)
    expect(syncBotChatRenameTarget(closed, { id: 'chat-1' }, 'Refreshed title')).toEqual({
      targetId: 'chat-1',
      draft: 'Refreshed title',
      saving: false,
    })
  })

  it('guards submission and dismissal based on target, trimmed draft, and saving state', () => {
    expect(
      resolveBotChatRenameSubmission(
        { targetId: 'chat-1', draft: '   ', saving: false },
        { id: 'chat-1' },
      ),
    ).toBeNull()
    expect(
      resolveBotChatRenameSubmission({ targetId: null, draft: 'Valid', saving: false }, null),
    ).toBeNull()
    expect(
      resolveBotChatRenameSubmission(
        { targetId: 'chat-1', draft: 'Valid', saving: true },
        { id: 'chat-1' },
      ),
    ).toBeNull()
    expect(
      resolveBotChatRenameSubmission(
        { targetId: 'chat-1', draft: '  Renamed chat  ', saving: false },
        { id: 'chat-1' },
      ),
    ).toBe('Renamed chat')

    expect(canCloseBotChatRenameDialog(true)).toBe(false)
    expect(canCloseBotChatRenameDialog(false)).toBe(true)
  })

  it('closes the dialog after a successful save and trims the submitted title', async () => {
    const chat: FakeChat = { id: 'chat-1', title: 'Old title' }
    const harness = createHarness(chat, 'Old title')
    harness.editDraft('  New title  ')

    const renameChat = vi.fn(async () => ({ id: 'bot-1' }))
    const onError = vi.fn()

    const outcome = await harness.submit((target, nextTitle) =>
      saveBotChatRename({
        botId: 'bot-1',
        chatId: target.id,
        nextTitle,
        renameChat,
        onError,
      }),
    )

    expect(outcome).toBe('saved')
    expect(renameChat).toHaveBeenCalledWith('bot-1', 'chat-1', 'New title')
    expect(onError).not.toHaveBeenCalled()
    expect(harness.closeCount()).toBe(1)
    expect(harness.isOpen()).toBe(false)
    expect(harness.getState().saving).toBe(false)
  })

  it('keeps the dialog open with edited draft intact on handled RPC failure and allows retrying', async () => {
    const chat: FakeChat = { id: 'chat-1', title: 'Old title' }
    const harness = createHarness(chat, 'Old title')
    harness.editDraft('Release triage notes')

    const rpcError = new Error('Bot host disconnected')
    const renameChat = vi
      .fn<(botId: string, chatId: string, title: string) => Promise<unknown>>()
      .mockRejectedValueOnce(rpcError)
      .mockResolvedValueOnce({ id: 'bot-1' })
    const onError = vi.fn()

    const onSave = (target: FakeChat, nextTitle: string) =>
      saveBotChatRename({
        botId: 'bot-1',
        chatId: target.id,
        nextTitle,
        renameChat,
        onError,
      })

    // First attempt fails: caller catches and reports the error, resolving false.
    const first = await harness.submit(onSave)
    expect(first).toBe('failed')
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(rpcError)
    expect(harness.closeCount()).toBe(0)
    expect(harness.isOpen()).toBe(true)
    expect(harness.getState().draft).toBe('Release triage notes')
    expect(harness.getState().saving).toBe(false)
    expect(harness.unhandledErrors()).toEqual([])
    expect(resolveBotChatRenameSubmission(harness.getState(), chat)).toBe('Release triage notes')
    expect(canCloseBotChatRenameDialog(harness.getState().saving)).toBe(true)

    // User can refine the preserved draft and retry cleanly until it succeeds.
    harness.editDraft('Release triage notes v2')
    const second = await harness.submit(onSave)
    expect(second).toBe('saved')
    expect(renameChat).toHaveBeenNthCalledWith(1, 'bot-1', 'chat-1', 'Release triage notes')
    expect(renameChat).toHaveBeenNthCalledWith(2, 'bot-1', 'chat-1', 'Release triage notes v2')
    expect(harness.closeCount()).toBe(1)
    expect(harness.isOpen()).toBe(false)
    expect(harness.getState().saving).toBe(false)
  })

  it('keeps the dialog open with draft intact when onSave rejects directly and allows retry', async () => {
    const chat: FakeChat = { id: 'chat-1', title: 'Old title' }
    const harness = createHarness(chat, 'Old title')
    harness.editDraft('Draft surviving rejection')

    const err = new Error('EACCES: read-only state file')
    const onSave = vi
      .fn<(target: FakeChat, nextTitle: string) => Promise<boolean>>()
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce(true)

    const first = await harness.submit(onSave)
    expect(first).toBe('failed')
    expect(harness.unhandledErrors()).toEqual([err])
    expect(harness.closeCount()).toBe(0)
    expect(harness.isOpen()).toBe(true)
    expect(harness.getState().draft).toBe('Draft surviving rejection')
    expect(harness.getState().saving).toBe(false)

    // Retrying with the preserved draft succeeds and closes the dialog.
    const second = await harness.submit(onSave)
    expect(second).toBe('saved')
    expect(onSave).toHaveBeenCalledTimes(2)
    expect(onSave).toHaveBeenNthCalledWith(2, chat, 'Draft surviving rejection')
    expect(harness.closeCount()).toBe(1)
    expect(harness.isOpen()).toBe(false)
  })

  it('blocks closing and duplicate submits while in flight, then re-enables both on failure', async () => {
    const chat: FakeChat = { id: 'chat-1', title: 'Old title' }
    const harness = createHarness(chat, 'Old title')
    harness.editDraft('In-flight draft')

    let resolveSave!: (ok: boolean) => void
    const onSave = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve
        }),
    )

    const pending = harness.submit(onSave)
    expect(harness.getState().saving).toBe(true)
    expect(harness.tryClose()).toBe(false)
    expect(await harness.submit(onSave)).toBe('skipped')
    expect(onSave).toHaveBeenCalledTimes(1)

    resolveSave(false)
    expect(await pending).toBe('failed')
    expect(harness.isOpen()).toBe(true)
    expect(harness.getState().saving).toBe(false)
    expect(harness.getState().draft).toBe('In-flight draft')

    // Closing is permitted again after failure.
    expect(harness.tryClose()).toBe(true)
    expect(harness.isOpen()).toBe(false)
  })

  it('ignores stale in-flight results when the target switches mid-request', async () => {
    const chatA: FakeChat = { id: 'chat-a', title: 'Chat A' }
    const chatB: FakeChat = { id: 'chat-b', title: 'Chat B' }
    const harness = createHarness(chatA, 'Chat A')
    harness.editDraft('Renamed A')

    let resolveSaveA!: (ok: boolean) => void
    const pendingA = harness.submit(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSaveA = resolve
        }),
    )
    expect(harness.getState().saving).toBe(true)

    // Parent switches the open dialog to chat B before chat A's RPC settles.
    harness.setTarget(chatB, 'Chat B')
    expect(harness.getState()).toEqual({
      targetId: 'chat-b',
      draft: 'Chat B',
      saving: false,
    })

    // Settling chat A's save must not close chat B's dialog.
    resolveSaveA(true)
    expect(await pendingA).toBe('stale')
    expect(harness.isOpen()).toBe(true)
    expect(harness.closeCount()).toBe(0)
    expect(harness.getState().targetId).toBe('chat-b')
    expect(harness.getState().draft).toBe('Chat B')
  })
})
