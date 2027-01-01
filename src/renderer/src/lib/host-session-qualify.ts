// Inbound remote session-ID qualification helpers extracted from `host.ts`.
// Remote hosts always send raw host-native session IDs on the wire; this module rewrites every
// remote session ID field at the renderer ingress boundary to `kettu-host:<hostId>:<rawId>` so
// duplicate session UUIDs across paired computers never collide in renderer stores or UI.

import { isPluginStarter } from '@shared/plugin-starter'
import { hostOfSessionKey, rawSessionId, sessionKey } from '@shared/session-keys'
import { hostOfPath, onHost } from './host-paths'

/** Scopes a non-empty bare remote session ID with `hostId` (idempotent if already scoped). */
export function scopeRemoteSessionId(hostId: string | null, value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  if (hostId === null) return value
  return hostOfSessionKey(value) === null ? sessionKey(hostId, value) : value
}

/**
 * Qualifies `record.id` and `record.parentId` on an incoming remote `SessionSummary` or
 * `SessionView` in place, returning the raw bare ID so legacy bare-ID routing lookups still
 * record `hostId` as a proven remote owner.
 */
export function qualifyRemoteSessionSummaryIds(
  hostId: string,
  record: { id?: unknown; parentId?: unknown; side?: unknown },
): string | null {
  if (typeof record.id !== 'string' || record.id.length === 0) return null
  const rawId = rawSessionId(record.id)
  if (hostOfSessionKey(record.id) === null) {
    record.id = sessionKey(hostId, record.id)
  }
  if (typeof record.parentId === 'string' && record.parentId.length > 0) {
    if (hostOfSessionKey(record.parentId) === null) {
      record.parentId = sessionKey(hostId, record.parentId)
    }
  }
  const side = record.side as { of?: unknown } | null | undefined
  const of = scopeRemoteSessionId(hostId, side?.of)
  if (side && of !== undefined) side.of = of
  return rawId
}

/** Qualifies non-`task:` entries in a remote host's `sessionOrder` list in place. */
export function qualifyRemoteSessionOrder(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const record = value as { sessionOrder?: unknown }
  if (!Array.isArray(record.sessionOrder)) return
  record.sessionOrder = record.sessionOrder.map((entry) => {
    if (typeof entry !== 'string' || entry.length === 0 || entry.startsWith('task:')) return entry
    return hostOfSessionKey(entry) === null ? sessionKey(hostId, entry) : entry
  })
}

/** Qualifies `sessionId` and `owner.sessionId` on a remote terminal record in place. */
export function qualifyRemoteTerminalSessionIds(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const record = value as {
    sessionId?: unknown
    owner?: { sessionId?: unknown } | null
  }
  const sid = scopeRemoteSessionId(hostId, record.sessionId)
  if (sid !== undefined) record.sessionId = sid
  if (record.owner && typeof record.owner === 'object') {
    const ownerSid = scopeRemoteSessionId(hostId, record.owner.sessionId)
    if (ownerSid !== undefined) record.owner.sessionId = ownerSid
  }
}

function qualifyTaskRecord(
  hostId: string,
  value: unknown,
  resolveHost: (originHostId: string, remoteHostId: string | null | undefined) => string | null,
): void {
  if (typeof value !== 'object' || value === null) return
  const task = value as {
    from?: { sessionId?: unknown } | null
    rounds?: unknown
  }
  if (task.from) {
    const fromSid = scopeRemoteSessionId(hostId, task.from.sessionId)
    if (fromSid !== undefined) task.from.sessionId = fromSid
  }
  if (Array.isArray(task.rounds)) {
    for (const round of task.rounds) {
      const r = round as { sessionId?: unknown; hostId?: unknown } | null
      if (!r || typeof r.sessionId !== 'string' || r.sessionId.length === 0) continue
      const roundHost =
        typeof r.hostId === 'string' && r.hostId.length > 0 ? resolveHost(hostId, r.hostId) : hostId
      const scoped = scopeRemoteSessionId(roundHost, r.sessionId)
      if (scoped !== undefined) r.sessionId = scoped
    }
  }
}

/** Scopes a run's session and the session a routine or run is bound to, in place. */
function qualifyRunSessions(
  hostId: string,
  record: { sessionId?: unknown; targetSessionId?: unknown },
): void {
  const sid = scopeRemoteSessionId(hostId, record.sessionId)
  if (sid !== undefined) record.sessionId = sid
  const target = scopeRemoteSessionId(hostId, record.targetSessionId)
  if (target !== undefined) record.targetSessionId = target
}

