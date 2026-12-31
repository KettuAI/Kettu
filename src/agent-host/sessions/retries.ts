// Trying a failed turn again.

import type { RetrySwitchAgentParams } from '@shared/agent-host'
import { isFullAccessMode } from '@shared/agents'
import type { AtLimitTakeoverDetails } from '@shared/at-limit'
import {
  type SessionView,
  type SessionSnapshot,
  type ThreadState,
  type ThreadEntry,
  type InterSessionKind,
  type UserContent,
  type FromSession,
  type FromDevice,
  type FromChannel,
  type SessionProviderView,
  type AgentId,
  type ConfigOption,
  retryableTurn,
  trailingRetryableNotice,
  threadFromSnapshot,
  hasTrailingRetryableNotice,
  failedAfterTurnEnd,
  harnessOf,
} from '@shared/thread'
import type { CommentBatchMessage } from '@shared/artifact-comments'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { agentError } from '../agent-manager/errors'
import type { AgentRuntime } from '../agent-manager/deps'
import { mergePreservedConfig } from '../acp/agy-access'
import { isValidAgyModelId, pickFallbackAgyModel } from '../acp/agy-model'
import type { SessionOptions, AgentConnection } from '../connection'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import type { FoundRole } from '../roles/service'
import { pathKey } from '../paths'
import type { ModeRank } from '../started-mode'
import type { SessionRecord } from '../storage'
import { assertKeepsAgent } from './external-sessions'
import { newTurnScope } from '../session-updates'
import type { ImageMode } from '../threads/model'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import type { AtLimitController } from './at-limit'
import { busyError } from './notices'
import { agentAddedNothing } from './thread-activity'
import { RETRY_CONTINUE_PROMPT, retryContinueFrom } from './resume'
import { canSend } from './agent-tasks'
import type { UserActions } from './user-actions'
import type { SwitchTarget } from './provider-line'
import type { UpstreamTitles } from './upstream-titles'
import type { ProviderPins } from './provider-pins'
import type { StartOptions } from './start-options'
import type { AgyPoison } from './agy-poison'
import type { FrozenPrefixes } from './frozen-prefixes'
import type { TakeoverConfig } from './takeover-config'
import type { SessionRenewal } from './session-renewal'

