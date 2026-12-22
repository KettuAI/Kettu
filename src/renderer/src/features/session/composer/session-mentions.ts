// Draft-scoped inline session references (for `@` mentions, sidebar drag, and row context menu),
// live hooks providing candidates for regular chats and permission-scoped Bot chats, shared
// eligibility checks, and lazy hover-card preview metadata (turn count + last reply snippet).

import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { create } from 'zustand'
import { resolveTargetAgentState } from '@shared/agent-availability'
import type { DelegateAgentStatus, DelegateTargetAgent, SessionSummary } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import {
  botGrantForSessionCandidate,
  filterGrantedBotSessions,
  filterMentionableSessions,
  findSessionMentionTokens,
  isMentionableRegularCandidate,
  resolveParentSession,
  restoreSessionMentionTokens,
  SESSION_MENTION_LIMIT,
  sessionMentionToken,
  toComposerHostId,
  withholdSessionMentions,
  type BotSessionMentionCandidate,
  type FilteredMentionableSessions,
  type ComposerHostPerspective,
  type GrantedBotSessionRow,
  type ParsedSessionMention,
  type RestoredSessionMentions,
  type SessionMentionRef,
  type WithheldSessionMentions,
} from '@shared/bot-session-mentions'
import { botWorkVisibility, isBotPlaceGrant, type BotView } from '@shared/bots'
import type { Platform } from '@shared/platform'
import { toast } from '@renderer/components/ui/toast'
import { botHost, host, hostAt } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { hostPlatform } from '@renderer/lib/platform'
import { hostProviderStateOf, useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import {
  hostSupportsArchivedLazy,
  hydrateSessionSummaryResult,
  useHostSupportsArchivedLazy,
} from '@renderer/stores/archived-sessions'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, useHostsStore, useOtherHost } from '@renderer/stores/hosts'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { filterDelegateAgents, isDelegatableAgentStatus } from './delegation'
import { readDraftSessionMentions, writeDraft, writeDraftSessionMentions } from './drafts'
import { addStoredRefs } from './stored-refs'

interface SessionMentionsStore {
  /** By draft: a Bot main session id or `bot:<botId>` draft key. */
  byDraft: Record<string, readonly SessionMentionRef[]>
  /** Session ids whose host removed them or said it has no such session. */
  deleted: Record<string, true>
}

const useSessionMentionsStore = create<SessionMentionsStore>()(() => ({ byDraft: {}, deleted: {} }))

const NONE: readonly SessionMentionRef[] = []
const MAX_STORED_SESSION_MENTIONS = 32
const TOKEN_RE = /\[\[session:([A-Za-z0-9_-]+)\]\]/g

export function draftSessionMentions(draft: string): readonly SessionMentionRef[] {
  return useSessionMentionsStore.getState().byDraft[draft] ?? NONE
}

/** Subscribes to a composer draft's inline session references. */
export function useDraftSessionMentions(draft: string): readonly SessionMentionRef[] {
  return useSessionMentionsStore((s) => s.byDraft[draft] ?? NONE)
}

export function setDraftSessionMentions(draft: string, items: readonly SessionMentionRef[]): void {
  useSessionMentionsStore.setState((s) => {
    const byDraft = { ...s.byDraft }
    if (items.length > 0) byDraft[draft] = items
    else delete byDraft[draft]
    return { byDraft }
  })
  writeDraftSessionMentions(draft, [...items])
}

/** Hydrates persisted session references once when a composer mounts or switches drafts. */
export function hydrateDraftSessionMentions(draft: string): void {
  if (draft in useSessionMentionsStore.getState().byDraft) return
  const saved = readDraftSessionMentions(draft)
  if (saved.length > 0) {
    useSessionMentionsStore.setState((s) => ({ byDraft: { ...s.byDraft, [draft]: saved } }))
  }
}

/** Restores inline session references after a failed send. */
export function restoreDraftSessionMentions(
  draft: string,
  items: readonly SessionMentionRef[],
): void {
  if (items.length === 0) return
  const now = draftSessionMentions(draft)
  const existing = new Set(now.map((item) => item.id))
  setDraftSessionMentions(draft, [...items.filter((item) => !existing.has(item.id)), ...now])
}

/** How references are named in a composer whose session or Bot lives on `composerHostId`. */
export function composerHostPerspective(composerHostId: string | null): ComposerHostPerspective {
  return { composerHostId, selfHostId: useHostsStore.getState().status?.self.hostId ?? null }
}