function qualifyRoutineRecord(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const record = value as {
    sessionId?: unknown
    targetSessionId?: unknown
    activeRun?: { sessionId?: unknown; targetSessionId?: unknown } | null
    lastRun?: { sessionId?: unknown; targetSessionId?: unknown } | null
    recent?: unknown
    runs?: unknown
    routines?: unknown
    routine?: unknown
  }
  qualifyRunSessions(hostId, record)
  if (record.activeRun) qualifyRunSessions(hostId, record.activeRun)
  if (record.lastRun) qualifyRunSessions(hostId, record.lastRun)
  if (Array.isArray(record.recent)) {
    for (const run of record.recent as ({ targetSessionId?: unknown } | null)[]) {
      const target = run && scopeRemoteSessionId(hostId, run.targetSessionId)
      if (run && target !== undefined) run.targetSessionId = target
    }
  }
  if (Array.isArray(record.runs)) {
    for (const run of record.runs) qualifyRoutineRecord(hostId, run)
  }
  if (Array.isArray(record.routines)) {
    for (const routine of record.routines) qualifyRoutineRecord(hostId, routine)
  }
  if (record.routine !== undefined) qualifyRoutineRecord(hostId, record.routine)
}

function qualifyReminderRecord(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const record = value as { sessionId?: unknown; reminder?: unknown; reminders?: unknown }
  const sid = scopeRemoteSessionId(hostId, record.sessionId)
  if (sid !== undefined) record.sessionId = sid
  if (record.reminder !== undefined) qualifyReminderRecord(hostId, record.reminder)
  if (Array.isArray(record.reminders)) {
    for (const reminder of record.reminders) qualifyReminderRecord(hostId, reminder)
  }
}

function qualifyArtifactSummaryRecord(
  hostId: string,
  value: unknown,
  learnArtifactHost: (id: string, hostId: string) => void,
): void {
  const record = value as {
    id?: unknown
    project?: unknown
    sessionId?: unknown
    editing?: unknown
  } | null
  if (typeof record?.id !== 'string') return
  learnArtifactHost(record.id, hostId)
  if (typeof record.project === 'string' && hostOfPath(record.project) === null) {
    record.project = onHost(hostId, record.project)
  }
  const sid = scopeRemoteSessionId(hostId, record.sessionId)
  if (sid !== undefined) record.sessionId = sid
  if (Array.isArray(record.editing)) {
    record.editing = record.editing.map((item) => scopeRemoteSessionId(hostId, item) ?? item)
  }
}

/** Qualifies a host's `artifacts.list` items (projects, `sessionId`, `editing`) in place. */
export function qualifyRemoteArtifactsList(
  hostId: string,
  value: unknown,
  learnArtifactHost: (id: string, hostId: string) => void,
): void {
  for (const artifact of Array.isArray(value) ? value : []) {
    qualifyArtifactSummaryRecord(hostId, artifact, learnArtifactHost)
  }
}

function qualifyArtifactCommentThread(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const thread = value as {
    sentTo?: unknown
    changedBy?: unknown
    comments?: unknown
  }
  const sentTo = scopeRemoteSessionId(hostId, thread.sentTo)
  if (sentTo !== undefined) thread.sentTo = sentTo
  const changedBy = scopeRemoteSessionId(hostId, thread.changedBy)
  if (changedBy !== undefined) thread.changedBy = changedBy
  if (Array.isArray(thread.comments)) {
    for (const comment of thread.comments) {
      const author = (comment as { author?: { session?: unknown } } | null)?.author
      if (!author) continue
      const sid = scopeRemoteSessionId(hostId, author.session)
      if (sid !== undefined) author.session = sid
    }
  }
}

function qualifyArtifactCommentBatch(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const batch = value as { sessionId?: unknown }
  const sid = scopeRemoteSessionId(hostId, batch.sessionId)
  if (sid !== undefined) batch.sessionId = sid
}

/** Qualifies Swarm & pending inter-session references on a remote `SessionView` / `session.update`. */
export function qualifyRemoteSessionViewExtras(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const record = value as {
    swarm?: { members?: unknown } | null
    subagent?: { swarmMember?: { coordinatorSessionId?: unknown } | null } | null
    pendingInterSession?: unknown
  }
  if (Array.isArray(record.swarm?.members)) {
    for (const member of record.swarm.members) {
      const m = member as { sessionId?: unknown } | null
      const sid = scopeRemoteSessionId(hostId, m?.sessionId)
      if (m && sid !== undefined) m.sessionId = sid
    }
  }
  const swarmMember = record.subagent?.swarmMember
  if (swarmMember) {
    const coordId = scopeRemoteSessionId(hostId, swarmMember.coordinatorSessionId)
    if (coordId !== undefined) swarmMember.coordinatorSessionId = coordId
  }
  if (Array.isArray(record.pendingInterSession)) {
    for (const item of record.pendingInterSession) {
      const task = item as { sourceSessionId?: unknown; sourceHostName?: unknown } | null
      if (!task || task.sourceHostName) continue
      const sid = scopeRemoteSessionId(hostId, task.sourceSessionId)
      if (sid !== undefined) task.sourceSessionId = sid
    }
  }
}