/** What it needs of the session manager. */
export interface RetriesHost {
  readonly live: Map<string, Live>
  readonly atLimit: AtLimitController
  readonly userActions: UserActions
  readonly now: () => number
  readonly deps: SessionManagerDeps
  readonly reportsSent: Map<string, number>
  readonly providerPins: ProviderPins
  readonly agyPoison: AgyPoison
  readonly takeoverConfig: TakeoverConfig
  readonly frozenPrefixes: FrozenPrefixes
  readonly renewal: SessionRenewal
  readonly startOptions: StartOptions
  readonly upstreamTitles: UpstreamTitles
  refuseWhileHeld(): void
  assertRegistered(sessionId: string): void
  hasActiveTransition(
    live: Live,
    options?: {
      ignoreHandoff?: boolean
      ignoreRewinding?: boolean
      ignoreHistoryEdit?: boolean
      ignoreTurnUndo?: boolean
      ignoreBranchSwitch?: boolean
    },
  ): boolean
  isTeardownPending(sessionId: string): boolean
  update(live: Live, changes: Partial<SessionView>): void
  touch(sessionId: string): void
  recordOf(sessionId: string): SessionRecord
  open(sessionId: string, images?: ImageMode, digest?: boolean): Promise<SessionSnapshot>
  revive(sessionId: string): Promise<Live>
  interSessionKindOfEntry(thread: ThreadState, entry: ThreadEntry): false | InterSessionKind
  isLiveCurrent(sessionId: string, live: Live): boolean
  clearReturnedForRetry(sessionId: string, content?: readonly UserContent[]): void
  startTurn(
    live: Live,
    content: UserContent[],
    now: number,
    entryId?: string | null,
    portId?: string | null,
    interSession?: false | InterSessionKind,
    recoverGoneWorktree?: boolean,
    retryNoticeId?: string | null,
  ): void
  sendPrompt(
    live: Live,
    content: UserContent[],
    from?: FromSession,
    portId?: string,
    device?: FromDevice,
    approval?: true,
    kettu?: true,
    interSession?: InterSessionKind,
    language?: string,
    channel?: FromChannel,
    recoverGoneWorktree?: boolean,
    commentBatch?: CommentBatchMessage,
  ): void
  startNew(live: Live): Promise<void>
  runOpening(live: Live, options?: { silent?: boolean }): Promise<void>
  sharedOutside(record: SessionRecord): boolean
  writtenOutside(record: SessionRecord): Promise<boolean>
  refuseIfCannotSend(sessionId: string, options?: { allowRecoverGoneWorktree?: boolean }): void
  teardownOver(sessionId: string): string | null
  blockingWaitingCount(live: Live): number
  resolveRoleTransition(
    record: SessionRecord,
    role: string | null | undefined,
  ): Promise<
    { kind: 'set'; role: FoundRole } | { kind: 'clear'; previousTitle: string } | undefined
  >
  providerFor(
    record: SessionRecord,
    to: Pick<RetrySwitchAgentParams, SwitchTarget>,
  ): SessionProviderView | null | undefined
  beginHandoff(live: Live): { token: symbol; generation: number }
  applyRewind(
    live: Live,
    options?: { deferDrain?: boolean; skipDanglingProvider?: boolean },
  ): Promise<void>
  isHandoffOwned(live: Live, token: symbol, generation: number): boolean
  handOver(
    live: Live,
    agentId: AgentId,
    values: Record<string, string | boolean>,
    summarize: boolean,
    provider?: SessionProviderView | null,
    handoff?: { token: symbol; generation: number },
    roleTransition?: { kind: 'set'; role: FoundRole } | { kind: 'clear'; previousTitle: string },
    maxRank?: ModeRank,
    atLimit?: AtLimitTakeoverDetails,
  ): Promise<void>
  applyBotChatLevelToTakeover(live: Live): void
  refreshRelease(from: Live): void
  resumeDeferredDispatch(live: Live): void
  leftOut(live: Live): number
  cwdOf(live: Live, options?: { recoverGone?: boolean; hintText?: string }): Promise<string>
  attachOptions(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    options?: { freshPrefix?: boolean; aside?: boolean },
  ): Promise<SessionOptions>
  startsInFullAccess(
    live: Pick<Live, 'record' | 'routineScope' | 'routineMode' | 'startedMode' | 'createMaxRank'>,
    values: Record<string, string | boolean>,
  ): boolean
  explicitInitialMode(
    live: Live,
    values: Readonly<Record<string, string | boolean>>,
    cwd: string,
    options?: { ignoreRememberedMode?: boolean },
  ): Promise<string | undefined>
  removeUnlisted(sessionId: string, runtime: AgentRuntime, acpSessionId: string): Promise<void>
  adoptBridgeLease(live: Live, launch?: SessionProviderLaunchSpec): void
  attach(live: Live, connection: AgentConnection): void
  attachedOn(live: Live, version: string | undefined, resumed: boolean): void
  defaultConfigForCache(
    agentId: AgentId,
    own: readonly ConfigOption[],
    cached: readonly ConfigOption[],
    options?: { explicitMode?: boolean; explicitModel?: boolean },
  ): ConfigOption[]
  save(live: Live): void
  persist(live: Live): void
  connect(
    live: Live,
    targetMode?: string,
    options?: {
      recoverMissingHistory?: boolean
      recoverGoneWorktree?: boolean
      worktreeHintText?: string
      fallbackModel?: string
    },
  ): Promise<AgentConnection>
}

/** Retries a failed turn, on the same or another agent. */
export class Retries {
  constructor(private readonly host: RetriesHost) {}

  /**
   * Re-runs what failed: the sign-in retry, a resume, a load after a failed resume, or the latest
   * turn of a message, failed or refused by the model provider for want of credit. When
   * `switchAgent` is provided (from a staged bottom-bar account switch or the limit card's backup
   * retry button), hands the session over to that agent/account first before re-running the turn.
   */
  async retry(
    sessionId: string,
    portId?: string,
    switchAgent?: RetrySwitchAgentParams,
  ): Promise<void> {
    await this.retryInternal(sessionId, portId, switchAgent ? { switchAgent } : undefined)
  }

  /**
   * Goes on in a new conversation of the agent, given the saved one, where the agent did not take a
   * session up after its project got another folder and did not say why. The agent's own session
   * stays the record's until the new one is open.
   */
  async startOver(sessionId: string, portId?: string): Promise<void> {
    this.host.refuseWhileHeld()
    this.host.assertRegistered(sessionId)
    const live = this.host.live.get(sessionId)
    if (
      !live?.record.folderMoved ||
      live.record.origin === 'subagent' ||
      live.thread.session.status !== 'failed' ||
      live.opening ||
      this.host.hasActiveTransition(live) ||
      this.host.isTeardownPending(sessionId)
    ) {
      throw busyError(live?.thread.session.status ?? 'closed')
    }
    live.startOver = true
    if (live.failure?.action === 'prompt') return this.retry(sessionId, portId)
    // Nothing waits to be sent, so the next message opens the new conversation.
    live.failure = null
    this.host.update(live, { status: 'closed', error: null })
    this.host.touch(sessionId)
  }

  /**
   * Retries a failed turn on a `bot_work` session in place, allowing recovery of a clean worktree
   * removed on failure. Returns true when a retry turn or reopen actually started.
   */
  async retryBotWork(sessionId: string, portId?: string): Promise<boolean> {
    return this.retryInternal(sessionId, portId, { recoverGoneWorktree: true })
  }

