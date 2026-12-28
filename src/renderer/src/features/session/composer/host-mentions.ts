// Draft-scoped inline `@` computer (host) mention store, live mentionable host candidates
// (this computer + paired / SSH / WSL hosts with perspective translation and offline disabling),
// and live status lookup for inline host chips and hover preview cards.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { create } from 'zustand'
import {
  toClientHostId,
  toComposerHostId,
  type ComposerHostPerspective,
} from '@shared/bot-session-mentions'
import {
  countHostMentionTokens,
  filterMentionableHosts,
  HOST_MENTION_LIMIT,
  hostMentionToken,
  splitHostMentionsPrompt,
  type HostMentionRef,
  type HostMentionStatus,
  type MentionableHostRow,
  type ParsedHostMentionsPrompt,
} from '@shared/host-mentions'
import type { Platform } from '@shared/platform'
import { randomId } from '@shared/random-id'
import {
  foldedHost,
  hostDisplayName,
  hostOriginalName,
  isHostOnDemandStandby,
  isHostOnline,
  type HostConnection,
  type HostStatus,
} from '@shared/remote/hosts'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isMac, isWeb, platform } from '@renderer/lib/platform'
import { useAccountStore } from '@renderer/stores/account'
import { localHostLabel, useHostsStore, type OtherHost } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useWebHostStore } from '@renderer/stores/web-host'
import { readDraftHostMentions, writeDraftHostMentions } from './drafts'
import { addStoredRefs } from './stored-refs'

interface HostMentionsStore {
  byDraft: Record<string, readonly HostMentionRef[]>
}

const useHostMentionsStore = create<HostMentionsStore>()(() => ({ byDraft: {} }))

const NONE: readonly HostMentionRef[] = []
const MAX_STORED_HOST_MENTIONS = 32
const TOKEN_RE = /\[\[host:([A-Za-z0-9_-]+)\]\]/g

export function draftHostMentions(draft: string): readonly HostMentionRef[] {
  return useHostMentionsStore.getState().byDraft[draft] ?? NONE
}

/** Subscribes to a composer draft's inline computer mention chips. */
export function useDraftHostMentions(draft: string): readonly HostMentionRef[] {
  return useHostMentionsStore((s) => s.byDraft[draft] ?? NONE)
}

export function setDraftHostMentions(draft: string, items: readonly HostMentionRef[]): void {
  useHostMentionsStore.setState((s) => {
    const byDraft = { ...s.byDraft }
    if (items.length > 0) byDraft[draft] = items
    else delete byDraft[draft]
    return { byDraft }
  })
  writeDraftHostMentions(draft, [...items])
}

/** Hydrates persisted computer mention chips once when a composer mounts or switches drafts. */
export function hydrateDraftHostMentions(draft: string): void {
  if (draft in useHostMentionsStore.getState().byDraft) return
  const saved = readDraftHostMentions(draft)
  if (saved.length > 0) {
    useHostMentionsStore.setState((s) => ({ byDraft: { ...s.byDraft, [draft]: saved } }))
  }
}

/** Restores inline computer mention chips after a failed send. */
export function restoreDraftHostMentions(draft: string, items: readonly HostMentionRef[]): void {
  if (items.length === 0) return
  const now = draftHostMentions(draft)
  const existing = new Set(now.map((item) => item.id))
  setDraftHostMentions(draft, [...items.filter((item) => !existing.has(item.id)), ...now])
}

function nextHostTokenId(used: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const random = randomId().replace(/-/g, '').slice(0, 8)
    const id = `h${random}`
    if (!used.has(id)) return id
  }
  let n = 1
  while (used.has(`h${n}`)) n++
  return `h${n}`
}

/** Current composer host perspective used to translate host ids between client and composer host. */
export function currentHostPerspective(composerHostId: string | null): ComposerHostPerspective {
  return {
    composerHostId,
    selfHostId: useHostsStore.getState().status?.self.hostId ?? null,
  }
}

/** Splits a sent message for editing, with ids no chip already in the draft has. */
export function splitEditableHostMentions(
  text: string,
  composerHostId: string | null = null,
): ParsedHostMentionsPrompt | null {
  return splitHostMentionsPrompt(
    text,
    `${nextHostTokenId(new Set())}_`,
    currentHostPerspective(composerHostId),
  )
}