/**
 * Restores a sent message's references as editable chips for a session on `hostId`. Token ids are
 * new on each call, so a message put above a draft restored earlier never takes over its chips.
 */
export function restoreEditableSessionMentions(
  text: string,
  sessions: readonly ParsedSessionMention[],
  hostId: string | null,
): RestoredSessionMentions {
  return restoreSessionMentionTokens(
    text,
    sessions,
    composerHostPerspective(hostId),
    `${nextSessionTokenId(new Set())}_`,
  )
}

function nextSessionTokenId(used: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const random =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
        : Math.random().toString(36).slice(2, 10)
    const id = `s${random}`
    if (!used.has(id)) return id
  }
  let n = 1
  while (used.has(`s${n}`)) n++
  return `s${n}`
}

export type AddSessionMentionInput = Omit<SessionMentionRef, 'kind' | 'id'>

/**
 * Finds the end offset of an existing chip token referencing `sessionId` inside `currentText`,
 * so re-picking/dropping an already referenced session moves the caret after it instead of
 * inserting a duplicate.
 */
export function findExistingSessionMentionEnd(
  draft: string,
  currentText: string,
  sessionId: string,
): number | null {
  const current = draftSessionMentions(draft)
  if (current.length === 0 || !currentText.includes('[[session:')) return null
  const byId = new Map(current.map((item) => [item.id, item]))
  const matches = findSessionMentionTokens(currentText, (id) => byId.get(id) ?? null)
  const hit = matches.find((match) => match.session.sessionId === sessionId)
  return hit ? hit.to : null
}

/**
 * Counts how many distinct sessions are currently referenced in `currentText` for `draft`.
 */
export function countActiveSessionMentions(draft: string, currentText: string): number {
  const current = draftSessionMentions(draft)
  if (current.length === 0 || !currentText.includes('[[session:')) return 0
  const activeIds = new Set<string>()
  TOKEN_RE.lastIndex = 0
  for (const match of currentText.matchAll(TOKEN_RE)) activeIds.add(match[1]!)
  return new Set(current.filter((item) => activeIds.has(item.id)).map((item) => item.sessionId))
    .size
}

/**
 * Records a selected session for `draft` and returns its inline token (`[[session:<id>]]`),
 * or null when the message already references the maximum number of distinct sessions.
 * Re-selecting a session already referenced in `text` updates its metadata and reuses its token id.
 */
export function addDraftSessionMention(
  draft: string,
  currentText: string,
  input: AddSessionMentionInput,
): string | null {
  const current = draftSessionMentions(draft)
  const activeIds = new Set<string>()
  TOKEN_RE.lastIndex = 0
  for (const match of currentText.matchAll(TOKEN_RE)) activeIds.add(match[1]!)

  const existing = current.find(
    (item) => item.sessionId === input.sessionId && activeIds.has(item.id),
  )
  if (existing) {
    const updated: SessionMentionRef = { kind: 'session', id: existing.id, ...input }
    setDraftSessionMentions(
      draft,
      current.map((item) => (item.id === existing.id ? updated : item)),
    )
    return sessionMentionToken(existing.id)
  }

  const activeSessionIds = new Set(
    current.filter((item) => activeIds.has(item.id)).map((item) => item.sessionId),
  )
  if (activeSessionIds.size >= SESSION_MENTION_LIMIT) return null

  const used = new Set(current.map((item) => item.id))
  for (const id of activeIds) used.add(id)
  const id = nextSessionTokenId(used)
  const created: SessionMentionRef = { kind: 'session', id, ...input }
  setDraftSessionMentions(
    draft,
    addStoredRefs(current, [created], currentText, TOKEN_RE, MAX_STORED_SESSION_MENTIONS),
  )
  return sessionMentionToken(id)
}

/** Records that a session was deleted, so mentions of it read as such. */
export function noteSessionMentionDeleted(sessionId: string): void {
  useSessionMentionsStore.setState((s) =>
    s.deleted[sessionId] ? s : { deleted: { ...s.deleted, [sessionId]: true } },
  )
}

/** The mentioned session's host as this window knows it, null for this computer. */
export function sessionMentionHost(ref: SessionMentionRef): string | null {
  return ref.clientHostId !== undefined ? ref.clientHostId : ref.hostId
}

/**
 * Asks the host of a mentioned session missing from the loaded list whether it still exists:
 * archived sessions are listed only on demand. No answer, such as from an offline host, leaves
 * the mention as it was.
 */