  private async retryInternal(
    sessionId: string,
    portId?: string,
    options?: { recoverGoneWorktree?: boolean; switchAgent?: RetrySwitchAgentParams },
  ): Promise<boolean> {
    this.host.refuseWhileHeld()
    const switchAgent = options?.switchAgent
    if (switchAgent) {
      this.host.assertRegistered(sessionId)
    } else {
      this.host.atLimit.assertRegisteredOrPreSendRescuable(sessionId)
    }
    // A subagent recovers with its parent; its own failures are the agent's to retry.
    if (this.host.recordOf(sessionId).origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noRetry'))
    }
    this.host.atLimit.clearRelayChain(sessionId)
    if (switchAgent) {
      return this.host.userActions.during(sessionId, () =>
        this.retryWithSwitchAgent(sessionId, switchAgent, portId, options?.recoverGoneWorktree),
      )
    }
    let live = this.host.live.get(sessionId)
    if (!live) {
      const snapshot = await this.host.open(sessionId)
      const reopened = this.host.live.get(sessionId)
      if (reopened) {
        live = reopened
        // open() already attempted runOpening(); only continue to resend a retryable turn.
        if (
          !canSend(live.thread.session.status) ||
          (!retryableTurn(live.thread) && !trailingRetryableNotice(live.thread))
        ) {
          return false
        }
      } else {
        // A failed turn is sent again after a restart too, from its stored thread. If the latest
        // page was cut at PAGE_LIMIT before the turn's user prompt, revive the full thread first.
        const thread = threadFromSnapshot(snapshot)
        if (
          !retryableTurn(thread) &&
          !(snapshot.older !== null && hasTrailingRetryableNotice(thread))
        ) {
          return false
        }
        live = await this.host.revive(sessionId)
      }
    }
    if (live.opening) {
      await live.opening
      return true
    }
    if (this.host.hasActiveTransition(live) || this.host.isTeardownPending(sessionId)) {
      throw busyError(live.thread.session.status)
    }
    const status = live.thread.session.status
    const failed = canSend(status) ? retryableTurn(live.thread) : null
    const hasTrailing = !failed && canSend(status) && trailingRetryableNotice(live.thread) !== null
    const hadLimitLastTurn = live.record.lastTurn?.reason === 'limit'
    const prevFailure = live.failure
    if (
      failed ||
      hasTrailing ||
      hadLimitLastTurn ||
      status === 'failed' ||
      status === 'auth_required'
    ) {
      const prevFailedAfterEnd = failed ? failedAfterTurnEnd(live.thread, failed) : false
      const prevHadNoAgentOutput = failed
        ? agentAddedNothing(live.thread, failed.prompt.id)
        : prevFailure?.action === 'prompt'
          ? agentAddedNothing(live.thread, prevFailure.entryId)
          : false
      const prevIsInterSession: false | InterSessionKind = failed
        ? this.host.interSessionKindOfEntry(live.thread, failed.prompt)
        : prevFailure?.action === 'prompt'
          ? (prevFailure.interSession ?? false)
          : false
      const preSwitched = await this.host.atLimit.tryPreSendAutoSwitch(live)
      if (preSwitched) {
        if (
          !this.host.isLiveCurrent(sessionId, live) ||
          live.opening ||
          this.host.hasActiveTransition(live) ||
          this.host.isTeardownPending(sessionId)
        ) {
          return false
        }
        if (live.thread.session.queuePaused) this.host.update(live, { queuePaused: false })
        live.used = true
        delete live.record.cancelledLimit
        if (failed) {
          if (prevHadNoAgentOutput && !prevFailedAfterEnd) {
            this.host.clearReturnedForRetry(sessionId, failed.prompt.content)
            this.host.startTurn(
              live,
              failed.prompt.content,
              this.host.now(),
              failed.prompt.id,
              portId,
              prevIsInterSession,
              options?.recoverGoneWorktree,
            )
            return true
          }
          this.host.sendPrompt(
            live,
            [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
            retryContinueFrom(),
            portId,
            undefined,
            undefined,
            true,
            undefined,
            undefined,
            undefined,
            options?.recoverGoneWorktree,
          )
          return true
        }
        if (hasTrailing || hadLimitLastTurn) {
          this.host.sendPrompt(
            live,
            [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
            retryContinueFrom(),
            portId,
            undefined,
            undefined,
            true,
            undefined,
            undefined,
            undefined,
            options?.recoverGoneWorktree,
          )
          return true
        }
        if (prevFailure?.action === 'prompt') {
          if (prevHadNoAgentOutput) {
            this.host.clearReturnedForRetry(sessionId, prevFailure.content)
            this.host.startTurn(
              live,
              prevFailure.content,
              this.host.now(),
              prevFailure.entryId,
              portId,
              prevIsInterSession,
              options?.recoverGoneWorktree,
            )
            return true
          }
          this.host.sendPrompt(
            live,
            [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
            retryContinueFrom(),
            portId,
            undefined,
            undefined,
            true,
            undefined,
            undefined,
            undefined,
            options?.recoverGoneWorktree,
          )
          return true
        }
        if (!live.record.acpSessionId) {
          this.host.update(live, { status: 'starting', error: null })
          this.host.touch(live.id)
          await this.host.startNew(live).catch(() => {})
        } else {
          await this.host.runOpening(live)
        }
        return true
      }
      this.host.deps.agents.assertEnabled(live.record.agentId)
    }
    if (failed) {
      await this.recoverMissingStartOptionsForRetry(live)
      if (
        !this.host.isLiveCurrent(sessionId, live) ||
        live.opening ||
        this.host.hasActiveTransition(live) ||
        this.host.isTeardownPending(sessionId)
      ) {
        return false
      }
      if (live.thread.session.queuePaused) this.host.update(live, { queuePaused: false })
      live.used = true
      // 用户主动点击重试开启新一轮尝试，清除先前针对该限额窗口的取消自动继续标记。
      delete live.record.cancelledLimit
      if (failedAfterTurnEnd(live.thread, failed)) {
        // The opening user prompt already settled before a background wakeup failed; resume in
        // place instead of resending a stale prompt from an earlier turn segment. Because the
        // original prompt is not resent here, preserve any returned composer draft and attachments.
        this.host.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          portId,
          undefined,
          undefined,
          true,
          undefined,
          undefined,
          undefined,
          options?.recoverGoneWorktree,
        )
        return true
      }
      this.host.clearReturnedForRetry(sessionId, failed.prompt.content)
      // The same prompt again, under its own entry; the turn attaches the session if it has to.
      this.host.startTurn(
        live,
        failed.prompt.content,
        this.host.now(),
        failed.prompt.id,
        portId,
        this.host.interSessionKindOfEntry(live.thread, failed.prompt),
        options?.recoverGoneWorktree,
        failed.notice.cause === 'turn_failed' ? failed.notice.id : null,
      )
      return true
    }
    if (canSend(status) && trailingRetryableNotice(live.thread)) {
      await this.recoverMissingStartOptionsForRetry(live)
      if (
        !this.host.isLiveCurrent(sessionId, live) ||
        live.opening ||
        this.host.hasActiveTransition(live) ||
        this.host.isTeardownPending(sessionId)
      ) {
        return false
      }
      if (live.thread.session.queuePaused) this.host.update(live, { queuePaused: false })
      live.used = true
      // 用户主动重试截断页末尾的失败回合时，同样清除已取消的限额窗口标记。
      delete live.record.cancelledLimit
      this.host.sendPrompt(
        live,
        [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
        retryContinueFrom(),
        portId,
        undefined,
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        options?.recoverGoneWorktree,
      )
      return true
    }
    const failure = live.failure
    if (status !== 'failed' && status !== 'auth_required') return false
    if (this.host.deps.agents.status(live.record.agentId).state === 'failed') {
      await this.host.deps.agents.retry(live.record.agentId).catch(() => {})
      // A retry that came in meanwhile took the session: it sends what is left, once.
      const taken = live.thread.session.status
      if ((taken !== 'failed' && taken !== 'auth_required') || live.failure !== failure) {
        return false
      }
    }
    delete live.record.cancelledLimit
    switch (failure?.action) {
      case 'create':
        this.host.update(live, { status: 'starting', error: null })
        this.host.touch(live.id)
        await this.host.startNew(live).catch(() => {})
        return true
      case 'prompt':
        // The turn attaches the session again if it has to.
        await this.recoverMissingStartOptionsForRetry(live)
        if (live.closing || this.host.live.get(sessionId) !== live || live.opening) return false
        if (
          !live.startOver &&
          this.host.sharedOutside(live.record) &&
          (await this.host.writtenOutside(live.record))
        ) {
          await this.host.runOpening(live)
          if (live.closing || this.host.live.get(sessionId) !== live) return false
          if (live.thread.session.status !== 'ready') {
            live.failure = failure
            return true
          }
          this.host.clearReturnedForRetry(sessionId, failure.content)
          if (live.thread.session.queuePaused) this.host.update(live, { queuePaused: false })
          // Sent again as the message it was, so it keeps who wrote it and what they may do.
          const failed = failure.entryId ? live.thread.byId[failure.entryId] : undefined
          const sent = failed?.kind === 'user' ? failed : undefined
          this.host.sendPrompt(
            live,
            failure.content,
            sent?.from,
            portId,
            sent?.device,
            sent?.approval,
            sent?.kettu,
            failure.interSession || undefined,
            undefined,
            sent?.channel,
            options?.recoverGoneWorktree,
          )
          return true
        }
        this.host.clearReturnedForRetry(sessionId, failure.content)
        this.host.update(live, {
          status: 'ready',
          error: null,
          ...(live.thread.session.queuePaused ? { queuePaused: false } : {}),
        })
        this.host.startTurn(
          live,
          failure.content,
          this.host.now(),
          failure.entryId,
          portId,
          failure.interSession ?? false,
          options?.recoverGoneWorktree,
        )
        return true
      case 'load':
      case 'resume':
        // "Reopen": a resume that failed falls back to replaying the history.
        await this.host.runOpening(live)
        return true
      default:
        if (!live.record.acpSessionId) {
          this.host.update(live, { status: 'starting', error: null })
          this.host.touch(live.id)
          await this.host.startNew(live).catch(() => {})
        } else {
          await this.host.runOpening(live)
        }
        return true
    }
  }

  /**
   * Retries a failed or limit-stopped session after handing it over to `switchAgent`:
   * consumes a staged bottom-bar account switch or the limit card's one-click backup action,
   * preserving earlier conversation context without duplicating the retried prompt.
   */
  private async retryWithSwitchAgent(
    sessionId: string,
    switchAgent: RetrySwitchAgentParams,
    portId?: string,
    recoverGoneWorktree?: boolean,
  ): Promise<boolean> {
    this.host.refuseIfCannotSend(sessionId, { allowRecoverGoneWorktree: true })
    assertKeepsAgent(this.host.recordOf(sessionId))
    if (!this.host.deps.agents.has(switchAgent.agentId)) {
      throw invalidParams(t('agent.unknown', { agent: switchAgent.agentId }))
    }
    this.host.deps.agents.assertEnabled(switchAgent.agentId)
    this.host.reportsSent.delete(sessionId)

    const live = this.host.live.get(sessionId) ?? (await this.host.revive(sessionId))
    if (live.opening) await live.opening
    if (live.closing || live.removing || this.host.live.get(sessionId) !== live) return false
    if (live.applyingPendingSwitch) {
      await live.applyingPendingSwitch.catch(() => {})
      if (live.closing || live.removing || this.host.live.get(sessionId) !== live) return false
      if (live.opening) await live.opening
      if (live.closing || live.removing || this.host.live.get(sessionId) !== live) return false
    }

    const prevStatus = live.thread.session.status
    if (
      live.turn ||
      this.host.hasActiveTransition(live) ||
      this.host.teardownOver(sessionId) !== null ||
      this.host.blockingWaitingCount(live) > 0 ||
      (!canSend(prevStatus) && prevStatus !== 'failed' && prevStatus !== 'auth_required')
    ) {
      throw busyError(prevStatus)
    }

    const failed = canSend(prevStatus) ? retryableTurn(live.thread) : null
    const hasTrailing =
      !failed && canSend(prevStatus) && trailingRetryableNotice(live.thread) !== null
    const hadLimitLastTurn = live.record.lastTurn?.reason === 'limit'
    const prevFailure = live.failure
    if (
      !failed &&
      !hasTrailing &&
      !hadLimitLastTurn &&
      prevStatus !== 'failed' &&
      prevStatus !== 'auth_required'
    ) {
      return false
    }

    const failedAfterEnd = failed ? failedAfterTurnEnd(live.thread, failed) : false
    const hadNoAgentOutput = failed
      ? agentAddedNothing(live.thread, failed.prompt.id)
      : prevFailure?.action === 'prompt'
        ? agentAddedNothing(live.thread, prevFailure.entryId)
        : false
    const isInterSession: false | InterSessionKind = failed
      ? this.host.interSessionKindOfEntry(live.thread, failed.prompt)
      : prevFailure?.action === 'prompt'
        ? (prevFailure.interSession ?? false)
        : false

    const roleTransition = await this.host.resolveRoleTransition(live.record, switchAgent.role)
    const danglingProvider = await this.host.providerPins.isDanglingProvider(live.record)
    if (
      !this.host.isLiveCurrent(sessionId, live) ||
      live.turn ||
      this.host.hasActiveTransition(live) ||
      this.host.teardownOver(sessionId) !== null
    ) {
      throw busyError(live.thread.session.status)
    }
    const provider = this.host.providerFor(live.record, switchAgent)
    const providerChanged =
      provider !== undefined &&
      ((live.record.provider?.providerId ?? null) !== (provider?.providerId ?? null) ||
        (live.record.provider?.model ?? null) !== (provider?.model ?? null))

    const activeHandoff = this.host.beginHandoff(live)
    try {
      if (
        (live.record.agentId !== switchAgent.agentId ||
          providerChanged ||
          roleTransition !== undefined ||
          danglingProvider) &&
        live.record.rewound
      ) {
        await this.host
          .applyRewind(live, { skipDanglingProvider: true })
          .catch((error: unknown) => {
            throw agentError(error)
          })
        if (!this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation))
          return false
      }
      if (
        live.record.agentId !== switchAgent.agentId ||
        live.record.carry ||
        providerChanged ||
        roleTransition !== undefined ||
        danglingProvider
      ) {
        await this.host.handOver(
          live,
          switchAgent.agentId,
          switchAgent.options ?? {},
          switchAgent.summarize === true,
          provider,
          activeHandoff,
          roleTransition,
        )
        if (!this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation))
          return false
        this.host.applyBotChatLevelToTakeover(live)
        live.failure = null
      }
      if (!this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation))
        return false

      if (failed) {
        if (live.thread.session.queuePaused) this.host.update(live, { queuePaused: false })
        live.used = true
        delete live.record.cancelledLimit
        if (hadNoAgentOutput && !failedAfterEnd) {
          this.host.clearReturnedForRetry(sessionId, failed.prompt.content)
          this.host.startTurn(
            live,
            failed.prompt.content,
            this.host.now(),
            failed.prompt.id,
            portId,
            isInterSession,
            recoverGoneWorktree,
          )
          return true
        }
        this.host.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          portId,
          undefined,
          undefined,
          true,
          undefined,
          switchAgent.language,
          undefined,
          recoverGoneWorktree,
        )
        return true
      }

      if (hasTrailing || hadLimitLastTurn) {
        if (live.thread.session.queuePaused) this.host.update(live, { queuePaused: false })
        live.used = true
        delete live.record.cancelledLimit
        this.host.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          portId,
          undefined,
          undefined,
          true,
          undefined,
          switchAgent.language,
          undefined,
          recoverGoneWorktree,
        )
        return true
      }