function qualifyMemoryEntryRecord(hostId: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const entry = value as { source?: { sessionId?: unknown } | null }
  if (!entry.source) return
  const sid = scopeRemoteSessionId(hostId, entry.source.sessionId)
  if (sid !== undefined) entry.source.sessionId = sid
}

/** Qualifies session IDs carried in method-specific remote RPC responses in place. */
export function qualifyRemoteRpcSessionIds(
  hostId: string,
  method: string,
  result: unknown,
  resolveHost: (originHostId: string, remoteHostId: string | null | undefined) => string | null,
): void {
  if (typeof result !== 'object' || result === null) return
  if (method === 'sessions.list' && !Array.isArray(result)) {
    const delta = result as { removed?: unknown }
    if (Array.isArray(delta.removed)) {
      delta.removed = delta.removed.map((id) => scopeRemoteSessionId(hostId, id) ?? id)
    }
    return
  }
  if (method === 'sessions.search') {
    const hits = (result as { hits?: unknown }).hits
    if (Array.isArray(hits)) {
      for (const hit of hits) {
        const entry = hit as { sessionId?: unknown } | null
        const sid = scopeRemoteSessionId(hostId, entry?.sessionId)
        if (entry && sid !== undefined) entry.sessionId = sid
      }
    }
    return
  }
  if (method === 'sessions.archiveCompletedSubsessions') {
    const record = result as { archived?: unknown; skipped?: unknown }
    for (const list of [record.archived, record.skipped]) {
      if (!Array.isArray(list)) continue
      for (const item of list) {
        const entry = item as { id?: unknown } | null
        const sid = scopeRemoteSessionId(hostId, entry?.id)
        if (entry && sid !== undefined) entry.id = sid
      }
    }
    return
  }
  if (method === 'sessions.runningWork' || method === 'sessions.usages') {
    const sessions = (result as { sessions?: unknown }).sessions
    if (Array.isArray(sessions)) {
      for (const item of sessions) {
        const entry = item as { sessionId?: unknown } | null
        const sid = scopeRemoteSessionId(hostId, entry?.sessionId)
        if (entry && sid !== undefined) entry.sessionId = sid
      }
    }
    return
  }
  if (method === 'sessions.takeReturned' && Array.isArray(result)) {
    for (const item of result) {
      const entry = item as { sessionId?: unknown } | null
      const sid = scopeRemoteSessionId(hostId, entry?.sessionId)
      if (entry && sid !== undefined) entry.sessionId = sid
    }
    return
  }
  if (method === 'workflows.suggestions' && Array.isArray(result)) {
    for (const item of result) {
      const entry = item as { sessionId?: unknown } | null
      const sid = scopeRemoteSessionId(hostId, entry?.sessionId)
      if (entry && sid !== undefined) entry.sessionId = sid
    }
    return
  }
  if (method === 'workflows.answerSuggestion') {
    const entry = result as { sessionId?: unknown }
    const sid = scopeRemoteSessionId(hostId, entry.sessionId)
    if (sid !== undefined) entry.sessionId = sid
    return
  }
  if (method === 'artifacts.versions' && Array.isArray(result)) {
    for (const item of result) {
      const v = item as { author?: unknown } | null
      if (typeof v?.author === 'string' && v.author.length > 0 && !isPluginStarter(v.author)) {
        v.author = scopeRemoteSessionId(hostId, v.author) ?? v.author
      }
    }
    return
  }
  if (
    method === 'artifacts.comments' ||
    method === 'artifacts.comment' ||
    method === 'artifacts.reply' ||
    method === 'artifacts.resolve' ||
    method === 'artifacts.deleteCommentMessage' ||
    method === 'artifacts.repin' ||
    method === 'artifacts.editCommentMessage'
  ) {
    if (Array.isArray(result)) {
      for (const thread of result) qualifyArtifactCommentThread(hostId, thread)
    } else {
      qualifyArtifactCommentThread(hostId, result)
    }
    return
  }
  if (
    method === 'artifacts.commentBatches' ||
    method === 'artifacts.startCommentBatch' ||
    method === 'artifacts.stopCommentBatch' ||
    method === 'artifacts.reconcileCommentBatch'
  ) {
    if (Array.isArray(result)) {
      for (const batch of result) qualifyArtifactCommentBatch(hostId, batch)
    } else {
      qualifyArtifactCommentBatch(hostId, result)
    }
    return
  }
  if (method === 'memory.get') {
    qualifyMemoryEntryRecord(hostId, result)
    return
  }
  if (method === 'memory.list' || method === 'memory.query') {
    const items = Array.isArray(result) ? result : (result as { items?: unknown }).items
    if (Array.isArray(items)) {
      for (const item of items) qualifyMemoryEntryRecord(hostId, item)
    }
    return
  }
  if (method === 'projects.noProject') {
    qualifyRemoteSessionOrder(hostId, result)
    return
  }
  if (method.startsWith('routines.')) {
    qualifyRoutineRecord(hostId, result)
    return
  }
  if (method.startsWith('reminders.')) {
    qualifyReminderRecord(hostId, result)
    return
  }
  if (method.startsWith('tasks.')) {
    if (Array.isArray(result)) {
      for (const item of result) qualifyTaskRecord(hostId, item, resolveHost)
    } else {
      qualifyTaskRecord(hostId, result, resolveHost)
    }
  }
}