export async function resolveSessionMention(ref: SessionMentionRef): Promise<void> {
  const { sessionId } = ref
  const result = await hydrateSessionSummaryResult(sessionId, sessionMentionHost(ref))
  if (result.status === 'not_found') noteSessionMentionDeleted(sessionId)
  else if (result.status === 'found') {
    useSessionMentionsStore.setState((s) => {
      if (!s.deleted[sessionId]) return s
      const deleted = { ...s.deleted }
      delete deleted[sessionId]
      return { deleted }
    })
  }
}

/**
 * Whether a composer chip's session is known to be deleted, asking its host while the session is
 * not in the loaded list. Pass null for a chip that names no session.
 */
export function useSessionMentionDeleted(ref: SessionMentionRef | null): boolean {
  const sessionId = ref?.sessionId ?? null
  const hostId = ref ? sessionMentionHost(ref) : null
  const present = useSessionsStore((s) => sessionId !== null && sessionId in s.byId)
  const unlisted = useSessionsStore((s) => s.loaded && sessionId !== null && !(sessionId in s.byId))
  const deleted = useSessionMentionsStore((s) => sessionId !== null && !!s.deleted[sessionId])
  // Asks again once the host can answer.
  const connection = useOtherHost(hostId)?.connection?.state
  const lazy = useHostSupportsArchivedLazy(hostId)
  useEffect(() => {
    if (ref && unlisted) void resolveSessionMention(ref)
  }, [ref, unlisted, connection, lazy])
  return deleted && !present
}

/**
 * Returns the set of deleted session ids referenced by `refs` so sending omits them cleanly.
 */
export function deletedSessionMentionIds(refs: readonly SessionMentionRef[]): ReadonlySet<string> {
  const { byId } = useSessionsStore.getState()
  const { deleted } = useSessionMentionsStore.getState()
  const out = new Set<string>()
  for (const { sessionId } of refs) {
    if (deleted[sessionId] && !(sessionId in byId)) out.add(sessionId)
  }
  return out
}

function inferPlatform(
  clientHostId: string | null,
  rawPath: string,
  remotePlatforms: ReadonlyMap<string, Platform>,
): Platform {
  if (clientHostId === null) return hostPlatform()
  const known = remotePlatforms.get(clientHostId)
  if (known) return known
  return /^[A-Za-z]:[\\/]|^\\\\/.test(rawPath) ? 'win32' : 'linux'
}

function normalizePlatform(raw: string | undefined): Platform | null {
  if (raw === 'darwin' || raw === 'win32' || raw === 'linux') return raw
  return null
}

function buildLookupMaps() {
  const hostsStatus = useHostsStore.getState().status
  const projects = useProjectsStore.getState().projects
  const hostNames = new Map<string, string>()
  const hostPlatforms = new Map<string, Platform>()
  const offlineHosts = new Set<string>()
  for (const entry of hostsStatus?.hosts ?? []) {
    if (entry.name?.trim()) hostNames.set(entry.id, entry.name.trim())
    const platform = normalizePlatform(entry.platform)
    if (platform) hostPlatforms.set(entry.id, platform)
    if (isAway(entry.connection)) offlineHosts.add(entry.id)
  }
  return { hostNames, hostPlatforms, offlineHosts, projects, hostsStatus }
}

type SessionLookup = Readonly<Record<string, SessionSummary | undefined>>

function summaryToCandidate(
  summary: SessionSummary,
  maps: {
    hostNames: ReadonlyMap<string, string>
    hostPlatforms: ReadonlyMap<string, Platform>
    offlineHosts: ReadonlySet<string>
    projects: ReturnType<typeof useProjectsStore.getState>['projects']
  },
  sessionsById: SessionLookup,
  botsById?: ReturnType<typeof useBotsStore.getState>['byId'] | null,
): BotSessionMentionCandidate {
  const clientHostId = hostOfPath(summary.projectPath)
  const rawPath = hostPath(summary.projectPath)
  const rawOwner = summary.projectOwner ? hostPath(summary.projectOwner) : null
  const projectName = findProjectForSession(maps.projects ?? [], summary)?.name ?? null
  const hostName = clientHostId !== null ? (maps.hostNames.get(clientHostId) ?? null) : null
  const visibilityOf = (work: SessionSummary) =>
    botWorkVisibility(
      work,
      work.bot?.botId ? (botsById ?? useBotsStore.getState().byId)[work.bot.botId] : undefined,
    )

  return {
    sessionId: summary.id,
    title: summary.title,
    origin: summary.origin,
    parentId: summary.parentId,
    parent: resolveParentSession(
      summary,
      (id) => sessionsById[id],
      (work) => visibilityOf(work) === 'project',
    ),
    agentId: summary.agentId,
    status: summary.status,
    attention: summary.attention,
    permissionCount: summary.permissionCount,
    archivedAt: summary.archivedAt,
    scratch: summary.scratch,
    prepared: Boolean(summary.prepared),
    missing: summary.missing,
    updatedAt: summary.updatedAt,
    clientHostId,
    projectPath: rawPath,
    projectOwnerPath: rawOwner,
    projectName,
    hostName,
    offline: clientHostId !== null && maps.offlineHosts.has(clientHostId),
    botWorkVisibility: summary.origin === 'bot_work' ? visibilityOf(summary) : null,
    platform: inferPlatform(clientHostId, rawPath, maps.hostPlatforms),
  }
}