export type AddHostMentionInput = Omit<HostMentionRef, 'kind' | 'id'>

/**
 * Records a new inline computer mention chip for `draft` and returns its token (`[[host:<id>]]`),
 * or `null` when the message has already reached `HOST_MENTION_LIMIT` (8).
 */
export function addDraftHostMention(
  draft: string,
  currentText: string,
  input: AddHostMentionInput,
): string | null {
  const current = draftHostMentions(draft)
  const byId = new Map(current.map((item) => [item.id, item]))
  const activeCount = countHostMentionTokens(currentText, (id) => byId.get(id) ?? null)
  if (activeCount >= HOST_MENTION_LIMIT) return null

  const used = new Set(current.map((item) => item.id))
  const id = nextHostTokenId(used)
  const created: HostMentionRef = { kind: 'host', id, ...input }
  setDraftHostMentions(
    draft,
    addStoredRefs(current, [created], currentText, TOKEN_RE, MAX_STORED_HOST_MENTIONS),
  )
  return hostMentionToken(id)
}

/** Resolves a `HostMentionRef`'s client-perspective host id for live store lookups. */
export function hostMentionClientHost(
  ref: Pick<HostMentionRef, 'hostId' | 'clientHostId'>,
  composerHostId: string | null = null,
): string | null {
  if (ref.clientHostId !== undefined) return ref.clientHostId
  return toClientHostId(ref.hostId, currentHostPerspective(composerHostId))
}

function connectionMentionStatus(
  connection: HostConnection | undefined,
  standbySource?: Pick<HostStatus, 'ssh' | 'wsl' | 'connection'> | null,
): HostMentionStatus {
  if (!connection) return 'offline'
  if (isHostOnline(connection)) return 'online'
  if (standbySource && isHostOnDemandStandby(standbySource)) return 'standby'
  if (connection.state === 'connecting') return 'connecting'
  return 'offline'
}

function hostAliasesOf(host: Pick<OtherHost, 'ssh' | 'wsl' | 'hostName'>): string[] | undefined {
  const aliases: string[] = []
  if (host.hostName) aliases.push(host.hostName)
  if (host.ssh?.target) aliases.push(host.ssh.target)
  if (host.wsl?.distro) aliases.push(host.wsl.distro)
  return aliases.length > 0 ? aliases : undefined
}