/** Qualifies session IDs carried on incoming remote `HostEvent` payloads in place. */
export function qualifyRemoteEventSessionIds(
  hostId: string,
  event: Record<string, unknown>,
  resolveHost: (originHostId: string, remoteHostId: string | null | undefined) => string | null,
): void {
  switch (event.type) {
    case 'session.removed':
    case 'session.viewers':
    case 'browser.tabs':
    case 'session.returnedCleared': {
      const sid = scopeRemoteSessionId(hostId, event.sessionId)
      if (sid !== undefined) event.sessionId = sid
      return
    }
    case 'session.returned':
    case 'plugins.items': {
      if (typeof event.sessionId === 'string' && event.sessionId.length > 0) {
        const sid = scopeRemoteSessionId(hostId, event.sessionId)
        if (sid !== undefined) event.sessionId = sid
      }
      return
    }
    case 'plugins.ui': {
      const req = event.request as
        { kind?: unknown; sessionId?: unknown; projectPath?: unknown } | null | undefined
      if (req?.kind === 'session') {
        const sid = scopeRemoteSessionId(hostId, req.sessionId)
        if (sid !== undefined) req.sessionId = sid
      } else if (
        req?.kind === 'compose' &&
        typeof req.projectPath === 'string' &&
        hostOfPath(req.projectPath) === null
      ) {
        req.projectPath = onHost(hostId, req.projectPath)
      }
      return
    }
    case 'artifacts.activity': {
      if (Array.isArray(event.sessions)) {
        for (const item of event.sessions) {
          const rec = item as { sessionId?: unknown } | null
          const sid = scopeRemoteSessionId(hostId, rec?.sessionId)
          if (rec && sid !== undefined) rec.sessionId = sid
        }
      }
      return
    }
    case 'artifacts.commentBatch': {
      qualifyArtifactCommentBatch(hostId, event.batch)
      return
    }
    case 'workflows.suggestion': {
      const suggestion = event.suggestion as { sessionId?: unknown } | null | undefined
      const sid = scopeRemoteSessionId(hostId, suggestion?.sessionId)
      if (suggestion && sid !== undefined) suggestion.sessionId = sid
      return
    }
    case 'projects.changed': {
      if (event.noProject !== undefined) qualifyRemoteSessionOrder(hostId, event.noProject)
      return
    }
    case 'routine.changed': {
      qualifyRoutineRecord(hostId, event.routine)
      return
    }
    case 'routine.run': {
      qualifyRoutineRecord(hostId, event.run)
      return
    }
    case 'reminder.changed': {
      qualifyReminderRecord(hostId, event.reminder)
      return
    }
    case 'task.changed': {
      qualifyTaskRecord(hostId, event.task, resolveHost)
      return
    }
    default:
      return
  }
}

/** Qualifies `sessionId` on remote Bot chat items and returns raw IDs for ownership learning. */
export function qualifyRemoteBotChats(hostId: string, chats: unknown): string[] {
  const ids: string[] = []
  for (const chat of Array.isArray(chats) ? (chats as { sessionId?: unknown }[]) : []) {
    if (typeof chat?.sessionId === 'string' && chat.sessionId.length > 0) {
      ids.push(rawSessionId(chat.sessionId))
      const scoped = scopeRemoteSessionId(hostId, chat.sessionId)
      if (scoped !== undefined) chat.sessionId = scoped
    }
  }
  return ids
}