export type SessionEligibilityResult =
  | { ok: true; ref: AddSessionMentionInput }
  | {
      ok: false
      reason: 'current' | 'unsupported' | 'offline' | 'ungranted' | 'limit'
      message: string
    }

function botGrantForCandidate(
  candidate: BotSessionMentionCandidate,
  botId: string,
): ReturnType<typeof botGrantForSessionCandidate> {
  const { byId, homes } = useBotsStore.getState()
  const bot = byId[botId]
  return botGrantForSessionCandidate(candidate, {
    grants: Array.isArray(bot?.grants) ? bot.grants : [],
    botHomeHostId: bot ? (homes?.[bot.id] ?? botHost(bot.id)) : null,
    selfHostId: useHostsStore.getState().status?.self.hostId ?? null,
  })
}

/**
 * Which of `refs` a message to this Bot must not carry, by session id. A session this window does
 * not know counts as not granted; a deleted one is left to the send, which omits it.
 */
export function ungrantedSessionMentionIds(
  refs: readonly SessionMentionRef[],
  botId: string,
): ReadonlySet<string> {
  const { byId } = useSessionsStore.getState()
  const deleted = deletedSessionMentionIds(refs)
  const maps = buildLookupMaps()
  const out = new Set<string>()
  for (const { sessionId } of refs) {
    if (deleted.has(sessionId)) continue
    const summary = byId[sessionId]
    if (!summary || !botGrantForCandidate(summaryToCandidate(summary, maps, byId), botId)) {
      out.add(sessionId)
    }
  }
  return out
}

/**
 * Takes the references this Bot is not granted out of a draft about to be sent to it, and says so.
 * Returns the text left, or null when nothing changed.
 */
export function dropUngrantedDraftMentions(
  draft: string,
  text: string,
  botId: string,
): string | null {
  const refs = draftSessionMentions(draft)
  const ungranted = ungrantedSessionMentionIds(refs, botId)
  if (ungranted.size === 0) return null
  const checked = withholdSessionMentions(text, refs, (ref) => ungranted.has(ref.sessionId))
  if (!checked.withheld) return null
  writeDraft(draft, checked.text)
  toastRemovedMentions(checked.withheld, botId)
  return checked.text
}

/** Says how many references were removed from a draft because the Bot is not granted them. */
export function toastRemovedMentions(withheld: WithheldSessionMentions, botId: string): void {
  toast(
    i18n.t('composer:mentions.botUngrantedRemoved', {
      count: new Set(withheld.tokens.map(({ ref }) => ref.sessionId)).size,
      bot: useBotsStore.getState().byId[botId]?.name ?? 'Bot',
    }),
    undefined,
    { tone: 'warning' },
  )
}

/**
 * Shared eligibility check used by the `@` menu, sidebar drag, and sidebar row context menu so
 * all three entry points enforce identical rules and produce the same user-facing reason copy.
 */
