import { describe, expect, it, vi } from 'vitest'
import enBots from '@shared/locales/en/bots.json'
import zhBots from '@shared/locales/zh-CN/bots.json'
import {
  INITIAL_BOT_CREATE_FLOW_STATE,
  createBotAvatarRetryRunner,
  runBotCreateFlow,
  type BotAvatarUploadPayload,
} from './bot-create-flow'

const AVATAR: BotAvatarUploadPayload = {
  mimeType: 'image/webp',
  dataBase64: 'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
}

describe('bot-create-flow (#6891)', () => {
  it('completes normally when creating a Bot without a custom avatar', async () => {
    const createBot = vi.fn(async () => ({ id: 'bot-1', name: 'Ops' }))
    const uploadAvatar = vi.fn(async () => undefined)
    const answerProposal = vi.fn(async () => undefined)

    const outcome = await runBotCreateFlow(INITIAL_BOT_CREATE_FLOW_STATE, null, {
      createBot,
      uploadAvatar,
      answerProposal,
    })

    expect(outcome.kind).toBe('created')
    if (outcome.kind !== 'created') throw new Error('expected created')
    expect(outcome.bot).toEqual({ id: 'bot-1', name: 'Ops' })
    expect(outcome.state).toEqual({
      createdBot: { id: 'bot-1', name: 'Ops' },
      proposalAnswered: true,
      avatarError: null,
    })
    expect(createBot).toHaveBeenCalledTimes(1)
    expect(answerProposal).toHaveBeenCalledWith('bot-1')
    expect(uploadAvatar).not.toHaveBeenCalled()
  })

  it('completes normally when both create and custom avatar upload succeed', async () => {
    const order: string[] = []
    const createBot = vi.fn(async () => {
      order.push('create')
      return { id: 'bot-2', name: 'Release' }
    })
    const answerProposal = vi.fn(async (botId: string) => {
      order.push(`proposal:${botId}`)
    })
    const uploadAvatar = vi.fn(async (botId: string) => {
      order.push(`avatar:${botId}`)
    })

    const outcome = await runBotCreateFlow(INITIAL_BOT_CREATE_FLOW_STATE, AVATAR, {
      createBot,
      answerProposal,
      uploadAvatar,
    })

    expect(outcome.kind).toBe('created')
    expect(order).toEqual(['create', 'proposal:bot-2', 'avatar:bot-2'])
  })

  it('keeps state empty when bots.create itself fails so user can fix and submit again', async () => {
    const createError = new Error('handle already exists')
    const createBot = vi.fn(async () => {
      throw createError
    })
    const uploadAvatar = vi.fn(async () => undefined)
    const answerProposal = vi.fn(async () => undefined)

    const outcome = await runBotCreateFlow(INITIAL_BOT_CREATE_FLOW_STATE, AVATAR, {
      createBot,
      uploadAvatar,
      answerProposal,
    })

    expect(outcome.kind).toBe('create_failed')
    if (outcome.kind !== 'create_failed') throw new Error('expected create_failed')
    expect(outcome.error).toBe(createError)
    expect(outcome.state).toEqual(INITIAL_BOT_CREATE_FLOW_STATE)
    expect(answerProposal).not.toHaveBeenCalled()
    expect(uploadAvatar).not.toHaveBeenCalled()
  })

  it('records createdBot and settles proposal even when subsequent avatar upload fails', async () => {
    const uploadError = new Error('storage full')
    const createBot = vi.fn(async () => ({ id: 'bot-3', name: 'Triage' }))
    const answerProposal = vi.fn(async () => undefined)
    const uploadAvatar = vi.fn(async (): Promise<void> => {
      throw uploadError
    })

    const first = await runBotCreateFlow(INITIAL_BOT_CREATE_FLOW_STATE, AVATAR, {
      createBot,
      answerProposal,
      uploadAvatar,
    })

    expect(first.kind).toBe('avatar_failed')
    if (first.kind !== 'avatar_failed') throw new Error('expected avatar_failed')
    expect(first.bot).toEqual({ id: 'bot-3', name: 'Triage' })
    expect(first.error).toBe(uploadError)
    expect(first.state).toEqual({
      createdBot: { id: 'bot-3', name: 'Triage' },
      proposalAnswered: true,
      avatarError: uploadError,
    })
    expect(createBot).toHaveBeenCalledTimes(1)
    expect(answerProposal).toHaveBeenCalledTimes(1)
    expect(answerProposal).toHaveBeenCalledWith('bot-3')
    expect(uploadAvatar).toHaveBeenCalledTimes(1)

    // Resuming from partial-success state must NEVER re-create the Bot or re-answer the proposal.
    uploadAvatar.mockResolvedValueOnce(undefined)
    const second = await runBotCreateFlow(first.state, AVATAR, {
      createBot,
      answerProposal,
      uploadAvatar,
    })

    expect(second.kind).toBe('created')
    expect(createBot).toHaveBeenCalledTimes(1)
    expect(answerProposal).toHaveBeenCalledTimes(1)
    expect(uploadAvatar).toHaveBeenCalledTimes(2)
    expect(uploadAvatar).toHaveBeenLastCalledWith('bot-3', AVATAR)
  })

  it('retries unsettled proposal confirmation after a transient disconnect without duplicating the Bot', async () => {
    const disconnectError = new Error('remote host disconnected')
    const createBot = vi.fn(async () => ({ id: 'host-a:bot-4', name: 'Deploy' }))
    const answerProposal = vi.fn(async () => undefined).mockRejectedValueOnce(disconnectError)
    const uploadAvatar = vi.fn(async () => undefined).mockRejectedValueOnce(disconnectError)

    const first = await runBotCreateFlow(INITIAL_BOT_CREATE_FLOW_STATE, AVATAR, {
      createBot,
      answerProposal,
      uploadAvatar,
    })

    expect(first.kind).toBe('avatar_failed')
    if (first.kind !== 'avatar_failed') throw new Error('expected avatar_failed')
    expect(first.state.createdBot).toEqual({ id: 'host-a:bot-4', name: 'Deploy' })
    expect(first.state.proposalAnswered).toBe(false)

    // Once the host reconnects, retry settles the proposal and uploads the avatar without calling createBot.
    const second = await runBotCreateFlow(first.state, AVATAR, {
      createBot,
      answerProposal,
      uploadAvatar,
    })

    expect(second.kind).toBe('created')
    expect(second.state.proposalAnswered).toBe(true)
    expect(second.state.avatarError).toBeNull()
    expect(createBot).toHaveBeenCalledTimes(1)
    expect(answerProposal).toHaveBeenCalledTimes(2)
    expect(uploadAvatar).toHaveBeenCalledTimes(2)
  })

  it('serializes retries, allows retrying after failure, and stops after success', async () => {
    let resolveUpload!: () => void
    let attempt = 0
    const uploadAvatar = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          attempt += 1
          if (attempt === 1) {
            reject(new Error('still offline'))
            return
          }
          resolveUpload = resolve
        }),
    )

    const runner = createBotAvatarRetryRunner(
      {
        createdBot: { id: 'bot-5', name: 'Helper' },
        proposalAnswered: true,
        avatarError: new Error('initial failure'),
      },
      AVATAR,
      { uploadAvatar },
    )

    expect(runner.canRetry()).toBe(true)

    // First retry fails -> still retryable.
    const firstRetry = await runner.retry()
    expect(firstRetry.kind).toBe('failed')
    expect(runner.canRetry()).toBe(true)
    expect(uploadAvatar).toHaveBeenCalledTimes(1)

    // Second retry in flight -> concurrent click is ignored.
    const pendingRetry = runner.retry()
    expect(runner.canRetry()).toBe(false)
    const concurrentRetry = await runner.retry()
    expect(concurrentRetry).toEqual({ kind: 'ignored' })
    expect(uploadAvatar).toHaveBeenCalledTimes(2)

    // Second retry succeeds -> further retries are ignored.
    resolveUpload()
    const secondRetry = await pendingRetry
    expect(secondRetry.kind).toBe('succeeded')
    expect(runner.canRetry()).toBe(false)
    expect(runner.getState().avatarError).toBeNull()
    expect(await runner.retry()).toEqual({ kind: 'ignored' })
    expect(uploadAvatar).toHaveBeenCalledTimes(2)
  })

  it('ignores retry runner calls when no Bot was created', async () => {
    const uploadAvatar = vi.fn(async () => undefined)
    const runner = createBotAvatarRetryRunner(INITIAL_BOT_CREATE_FLOW_STATE, AVATAR, {
      uploadAvatar,
    })

    expect(runner.canRetry()).toBe(false)
    expect(await runner.retry()).toEqual({ kind: 'ignored' })
    expect(uploadAvatar).not.toHaveBeenCalled()
  })

  it('defines matching en and zh-CN i18n keys for avatar partial-failure copy', () => {
    const keys = [
      'avatarUploadFailed',
      'avatarRetryFailed',
      'retryingAvatar',
      'avatarRetryDone',
      'retryAvatar',
    ] as const
    for (const key of keys) {
      expect(enBots.create[key]).toBeTruthy()
      expect(zhBots.create[key]).toBeTruthy()
    }
  })
})
