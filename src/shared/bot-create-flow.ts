// Orchestrates the two-step Bot creation flow (bots.create -> proposal confirmation -> optional
// bots.uploadAvatar) so partial success is never treated as creation failure. Once bots.create
// succeeds, the created Bot's id is recorded immediately; subsequent retries only confirm an
// unsettled proposal and retry the avatar upload, never creating a duplicate Bot.

import type { BotAvatarMimeType } from '@shared/bots'

export interface CreatedBotIdentity {
  id: string
  name: string
}

export interface BotAvatarUploadPayload {
  mimeType: BotAvatarMimeType
  dataBase64: string
}

export interface BotCreateFlowState {
  /** Populated immediately after bots.create resolves so retries never create a second Bot. */
  createdBot: CreatedBotIdentity | null
  /** True once bots.answerChange has succeeded, or when no proposal needed confirmation. */
  proposalAnswered: boolean
  /** Error from the most recent failed avatar upload attempt, or null if none or succeeded. */
  avatarError: unknown
}

export const INITIAL_BOT_CREATE_FLOW_STATE: BotCreateFlowState = {
  createdBot: null,
  proposalAnswered: false,
  avatarError: null,
}

export interface BotCreateFlowDeps {
  createBot: () => Promise<CreatedBotIdentity>
  uploadAvatar?: (botId: string, payload: BotAvatarUploadPayload) => Promise<unknown>
  answerProposal?: (botId: string) => Promise<unknown>
}

export type BotCreateFlowOutcome =
  | {
      kind: 'created'
      bot: CreatedBotIdentity
      state: BotCreateFlowState
    }
  | {
      kind: 'avatar_failed'
      bot: CreatedBotIdentity
      error: unknown
      state: BotCreateFlowState
    }
  | {
      kind: 'create_failed'
      error: unknown
      state: BotCreateFlowState
    }

/**
 * Runs or resumes a Bot creation flow from `previous`.
 *
 * - If `previous.createdBot` is null, invokes `deps.createBot()`. Failure returns `create_failed`
 *   with `previous` unchanged.
 * - Once a Bot exists, invokes `deps.answerProposal(bot.id)` when present and not yet answered,
 *   absorbing errors so proposal confirmation never blocks opening or avatar upload, and leaving
 *   `proposalAnswered` false on failure so a subsequent retry can try confirming again.
 * - When `pendingAvatar` and `deps.uploadAvatar` are present, invokes `deps.uploadAvatar`. Failure
 *   returns `avatar_failed` with `createdBot` preserved so callers can open the created Bot and
 *   retry only the avatar upload without duplicating the Bot.
 */
export async function runBotCreateFlow(
  previous: BotCreateFlowState,
  pendingAvatar: BotAvatarUploadPayload | null,
  deps: BotCreateFlowDeps,
): Promise<BotCreateFlowOutcome> {
  let bot = previous.createdBot
  let proposalAnswered = previous.proposalAnswered

  if (!bot) {
    try {
      const created = await deps.createBot()
      bot = { id: created.id, name: created.name }
    } catch (error) {
      return {
        kind: 'create_failed',
        error,
        state: previous,
      }
    }
  }

  if (deps.answerProposal) {
    if (!proposalAnswered) {
      try {
        await deps.answerProposal(bot.id)
        proposalAnswered = true
      } catch {
        // Best effort: proposal confirmation failure does not roll back creation; keep
        // proposalAnswered false so an avatar retry can re-attempt after reconnect.
      }
    }
  } else {
    proposalAnswered = true
  }

  if (pendingAvatar && deps.uploadAvatar) {
    try {
      await deps.uploadAvatar(bot.id, pendingAvatar)
    } catch (error) {
      return {
        kind: 'avatar_failed',
        bot,
        error,
        state: {
          createdBot: bot,
          proposalAnswered,
          avatarError: error,
        },
      }
    }
  }

  return {
    kind: 'created',
    bot,
    state: {
      createdBot: bot,
      proposalAnswered,
      avatarError: null,
    },
  }
}

export interface BotAvatarRetryDeps {
  uploadAvatar: (botId: string, payload: BotAvatarUploadPayload) => Promise<unknown>
  answerProposal?: (botId: string) => Promise<unknown>
}

export type BotAvatarRetryResult =
  | {
      kind: 'ignored'
    }
  | {
      kind: 'succeeded'
      bot: CreatedBotIdentity
      state: BotCreateFlowState
    }
  | {
      kind: 'failed'
      bot: CreatedBotIdentity
      error: unknown
      state: BotCreateFlowState
    }

export interface BotAvatarRetryRunner {
  /** True when a retry attempt can start right now (not in flight and not already completed). */
  canRetry: () => boolean
  /** Current flow state, reflecting any settled proposal or avatar upload error. */
  getState: () => BotCreateFlowState
  /** Retries avatar upload (and any unsettled proposal confirmation) for the already-created Bot. */
  retry: () => Promise<BotAvatarRetryResult>
}

/**
 * Stateful retry controller bound to an already-created Bot whose initial avatar upload failed.
 * Serializes retry clicks, stops after success, and guarantees `bots.create` is never re-invoked.
 */
export function createBotAvatarRetryRunner(
  initialState: BotCreateFlowState,
  pendingAvatar: BotAvatarUploadPayload,
  deps: BotAvatarRetryDeps,
): BotAvatarRetryRunner {
  let state = initialState
  let inFlight = false
  let completed = !initialState.createdBot

  const canRetry = (): boolean => !inFlight && !completed && state.createdBot !== null

  const retry = async (): Promise<BotAvatarRetryResult> => {
    const bot = state.createdBot
    if (!canRetry() || !bot) return { kind: 'ignored' }

    inFlight = true
    try {
      const outcome = await runBotCreateFlow(state, pendingAvatar, {
        createBot: () => Promise.resolve(bot),
        answerProposal: deps.answerProposal,
        uploadAvatar: deps.uploadAvatar,
      })
      state = outcome.state
      if (outcome.kind === 'created') {
        completed = true
        return { kind: 'succeeded', bot: outcome.bot, state }
      }
      return { kind: 'failed', bot, error: outcome.error, state }
    } finally {
      inFlight = false
    }
  }

  return {
    canRetry,
    getState: () => state,
    retry,
  }
}