export function checkComposerSessionEligibility(
  summary: SessionSummary,
  target: {
    botId: string | null
    /** Host the composer's session is or will be on, null for this computer. */
    hostId: string | null
    currentSessionId: string | null
    draft: string
    currentText?: string
  },
  translate: (key: string, options?: Record<string, unknown>) => string,
): SessionEligibilityResult {
  if (target.currentSessionId && summary.id === target.currentSessionId) {
    return {
      ok: false,
      reason: 'current',
      message: translate('composer:mentions.cannotReferenceCurrent'),
    }
  }

  const maps = buildLookupMaps()
  const candidate = summaryToCandidate(summary, maps, useSessionsStore.getState().byId)
  if (candidate.offline) {
    const computer = candidate.hostName ?? translate('composer:place.unknownHost')
    return {
      ok: false,
      reason: 'offline',
      message: translate('composer:mentions.computerOfflineReason', { name: computer }),
    }
  }

  const title = candidate.title?.trim() || translate('composer:mentions.untitledSession')
  const projectName = candidate.scratch
    ? translate('composer:place.noProject')
    : candidate.projectName?.trim() ||
      hostPath(summary.projectPath).split(/[\\/]/).filter(Boolean).pop() ||
      translate('composer:place.noProject')

  const selfHostId = maps.hostsStatus?.self.hostId ?? null
  let refHostId: string | null | undefined
  if (target.botId) {
    const granted = botGrantForCandidate(candidate, target.botId)
    if (!granted) {
      const botName = useBotsStore.getState().byId[target.botId]?.name ?? 'Bot'
      return {
        ok: false,
        reason: 'ungranted',
        message: translate('composer:mentions.botNotGrantedReason', {
          bot: botName,
          project: projectName,
        }),
      }
    }
    refHostId = granted.hostId
  } else if (isMentionableRegularCandidate(candidate, { includeArchived: true })) {
    refHostId = toComposerHostId(candidate.clientHostId, {
      composerHostId: target.hostId,
      selfHostId,
    })
  }
  if (refHostId === undefined) {
    return {
      ok: false,
      reason: 'unsupported',
      message: translate('composer:mentions.cannotReferenceType'),
    }
  }

  const currentText = target.currentText ?? ''
  if (findExistingSessionMentionEnd(target.draft, currentText, summary.id) === null) {
    if (countActiveSessionMentions(target.draft, currentText) >= SESSION_MENTION_LIMIT) {
      return {
        ok: false,
        reason: 'limit',
        message: translate('composer:mentions.sessionLimit', { count: SESSION_MENTION_LIMIT }),
      }
    }
  }

  return {
    ok: true,
    ref: {
      sessionId: summary.id,
      hostId: refHostId,
      clientHostId: candidate.clientHostId,
      ...(candidate.hostName ? { hostName: candidate.hostName } : {}),
      projectPath: candidate.scratch ? '' : candidate.projectPath,
      projectName,
      title,
      status: summary.status,
    },
  }
}

const NO_SESSIONS: GrantedBotSessionRow[] = []
const NO_ARCHIVED_SUMMARIES: readonly SessionSummary[] = []
const EMPTY_REGULAR: FilteredMentionableSessions & {
  totalUnfiltered: number
  totalThisProjectUnfiltered: number
} = {
  thisProject: [],
  other: [],
  all: [],
  totalUnfiltered: 0,
  totalThisProjectUnfiltered: 0,
}
const EMPTY_BOT_GRANTED: { rows: GrantedBotSessionRow[]; totalCount: number } = {
  rows: NO_SESSIONS,
  totalCount: 0,
}

/**
 * Fetches archived sessions from this computer and online paired hosts on demand when the
 * user toggles "Show archived" in the `@` session browser.
 */
function useLazyArchivedSessions(enabled: boolean): readonly SessionSummary[] {
  const hostsStatus = useHostsStore((s) => (enabled ? s.status : null))
  const [items, setItems] = useState<readonly SessionSummary[]>(NO_ARCHIVED_SUMMARIES)

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    const targets: (string | null)[] = []
    if (hostSupportsArchivedLazy(null)) targets.push(null)
    for (const entry of hostsStatus?.hosts ?? []) {
      if (!isAway(entry.connection) && hostSupportsArchivedLazy(entry.id)) {
        targets.push(entry.id)
      }
    }
    if (targets.length === 0) return
    void Promise.allSettled(
      // The first page leaves out sub-sessions archived with their parent; the second adds them
      // without taking places from the first.
      targets.flatMap((hostId) =>
        [false, true].map(async (includeDescendants) => {
          const params = { limit: 100, ...(includeDescendants ? { includeDescendants } : {}) }
          const res =
            hostId === null
              ? await host('sessions.listArchived', params)
              : await hostAt(hostId, 'sessions.listArchived', params)
          return res.items.map((item) => item.summary)
        }),
      ),
    ).then((results) => {
      if (cancelled) return
      const merged: SessionSummary[] = []
      const seen = new Set<string>()
      for (const result of results) {
        if (result.status !== 'fulfilled') continue
        for (const summary of result.value) {
          if (seen.has(summary.id)) continue
          seen.add(summary.id)
          merged.push(summary)
        }
      }
      setItems(merged)
    })
    return () => {
      cancelled = true
    }
  }, [enabled, hostsStatus])

  return enabled ? items : NO_ARCHIVED_SUMMARIES
}