      if (prevFailure?.action === 'prompt') {
        if (live.thread.session.queuePaused) this.host.update(live, { queuePaused: false })
        live.used = true
        delete live.record.cancelledLimit
        if (hadNoAgentOutput) {
          this.host.clearReturnedForRetry(sessionId, prevFailure.content)
          this.host.startTurn(
            live,
            prevFailure.content,
            this.host.now(),
            prevFailure.entryId,
            portId,
            isInterSession,
            recoverGoneWorktree,
          )
          return true
        }
        this.host.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          portId,
          undefined,
          undefined,
          true,
          undefined,
          switchAgent.language,
          undefined,
          recoverGoneWorktree,
        )
        return true
      }

      delete live.record.cancelledLimit
      if (!live.record.acpSessionId) {
        this.host.update(live, { status: 'starting', error: null })
        this.host.touch(live.id)
        await this.host.startNew(live).catch(() => {})
      } else {
        await this.host.runOpening(live)
      }
      return true
    } finally {
      if (live.handoff === activeHandoff.token) live.handoff = null
      if (this.host.isLiveCurrent(sessionId, live)) {
        this.host.refreshRelease(live)
        this.host.resumeDeferredDispatch(live)
      }
    }
  }

  /** 判断会话当前是否已持有有效的非空模型配置（Antigravity 同时排除哨兵值与未解析占位枚举）。 */
  private hasConfiguredModel(live: Live): boolean {
    const isAgy = harnessOf(live.record.agentId) === 'antigravity'
    const isValid = (value: unknown): boolean =>
      isAgy ? isValidAgyModelId(value) : typeof value === 'string' && value.trim() !== ''
    const configModel = live.thread.session.config.find((option) => option.category === 'model')
    if (isValid(configModel?.value)) return true
    return isValid(live.record.model)
  }

  /** 判断会话是否从未收到过任何智能体回复内容（首轮即失败，可安全重建底层空会话）。 */
  hasNeverAnswered(live: Live): boolean {
    const answered = (entry: ThreadEntry | undefined): boolean =>
      entry !== undefined &&
      (entry.kind === 'agent' ||
        entry.kind === 'thought' ||
        entry.kind === 'tool' ||
        (entry.kind === 'turn_end' && entry.stopReason !== 'cancelled'))
    // 已被分页截断的旧条目属于历史对话，不算作从未回复。
    return (
      this.host.leftOut(live) === 0 &&
      !live.thread.order.some((id) => answered(live.thread.byId[id])) &&
      !(live.setAside ?? []).some(({ entry }) => answered(entry))
    )
  }

  /** 检查会话最近一次失败报错或末尾失败提示是否属于缺少有效模型/执行器配置。 */
  private hasMissingModelFailure(live: Live): boolean {
    const missingModelRe =
      /plan\s+model\s+not\s+specified|you\s+must\s+specify\s+a\s+valid\s+model|(?:plan\s+)?model\s+not\s+specified|no\s+model\s+specified|missing\s+model|invalid\s+model|unknown\s+model\s+(?:key|id)\b|could\s+not\s+restore\s+omitted\s+model|failed\s+to\s+construct\s+executor|尚未指定有效模型|未指定有效模型|缺少有效模型|模型参数无效/i
    if (
      typeof live.record.lastTurn?.error === 'string' &&
      missingModelRe.test(live.record.lastTurn.error)
    ) {
      return true
    }
    for (let i = live.thread.order.length - 1; i >= 0; i--) {
      const entry = live.thread.byId[live.thread.order[i]!]
      if (!entry) continue
      if (entry.kind === 'notice' && entry.severity === 'error') {
        const text = `${entry.title}\n${entry.description ?? ''}`
        return missingModelRe.test(text)
      }
      if (entry.kind === 'user' || entry.kind === 'turn_end') break
    }
    return false
  }

  /**
   * 重试失败回合前，若会话因先前断网启动而缺失模型/启动选项，先重刷启动选项并补齐模型配置：
   * - 首轮尚未收到任何答复且底层支持 `newSession` 时，原子重建干净会话以拿到恢复网络后的完整选项列表，并重新应用期望启动选项；
   * - 已有历史答复或无法重建会话时，通过 `readConfig`/`readOptions` 重刷选项列表后向当前会话下发模型配置。
   */
  private async recoverMissingStartOptionsForRetry(live: Live): Promise<void> {
    if (live.record.provider) return
    const { agentId } = live.record
    const isAgy = harnessOf(agentId) === 'antigravity'
    if (isAgy) {
      if (live.detaching) await live.detaching.catch(() => {})
      if (
        live.connection !== null &&
        (live.agyPoisonedProcess ||
          this.hasMissingModelFailure(live) ||
          live.connection.isAgySessionPoisoned?.(live.record.acpSessionId) === true)
      ) {
        await this.host.agyPoison.evictPoisonedAgySession(live, 'retry poisoned agy process')
      }
      if (live.closing || this.host.live.get(live.id) !== live) return
    }
    if (this.hasConfiguredModel(live)) return
    const remembered = this.host.deps.options?.rememberedForStart(agentId) ?? {}
    const cachedConfig = this.host.deps.options?.get(agentId)?.config ?? []
    const hasModelSignal =
      Object.keys(live.startValues).length > 0 ||
      (live.record.config !== undefined && Object.keys(live.record.config).length > 0) ||
      Object.keys(remembered).length > 0 ||
      cachedConfig.some((option) => option.category === 'model') ||
      this.hasMissingModelFailure(live)
    if (!hasModelSignal) return

    const gone = (): boolean => live.closing || this.host.live.get(live.id) !== live
    const targetValues: Record<string, string | boolean> = {
      ...remembered,
      ...live.record.config,
      ...live.startValues,
    }
    if (isAgy) {
      for (const [key, value] of Object.entries(targetValues)) {
        const isModelKey =
          key === 'model' ||
          cachedConfig.some((option) => option.id === key && option.category === 'model') ||
          live.thread.session.config.some(
            (option) => option.id === key && option.category === 'model',
          )
        if (isModelKey && !isValidAgyModelId(value)) delete targetValues[key]
      }
    }
    const cwd = await this.host.cwdOf(live).catch(() => live.record.projectPath)

    // 首轮尚未产出任何答复的残缺会话可直接重建底层 session，确保拿到恢复网络后的最新模型列表。
    if (this.hasNeverAnswered(live)) {
      const runtime = await this.host.deps.agents.ensureReady(agentId).catch(() => null)
      if (gone()) return
      if (
        runtime &&
        !runtime.connection.isClosed &&
        typeof runtime.connection.newSession === 'function'
      ) {
        let attach: SessionOptions | undefined
        let adopted = false
        try {
          attach = await this.host.attachOptions(live.id, live.record, runtime, {
            freshPrefix: true,
          })
          const savedMode = this.host.takeoverConfig.savedModeOf(live, live.thread.session.config)
          if (
            this.host.startsInFullAccess(live, targetValues) ||
            (typeof savedMode === 'string' && isFullAccessMode(savedMode, live.record.agentId))
          ) {
            attach = { ...attach, fullAccess: true }
          }
          const rebuildInitialMode = await this.host.explicitInitialMode(live, targetValues, cwd)
          if (rebuildInitialMode !== undefined) {
            attach = { ...attach, initialMode: rebuildInitialMode }
          }
          const setup = await runtime.connection.newSession(cwd, attach)
          if (gone()) {
            attach.providerLaunch?.bridgeLease?.release()
            await this.host.removeUnlisted(live.id, runtime, setup.sessionId)
            return
          }
          const setupHasModel = setup.config.some(
            (option) =>
              option.category === 'model' &&
              ((isAgy
                ? isValidAgyModelId(option.value)
                : typeof option.value === 'string' && option.value.trim() !== '') ||
                (isAgy
                  ? pickFallbackAgyModel(option) !== null
                  : (option.choices?.length ?? 0) > 0)),
          )
          const poisonedAgyRebuild =
            isAgy &&
            (!setupHasModel || runtime.connection.isAgySessionPoisoned?.(setup.sessionId) === true)
          if (poisonedAgyRebuild || (!setupHasModel && setup.config.length === 0)) {
            attach.providerLaunch?.bridgeLease?.release()
            await this.host.removeUnlisted(live.id, runtime, setup.sessionId)
            if (poisonedAgyRebuild && !runtime.init.capabilities.closeSession) {
              await this.host.deps.agents
                .recycleUnhealthy?.(agentId, 'empty model table on retry rebuild')
                .catch(() => {})
            }
            return
          }
          const oldAcpSessionId = live.record.acpSessionId
          const oldConnection = live.connection
          if (oldAcpSessionId && oldConnection) {
            oldConnection.unregister(oldAcpSessionId, live.target)
          }
          live.record.acpSessionId = setup.sessionId
          live.scope = newTurnScope()
          this.host.frozenPrefixes.noteSystemPrompt(live.record, attach, setup.sessionId, runtime)
          this.host.renewal.stampConfig(live.record)
          this.host.adoptBridgeLease(live, attach.providerLaunch)
          adopted = true
          this.host.attach(live, runtime.connection)
          this.host.attachedOn(live, setup.harnessVersion, false)
          live.sessionDirty = true
          const cachedForRebuild = this.host.deps.options?.get(agentId)?.config ?? []
          const rebuildCacheConfig =
            attach.fullAccess || attach.initialMode !== undefined
              ? this.host.defaultConfigForCache(agentId, setup.config, cachedForRebuild, {
                  explicitMode: attach.initialMode !== undefined,
                })
              : setup.config
          this.host.deps.options?.started(
            agentId,
            rebuildCacheConfig,
            pathKey(live.record.projectPath, this.host.deps.platform),
            setup.modelLevels,
            setup.modelSpeeds,
            { onProvider: live.record.provider !== undefined },
          )
          if (setup.config.length > 0 && live.record.provider === undefined) {
            this.host.startOptions.noteSessionOptionsObserved(
              agentId,
              live.record.projectPath,
              cachedForRebuild,
              setup.config,
            )
          }
          this.host.update(live, {
            acpSessionId: setup.sessionId,
            config: setup.config,
            error: null,
          })
          this.host.save(live)
          this.host.upstreamTitles.syncInitialUpstreamTitle(live, { includeAgent: true })
          if (oldAcpSessionId && oldAcpSessionId !== setup.sessionId) {
            await this.host.removeUnlisted(live.id, runtime, oldAcpSessionId)
          }
          if (gone() || runtime.connection.isClosed) return
          if (Object.keys(targetValues).length > 0) {
            await this.host.startOptions.applyStartOptions(live, runtime.connection, targetValues, {
              restore: false,
              remember: false,
              stop: () => gone() || runtime.connection.isClosed,
            })
          }
          if (!gone()) this.host.persist(live)
          return
        } catch (error) {
          if (!adopted) attach?.providerLaunch?.bridgeLease?.release()
          this.host.deps.diagnostics.log(
            'warn',
            `Session ${live.id} (${agentId}): could not rebuild missing start options on retry: ${agentError(error).message}`,
          )
        }
      }
    }

    if (gone()) return
    // 已有历史对话或不支持重建会话时，重刷选项列表并向当前会话补发模型配置。
    let freshConfig: ConfigOption[] | null = null
    if (typeof this.host.deps.agents.readConfig === 'function') {
      freshConfig = await this.host.deps.agents.readConfig(agentId, cwd).catch(() => null)
    }
    if (
      (!freshConfig || freshConfig.length === 0) &&
      typeof this.host.deps.agents.readOptions === 'function'
    ) {
      await this.host.deps.agents.readOptions(agentId, cwd).catch(() => {})
      freshConfig = this.host.deps.options?.get(agentId)?.config ?? null
    }
    if (!freshConfig || freshConfig.length === 0) {
      freshConfig = cachedConfig.length > 0 ? cachedConfig : null
    }
    if (gone() || !freshConfig || freshConfig.length === 0) return

    const validCurrent = live.thread.session.config.filter(
      (option) =>
        option.category !== 'model' ||
        (isAgy
          ? isValidAgyModelId(option.value)
          : typeof option.value === 'string' && option.value.trim() !== ''),
    )
    const mergedConfig = mergePreservedConfig(freshConfig, validCurrent)
    const freshModel = mergedConfig.find((option) => option.category === 'model')
    if (!freshModel) return

    const valuesToApply: Record<string, string | boolean> = { ...targetValues }
    const hasWantedModel = Object.keys(valuesToApply).some(
      (id) => id === freshModel.id || id === 'model',
    )
    if (!hasWantedModel) {
      const candidate = isAgy
        ? isValidAgyModelId(freshModel.value)
          ? freshModel.value
          : pickFallbackAgyModel(freshModel)
        : typeof freshModel.value === 'string' && freshModel.value.trim() !== ''
          ? freshModel.value
          : null
      if (candidate !== null) valuesToApply[freshModel.id] = candidate
    }
    const connection = live.connection ?? (await this.host.connect(live).catch(() => null))
    if (gone() || !connection || connection.isClosed) return
    if (typeof connection.setConfigOption !== 'function') return

    const applied = await this.host.startOptions.applyStartOptions(
      live,
      connection,
      valuesToApply,
      {
        restore: true,
        remember: false,
        from: mergedConfig,
        stop: () => gone() || connection.isClosed,
        resend: new Set([freshModel.id]),
      },
    )
    if (!gone()) {
      this.host.update(live, { config: applied })
      this.host.persist(live)
    }
  }
}