/** Qualifies `sessionId` on remote Bot memory proposals in place. */
export function qualifyRemoteBotProposals(hostId: string, list: unknown): void {
  if (!Array.isArray(list)) return
  for (const item of list) {
    const proposal = item as { sessionId?: unknown; entryId?: unknown } | null
    if (typeof proposal?.sessionId !== 'string') continue
    const scoped = scopeRemoteSessionId(hostId, proposal.sessionId)
    if (scoped !== undefined) proposal.sessionId = scoped
  }
}

/** Qualifies a remote Bot request's home-hosted session refs, returning raw hinted escalated IDs. */
export function qualifyRemoteBotRequestSessionRefs(
  hostId: string,
  item: {
    escalatedSessionId?: unknown
    source?: { kind?: unknown; sessionId?: unknown } | null
  },
): string | null {
  let hintedEscalated: string | null = null
  if (typeof item.escalatedSessionId === 'string' && item.escalatedSessionId.length > 0) {
    hintedEscalated = rawSessionId(item.escalatedSessionId)
    const scoped = scopeRemoteSessionId(hostId, item.escalatedSessionId)
    if (scoped !== undefined) item.escalatedSessionId = scoped
  }
  if (item.source?.kind === 'main' && typeof item.source.sessionId === 'string') {
    const scoped = scopeRemoteSessionId(hostId, item.source.sessionId)
    if (scoped !== undefined) item.source.sessionId = scoped
  }
  return hintedEscalated
}

function qualifyPathCountMap(hostId: string, value: unknown): Record<string, number> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const out: Record<string, number> = {}
  for (const [key, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count !== 'number') continue
    const qualified = hostOfPath(key) === null ? onHost(hostId, key) : key
    out[qualified] = count
  }
  return out
}

/** Qualifies `byProject`, `byProjectTopLevel`, and `byBot` keys on `sessions.archivedStats`. */
export function qualifyRemoteArchivedStats(
  hostId: string,
  value: unknown,
  scopeBotId: (hostId: string, id: string) => string,
): void {
  if (typeof value !== 'object' || value === null) return
  const stats = value as { byProject?: unknown; byProjectTopLevel?: unknown; byBot?: unknown }
  const byProject = qualifyPathCountMap(hostId, stats.byProject)
  if (byProject) stats.byProject = byProject
  const byProjectTopLevel = qualifyPathCountMap(hostId, stats.byProjectTopLevel)
  if (byProjectTopLevel) stats.byProjectTopLevel = byProjectTopLevel
  if (typeof stats.byBot === 'object' && stats.byBot !== null && !Array.isArray(stats.byBot)) {
    const byBot: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(stats.byBot as Record<string, unknown>)) {
      byBot[scopeBotId(hostId, key)] = entry
    }
    stats.byBot = byBot
  }
}

/**
 * Translates a BotRequest's `targetHostId`, `sessionId`, and `source.sessionId` from its home
 * host's perspective into this window's renderer scope (`kettu-host:<hostId>:<rawId>` when remote).
 */
export function scopeBotRequestForWindow<
  R extends {
    targetHostId: string | null
    sessionId: string | null
    source?: { sessionId?: string; hostId?: string | null }
  },
>(home: string | null, request: R, connectsTo: (hostId: string) => boolean): R {
  const resolveHost = (recorded: string | null | undefined): string | null =>
    home === null
      ? (recorded ?? null)
      : recorded === null || recorded === undefined
        ? home
        : connectsTo(recorded)
          ? recorded
          : null
  const targetHostId = resolveHost(request.targetHostId)
  const sessionId =
    request.sessionId && targetHostId !== null
      ? sessionKey(targetHostId, request.sessionId)
      : request.sessionId
  let nextSource = request.source
  if (request.source?.sessionId) {
    const sourceHostId = resolveHost(request.source.hostId)
    const scopedSourceSid =
      sourceHostId !== null
        ? (scopeRemoteSessionId(sourceHostId, request.source.sessionId) ?? request.source.sessionId)
        : request.source.sessionId
    if (scopedSourceSid !== request.source.sessionId) {
      nextSource = { ...request.source, sessionId: scopedSourceSid }
    }
  }
  if (
    targetHostId === request.targetHostId &&
    sessionId === request.sessionId &&
    nextSource === request.source
  ) {
    return request
  }
  return { ...request, targetHostId, sessionId, ...(nextSource ? { source: nextSource } : {}) }
}