/**
 * Candidate sessions for regular chats (and the New session page), grouped into `thisProject`
 * and `other`, sorted needs approval -> running -> most recent.
 */
export function useRegularMentionableSessions({
  enabled,
  query,
  excludeSessionId,
  hostId: currentHostId,
  projectPath,
  includeArchived,
}: {
  enabled: boolean
  query: string | null
  excludeSessionId: string | null
  /** Host the composer's session is or will be on, null for this computer. */
  hostId: string | null
  projectPath: string | null
  includeArchived: boolean
}): FilteredMentionableSessions & { totalUnfiltered: number; totalThisProjectUnfiltered: number } {
  const { t } = useTranslation('composer')
  const active = enabled && query !== null
  const sessionsById = useSessionsStore((s) => (active ? s.byId : null))
  const projects = useProjectsStore((s) => (active ? s.projects : null))
  const hostsStatus = useHostsStore((s) => (active ? s.status : null))
  const botsById = useBotsStore((s) => (active ? s.byId : null))
  const lazyArchived = useLazyArchivedSessions(active && includeArchived)
  const untitledLabel = t('mentions.untitledSession')
  const noProjectLabel = t('place.noProject')

  return useMemo(() => {
    if (!active || !sessionsById || query === null) {
      return EMPTY_REGULAR
    }
    const hostNames = new Map<string, string>()
    const hostPlatforms = new Map<string, Platform>()
    const offlineHosts = new Set<string>()
    for (const entry of hostsStatus?.hosts ?? []) {
      if (entry.name?.trim()) hostNames.set(entry.id, entry.name.trim())
      const platform = normalizePlatform(entry.platform)
      if (platform) hostPlatforms.set(entry.id, platform)
      if (isAway(entry.connection)) offlineHosts.add(entry.id)
    }

    const selfHostId = hostsStatus?.self.hostId ?? null
    const currentRawPath = projectPath ? hostPath(projectPath) : null
    const currentProjectPlatform = currentRawPath
      ? inferPlatform(currentHostId, currentRawPath, hostPlatforms)
      : hostPlatform()

    const byId: Record<string, SessionSummary> = { ...sessionsById }
    for (const summary of lazyArchived) byId[summary.id] ??= summary

    const maps = { hostNames, hostPlatforms, offlineHosts, projects: projects ?? [] }
    const candidates: BotSessionMentionCandidate[] = []
    for (const summary of Object.values(byId)) {
      candidates.push(summaryToCandidate(summary, maps, byId, botsById))
    }

    const unfiltered = filterMentionableSessions(candidates, {
      excludeSessionId,
      currentHostId,
      selfHostId,
      currentProjectPath: currentRawPath,
      currentProjectPlatform,
      includeArchived,
      query: '',
      untitledLabel,
      noProjectLabel,
    })
    const filtered =
      query.trim() === ''
        ? unfiltered
        : filterMentionableSessions(candidates, {
            excludeSessionId,
            currentHostId,
            selfHostId,
            currentProjectPath: currentRawPath,
            currentProjectPlatform,
            includeArchived,
            query,
            untitledLabel,
            noProjectLabel,
          })

    return {
      ...filtered,
      totalUnfiltered: unfiltered.all.length,
      totalThisProjectUnfiltered: unfiltered.thisProject.length,
    }
  }, [
    active,
    sessionsById,
    projects,
    hostsStatus,
    botsById,
    lazyArchived,
    excludeSessionId,
    currentHostId,
    projectPath,
    includeArchived,
    query,
    untitledLabel,
    noProjectLabel,
  ])
}

/**
 * Active/recent unarchived user sessions inside projects granted to `botId`, filtered by the
 * current `@` query. Returns an empty list outside Bot chats or while the `@` popover is closed.
 */
