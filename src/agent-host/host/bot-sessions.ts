// What the Bots ask of the sessions, and how Bot session actions reach the host.

import { workerOfSummary } from '@shared/bot-worker'
import type { Platform } from '@shared/platform'
import type { BotSessionBridge } from '../bots/manager-deps'
import { resultsSinceMessage } from '../bots/routine-results'
import { spaceHold } from '../bots/temp-rounds'
import { workStateOf } from '../bots/work-state'
import type { AgentInboxStore } from '../inbox/store'
import type { SessionManager } from '../sessions'
import type { HostInboxController } from './inbox-controller'

export interface BotSessionsDeps {
  sessions: SessionManager
  inboxController: HostInboxController
  agentInbox: AgentInboxStore
  ready: () => Promise<void>
  revokeMedia: (sessionId: string) => void
  platform: Platform
}

export function botSessions({
  sessions,
  inboxController,
  agentInbox,
  ready,
  revokeMedia,
  platform,
}: BotSessionsDeps): BotSessionBridge {
  return {
    createMainSession: (params) => sessions.createBotMainSession(params),
    attach: (sessionId) => sessions.attachEarly(sessionId),
    sessionOfAgent: (agentId, id) => sessions.sessionOfAgent(agentId, id),
    prepareMainSession: (params, portId) => sessions.prepareBotMainSession(params, portId),
    discardPreparedBotSession: (botId, portId, preparedId) =>
      sessions.discardPreparedBotSession(botId, portId, preparedId),
    dropPreparedForBot: (botId) => sessions.dropPreparedForBot(botId),
    listCommands: (params) => sessions.listCommandsForFolder(params),
    holdOpening: (sessionId) => sessions.holdBotMainOpening(sessionId),
    releaseOpeningHold: (sessionId) => sessions.releaseBotMainOpening(sessionId),
    botMainSessions: (botId) => sessions.botMainSessions(botId),
    chatSessionState: (sessionId, botId) => sessions.botChatState(sessionId, botId),
    restoreBotChat: (sessionId) => sessions.restoreBotChat(sessionId),
    setBotChatLevel: (sessionId, level) => sessions.setBotChatLevel(sessionId, level),
    capBotChat: (sessionId) => sessions.capBotChat(sessionId),
    lowerBotWork: (sessionId, level) => sessions.lowerBotWork(sessionId, level),
    sessionTitle: (sessionId) =>
      sessions.has(sessionId) ? sessions.summary(sessionId).title : null,
    renameSession: (sessionId, title) => sessions.rename(sessionId, title),
    botToolsChanged: () => sessions.botToolsChanged(),
    createWorkSession: async (params) => {
      if (params.worktree || params.level !== 'read') await ready()
      return sessions.createBotWorkSession(params)
    },
    workAsked: (requestId, sessionId) =>
      sessions.followedBrowser.workStarted(requestId, { sessionId }),
    noteWorkDelegated: (sessionId) => sessions.noteTurnDelegatedWork(sessionId),
    sendMessage: async (sessionId, content, options) => {
      const { portId, device, ...queueOptions } = options ?? {}
      let sent = true
      if (options?.isStillValid) queueOptions.isStillValid = () => (sent = options.isStillValid!())
      await sessions.queue(
        sessionId,
        content,
        portId,
        device,
        undefined,
        Object.keys(queueOptions).length > 0 ? queueOptions : undefined,
      )
      if (!sent) return false
    },
    sendFromTool: (sessionId, text, from, now) => sessions.sendFromTool(sessionId, text, from, now),
    markBotContextDirty: (sessionId) => sessions.markBotContextDirty(sessionId),
    starterRank: (sessionId) => (sessions.has(sessionId) ? sessions.starterRank(sessionId) : null),
    nativeCallerLevel: (sessionId) =>
      sessions.has(sessionId) ? sessions.nativeCallerLevel(sessionId) : null,
    pluginCeiling: (id, agentId) => sessions.steering.ceiling(id, agentId, null),
    botRefOf: (sessionId) => sessions.botRefOf(sessionId),
    botWorkVisibility: (sessionId) => {
      if (!sessions.has(sessionId)) return null
      const summary = sessions.summary(sessionId)
      return summary.origin === 'bot_work' ? sessions.botWorkVisibilityOf(summary) : null
    },
    syncBotModelOptions: (sessionId, changes) => sessions.syncBotModelOptions(sessionId, changes),
    addNotice: (sessionId, notice) => sessions.addBotNotice(sessionId, notice),
    addBotEvent: (sessionId, event) => sessions.addBotEvent(sessionId, event),
    refreshRelease: (sessionId) => sessions.refreshSessionRelease(sessionId),
    readLatestReply: (sessionId) => sessions.lastReply(sessionId),
    chatTurn: (sessionId) => sessions.chatTurn(sessionId),
    openThread: (sessionId) => sessions.openThread(sessionId),
    sessionAgent: (sessionId) => sessions.sessionAgent(sessionId),
    sessionAgentName: (sessionId) => sessions.agentName(sessionId),
    endedEmpty: (sessionId) => sessions.endedEmpty(sessionId),
    turnLevel: (sessionId) => sessions.turnLevel(sessionId),
    turnOrigin: (sessionId) => sessions.turnOrigin(sessionId),
    turnRole: (sessionId) => sessions.turnRole(sessionId),
    addChannelReplyEntry: (sessionId, draft) => sessions.addBotChannelReplyEntry(sessionId, draft),
    updateChannelReplyEntry: (sessionId, entryId, changes) =>
      sessions.updateBotChannelReplyEntry(sessionId, entryId, changes),
    routineResults: async (sessionId) =>
      resultsSinceMessage((await sessions.snapshot(sessionId)).entries),
    botChatIdOf: (sessionId) => sessions.botChatIdOf(sessionId),
    folderOf: (sessionId) => sessions.folderOf(sessionId),
    archiveSession: (sessionId, opts) =>
      opts?.summary
        ? inboxController.archiveWithBotWorkSummary(sessionId, opts.summary, (inboxItemId) =>
            sessions.archive(sessionId, true, { autoArchive: { inboxItemId } }),
          )
        : sessions.archive(sessionId, true),
    resolveWorkAutoInbox: (sessionIds, options) => {
      agentInbox.resolveOpenForSessions(sessionIds, {
        kinds: ['report', 'failed'],
        autoGeneratedOnly: true,
        ...(options ? { label: options.label, outcome: options.outcome } : {}),
      })
    },
    deleteSession: async (sessionId) => {
      await sessions.delete(sessionId)
      revokeMedia(sessionId)
    },
    cancelSession: (sessionId) => sessions.cancel(sessionId, { byUser: false }),
    cancelContinue: async (sessionId) => {
      if (sessions.has(sessionId)) await sessions.cancelContinue(sessionId)
    },
    stopSession: async (sessionId) => {
      await sessions.stopFromTool(sessionId)
    },
    deliverReport: (...args) => sessions.deliverBotReport(...args),
    showReport: (sessionId, text, from) => sessions.showBotReport(sessionId, text, from),
    dropPendingReports: (sessionId, stoppedSessionIds, hostId) =>
      sessions.dropPendingReports(sessionId, new Set(stoppedSessionIds), hostId ?? null),
    deleteBotSessions: async (botId) => {
      const deleted = await sessions.deleteBotSessions(botId)
      for (const sessionId of deleted) {
        revokeMedia(sessionId)
      }
      return deleted
    },
    deleteBotWorkSession: async (sessionId) => {
      await sessions.deleteBotWorkSession(sessionId)
      revokeMedia(sessionId)
    },
    isWorkSessionActive: (sessionId) => sessions.isWorkSessionActive(sessionId),
    hasRunningWork: (sessionId) => sessions.runningWork([sessionId]).length > 0,
    spaceHold: (botId, folders) => spaceHold(sessions, botId, folders, platform),
    syncBotIdentity: (botId, identity) => {
      sessions.syncBotIdentity(botId, identity)
    },
    movedChats: () => sessions.movedChats,
    rebindBotSessionsHome: async (botId, hostId, leaving) => {
      const deleted = await sessions.rebindBotSessionsHome(botId, hostId, leaving)
      for (const sessionId of deleted) {
        revokeMedia(sessionId)
      }
      return deleted
    },
    releaseBotSessions: async (botId, spaceDir) => {
      const deleted = await sessions.releaseBotSessions(botId, spaceDir)
      for (const sessionId of deleted) {
        revokeMedia(sessionId)
      }
      return deleted
    },
    botChatTurns: (botId) => sessions.botChatTurns(botId),
    detachSession: (sessionId) => sessions.detachAfterTeardown(sessionId),
    cameThroughChannel: (sessionId) => sessions.cameThroughChannel(sessionId),
    copyBotWorkSession: (sessionId) => sessions.copyBotWorkSession(sessionId),
    addBotWorkRequestEntry: (mainSessionId, entry) =>
      sessions.addBotWorkRequestEntry(mainSessionId, entry),
    settleBotWorkRequestEntry: (mainSessionId, requestId, result) =>
      sessions.settleBotWorkRequestEntry(mainSessionId, requestId, result),
    mirrorComputerAppToBotMain: (mainSessionId, requestId, app, workSessionId, workSessionTitle) =>
      sessions.mirrorComputerAppToBotMain(
        mainSessionId,
        requestId,
        app,
        workSessionId,
        workSessionTitle,
      ),
    mirrorComputerSetupToBotMain: (
      mainSessionId,
      requestId,
      steps,
      workSessionId,
      workSessionTitle,
    ) =>
      sessions.mirrorComputerSetupToBotMain(
        mainSessionId,
        requestId,
        steps,
        workSessionId,
        workSessionTitle,
      ),
    respondWorkPermission: (workSessionId, requestId, answer, device) =>
      sessions.respondFromBot(workSessionId, requestId, answer, device),
    pendingWorkPermissions: (workSessionId) => sessions.pendingWorkPermissions(workSessionId),
    countBotWorkSessions: (botId) => sessions.countBotWorkSessions(botId),
    countBotMainSessions: (botId) => sessions.countBotMainSessions(botId),
    isBotMainNonEmpty: (sessionId) => sessions.isBotMainNonEmpty(sessionId),
    hasActiveMainSession: (sessionId, botId) => {
      if (!sessions.has(sessionId)) return false
      const summary = sessions.summary(sessionId)
      return (
        summary.origin === 'bot_main' && summary.archivedAt === null && summary.bot?.botId === botId
      )
    },
    isSessionRunning: (sessionId) => sessions.isSessionWorking(sessionId),
    isMarkedUnread: (sessionId) => sessions.isMarkedUnread(sessionId),
    workActivity: (sessionId) => sessions.workActivity(sessionId),
    sessionHoldReason: (sessionId) => sessions.sessionHoldReason(sessionId),
    isSessionWaiting: (sessionId) => sessions.isSessionWaiting(sessionId),
    isChatDirectlyWaiting: (sessionId) => sessions.isChatDirectlyWaiting(sessionId),
    ...sessions.runningTurns.forBots,
    workState: (sessionId) => {
      if (!sessions.has(sessionId)) return null
      const summary = sessions.summary(sessionId)
      return {
        ...workStateOf(summary),
        ...workerOfSummary(summary),
        ...(summary.botOutsideOnly ? { outsideOnly: true as const } : {}),
        ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
        ...(summary.pinnedAt !== null ? { pinnedAt: summary.pinnedAt } : {}),
        ...(summary.interrupted ? { interrupted: summary.interrupted } : {}),
      }
    },
    isSessionInFront: (sessionId) => sessions.showing(sessionId).length > 0,
    shownChanged: (sessionId) => sessions.syncShown(sessionId),
    markRead: (sessionId) => sessions.noteSeen(sessionId),
    opened: (sessionId) => sessions.noteOpened(sessionId),
    messaged: (sessionId) => sessions.dropUnreadMark(sessionId),
    countWorkingSessions: () => sessions.countWorkingSessions(),
    upsertReceiptJob: (sessionId, botId, job) =>
      sessions.upsertBotReceiptJob(sessionId, botId, job),
    upsertRequestCard: (sessionId, draft, adds) =>
      sessions.upsertBotRequestCard(sessionId, draft, adds),
    pendingTargetAsks: (botId) => sessions.pendingBotTargetAsks(botId),
    botWorkChange: (sessionId) => sessions.botWorkChange(sessionId),
    worktreeState: (sessionId) => sessions.worktreeState(sessionId),
    isBotWorktreeMerged: (sessionId) => sessions.isBotWorktreeMerged(sessionId),
    recheckExternallyRemovedBotWorktree: (sessionId, options) =>
      sessions.recheckExternallyRemovedBotWorktree(sessionId, options),
    removeBotWorktree: (sessionId, why, options) =>
      sessions.removeBotWorktree(sessionId, why, options),
    addHandoffEntry: (sessionId, params) => sessions.addBotHandoffEntry(sessionId, params),
    updateHandoffEntry: (sessionId, entryId, changes) =>
      sessions.updateBotHandoffEntry(sessionId, entryId, changes),
  }
}