/** Builds the complete list of mentionable computers (this computer + paired/SSH/WSL hosts). */
export function useAllMentionableHosts(
  composerHostId: string | null,
  enabled = true,
): readonly MentionableHostRow[] {
  const { t } = useTranslation('composer')
  const hostsStatus = useHostsStore((s) => (enabled ? s.status : null))
  const keptHosts = useHostsStore((s) => (enabled ? s.kept : null))
  const webHost = useWebHostStore((s) => (enabled && isWeb ? s.host : null))
  const accountStatus = useAccountStore((s) => (enabled ? s.status : null))
  const customLocalName = useSettingsStore((s) => (enabled ? s.settings.remote.name : null))
  const bySystemName = useSettingsStore((s) =>
    enabled ? s.settings.appearance.thisComputerName === 'systemName' : false,
  )

  return useMemo<readonly MentionableHostRow[]>(() => {
    if (!enabled) return []
    const currentAccountId = accountStatus?.state === 'signed-in' ? accountStatus.account.id : null
    const selfHostId = hostsStatus?.self.hostId?.trim() || null
    const perspective: ComposerHostPerspective = { composerHostId, selfHostId }
    const rows: MentionableHostRow[] = []

    if (isWeb) {
      if (webHost) {
        const mapped = toComposerHostId(null, perspective)
        const status = connectionMentionStatus(webHost.connection)
        const isCurrent = composerHostId === null
        const addressable = isCurrent || mapped !== undefined
        const selectable = addressable && (status === 'online' || status === 'standby')
        rows.push({
          key: 'local',
          hostId: isCurrent ? null : (mapped ?? null),
          clientHostId: null,
          name: webHost.name,
          platform: webHost.platform ?? 'linux',
          status,
          isCurrent,
          isLocal: true,
          selectable,
          ...(!selectable
            ? {
                disabledReason: !addressable
                  ? 'unaddressable'
                  : status === 'connecting'
                    ? 'connecting'
                    : 'offline',
              }
            : {}),
        })
      }
    } else {
      const fallbackLocal = isMac ? t('place.thisComputer_mac') : t('place.thisComputer')
      const localLabel = localHostLabel(
        customLocalName,
        hostsStatus?.self,
        fallbackLocal,
        bySystemName,
      )
      // Prefer an explicit name or machine name so prompts identify this computer unambiguously.
      const preferredName =
        customLocalName?.trim() ||
        hostsStatus?.self.name?.trim() ||
        hostsStatus?.self.systemName?.trim() ||
        localLabel
      const systemName = hostsStatus?.self.systemName?.trim() || null
      const hostName = systemName && systemName !== preferredName ? systemName : null
      const isCurrent = composerHostId === null
      const mapped = toComposerHostId(null, perspective)
      const addressable = isCurrent || mapped !== undefined
      const localAliases = [localLabel, systemName, hostsStatus?.self.name?.trim()].filter(
        (v): v is string => Boolean(v && v !== preferredName),
      )
      rows.push({
        key: 'local',
        hostId: isCurrent ? null : (mapped ?? null),
        clientHostId: null,
        name: preferredName,
        ...(hostName ? { hostName } : {}),
        platform: hostsStatus?.self.platform ?? platform,
        status: addressable ? 'online' : 'offline',
        isCurrent,
        isLocal: true,
        selectable: addressable,
        ...(!addressable ? { disabledReason: 'unaddressable' } : {}),
        ...(localAliases.length > 0 ? { aliases: localAliases } : {}),
      })
    }

    if (hostsStatus?.hosts) {
      for (const host of hostsStatus.hosts) {
        if (host.removed) continue
        if (
          host.connection.state === 'stopped' &&
          (host.connection.reason === 'removed' || host.connection.reason === 'other_account')
        ) {
          continue
        }
        if (foldedHost(host, currentAccountId)) continue
        const name = hostDisplayName(host)
        const original = hostOriginalName(host)
        const status = connectionMentionStatus(host.connection, host)
        const isCurrent = composerHostId === host.id
        const mapped = toComposerHostId(host.id, perspective)
        const selectable = status === 'online' || status === 'standby'
        const aliases = hostAliasesOf({
          hostName: original ?? undefined,
          ssh: host.ssh,
          wsl: host.wsl,
        })
        rows.push({
          key: host.id,
          hostId: isCurrent ? null : (mapped ?? host.id),
          clientHostId: host.id,
          name,
          ...(original ? { hostName: original } : {}),
          platform: host.platform,
          status,
          isCurrent,
          isLocal: false,
          selectable,
          ...(!selectable
            ? { disabledReason: status === 'connecting' ? 'connecting' : 'offline' }
            : {}),
          ...(aliases ? { aliases } : {}),
        })
      }
    } else if (keptHosts) {
      for (const host of keptHosts) {
        const status = connectionMentionStatus(host.connection, host)
        const isCurrent = composerHostId === host.id
        const mapped = toComposerHostId(host.id, perspective)
        const selectable = status === 'online' || status === 'standby'
        const aliases = hostAliasesOf(host)
        rows.push({
          key: host.id,
          hostId: isCurrent ? null : (mapped ?? host.id),
          clientHostId: host.id,
          name: host.name,
          ...(host.hostName ? { hostName: host.hostName } : {}),
          platform: host.platform,
          status,
          isCurrent,
          isLocal: false,
          selectable,
          ...(!selectable
            ? { disabledReason: status === 'connecting' ? 'connecting' : 'offline' }
            : {}),
          ...(aliases ? { aliases } : {}),
        })
      }
    }

    return rows
  }, [
    enabled,
    accountStatus,
    hostsStatus,
    keptHosts,
    webHost,
    customLocalName,
    bySystemName,
    composerHostId,
    t,
  ])
}

/**
 * Provides mentionable computers for the `@` popover.
 * Hidden automatically when fewer than 2 computers exist (single-computer setup).
 */