export function useBotGrantedSessions(
  botId: string | null,
  query: string | null,
  excludeSessionId: string | null,
): {
  bot: BotView | null
  rows: GrantedBotSessionRow[]
  totalCount: number
  hasGrants: boolean
} {
  const { t } = useTranslation('composer')
  const active = botId !== null && query !== null
  const bot = useBotsStore((s) => (botId ? (s.byId[botId] ?? null) : null))
  const botHome = useBotsStore((s) => (botId ? (s.homes?.[botId] ?? null) : null))
  const sessionsById = useSessionsStore((s) => (active ? s.byId : null))
  const projects = useProjectsStore((s) => (active ? s.projects : null))
  const hostsStatus = useHostsStore((s) => (active ? s.status : null))
  const untitledLabel = t('mentions.untitledSession')

  const hasGrants = Boolean(
    bot && Array.isArray(bot.grants) && bot.grants.some((g) => isBotPlaceGrant(g)),
  )

  const { rows, totalCount } = useMemo<{ rows: GrantedBotSessionRow[]; totalCount: number }>(() => {
    if (!active || !bot || !sessionsById || query === null) {
      return EMPTY_BOT_GRANTED
    }
    const grants = Array.isArray(bot.grants) ? bot.grants : []
    if (grants.length === 0) return EMPTY_BOT_GRANTED

    const botHomeHostId = botHome ?? botHost(bot.id)
    const selfHostId = hostsStatus?.self.hostId ?? null

    const hostNames = new Map<string, string>()
    const hostPlatforms = new Map<string, Platform>()
    const offlineHosts = new Set<string>()
    for (const entry of hostsStatus?.hosts ?? []) {
      if (entry.name?.trim()) hostNames.set(entry.id, entry.name.trim())
      const platform = normalizePlatform(entry.platform)
      if (platform) hostPlatforms.set(entry.id, platform)
      if (isAway(entry.connection)) offlineHosts.add(entry.id)
    }

    const maps = { hostNames, hostPlatforms, offlineHosts, projects: projects ?? [] }
    const candidates: BotSessionMentionCandidate[] = Object.values(sessionsById).map((summary) =>
      summaryToCandidate(summary, maps, sessionsById),
    )

    const all = filterGrantedBotSessions(candidates, {
      grants,
      botHomeHostId,
      selfHostId,
      excludeSessionId,
      query: '',
      limit: Number.MAX_SAFE_INTEGER,
      untitledLabel,
    })
    const filtered =
      query.trim() === ''
        ? all
        : filterGrantedBotSessions(candidates, {
            grants,
            botHomeHostId,
            selfHostId,
            excludeSessionId,
            query,
            limit: Number.MAX_SAFE_INTEGER,
            untitledLabel,
          })

    return { rows: filtered, totalCount: all.length }
  }, [
    active,
    bot,
    botHome,
    sessionsById,
    projects,
    hostsStatus,
    excludeSessionId,
    query,
    untitledLabel,
  ])

  return { bot, rows, totalCount, hasGrants }
}

interface SessionPreviewCacheEntry {
  turnCount: number | null
  lastReply: string | null
  fetchedAt: number
}

const PREVIEW_CACHE = new Map<string, SessionPreviewCacheEntry>()
const PREVIEW_TTL_MS = 30_000

/** Strips basic Markdown decoration so the hover card's two-line last-reply snippet reads cleanly. */
function plainReplySnippet(raw: string | null | undefined): string | null {
  if (!raw) return null
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>]+/g, '')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || null
}

/**
 * Lazily resolves turn count and last assistant reply preview for a session chip hover card.
 * Prefers the live thread replica when loaded; falls back to `sessions.outputs` + `sessions.outline`.
 */
export function useSessionMentionPreview(
  sessionId: string,
  clientHostId: string | null,
  offline: boolean,
): { turnCount: number | null; lastReply: string | null } {
  const replica = useThreadsStore((s) => s.replicas[sessionId]?.state ?? null)
  const localDerived = useMemo(() => {
    if (!replica) return null
    let userTurns = 0
    let lastAssistant: string | null = null
    for (let i = replica.order.length - 1; i >= 0; i--) {
      const entry = replica.byId[replica.order[i]!]
      if (!entry) continue
      if (entry.kind === 'user') userTurns++
      if (!lastAssistant && entry.kind === 'agent') {
        lastAssistant = plainReplySnippet(entry.markdown)
      }
    }
    return {
      turnCount: userTurns > 0 ? userTurns : null,
      lastReply: lastAssistant,
    }
  }, [replica])

  const [fetched, setFetched] = useState<{
    sessionId: string
    turnCount: number | null
    lastReply: string | null
  } | null>(null)

  const cachedNow = PREVIEW_CACHE.get(sessionId) ?? null

  useEffect(() => {
    if (offline) return
    const cached = PREVIEW_CACHE.get(sessionId)
    if (cached && Date.now() - cached.fetchedAt < PREVIEW_TTL_MS) return
    let cancelled = false
    const callOutputs =
      clientHostId === null
        ? host('sessions.outputs', { sessionId })
        : hostAt(clientHostId, 'sessions.outputs', { sessionId })
    const callOutline =
      clientHostId === null
        ? host('sessions.outline', { sessionId })
        : hostAt(clientHostId, 'sessions.outline', { sessionId })
    void Promise.allSettled([callOutputs, callOutline]).then(([outRes, outlineRes]) => {
      if (cancelled) return
      const lastReply = outRes.status === 'fulfilled' ? plainReplySnippet(outRes.value.reply) : null
      const turnCount =
        outlineRes.status === 'fulfilled' && outlineRes.value.entries.length > 0
          ? outlineRes.value.entries.length
          : null
      PREVIEW_CACHE.set(sessionId, { turnCount, lastReply, fetchedAt: Date.now() })
      setFetched({ sessionId, turnCount, lastReply })
    })
    return () => {
      cancelled = true
    }
  }, [sessionId, clientHostId, offline])

  const remoteData =
    fetched?.sessionId === sessionId
      ? fetched
      : cachedNow
        ? { turnCount: cachedNow.turnCount, lastReply: cachedNow.lastReply }
        : null
  return {
    turnCount: localDerived?.turnCount ?? remoteData?.turnCount ?? null,
    lastReply: localDerived?.lastReply ?? remoteData?.lastReply ?? null,
  }
}

