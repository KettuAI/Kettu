// Permission requests: asking, answering, and what answers them without the user.

import type { PermissionRelay } from '@shared/plugin-channels'
import type { ProviderSwitchEffort } from './remembered-efforts'
import { randomUUID } from 'node:crypto'
import { ALREADY_ANSWERED } from '@shared/agent-host'
import { isFullAccessMode } from '@shared/agents'
import {
  resolveSessionAlwaysAllowAction,
  KETTU_ALLOW_SESSION_OPTION_ID,
  KETTU_ALLOW_BOT_MCP_OPTION_ID,
} from '@shared/permission-modes'
import { resolveBotMcpToolTarget } from '@shared/bot-mcp-grants'
import type { ControlOutcome } from '@shared/control'
import type { PermissionScope } from '@shared/routines'
import type { SshAccessAnswer, SshExecAnswer, SshRolloutAnswer } from '../ssh/tools'
import type { DecisionWaitOutcome } from '../decision/tools'
import {
  type FromDevice,
  type Patch,
  type ThreadEntry,
  type AgentId,
  type SessionView,
  type ToolEntry,
  type UserContent,
  type FromSession,
  type InterSessionKind,
  type FromChannel,
  harnessOf,
  type PermissionOption,
  type QuestionEnd,
  type SessionStatus,
  type QuestionAnswer,
  type FormValues,
} from '@shared/thread'
import type { CommentBatchMessage } from '@shared/artifact-comments'
import {
  requestText,
  allowOnceOption,
  liveQuickOptions,
  permissionDiffCounts,
  requestParts,
} from '../attention'
import { riskyRequest } from '../command-safety'
import type { BotAnswer } from '../bots/tools'
import { agentError } from '../agent-manager/errors'
import type { PermissionRequest, PermissionAnswer } from '../connection'
import { checkedValues, answeredFields } from '../elicitation'
import { questionsResult } from '../question-answers'
import { notFound, HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { type PlanRevision, planRevision, reachesApprovedPlan } from '../plan-revision'
import type { IdleReportController } from './idle-reports'
import { type ModeRank, isRanked } from '../started-mode'
import type { PendingSessionRequest } from '../workflow/ask-user'
import { withinResolvedScope, resolvedScopeAnswer } from '../routines/scope'
import { hasSettledAnswersPayload } from '../carried-context'
import type { SessionRecord } from '../storage'
import { tellsBotOfAsks } from './external-sessions'
import type { MapperOutput } from '../session-updates'
import * as rt from './routine-target'
import type { Live, OriginRequest, AppRequest, PendingRequest } from './live'
import type { SessionEntryMap } from './entry-map'
import type { SessionManagerDeps, BotWorkPermissionSnapshot } from './deps'
import { ANSWERS_KEPT } from './constants'
import { workDir } from './worktree-records'
import { isPersistentHarnessAlwaysOption } from './config-values'
import { isPastRequest } from './past-requests'
import type { PluginRequests } from './plugin-requests'
import { requestFacts } from '../plugin-runtime/hooks'
import { canSend } from './agent-tasks'
import type { OutsideTurns } from './outside-turns'
import type { Replays } from './replays'
import type { SideSessions } from './side-sessions'
import type { DecisionCards } from './decision-cards'
import { questionEndChange, endOfAborted, endOfAll } from './question-ends'
import type { BotTargetCards } from './bot-target-cards'
import type { RequestCards } from './request-cards'
import type { GenUiCards } from './genui-cards'
import type { SshCards } from './ssh-cards'
import type { StallWatch } from './stall-watch'
import type { FullAccess } from './full-access'

/** What it needs of the session manager. */
export interface PermissionsHost {
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly stallWatch: StallWatch
  readonly sides: SideSessions
  readonly pluginRequests: PluginRequests
  readonly deps: SessionManagerDeps
  readonly outsideTurns: OutsideTurns
  readonly autoFixSessions: Set<string>
  readonly replays: Replays
  readonly idleReports: IdleReportController
  readonly requestCards: RequestCards
  readonly now: () => number
  readonly botWaits: SessionEntryMap<(answer: BotAnswer) => void>
  readonly botTargets: BotTargetCards
  readonly sshCards: SshCards
  readonly genUiCards: GenUiCards
  readonly decisionWaits: SessionEntryMap<(outcome: DecisionWaitOutcome) => void>
  readonly decisions: DecisionCards
  readonly sshAccessWaits: Map<string, (answer: SshAccessAnswer) => void>
  readonly sshExecWaits: Map<string, (answer: SshExecAnswer) => void>
  readonly sshRolloutWaits: Map<string, (answer: SshRolloutAnswer) => void>
  readonly originRequests: Map<string, OriginRequest>
  readonly appRequests: Map<number, AppRequest>
  readonly setupRequests: Map<
    number,
    {
      sessionId: string
      entryId: string
      declinedBy: FromDevice | null
      mirrored?: { sessionId: string; entryId: string }
    }
  >
  readonly fileAccessWaitMap: Map<
    number,
    { sessionId: string; entryId: string; declinedBy: FromDevice | null }
  >
  readonly fullAccess: FullAccess
  applyOutput(live: Live, output: MapperOutput): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  unattendedQuestionReason(live: Live): string | null
  touch(sessionId: string): void
  isOutsideStepAllowedPaths(live: Live, entry: ThreadEntry | undefined): boolean
  surfaceAccessOf(sessionId: string): { fullAccess: boolean; planning: boolean }
  routineRunActive(live: Live): boolean
  routineAnswer(live: Live, scope: PermissionScope, request: PermissionRequest): string | null
  routineAllowsOutsideReads(live: Live): boolean
  scopeExtraRoots(live: Live): { readRoots: string[]; writeRoots: string[] }
  starterRank(sessionId: string): ModeRank | null
  isReadOnlyOrPlanMode(sessionId: string): boolean
  policyReplacedByMode(sessionId: string): boolean
  stepAnswer(live: Live, request: PermissionRequest): string | null
  isOwnerDirectBotMain(sessionId: string): boolean
  allowsAgentFullAccess(agentId: AgentId): boolean
  stopped(): boolean
  leftOut(live: Live): number
  update(live: Live, changes: Partial<SessionView>): void
  buildBotWorkPermissionSnapshot(
    live: Live,
    requestId: string,
    tool: ToolEntry | undefined,
    permission: NonNullable<ToolEntry['permission']>,
    mcpTool?: { server: string; tool: string } | null,
  ): BotWorkPermissionSnapshot | null
  updateBadge(): void
  titleOf(live: Live): string
  settleBotWorkRequestEntry(
    mainSessionId: string,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): boolean
  settleBot(sessionId: string, entryId: string, answer: BotAnswer, device?: FromDevice): void
  isActiveBotTargetWait(live: Live, entryId: string, now?: number): boolean
  controlAskSettled(sessionId: string, outcome: ControlOutcome | 'ended'): void
  blockingWaitingCount(live: Live): number
  waitingCountOf(live: Live, now?: number): number
  refreshRelease(from: Live): void
  hasQueuedWake(live: Live): boolean
  canWakeInterruptible(live: Live): boolean
  drainInterruptibleWait(live: Live): Promise<void>
  canSteerInterSession(live: Live, now?: true): boolean
  shouldPrioritizeUserQueueOverInterSession(live: Live): boolean
  scheduleInterSessionDelivery(live: Live, immediate?: boolean): void
  recordOf(sessionId: string): SessionRecord
  noteOwnerWidened(live: Live): void
  save(live: Live): void
  setConfigOptionInternal(
    sessionId: string,
    optionId: string,
    value: string | boolean,
    opts: {
      remember: boolean
      fromBotLevel?: boolean
      fromPendingSwitch?: boolean
      providerSwitchEffort?: ProviderSwitchEffort
      /** A turn is open but its prompt has not gone out, so the agent itself is idle. */
      beforePrompt?: true
      /** The owner picked it, for what they write themselves. */
      byOwner?: true
    },
  ): Promise<void>
  cancelPreparingSteer(live: Live, itemId?: string, includeSending?: boolean): void
  persist(live: Live): void
  drainQueue(live: Live, chosen?: boolean): void
  isLiveCurrent(sessionId: string, live: Live): boolean
  isTeardownPending(sessionId: string): boolean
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
  waitsForWorktree(live: Live): boolean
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
  canAutoSteer(live: Live): boolean
  drainWaitingQueue(live: Live): Promise<void>
  steerItem(live: Live, itemId: string): Promise<boolean>
}

/** Asks the user what an agent may do and passes on the answer. */
export class Permissions {
  private requestCounter = 0
  // A notification outlives the host that asked, so its answer must not fit the next run's ids.
  private readonly requestPrefix = `p${randomUUID().slice(0, 8)}-`

  constructor(private readonly host: PermissionsHost) {}

  requestPermission(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer> {
    if (isPastRequest(live, request, this.host.live, this.host.records))
      return Promise.resolve('cancelled')
    this.host.applyOutput(live, request.output)
    if (live.turn && !live.turn.ended) this.host.stallWatch.noteTurnStreamActivity(live.turn)
    // The user already stopped this turn or closed the session: the request is moot.
    if (live.closing || live.turn?.cancelRequested) return Promise.resolve('cancelled')
    const aside = this.host.sides.looksOnly(live) ? this.host.sides.answer(live, request) : null
    if (aside) return Promise.resolve(aside)
    if (request.pluginChecked || !this.host.pluginRequests.listening(live)) {
      return this.askPermission(live, request, signal)
    }
    return this.host.pluginRequests
      .check(live, request, signal)
      .then((denied) => denied ?? this.askPermission(live, request, signal))
  }

  /**
   * A plan's revision counts the plans back to the last one approved, which may lie before what the
   * window holds: they are read from the store, and the card is corrected if it counted wrong.
   */
  private async recountPlan(
    live: Live,
    toolEntryId: string,
    requestId: string,
    shown: PlanRevision,
  ): Promise<void> {
    const stored = await this.host.deps.threads?.byKind(live.id, 'tool').catch(() => null)
    if (!stored || this.host.live.get(live.id) !== live || !live.permissions.has(requestId)) return
    const order = [...live.thread.order]
    const byId = { ...live.thread.byId }
    for (const { pos, entry } of stored.entries) {
      if (entry.kind !== 'tool' || entry.planVersion === undefined) continue
      if (entry.id in byId || live.positions.get(entry.id) !== pos) continue
      byId[entry.id] = entry
      order.push(entry.id)
    }
    order.sort((a, b) => (live.positions.get(a) ?? 0) - (live.positions.get(b) ?? 0))
    const counted = planRevision({ ...live.thread, order, byId }, toolEntryId)
    const asked = live.thread.byId[toolEntryId]
    if (asked?.kind !== 'tool' || !asked.permission?.plan) return
    if (counted.version === shown.version && counted.previous === shown.previous) return
    this.host.emit(live, [
      {
        op: 'entry.update',
        id: toolEntryId,
        changes: {
          planVersion: counted.version,
          permission: {
            ...asked.permission,
            plan: { ...asked.permission.plan, previous: counted.previous },
          },
        },
      },
    ])
  }

  private askPermission(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer> {
    const gateEntry = live.thread.byId[request.toolEntryId]
    const isStructuredQuestion =
      Boolean(request.questions) || (gateEntry?.kind === 'tool' && gateEntry.question !== undefined)
    const unattendedQuestion = isStructuredQuestion
      ? this.host.unattendedQuestionReason(live)
      : null
    if (unattendedQuestion !== null) {
      this.host.deps.diagnostics.log(
        'info',
        `Session ${live.id} (${live.record.origin}): rejecting interactive question card on unattended turn`,
      )
      this.host.emit(live, [
        {
          op: 'entry.update',
          id: request.toolEntryId,
          changes: {
            permission: null,
            permissionResult: 'withdrawn',
            ...questionEndChange(gateEntry, isStructuredQuestion, 'unavailable'),
          },
        },
      ])
      this.host.touch(live.id)
      return Promise.resolve({ unsupported: unattendedQuestion })
    }
    const blockedByStepPaths = this.host.isOutsideStepAllowedPaths(live, gateEntry)
    const isPlainToolGate =
      !blockedByStepPaths &&
      !request.mustAsk &&
      request.plan === undefined &&
      !request.elicitation &&
      !request.questions &&
      !request.nonBlocking &&
      !request.askedByPlugin &&
      !(gateEntry?.kind === 'tool' && gateEntry.question !== undefined)
    // Full access auto-approves every plain tool permission request across all harnesses without
    // blocking on risk/destructive heuristics (questions, plans, and MCP elicitations still wait).
    if (isPlainToolGate && this.host.surfaceAccessOf(live.id).fullAccess) {
      const allowOption =
        request.options.find((option) => option.kind === 'allow_once') ??
        request.options.find((option) => option.kind === 'allow_always')
      if (allowOption) {
        const by =
          live.record.origin === 'routine'
            ? 'routine'
            : live.record.origin === 'bot_work' || live.record.origin === 'bot_main' || live.botTurn
              ? 'bot'
              : live.record.origin === 'task'
                ? 'task'
                : undefined
        this.host.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: {
                optionId: allowOption.id,
                kind: allowOption.kind,
                ...(by ? { by } : {}),
              },
            },
          },
        ])
        this.host.touch(live.id)
        return Promise.resolve({ optionId: allowOption.id })
      }
    }
    // Scoped sessions (a Routine's unattended run and background continuations, a Bot's sessions,
    // a task's) answer within their scope; anything outside it waits for the user.
    const scopeActive =
      !blockedByStepPaths &&
      live.routineScope !== null &&
      (live.record.origin !== 'routine' || this.host.routineRunActive(live))
    if (scopeActive) {
      const optionId = this.host.routineAnswer(live, live.routineScope!, request)
      if (optionId !== null) {
        // A Bot's sessions, and its turn in one of the user's own, run within the Bot's level;
        // a task's sessions, AutoFix's included, within the task's.
        const by =
          live.record.origin === 'bot_work' || live.record.origin === 'bot_main' || live.botTurn
            ? 'bot'
            : live.record.origin === 'task'
              ? 'task'
              : 'routine'
        this.host.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: { optionId, kind: 'allow_once', by },
            },
          },
        ])
        this.host.touch(live.id)
        return Promise.resolve({ optionId })
      }
    }
    // Standalone routines with an explicit permissionMode still allow declared readRoots and
    // outside reads under full-access throughout the unattended run and background continuations.
    if (
      this.host.routineRunActive(live) &&
      !live.record.bot &&
      live.routineScope === null &&
      (this.host.routineAllowsOutsideReads(live) || live.routineReadRoots.length > 0)
    ) {
      const optionId = this.host.routineAnswer(live, { level: 'read', web: false }, request)
      if (optionId !== null) {
        this.host.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: { optionId, kind: 'allow_once', by: 'routine' },
            },
          },
        ])
        this.host.touch(live.id)
        return Promise.resolve({ optionId })
      }
    }
    // Bot 会话在原生模式（routineScope 为 null，如 Antigravity auto / full-access）下访问已授权
    // 外部文件夹或其子目录时，仅对工作区之外且落在已授权 readRoots / writeRoots 内的非高危操作自动放行，
    // 绝不绕过工作区内部原有的敏感文件或用户 ask 规则。
    if (
      !blockedByStepPaths &&
      !request.mustAsk &&
      live.record.bot &&
      live.routineScope === null &&
      request.plan === undefined &&
      !request.elicitation &&
      !request.questions &&
      request.risk !== 'destructive'
    ) {
      const entry = live.thread.byId[request.toolEntryId]
      if (
        entry?.kind === 'tool' &&
        entry.locations.length > 0 &&
        !riskyRequest(entry.toolKind, entry.rawInput, request.shell)
      ) {
        const { readRoots, writeRoots } = this.host.scopeExtraRoots(live)
        if (readRoots.length > 0 || writeRoots.length > 0) {
          const cwd = workDir(live.record)
          const locations = entry.locations.map((loc) => loc.path)
          const insideCwdOnly = withinResolvedScope(
            { level: 'commands', web: true },
            cwd,
            { toolKind: entry.toolKind, locations },
            this.host.deps.platform,
          )
          if (!insideCwdOnly) {
            const ceiling =
              live.record.origin === 'bot_main'
                ? (this.host.deps.botChatCeiling?.(live.record.bot.botId, live.id) ?? 'full')
                : 'full'
            const rank = live.record.origin === 'bot_main' ? this.host.starterRank(live.id) : null
            const workPolicyLevel =
              live.record.origin === 'bot_work' || live.record.origin === 'routine'
                ? (live.record.permissionPolicy?.level ?? null)
                : null
            const effectiveLevel: PermissionScope['level'] =
              ceiling === 'read' ||
              rank === 1 ||
              workPolicyLevel === 'ask' ||
              ((live.record.origin === 'bot_work' || live.record.origin === 'routine') &&
                this.host.isReadOnlyOrPlanMode(live.id))
                ? 'read'
                : ceiling === 'write' || rank === 2 || workPolicyLevel === 'accept-edits'
                  ? 'edit'
                  : 'commands'
            const optionId = resolvedScopeAnswer(
              { level: effectiveLevel, web: false },
              cwd,
              { toolKind: entry.toolKind, locations, options: request.options },
              this.host.deps.platform,
              readRoots,
              writeRoots.length > 0 ? { writeRoots } : undefined,
            )
            if (optionId !== null) {
              this.host.emit(live, [
                {
                  op: 'entry.update',
                  id: request.toolEntryId,
                  changes: {
                    permission: null,
                    permissionResult: { optionId, kind: 'allow_once', by: 'bot' },
                  },
                },
              ])
              this.host.touch(live.id)
              return Promise.resolve({ optionId })
            }
          }
        }
      }
    }
    // Workflow step sessions (and policy-governed unranked sub/remote/routine sessions) apply
    // their unified permission level before prompting the user.
    const policyForGate = live.taskPermission ?? live.record.permissionPolicy ?? null
    const held = this.host.outsideTurns.isHeld(live)
    const hasPolicyGate =
      !blockedByStepPaths &&
      !held &&
      !request.askedByPlugin &&
      live.routineScope === null &&
      !this.host.autoFixSessions.has(live.id) &&
      (live.record.origin === 'task' ||
        ((live.record.startedBy !== undefined ||
          live.record.remoteStartedBy !== undefined ||
          (live.record.origin === 'routine' && this.host.routineRunActive(live))) &&
          !isRanked(harnessOf(live.record.agentId)) &&
          policyForGate?.level != null &&
          !this.host.policyReplacedByMode(live.id)))
    if (hasPolicyGate) {
      const optionId = this.host.stepAnswer(live, request)
      if (optionId !== null) {
        const by =
          live.record.origin === 'task'
            ? ('task' as const)
            : live.record.origin === 'routine'
              ? ('routine' as const)
              : undefined
        this.host.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: {
                optionId,
                kind: 'allow_once',
                ...(by ? { by } : {}),
              },
            },
          },
        ])
        this.host.touch(live.id)
        return Promise.resolve({ optionId })
      }
    }
    // Session-scoped auto-allow for Kettu-gated Pi workflow step and full-access routine sessions
    // (enabled via Full access or clicking "Always allow in this session"). Never auto-approves
    // plans, questions, MCP elicitations, non-blocking cards, or destructive requests.
    const isBotSession = Boolean(
      live.record.bot &&
      (live.record.origin === 'bot_main' ||
        live.record.origin === 'bot_work' ||
        live.record.origin === 'routine'),
    )
    // Only the Bot's Home Host owns persistent MCP tool grants in `bot.json`. A worker host running
    // a remote-dispatched `bot_work` session (`homeHostId != null`) must never read or write a
    // local/replica Bot with the same ID.
    const isLocalBotOwner = Boolean(live.record.bot && live.record.bot.homeHostId == null)
    // Bot-level persistent MCP tool grant check (#4605): checks live Bot grants before prompting
    // across open/new sessions and agent switches. Elicitations, opaque code-exec, and destructive
    // requests are never auto-approved.
    const botMcpTool =
      isBotSession && isPlainToolGate && !request.mustAsk
        ? resolveBotMcpToolTarget({
            ...(request.mcpTool !== undefined ? { mcpTool: request.mcpTool } : {}),
            ...(gateEntry?.kind === 'tool'
              ? {
                  title: gateEntry.title,
                  toolKind: gateEntry.toolKind,
                  rawInput: gateEntry.rawInput,
                }
              : {}),
          })
        : null
    const ownerDirectRelaxedBotMcp =
      this.host.deps.settings().strictPermissions !== true &&
      this.host.isOwnerDirectBotMain(live.id) &&
      !this.host.isReadOnlyOrPlanMode(live.id)
    if (
      botMcpTool &&
      live.record.bot &&
      request.risk !== 'destructive' &&
      (ownerDirectRelaxedBotMcp ||
        (isLocalBotOwner &&
          this.host.deps.botHasMcpToolGrant?.(
            live.record.bot.botId,
            botMcpTool.server,
            botMcpTool.tool,
          )))
    ) {
      const allowOnce = request.options.find((option) => option.kind === 'allow_once')
      if (allowOnce) {
        this.host.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: { optionId: allowOnce.id, kind: 'allow_once', by: 'bot' },
            },
          },
        ])
        this.host.touch(live.id)
        return Promise.resolve({ optionId: allowOnce.id })
      }
    }
    const isEnforcedPiUserSubsession =
      harnessOf(live.record.agentId) === 'pi' &&
      live.record.origin === 'user' &&
      (live.record.startedBy !== undefined || live.record.remoteStartedBy !== undefined)
    const userGateRiskSafe =
      !isEnforcedPiUserSubsession ||
      (request.risk !== 'risky' &&
        !(
          gateEntry?.kind === 'tool' &&
          riskyRequest(gateEntry.toolKind, gateEntry.rawInput, request.shell)
        ))
    if (
      !blockedByStepPaths &&
      !held &&
      live.sessionAlwaysAllow &&
      !request.mustAsk &&
      live.routineScope === null &&
      (live.record.origin === 'task' ||
        live.record.origin === 'bot_work' ||
        live.record.origin === 'bot_main' ||
        (isEnforcedPiUserSubsession && !this.host.isReadOnlyOrPlanMode(live.id)) ||
        this.host.routineRunActive(live)) &&
      request.plan === undefined &&
      !request.elicitation &&
      !request.questions &&
      !request.nonBlocking &&
      !(gateEntry?.kind === 'tool' && gateEntry.question !== undefined) &&
      request.risk !== 'destructive' &&
      userGateRiskSafe
    ) {
      const allowOnce = request.options.find((option) => option.kind === 'allow_once')
      if (allowOnce) {
        const by =
          live.record.origin === 'routine'
            ? 'routine'
            : live.record.origin === 'bot_work' || live.record.origin === 'bot_main'
              ? 'bot'
              : live.record.origin === 'task'
                ? 'task'
                : undefined
        this.host.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: {
                optionId: allowOnce.id,
                kind: 'allow_once',
                ...(by ? { by } : {}),
              },
            },
          },
        ])
        this.host.touch(live.id)
        return Promise.resolve({ optionId: allowOnce.id })
      }
    }
    // Headless AutoFix sessions have no interactive UI prompt; anything outside their workspace
    // permission scope must be rejected immediately rather than hanging indefinitely.
    if (this.host.autoFixSessions.has(live.id)) {
      const deny = request.options.find((option) => option.kind === 'reject_once')
      this.host.emit(live, [
        {
          op: 'entry.update',
          id: request.toolEntryId,
          changes: {
            permission: null,
            permissionResult: deny
              ? { optionId: deny.id, kind: 'reject_once', by: 'task' }
              : 'cancelled',
          },
        },
      ])
      this.host.touch(live.id)
      return Promise.resolve(deny ? { optionId: deny.id } : 'cancelled')
    }
    // Nothing answered it so far, so it is the user's, unless a plugin they let approve did.
    const approvedByPlugin = this.host.pluginRequests.approval(live, request)
    if (approvedByPlugin) return Promise.resolve(approvedByPlugin)
    const requestId = `${this.requestPrefix}${++this.requestCounter}`
    const { elicitation } = request
    const plan = request.plan === undefined ? null : planRevision(live.thread, request.toolEntryId)
    const asked = live.thread.byId[request.toolEntryId]
    const heuristicRisky =
      asked?.kind === 'tool' && riskyRequest(asked.toolKind, asked.rawInput, request.shell)
    const computedRisk = request.risk ?? (heuristicRisky ? 'risky' : 'safe')
    const risky = computedRisk !== 'safe'
    const isPlainToolRequest =
      !request.questions &&
      plan === null &&
      !elicitation &&
      !request.nonBlocking &&
      !(asked?.kind === 'tool' && asked.question !== undefined)
    const sessionAllowAction =
      blockedByStepPaths || request.mustAsk
        ? null
        : resolveSessionAlwaysAllowAction({
            agentId: live.record.agentId,
            origin: live.record.origin,
            config: live.thread.session.config,
            hasRoutineScope: scopeActive,
            routineTurnEnded: live.routineTurnEnded && !this.host.routineRunActive(live),
            isAutoFix: this.host.autoFixSessions.has(live.id),
            isPlainToolRequest,
            toolKind: asked?.kind === 'tool' ? asked.toolKind : undefined,
            risk: computedRisk,
            heuristicRisky,
            options: request.options,
            allowFullAccess: this.host.allowsAgentFullAccess(live.record.agentId),
            ...(isEnforcedPiUserSubsession ? { hasEnforcedGate: true } : {}),
          })
    const allowOnceForSession = sessionAllowAction
      ? (request.options.find((option) => option.kind === 'allow_once') ?? null)
      : null
    let options = request.options
    if (sessionAllowAction && allowOnceForSession) {
      const modeChoiceName =
        sessionAllowAction.kind === 'mode'
          ? (live.thread.session.config
              .find((o) => o.id === sessionAllowAction.optionId)
              ?.choices?.find((c) => c.value === sessionAllowAction.value)?.name ??
            sessionAllowAction.value)
          : null
      const sessionOption: PermissionOption = {
        id: KETTU_ALLOW_SESSION_OPTION_ID,
        name: t('permission.allowSession'),
        kind: 'allow_always',
        description:
          modeChoiceName !== null
            ? t('permission.allowSessionMode', { mode: modeChoiceName })
            : t('permission.allowSessionDescription'),
      }
      const nextOptions = [...request.options]
      const allowIdx = nextOptions.findIndex((option) => option.kind === 'allow_once')
      if (allowIdx >= 0) nextOptions.splice(allowIdx + 1, 0, sessionOption)
      else nextOptions.unshift(sessionOption)
      options = nextOptions
    }
    const allowOnceForBotMcp =
      botMcpTool && live.record.bot && computedRisk !== 'destructive'
        ? (request.options.find((option) => option.kind === 'allow_once') ?? null)
        : null
    const offerBotMcpAllow = Boolean(botMcpTool && live.record.bot && allowOnceForBotMcp)
    if (botMcpTool && live.record.bot && allowOnceForBotMcp) {
      const botMcpOption: PermissionOption = {
        id: KETTU_ALLOW_BOT_MCP_OPTION_ID,
        name: t('permission.allowBotMcp'),
        kind: 'allow_always',
        description: t('permission.allowBotMcpDescription', {
          server: botMcpTool.server,
          tool: botMcpTool.tool,
        }),
      }
      // Drop persistent harness-side `allow_always` options on Bot MCP requests so persistent
      // authorization always routes through Kettu's revocable Bot grants instead of writing
      // unrevocable rules to external agent config files.
      const harness = harnessOf(live.record.agentId)
      const nextOptions = options.filter(
        (option) => !isPersistentHarnessAlwaysOption(harness, option),
      )
      const allowIdx = nextOptions.findIndex((option) => option.kind === 'allow_once')
      if (allowIdx >= 0) nextOptions.splice(allowIdx + 1, 0, botMcpOption)
      else nextOptions.unshift(botMcpOption)
      options = nextOptions
    }
    return new Promise<PermissionAnswer>((resolve, reject) => {
      const onAbort = (): void => {
        this.settlePermission(live, requestId, 'withdrawn', endOfAborted(live, this.host.stopped()))
        this.host.touch(live.id)
        reject(signal.reason)
      }
      const pending: PendingRequest = {
        requestId,
        toolEntryId: request.toolEntryId,
        options,
        ...(request.questions ? { questions: request.questions } : {}),
        plan: plan !== null,
        ...(elicitation ? { elicitation } : {}),
        outsideTurn: live.turn === null && !live.childRunning && !request.nonBlocking,
        nonBlocking: request.nonBlocking === true,
        heuristicRisky,
        ...(sessionAllowAction && allowOnceForSession
          ? { sessionAllow: { allowOnceId: allowOnceForSession.id, action: sessionAllowAction } }
          : {}),
        ...(botMcpTool && live.record.bot && allowOnceForBotMcp
          ? {
              botMcpAllow: {
                botId: live.record.bot.botId,
                server: botMcpTool.server,
                tool: botMcpTool.tool,
                allowOnceId: allowOnceForBotMcp.id,
              },
            }
          : {}),
        answer: (answer) => {
          signal.removeEventListener('abort', onAbort)
          resolve(answer)
        },
      }
      if (signal.aborted) {
        reject(signal.reason)
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      live.permissions.set(requestId, pending)
      const before = live.thread.byId[request.toolEntryId]
      const asksAgain = before?.kind === 'tool' && Boolean(before.questionEnd)
      if (
        plan &&
        this.host.leftOut(live) > 0 &&
        !reachesApprovedPlan(live.thread, request.toolEntryId)
      ) {
        void this.recountPlan(live, request.toolEntryId, requestId, plan)
      }
      this.host.emit(live, [
        {
          op: 'entry.update',
          id: request.toolEntryId,
          changes: {
            permission: {
              requestId,
              options,
              ...(request.questions ? { questions: request.questions } : {}),
              ...(request.questionsTogether ? { questionsTogether: true as const } : {}),
              ...(request.mustAsk ? { mustAsk: true as const } : {}),
              ...(plan ? { plan: { markdown: request.plan!, previous: plan.previous } } : {}),
              ...(elicitation ? { elicitation } : {}),
              risky,
              ...(request.risk ? { risk: request.risk } : {}),
              ...(request.reason ? { reason: request.reason } : {}),
              ...(request.autoReview ? { autoReview: request.autoReview } : {}),
              ...(offerBotMcpAllow && botMcpTool
                ? { mcpTool: { server: botMcpTool.server, tool: botMcpTool.tool } }
                : {}),
            },
            permissionResult: null,
            ...(asksAgain ? { questionEnd: null } : {}),
            ...(request.autoReview ? { autoReview: request.autoReview } : {}),
            ...(plan ? { planVersion: plan.version } : {}),
            ...(elicitation
              ? {
                  elicitation: {
                    server: elicitation.server,
                    kind: elicitation.kind,
                    ...(elicitation.kind === 'url' ? { url: elicitation.url } : {}),
                  },
                }
              : {}),
          },
        },
      ])
      const status = live.thread.session.status
      if (!request.nonBlocking && (status === 'running' || status === 'ready')) {
        this.host.update(live, {
          status: 'awaiting_permission',
          ...(live.thread.session.waitingBackground ? { waitingBackground: false } : {}),
        })
      }
      const entry = live.thread.byId[request.toolEntryId]
      const tool = entry?.kind === 'tool' ? entry : undefined
      if (tellsBotOfAsks(live.record)) {
        // Notify the owning Bot before broadcasting the summary so BotManager tracks the
        // permission synchronously before `onLocalSessionUpdate` observes `awaiting_permission`.
        const createdPermission = tool?.permission
        if (createdPermission) {
          const snapshot = this.host.buildBotWorkPermissionSnapshot(
            live,
            requestId,
            tool,
            createdPermission,
            botMcpTool,
          )
          if (snapshot) this.host.deps.botWorkPermissionRequested?.(snapshot)
        }
      }
      this.host.touch(live.id)
      this.host.updateBadge()
      rt.noteRoutineWait(this.host.deps.routine?.current, live, true)
      if (live.record.origin === 'routine' && !live.routineTurnEnded) {
        this.host.deps.routine?.current?.waiting(
          live.id,
          true,
          requestText(tool, workDir(live.record), request.questions),
        )
      } else if (live.record.origin === 'task' && this.host.deps.task?.current) {
        // A step's request needs the user as its task does, which says so once.
        this.host.deps.task.current.waiting(live.id, true)
      } else if (live.record.origin !== 'bot_work') {
        const folder = workDir(live.record)
        const optionId = allowOnceOption(tool, options, folder)
        const allow = options.find((option) => option.id === optionId)
        const deny = options.find((option) => option.kind === 'reject_once')
        const quick = liveQuickOptions(tool, options, request.questions, risky, folder)
        const diff = permissionDiffCounts(tool)
        const parts = requestParts(tool, folder, request.questions)
        this.host.deps.events.attention(
          live.id,
          'permission',
          this.host.titleOf(live),
          requestText(tool, folder, request.questions),
          {
            id: requestId,
            ...(allow ? { allow: { optionId: allow.id, name: allow.name } } : {}),
            ...(allow && deny ? { deny: { optionId: deny.id, name: deny.name } } : {}),
            ...(quick.actionKind ? { actionKind: quick.actionKind } : {}),
            ...(quick.quickOptions ? { quickOptions: quick.quickOptions } : {}),
            ...(diff.diffAdded !== undefined ? { diffAdded: diff.diffAdded } : {}),
            ...(diff.diffRemoved !== undefined ? { diffRemoved: diff.diffRemoved } : {}),
          },
          requestFacts(tool),
          parts ? { parts } : undefined,
        )
      }
    })
  }

  /** Clears one request with its result and settles the session's status. */
  settlePermission(
    live: Live,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
    end: QuestionEnd | null = null,
  ): void {
    const pending = live.permissions.get(requestId)
    if (!pending) return
    live.permissions.delete(requestId)
    const asked = live.thread.byId[pending.toolEntryId]
    const settled: Patch = {
      op: 'entry.update',
      id: pending.toolEntryId,
      changes: {
        permission: null,
        permissionResult: result,
        ...questionEndChange(asked, pending.questions !== undefined, end),
      },
    }
    if (asked) this.host.emit(live, [settled])
    else if (live.replaying) this.host.replays.note(live, [settled])
    this.stopWaiting(live)
    if (live.permissions.size === 0)
      rt.noteRoutineWait(this.host.deps.routine?.current, live, false)
    if (live.permissions.size === 0 && live.record.origin === 'routine') {
      this.host.deps.routine?.current?.waiting(live.id, false)
    }
    if (live.permissions.size === 0 && live.record.origin === 'task') {
      this.host.deps.task?.current?.waiting(live.id, false)
    }
    if (tellsBotOfAsks(live.record)) {
      this.host.deps.botWorkPermissionSettled?.(live.id, requestId, result)
    }
    this.host.updateBadge()
    this.host.idleReports.scheduleIdleCheck(live.id)
  }

  /**
   * Settles every pending request; after an exit the answer goes nowhere, but frees the handler.
   * `keepNonBlocking` leaves the requests no turn waits on, which a turn's end does not end.
   */
  clearPermissions(
    live: Live,
    result: 'cancelled' | 'withdrawn',
    keepNonBlocking = false,
    end: QuestionEnd | null = endOfAll(live, result, this.host.stopped()),
  ): void {
    for (const [requestId, pending] of [...live.permissions]) {
      if (keepNonBlocking && pending.nonBlocking) continue
      this.settlePermission(live, requestId, result, end)
      pending.answer('cancelled')
    }
    if (!keepNonBlocking && (live.closing || live.removing)) {
      for (const requestId of [...live.workRequests.keys()]) {
        this.host.settleBotWorkRequestEntry(live.id, requestId, 'withdrawn')
      }
    }
    // A new origin still waiting dies with the session's page: its card says it went unanswered.
    for (const [requestId, entryId] of [...live.origins]) {
      if (requestId.startsWith('device:')) {
        this.host.requestCards.settleDeviceAccess(live.id, entryId, 'timeout')
        continue
      }
      if (requestId.startsWith('surface:')) {
        this.host.requestCards.settleSurfaceAccess(live.id, entryId, 'timeout')
        continue
      }
      // A publish card waits its own time past the turn; put off when the session closes, it is
      // kept as a draft, as by Not now.
      if (requestId.startsWith('market:')) {
        if (keepNonBlocking) live.lateCards.add(entryId)
        else this.host.requestCards.settleMarket(live.id, entryId, { decision: 'ended' })
        continue
      }
      // A settings card ends with its turn, changing nothing.
      if (requestId.startsWith('settings:')) {
        this.host.requestCards.settleSettings(live.id, entryId, { decision: 'ended' })
        continue
      }
      // So does a Routine card.
      if (requestId.startsWith('routine:')) {
        this.host.requestCards.settleRoutine(live.id, entryId, { decision: 'ended' })
        continue
      }
      // And an MCP library card.
      if (requestId.startsWith('mcp:')) {
        this.host.requestCards.settleMcp(live.id, entryId, { decision: 'ended' })
        continue
      }
      // And an extension install/switch card.
      if (requestId.startsWith('extension:')) {
        this.host.requestCards.settleExtension(live.id, entryId, { decision: 'ended' })
        continue
      }
      // A Bot confirmation card waits its own time past the turn; closing or stopping the
      // session settles it as ended.
      if (requestId.startsWith('bot:')) {
        const entry = live.thread.byId[entryId]
        const expired = entry?.kind === 'bot_change' && this.host.now() >= entry.expiresAt
        if (keepNonBlocking && this.host.botWaits.has(live.id, entryId) && !expired) {
          live.lateCards.add(entryId)
        } else {
          this.host.settleBot(live.id, entryId, { decision: expired ? 'expired' : 'ended' })
        }
        continue
      }
      // A Bot target authorization card waits its own time past the turn; closing or stopping the
      // session settles it as ended without granting access.
      if (requestId.startsWith('bot-target:')) {
        if (keepNonBlocking && this.host.isActiveBotTargetWait(live, entryId)) {
          live.lateCards.add(entryId)
        } else {
          const entry = live.thread.byId[entryId]
          const decision: 'ended' | 'expired' =
            entry?.kind === 'bot_target_access' && this.host.now() >= entry.expiresAt
              ? 'expired'
              : 'ended'
          this.host.botTargets.settleBotTargetAccess(live.id, entryId, { decision })
        }
        continue
      }
      if (requestId.startsWith('bot-ssh:')) {
        if (keepNonBlocking) live.lateCards.add(entryId)
        else this.host.sshCards.settleBotSshAccess(live.id, entryId, { decision: 'ended' })
        continue
      }
      // End unanswered blocking GenUI cards when the turn finishes.
      if (requestId.startsWith('genui:')) {
        this.host.genUiCards.settleGenUi(live.id, entryId, { kind: 'ended' })
        continue
      }
      // Stopping or ending a turn cancels only blocking decisions; non-blocking decisions stay
      // waiting until answered, withdrawn by the agent, or the session is archived/deleted.
      if (requestId.startsWith('decision:')) {
        const entry = live.thread.byId[entryId]
        const isBlocking =
          this.host.decisionWaits.has(live.id, entryId) ||
          (entry?.kind === 'decision' && entry.blocking)
        if (isBlocking) {
          this.host.decisions.settleDecisionWait(live.id, entryId, { kind: 'ended' })
        }
        continue
      }
      // Managed SSH approval cards wait their own window past a normal turn end so the user can
      // still approve or deny if the agent ended its turn without retrying a `pending` wait.
      // Closing, stopping, or detaching the session (`keepNonBlocking === false`) settles them.
      if (requestId.startsWith('ssh-access:')) {
        const entry = live.thread.byId[entryId]
        const expired =
          entry?.kind === 'ssh_access' &&
          entry.expiresAt !== null &&
          this.host.now() >= entry.expiresAt
        if (
          keepNonBlocking &&
          this.host.sshAccessWaits.has(this.host.sshCards.sshWaitKey(live.id, entryId)) &&
          !expired
        ) {
          live.lateCards.add(entryId)
        } else {
          this.host.sshCards.settleSshAccessWait(live.id, entryId, {
            decision: expired ? 'expired' : 'ended',
          })
        }
        continue
      }
      if (requestId.startsWith('ssh-exec:')) {
        const entry = live.thread.byId[entryId]
        const expired =
          entry?.kind === 'ssh_exec' &&
          entry.expiresAt !== null &&
          this.host.now() >= entry.expiresAt
        if (
          keepNonBlocking &&
          this.host.sshExecWaits.has(this.host.sshCards.sshWaitKey(live.id, entryId)) &&
          !expired
        ) {
          live.lateCards.add(entryId)
        } else {
          this.host.sshCards.settleSshExecWait(live.id, entryId, {
            decision: expired ? 'expired' : 'ended',
          })
        }
        continue
      }
      if (requestId.startsWith('ssh-rollout:')) {
        const entry = live.thread.byId[entryId]
        const expired =
          entry?.kind === 'ssh_exec' &&
          entry.expiresAt !== null &&
          this.host.now() >= entry.expiresAt
        if (
          keepNonBlocking &&
          this.host.sshRolloutWaits.has(this.host.sshCards.sshWaitKey(live.id, entryId)) &&
          !expired
        ) {
          live.lateCards.add(entryId)
        } else {
          this.host.sshCards.settleSshRolloutWait(live.id, entryId, {
            decision: expired ? 'expired' : 'ended',
          })
        }
        continue
      }
      live.origins.delete(requestId)
      this.host.originRequests.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'browser_origin' && entry.decision === null) {
        this.host.emit(live, [
          { op: 'entry.update', id: entryId, changes: { decision: 'timeout' } },
        ])
      }
    }
    // A step the agent asked for ends with its turn.
    if (live.ask) this.host.controlAskSettled(live.id, 'ended')
    // So does a first use of an app: the call that asked has no agent left to answer.
    for (const [requestId, entryId] of [...live.apps]) {
      live.apps.delete(requestId)
      this.host.appRequests.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'computer_app' && entry.decision === null) {
        this.host.emit(live, [
          { op: 'entry.update', id: entryId, changes: { decision: 'timeout' } },
        ])
      }
    }
    // And a setup: its call has no agent left to go on for.
    for (const [requestId, entryId] of [...live.setups]) {
      live.setups.delete(requestId)
      this.host.setupRequests.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'computer_setup' && entry.outcome === null) {
        this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome: 'timeout' } }])
      }
    }
    // And blocking macOS file access requests: stopping or ending the turn counts as declined.
    if (live.fileAccessRequests.size > 0) {
      this.host.deps.fileAccess?.stopped?.(live.id)
    }
    for (const [requestId, entryId] of [...live.fileAccessRequests]) {
      live.fileAccessRequests.delete(requestId)
      this.host.fileAccessWaitMap.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'file_access' && entry.source === 'tool' && entry.outcome === null) {
        this.host.emit(live, [
          { op: 'entry.update', id: entryId, changes: { outcome: 'declined' } },
        ])
      }
    }
    for (const [, resolve] of this.host.decisionWaits.takeSession(live.id)) {
      resolve({ kind: 'ended' })
    }
    if (!keepNonBlocking) {
      // 兜底收敛未在 origins 中登记的孤儿 bot_target_access 卡片。
      this.host.botTargets.reconcileBotTargetAccess(live, {
        force: 'ended',
        notify: false,
        persistNow: false,
      })
    }
    this.stopWaiting(live)
    this.host.updateBadge()
  }

  /** Once no request or new site waits for the user, the session goes back to its turn or rests. */
  stopWaiting(live: Live): void {
    if (this.host.blockingWaitingCount(live) > 0) return
    if (live.thread.session.status !== 'awaiting_permission') {
      if (this.host.waitingCountOf(live) === 0) this.host.refreshRelease(live)
      return
    }
    const nextStatus: SessionStatus = live.turn || live.childRunning ? 'running' : 'ready'
    this.host.update(live, { status: nextStatus })
    if (nextStatus === 'running') {
      if (this.host.hasQueuedWake(live) && this.host.canWakeInterruptible(live)) {
        void this.host.drainInterruptibleWait(live)
      }
      if (
        live.pendingInterSession.length > 0 &&
        this.host.canSteerInterSession(live) &&
        !this.host.shouldPrioritizeUserQueueOverInterSession(live)
      ) {
        this.host.scheduleInterSessionDelivery(live, true)
      }
    }
  }

  respond(
    sessionId: string,
    requestId: string,
    answer:
      { optionId: string; note?: string } | { answers: QuestionAnswer[] } | { values: FormValues },
    device?: FromDevice,
    relayed?: PermissionRelay,
    options?: { remoteBotMcpPersisted?: boolean },
  ): void | Promise<void> {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const workReq = live?.workRequests.get(requestId)
    if (live && workReq) {
      if (!this.host.deps.botWorkRequestAnswered)
        throw notFound(t('session.waiting.permission.gone'))
      return this.host.deps
        .botWorkRequestAnswered(sessionId, requestId, answer, device)
        .then((result) => {
          this.host.settleBotWorkRequestEntry(sessionId, requestId, result)
          live.answered.set(requestId, device ?? null)
          if (live.answered.size > ANSWERS_KEPT) {
            live.answered.delete(live.answered.keys().next().value!)
          }
        })
    }
    const pending = live?.permissions.get(requestId)
    if (live && !pending && live.answered.has(requestId)) {
      throw new HostError('not_found', t('session.waiting.permission.answered'), {
        reason: ALREADY_ANSWERED,
        device: live.answered.get(requestId) ?? null,
      })
    }
    if (!live || !pending) throw this.host.decisions.requestGone(sessionId, requestId)
    let result: Exclude<NonNullable<ToolEntry['permissionResult']>, string>
    let given: PermissionAnswer
    const form = pending.elicitation?.kind === 'form' ? pending.elicitation : null
    let sessionAllow: PendingRequest['sessionAllow']
    let botMcpAllow: PendingRequest['botMcpAllow']
    if ('answers' in answer) {
      if (!pending.questions) throw invalidParams(`Request ${requestId} asks no questions`)
      result = questionsResult(pending.questions, answer.answers, device)
      given = answer
    } else if ('values' in answer) {
      const submit = pending.options.find((o) => o.kind === 'allow_once')
      if (!form || !submit) throw invalidParams(`Request ${requestId} holds no form`)
      const values = checkedValues(form.fields, answer.values)
      result = {
        optionId: submit.id,
        kind: submit.kind,
        fields: answeredFields(form.fields, values),
        ...(device ? { device } : {}),
      }
      given = { values }
    } else {
      const { optionId } = answer
      const option = pending.options.find((o) => o.id === optionId)
      if (!option) throw invalidParams(`${optionId} is not an option of request ${requestId}`)
      if (answer.note !== undefined && !option.note) {
        throw invalidParams(`${optionId} of request ${requestId} takes no note`)
      }
      // A form is submitted with its values, which an option alone does not carry.
      if (form && (option.kind === 'allow_once' || option.kind === 'allow_always')) {
        throw invalidParams(`Request ${requestId} takes the form's values`)
      }
      const note = answer.note?.trim() || undefined
      const tool = live.thread.byId[pending.toolEntryId]
      // A question's answer is what the card shows once answered, and a plan's the mode it builds
      // in; a permission's kind says enough.
      const answered = tool?.kind === 'tool' && tool.question !== undefined
      const named = pending.plan || (answered && option.kind !== 'reject_once')
      result = {
        optionId,
        kind: option.kind,
        ...(named ? { name: option.name } : {}),
        ...(note ? { note } : {}),
        ...(device ? { device } : {}),
        ...(relayed ? { relayed: { plugin: relayed.plugin, from: relayed.from } } : {}),
      }
      if (optionId === KETTU_ALLOW_SESSION_OPTION_ID && pending.sessionAllow) {
        sessionAllow = pending.sessionAllow
        given = { optionId: pending.sessionAllow.allowOnceId }
      } else if (optionId === KETTU_ALLOW_BOT_MCP_OPTION_ID && pending.botMcpAllow) {
        botMcpAllow = pending.botMcpAllow
        given = { optionId: pending.botMcpAllow.allowOnceId }
      } else {
        given = note ? { optionId, note } : { optionId }
      }
    }
    // Allowing something for good, or a plan that goes on in another mode, outlasts this turn. A
    // tool allowed for the whole Bot is a grant of its own and changes nothing here.
    if (
      !botMcpAllow &&
      (result.kind === 'allow_always' ||
        sessionAllow ||
        (pending.plan && result.kind !== 'reject_once'))
    ) {
      this.host.noteOwnerWidened(live)
    }
    this.settlePermission(live, requestId, result)
    live.answered.set(requestId, device ?? null)
    if (live.answered.size > ANSWERS_KEPT) {
      live.answered.delete(live.answered.keys().next().value!)
    }
    if (sessionAllow?.action.kind === 'gate') {
      live.sessionAlwaysAllow = true
      live.record.sessionAlwaysAllow = true
      this.host.save(live)
      pending.answer(given)
      this.host.fullAccess.allowPendingForSessionGate(live)
      if (pending.outsideTurn) this.afterAnswer(live)
      if (live.pendingInterSession.length > 0 && this.host.blockingWaitingCount(live) === 0) {
        this.host.scheduleInterSessionDelivery(live, true)
      }
      this.host.touch(live.id)
      return
    }
    if (sessionAllow?.action.kind === 'mode') {
      const { optionId: modeOptionId, value: targetMode } = sessionAllow.action
      const fallbackAllowOnceId = sessionAllow.allowOnceId
      const opts = { remember: false, byOwner: true } as const
      return this.host
        .setConfigOptionInternal(live.id, modeOptionId, targetMode, opts)
        .then(() => {
          if (isFullAccessMode(targetMode, live.record.agentId)) live.startedMode = null
        })
        .catch((error: unknown) => {
          this.host.deps.diagnostics.log(
            'warn',
            `Session ${live.id} could not switch mode to ${targetMode} for session always-allow: ${agentError(error).message}`,
          )
          // Reflect truthfully on the folded card that only this single request was allowed.
          if (this.host.live.get(live.id) === live) {
            this.host.emit(live, [
              {
                op: 'entry.update',
                id: pending.toolEntryId,
                changes: {
                  permissionResult: {
                    ...result,
                    optionId: fallbackAllowOnceId,
                    kind: 'allow_once',
                  },
                },
              },
            ])
          }
        })
        .finally(() => {
          pending.answer(given)
          if (pending.outsideTurn) this.afterAnswer(live)
          if (live.pendingInterSession.length > 0 && this.host.blockingWaitingCount(live) === 0) {
            this.host.scheduleInterSessionDelivery(live, true)
          }
          this.host.touch(live.id)
        })
    }
    if (botMcpAllow) {
      const { botId, server, tool, allowOnceId } = botMcpAllow
      const rollbackToAllowOnce = (): void => {
        // Reflect truthfully on the folded card that only this single request was allowed.
        if (this.host.live.get(live.id) === live) {
          this.host.emit(live, [
            {
              op: 'entry.update',
              id: pending.toolEntryId,
              changes: {
                permissionResult: {
                  ...result,
                  optionId: allowOnceId,
                  kind: 'allow_once',
                },
              },
            },
          ])
        }
      }
      if (live.record.bot?.homeHostId != null) {
        // A remote worker host never writes Bot grants into a local/replica Bot; Home Host owns
        // `bot.json` and persists before calling `sessions.toolRespondPermission` (`respondFromBot`).
        if (!options?.remoteBotMcpPersisted) {
          this.host.deps.diagnostics.log(
            'warn',
            `Session ${live.id} could not persist Bot MCP tool grant ${server} · ${tool} for remote Bot ${botId}: answer did not originate from the Bot's Home Host`,
          )
          rollbackToAllowOnce()
        }
      } else if (!this.host.deps.grantBotMcpTool) {
        this.host.deps.diagnostics.log(
          'warn',
          `Session ${live.id} could not persist Bot MCP tool grant ${server} · ${tool} for ${botId}: Bot grant store is unavailable`,
        )
        rollbackToAllowOnce()
      } else {
        return Promise.resolve(this.host.deps.grantBotMcpTool(botId, server, tool))
          .then(
            (granted) => {
              if (granted === false) {
                this.host.deps.diagnostics.log(
                  'warn',
                  `Session ${live.id} could not persist Bot MCP tool grant ${server} · ${tool} for ${botId}: Bot was not found`,
                )
                rollbackToAllowOnce()
              }
            },
            (error: unknown) => {
              this.host.deps.diagnostics.log(
                'warn',
                `Session ${live.id} could not persist Bot MCP tool grant ${server} · ${tool} for ${botId}: ${agentError(error).message}`,
              )
              rollbackToAllowOnce()
            },
          )
          .finally(() => {
            pending.answer(given)
            if (pending.outsideTurn) this.afterAnswer(live)
            if (live.pendingInterSession.length > 0 && this.host.blockingWaitingCount(live) === 0) {
              this.host.scheduleInterSessionDelivery(live, true)
            }
            this.host.touch(live.id)
          })
      }
    }
    pending.answer(given)
    if (pending.outsideTurn) this.afterAnswer(live)
    if (live.pendingInterSession.length > 0 && this.host.blockingWaitingCount(live) === 0) {
      this.host.scheduleInterSessionDelivery(live, true)
    }
    this.host.touch(live.id)
  }

  /**
   * Reconciles stale entries in `live.permissions` whose underlying tool entry has already settled
   * (for example, a completed `request_user_input` returning `{ answers: {} }` or an answered
   * async question) so `awaiting_permission` and workflow `asking` cannot remain stuck.
   */
  reconcileSettledPermissions(live: Live, onlyToolEntryIds?: ReadonlySet<string>): boolean {
    // History going in says nothing of a request that waits; the end of the replay asks again.
    if (live.replaying) return false
    let changed = false
    for (const [requestId, pending] of [...live.permissions]) {
      if (onlyToolEntryIds && !onlyToolEntryIds.has(pending.toolEntryId)) continue
      const entry = live.thread.byId[pending.toolEntryId]
      if (!entry || entry.kind !== 'tool') continue
      const terminalStatus =
        entry.status === 'completed' || entry.status === 'failed' || entry.status === 'cancelled'
      const isQuestionEntry =
        pending.questions !== undefined ||
        entry.question !== undefined ||
        /\brequest_user_input(?:_async)?\b/i.test(entry.title)
      const resultText = entry.content
        .map((item) => (item.type === 'markdown' ? item.markdown : ''))
        .filter((text) => text.trim() !== '')
        .join('\n')
      const settledAnswers =
        !pending.nonBlocking && isQuestionEntry && hasSettledAnswersPayload(resultText)
      // Out-of-turn plan approvals (such as Codex and Antigravity proposed plans) are asked on
      // an already-completed plan tool entry after the planning turn ends, so `completed` alone
      // must not withdraw the pending approval card.
      const completedBeforeAsk = pending.plan && pending.outsideTurn && entry.status === 'completed'
      const alreadySettled =
        entry.permissionResult !== null ||
        (!pending.nonBlocking && !completedBeforeAsk && (terminalStatus || settledAnswers))
      if (!alreadySettled) continue
      const emptyQuestionSettlement =
        pending.questions !== undefined && (entry.status === 'completed' || settledAnswers)
      const result: NonNullable<ToolEntry['permissionResult']> =
        entry.permissionResult ??
        (emptyQuestionSettlement ? questionsResult(pending.questions!, []) : 'withdrawn')
      const statusUpdate =
        entry.status === 'pending' && settledAnswers ? { status: 'completed' as const } : {}
      live.permissions.delete(requestId)
      this.host.emit(live, [
        {
          op: 'entry.update',
          id: pending.toolEntryId,
          changes: {
            permission: null,
            permissionResult: result,
            ...statusUpdate,
          },
        },
      ])
      this.stopWaiting(live)
      if (live.permissions.size === 0 && live.record.origin === 'routine') {
        this.host.deps.routine?.current?.waiting(live.id, false)
      }
      if (live.permissions.size === 0 && live.record.origin === 'task') {
        this.host.deps.task?.current?.waiting(live.id, false)
      }
      if (tellsBotOfAsks(live.record)) {
        this.host.deps.botWorkPermissionSettled?.(live.id, requestId, result)
      }
      this.host.updateBadge()
      pending.answer(emptyQuestionSettlement ? { answers: [] } : 'cancelled')
      changed = true
    }
    return changed
  }

  /** Lists live pending permission/question requests for asking reconciliation and diagnostics. */
  pendingRequests(sessionId: string): PendingSessionRequest[] {
    const live = this.host.live.get(sessionId)
    if (!live) return []
    this.reconcileSettledPermissions(live)
    const out: PendingSessionRequest[] = []
    for (const [requestId, pending] of live.permissions) {
      const entry = live.thread.byId[pending.toolEntryId]
      const tool = entry?.kind === 'tool' ? entry : undefined
      const summary =
        pending.questions?.[0]?.question?.trim() ||
        tool?.question?.trim() ||
        tool?.title?.trim() ||
        undefined
      out.push({
        id: requestId,
        entryId: pending.toolEntryId,
        ...(summary ? { summary } : {}),
        ...(pending.nonBlocking ? { nonBlocking: true } : {}),
      })
    }
    return out
  }

  /** 判断会话内存中是否仍有挂起的待答权限/提问卡片（供工作流引擎强对账 round.asking）。 */
  hasPending(sessionId: string): boolean {
    return this.pendingRequests(sessionId).length > 0
  }

  /**
   * Withdraws pending requests that outlast a turn (non-blocking requests, or any request left
   * open while idle) so a finished or stopped workflow step never stays held waiting and cannot be
   * woken by a stale card.
   */
  withdrawPending(sessionId: string): void {
    const live = this.host.live.get(sessionId)
    if (!live) return
    const idle = live.turn === null
    let changed = false
    for (const [requestId, pending] of [...live.permissions]) {
      if (!pending.nonBlocking && !idle) continue
      this.settlePermission(live, requestId, 'withdrawn')
      pending.answer('cancelled')
      changed = true
    }
    const { queue } = live.thread.session
    const stale = queue.filter((item) => live.kettuQueued.get(item.id)?.due?.() === false)
    if (stale.length > 0) {
      const staleIds = new Set(stale.map((item) => item.id))
      const kept = queue.filter((item) => !staleIds.has(item.id))
      for (const item of stale) {
        this.host.cancelPreparingSteer(live, item.id)
        live.queuedBy.delete(item.id)
        live.queuedLanguages.delete(item.id)
        const meta = live.kettuQueued.get(item.id)
        live.kettuQueued.delete(item.id)
        meta?.onDropped?.()
      }
      this.host.update(live, { queue: kept, ...(kept.length === 0 ? { queuePaused: false } : {}) })
      changed = true
    }
    if (changed) {
      this.host.persist(live)
      this.host.touch(live.id)
    }
  }

  /**
   * Answers a request on the user's behalf from a plugin's channel, by the path of their click but
   * only with allow once or deny of a plain permission request: never a question, a plan, a form
   * or anything that lasts.
   */
  relayPermission(
    sessionId: string,
    requestId: string,
    optionId: string,
    relay: PermissionRelay,
  ): void {
    this.host.recordOf(sessionId)
    const pending = this.host.live.get(sessionId)?.permissions.get(requestId)
    if (pending) {
      const option = pending.options.find((o) => o.id === optionId)
      const plain = !pending.questions && !pending.plan && !pending.elicitation
      if (!plain || (option?.kind !== 'allow_once' && option?.kind !== 'reject_once')) {
        throw new HostError('restricted', t('session.waiting.permission.notRelayable'))
      }
    }
    this.respond(sessionId, requestId, { optionId }, undefined, relay)
  }

  /**
   * After a request no turn waited on is answered, the queue goes on as after a turn, once the
   * agent had the chance to start one with the answer.
   */
  afterAnswer(live: Live): void {
    setTimeout(() => {
      if (this.host.stopped() || this.host.live.get(live.id) !== live || live.turn || live.closing)
        return
      this.host.drainQueue(live)
    }, 0)
  }

  /**
   * A message the agent's connection sends as the user's own, such as the note that sends a plan
   * back: at once when the session can start a turn, ahead of a waiting queue since it is the
   * answer the user just gave; behind the queue while a turn runs, unless `now` sends it into
   * that turn, as an answer an agent waits for must be.
   */
  sendForUser(live: Live, text: string, options?: { approval?: true; now?: true }): void {
    if (!this.host.isLiveCurrent(live.id, live) || this.host.isTeardownPending(live.id)) return
    const approval = options?.approval
    const content: UserContent[] = [{ type: 'text', text }]
    const { status, queue } = live.thread.session
    const busyTransition = this.host.hasActiveTransition(live)
    if (canSend(status) && !busyTransition && !this.host.waitsForWorktree(live)) {
      this.host.sendPrompt(live, content, undefined, undefined, undefined, approval)
      return
    }
    if (!canSend(status) && status !== 'running' && status !== 'awaiting_permission') {
      this.host.deps.diagnostics.log(
        'warn',
        `Session ${live.id} could not take a message: ${status}`,
      )
      return
    }
    const item = {
      id: randomUUID(),
      content,
      at: this.host.now(),
      ...(approval ? { approval } : {}),
    }
    this.host.update(live, { queue: [...queue, item] })
    this.host.persist(live)
    this.host.touch(live.id)
    if (approval && live.record.origin === 'task') {
      this.host.deps.task?.current?.turnStarted(live.id, { byUser: false })
    }
    if (!options?.now || busyTransition || !live.turn || live.turn.ended) {
      if (queue.length === 0 && !live.thread.session.queuePaused && this.host.canAutoSteer(live)) {
        void this.host.drainWaitingQueue(live)
      }
      return
    }
    // A turn that cannot take it leaves the message in the queue, which goes when the turn ends.
    this.host.steerItem(live, item.id).catch((error: unknown) => {
      this.host.deps.diagnostics.log(
        'warn',
        `Session ${live.id} kept a message queued: ${String(error)}`,
      )
    })
  }
}
