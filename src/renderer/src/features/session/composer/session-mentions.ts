// Draft-scoped inline project session references (for Bot chat `@` mentions) and live hooks
// providing permission-scoped Bot project sessions plus delegatable Agents for the `@` popover.

import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { create } from 'zustand'
import { resolveTargetAgentState } from '@shared/agent-availability'
import type { DelegateAgentStatus, DelegateTargetAgent } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import {
  filterGrantedBotSessions,
  SESSION_MENTION_LIMIT,
  sessionMentionToken,
  type BotSessionMentionCandidate,
  type GrantedBotSessionRow,
  type SessionMentionRef,
} from '@shared/bot-session-mentions'
import { isBotPlaceGrant, type BotView } from '@shared/bots'
import type { Platform } from '@shared/platform'
import { botHost, host } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { hostPlatform } from '@renderer/lib/platform'
import { hostProviderStateOf, useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { filterDelegateAgents, isDelegatableAgentStatus } from './delegation'
import { readDraftSessionMentions, writeDraftSessionMentions } from './drafts'

interface SessionMentionsStore {
  /** By draft: a Bot main session id or `bot:<botId>` draft key. */
  byDraft: Record<string, readonly SessionMentionRef[]>
}

const useSessionMentionsStore = create<SessionMentionsStore>()(() => ({ byDraft: {} }))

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

function pruneOverflow(items: readonly SessionMentionRef[], text: string): SessionMentionRef[] {
  if (items.length <= MAX_STORED_SESSION_MENTIONS) return [...items]
  const referenced = new Set<string>()
  TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(TOKEN_RE)) referenced.add(match[1]!)
  const kept = items.filter((item) => referenced.has(item.id))
  const unreferenced = items.filter((item) => !referenced.has(item.id))
  const budget = Math.max(0, MAX_STORED_SESSION_MENTIONS - kept.length)
  return [...unreferenced.slice(-budget), ...kept]
}

export type AddSessionMentionInput = Omit<SessionMentionRef, 'kind' | 'id'>

/**
 * Records a selected project session for `draft` and returns its inline token (`[[session:<id>]]`),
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
  setDraftSessionMentions(draft, pruneOverflow([...current, created], currentText))
  return sessionMentionToken(id)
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

const NO_SESSIONS: GrantedBotSessionRow[] = []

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

  const rows = useMemo<GrantedBotSessionRow[]>(() => {
    if (!active || !bot || !sessionsById || query === null) return NO_SESSIONS
    const grants = Array.isArray(bot.grants) ? bot.grants : []
    if (grants.length === 0) return NO_SESSIONS

    const botHomeHostId = botHome ?? botHost(bot.id)
    const knownRemoteIds = new Set((hostsStatus?.hosts ?? []).map((entry) => entry.id))
    let selfHostId: string | null = null
    if (botHomeHostId !== null && hostsStatus?.hosts) {
      for (const grant of grants) {
        if (isBotPlaceGrant(grant) && grant.hostId !== null && !knownRemoteIds.has(grant.hostId)) {
          selfHostId = grant.hostId
          break
        }
      }
    }

    const hostNames = new Map<string, string>()
    const hostPlatforms = new Map<string, Platform>()
    for (const entry of hostsStatus?.hosts ?? []) {
      if (entry.name?.trim()) hostNames.set(entry.id, entry.name.trim())
      const platform = normalizePlatform(entry.platform)
      if (platform) hostPlatforms.set(entry.id, platform)
    }

    const projectNames = new Map<string, string>()
    for (const proj of projects ?? []) {
      projectNames.set(proj.path, proj.name)
      for (const extra of proj.folders ?? []) {
        if (!projectNames.has(extra)) projectNames.set(extra, proj.name)
      }
    }

    const candidates: BotSessionMentionCandidate[] = []
    for (const summary of Object.values(sessionsById)) {
      const clientHostId = hostOfPath(summary.projectPath)
      const rawPath = hostPath(summary.projectPath)
      const rawOwner = summary.projectOwner ? hostPath(summary.projectOwner) : null
      const projectName =
        projectNames.get(summary.projectPath) ??
        (summary.projectOwner ? projectNames.get(summary.projectOwner) : undefined) ??
        null
      const hostName = clientHostId !== null ? (hostNames.get(clientHostId) ?? null) : null

      candidates.push({
        sessionId: summary.id,
        title: summary.title,
        origin: summary.origin,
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
        platform: inferPlatform(clientHostId, rawPath, hostPlatforms),
      })
    }

    return filterGrantedBotSessions(candidates, {
      grants,
      botHomeHostId,
      selfHostId,
      excludeSessionId,
      query,
      limit: query.trim() === '' ? 8 : 16,
      untitledLabel,
    })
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

  return { bot, rows, hasGrants }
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