const NO_AGENTS: DelegateTargetAgent[] = []

/**
 * Available enabled Agents offered for task delegation inside the `@` popup menu.
 * Seeds immediately from `useAgentsStore` to avoid blank frames while refreshing authoritative
 * delegation eligibility and inherited permission modes from `sessions.delegateAgents`.
 */
export function useMentionDelegateAgents({
  sessionId,
  hostId,
  currentAgentId,
  enabled,
  query,
}: {
  sessionId: string | null
  hostId: string | null
  currentAgentId: AgentId | null
  enabled: boolean
  query: string | null
}): { rows: DelegateTargetAgent[]; loading: boolean } {
  const active = enabled && sessionId !== null && query !== null
  const hostAgents = useAgentsStore((s) => (active ? agentsOn(s, hostId) : null))
  const hostProviders = useAgentProvidersStore((s) =>
    active ? hostProviderStateOf(s.byHost, hostId) : undefined,
  )
  const [fetched, setFetched] = useState<{
    sessionId: string
    canDelegate: boolean
    agents: DelegateTargetAgent[]
  } | null>(null)

  useEffect(() => {
    if (!active || !sessionId) return
    let cancelled = false
    host('sessions.delegateAgents', { sessionId })
      .then((result) => {
        if (cancelled) return
        setFetched({
          sessionId,
          canDelegate: result.canDelegate,
          agents: result.canDelegate ? result.agents : [],
        })
      })
      .catch(() => {
        // Keep store-seeded provisional list if the host refresh fails transiently.
      })
    return () => {
      cancelled = true
    }
  }, [active, sessionId])

  const provisional = useMemo<DelegateTargetAgent[]>(() => {
    if (!active || !hostAgents) return NO_AGENTS
    const out: DelegateTargetAgent[] = []
    for (const id of hostAgents.order) {
      const status = hostAgents.byId[id]
      if (!status || !isDelegatableAgentStatus(status)) continue
      const targetState = resolveTargetAgentState(status, hostProviders)
      const wireStatus: DelegateAgentStatus =
        targetState === 'no_model_source' ? 'needs_sign_in' : targetState
      out.push({
        id: status.id,
        name: status.name,
        harnessId: status.harnessId,
        harnessName: status.harnessName,
        isCurrent: status.id === currentAgentId,
        status: wireStatus,
        modes: [],
        inheritedMode: null,
      })
    }
    return out
  }, [active, hostAgents, hostProviders, currentAgentId])

  const baseAgents = useMemo<DelegateTargetAgent[]>(() => {
    if (!active) return NO_AGENTS
    if (fetched && fetched.sessionId === sessionId) {
      return fetched.canDelegate ? fetched.agents : NO_AGENTS
    }
    return provisional
  }, [active, fetched, sessionId, provisional])

  const rows = useMemo<DelegateTargetAgent[]>(() => {
    if (!active || query === null || baseAgents.length === 0) return NO_AGENTS
    return filterDelegateAgents(baseAgents, query)
  }, [active, baseAgents, query])

  const loading =
    active && (!fetched || fetched.sessionId !== sessionId) && provisional.length === 0
  return { rows, loading }
}