export function useMentionableHosts({
  enabled,
  composerHostId,
  query,
}: {
  enabled: boolean
  composerHostId: string | null
  query: string | null
}): {
  hasMultipleHosts: boolean
  totalCount: number
  rows: readonly MentionableHostRow[]
} {
  const active = enabled && query !== null
  const allRows = useAllMentionableHosts(composerHostId, active)

  return useMemo(() => {
    if (!active || allRows.length < 2) {
      return { hasMultipleHosts: false, totalCount: 0, rows: [] }
    }
    return {
      hasMultipleHosts: true,
      totalCount: allRows.length,
      rows: filterMentionableHosts(allRows, query ?? ''),
    }
  }, [active, allRows, query])
}

export interface HostMentionLiveInfo {
  name: string
  hostName: string | null
  platform: Platform
  status: HostMentionStatus
  removed: boolean
  clientHostId: string | null
  projectCount: number
  runningSessions: number
}

/** Subscribes to live metadata and status for an inline computer chip and its hover preview card. */
export function useHostMentionLiveInfo(
  ref: HostMentionRef | null,
  composerHostId: string | null = null,
): HostMentionLiveInfo | null {
  const hostsStatus = useHostsStore((s) => (ref ? s.status : null))
  const keptHosts = useHostsStore((s) => (ref ? s.kept : null))
  const webHost = useWebHostStore((s) => (ref && isWeb ? s.host : null))
  const customLocalName = useSettingsStore((s) => (ref ? s.settings.remote.name : null))
  const projects = useProjectsStore((s) => (ref ? s.projects : null))
  const sessionsById = useSessionsStore((s) => (ref ? s.byId : null))

  return useMemo(() => {
    if (!ref) return null
    const perspective: ComposerHostPerspective = {
      composerHostId,
      selfHostId: hostsStatus?.self.hostId ?? null,
    }
    const clientHostId =
      ref.clientHostId !== undefined ? ref.clientHostId : toClientHostId(ref.hostId, perspective)

    let name = ref.name
    let hostName = ref.hostName ?? null
    let hostPlatform: Platform = ref.platform
    let status: HostMentionStatus = ref.status ?? 'online'
    let removed = false

    if (clientHostId === null) {
      if (isWeb) {
        if (webHost) {
          name = webHost.name
          hostPlatform = webHost.platform ?? ref.platform
          status = connectionMentionStatus(webHost.connection)
        }
      } else {
        const liveLocalName =
          customLocalName?.trim() ||
          hostsStatus?.self.name?.trim() ||
          hostsStatus?.self.systemName?.trim()
        if (liveLocalName) name = liveLocalName
        const sysName = hostsStatus?.self.systemName?.trim() || null
        hostName = sysName && sysName !== name ? sysName : null
        hostPlatform = hostsStatus?.self.platform ?? ref.platform
        status = 'online'
      }
    } else if (hostsStatus?.hosts) {
      const live = hostsStatus.hosts.find((h) => h.id === clientHostId)
      if (!live || live.removed) {
        removed = true
        status = 'offline'
      } else {
        name = hostDisplayName(live)
        hostName = hostOriginalName(live) ?? null
        hostPlatform = live.platform
        status = connectionMentionStatus(live.connection, live)
      }
    } else if (keptHosts) {
      const kept = keptHosts.find((h) => h.id === clientHostId)
      if (kept) {
        name = kept.name
        hostName = kept.hostName ?? null
        hostPlatform = kept.platform
        status = connectionMentionStatus(kept.connection, kept)
      }
    }

    let projectCount = 0
    if (projects) {
      for (const proj of projects) {
        if (proj.archivedAt || proj.missing) continue
        if (hostOfPath(proj.path) === clientHostId) projectCount++
      }
    }

    let runningSessions = 0
    if (sessionsById) {
      for (const session of Object.values(sessionsById)) {
        if (session.archivedAt !== null) continue
        if (hostOfSession(session) !== clientHostId) continue
        if (session.status === 'running' || session.status === 'starting') runningSessions++
      }
    }

    return {
      name,
      hostName,
      platform: hostPlatform,
      status,
      removed,
      clientHostId,
      projectCount,
      runningSessions,
    }
  }, [
    ref,
    composerHostId,
    hostsStatus,
    keptHosts,
    webHost,
    customLocalName,
    projects,
    sessionsById,
  ])
}
