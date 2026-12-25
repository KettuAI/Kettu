import { useMemo, type ReactNode } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import {
  ComputerIcon,
  Globe02Icon,
  SmartPhone01Icon,
  Tablet01Icon,
  UserCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionViewer } from '@shared/agent-host'
import { Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { identityOf, type Identity } from '@renderer/features/account/model'
import { useAccountStore } from '@renderer/stores/account'
import { useSettingsStore } from '@renderer/stores/settings'
import type { PresentAgent } from './use-present-agents'

/** One other device viewing the artifact, with its optional canvas page. */
export type PresentClient = SessionViewer & { page: string | null }

/** Ordered entry in the presence group: agents (writers -> readers), devices, then visitors. */
export type PresenceEntry =
  | { kind: 'agent'; id: string; agent: PresentAgent }
  | { kind: 'device'; id: string; client: PresentClient }
  | { kind: 'visitors'; id: 'visitors'; count: number }

export type PresenceTier = 'wide' | 'middle' | 'narrow'

/** Gap between faces in CSS pixels (matches `.k-pfcs` gap per tier). */
export function faceGapFor(tier: PresenceTier): number {
  return tier === 'wide' ? 6 : 4
}

/** Picks a device glyph from the host's device kind, falling back to device name for older hosts. */
export function deviceIconOf(
  client: Pick<PresentClient, 'kind'> & { name?: string; deviceKind?: string },
): IconSvgElement {
  if (client.kind === 'host') return ComputerIcon
  const dk = client.deviceKind?.toLowerCase() ?? ''
  const name = client.name?.toLowerCase() ?? ''
  if (dk === 'web') return Globe02Icon
  if (dk === 'desktop') return ComputerIcon
  if (dk === 'ios' || dk === 'android' || dk === 'harmonyos') {
    return /\b(ipad|tablet)\b|平板/.test(name) ? Tablet01Icon : SmartPhone01Icon
  }
  if (/\b(ipad|tablet)\b|平板/.test(name)) return Tablet01Icon
  if (/\b(iphone|phone|pixel|android)\b|手机/.test(name)) return SmartPhone01Icon
  if (/\b(web|browser|safari|chrome|edge|firefox)\b|浏览器/.test(name)) return Globe02Icon
  return ComputerIcon
}

/** Builds the canonical presence list: writers -> readers -> other devices -> published visitors. */
export function buildPresenceEntries(
  agents: readonly PresentAgent[],
  clients: readonly PresentClient[],
  visitors: number | null,
): PresenceEntry[] {
  const entries: PresenceEntry[] = []
  for (const agent of agents) {
    entries.push({ kind: 'agent', id: agent.sessionId, agent })
  }
  for (const client of clients) {
    const id = client.kind === 'host' ? 'host' : `device:${client.id}`
    entries.push({ kind: 'device', id, client })
  }
  if (visitors !== null && visitors > 0) {
    entries.push({ kind: 'visitors', id: 'visitors', count: visitors })
  }
  return entries
}

/** Estimated pixel width of one visitors pill (even pixels, matching CSS rounding). */
export function visitorsChipWidth(count: number, facePx: number): number {
  const digits = String(count).length
  const raw = 7 + 12 + 4 + digits * 7.5 + 7
  return Math.max(facePx, Math.ceil(raw / 2) * 2)
}

function entryWidth(entry: PresenceEntry, facePx: number): number {
  return entry.kind === 'visitors' ? visitorsChipWidth(entry.count, facePx) : facePx
}

function rowWidth(
  shown: readonly PresenceEntry[],
  hasMore: boolean,
  facePx: number,
  gap: number,
): number {
  const count = shown.length + (hasMore ? 1 : 0)
  if (count === 0) return 0
  let width = 0
  for (const entry of shown) width += entryWidth(entry, facePx)
  if (hasMore) width += facePx
  return width + (count - 1) * gap
}

export interface PresenceFitResult {
  shown: PresenceEntry[]
  /** True when the `+N` chip is rendered in the bar. */
  showMoreChip: boolean
  /** Number of entries not directly shown as individual faces. */
  overflow: number
  /** True when hidden entries have no `+N` chip and must appear under `More > Who is here`. */
  overflowInMore: boolean
  /** Minimum width needed to show at least the first face. */
  firstFaceWidth: number
}

/**
 * Fits as many presence faces as fit inside `availWidth` without pushing any sibling control.
 * Wide shows up to 4 faces (plus `+N` when > 4); middle up to 3 slots; narrow up to 2 slots.
 */
export function fitPresenceFaces(
  entries: readonly PresenceEntry[],
  availWidth: number,
  facePx: number,
  tier: PresenceTier,
): PresenceFitResult {
  if (entries.length === 0) {
    return {
      shown: [],
      showMoreChip: false,
      overflow: 0,
      overflowInMore: false,
      firstFaceWidth: 0,
    }
  }
  const firstFaceWidth = entryWidth(entries[0]!, facePx)
  const room = Math.max(0, availWidth)
  const gap = faceGapFor(tier)
  const maxWithoutMore = tier === 'wide' ? 4 : tier === 'middle' ? 3 : 2
  const maxWithMore = tier === 'wide' ? 4 : tier === 'middle' ? 2 : 1

  if (entries.length <= maxWithoutMore && rowWidth(entries, false, facePx, gap) <= room + 0.5) {
    return {
      shown: [...entries],
      showMoreChip: false,
      overflow: 0,
      overflowInMore: false,
      firstFaceWidth,
    }
  }

  for (let k = Math.min(maxWithMore, entries.length - 1); k >= 1; k--) {
    const slice = entries.slice(0, k)
    if (rowWidth(slice, true, facePx, gap) <= room + 0.5) {
      return {
        shown: slice,
        showMoreChip: true,
        overflow: entries.length - k,
        overflowInMore: false,
        firstFaceWidth,
      }
    }
  }

  if (firstFaceWidth <= room + 0.5) {
    const overflow = entries.length - 1
    return {
      shown: entries.slice(0, 1),
      showMoreChip: false,
      overflow,
      overflowInMore: overflow > 0,
      firstFaceWidth,
    }
  }

  return {
    shown: [],
    showMoreChip: false,
    overflow: entries.length,
    overflowInMore: true,
    firstFaceWidth,
  }
}

/** Structured presence data passed from `ArtifactViewer` into `ViewerBar`. */
export interface ViewerPresence {
  agents: readonly PresentAgent[]
  clients: readonly PresentClient[]
  visitors: number | null
  following: string | null
  /** Human-readable place where an agent is writing or reading, or null. */
  agentWhere: (agent: PresentAgent) => string | null
  /** Human-readable page name for a device's canvas page id, or null. */
  pageName: (id: string | null) => string | null
  onFollow: (sessionId: string | null) => void
  onVisitDevice: (client: PresentClient) => void
}

export interface PresenceLabeler {
  agentLabel: (agent: PresentAgent) => string
  agentDoing: (agent: PresentAgent) => string
  deviceLabel: (client: PresentClient) => string
  deviceDoing: (client: PresentClient) => string
}

export function usePresenceLabels(
  agents: readonly PresentAgent[],
  agentWhere: (agent: PresentAgent) => string | null,
  pageName: (id: string | null) => string | null,
): PresenceLabeler {
  const { t } = useTranslation('artifacts')
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const a of agents) counts.set(a.agentName, (counts.get(a.agentName) ?? 0) + 1)
    const dups = new Set<string>()
    for (const [name, count] of counts) if (count > 1) dups.add(name)
    return dups
  }, [agents])

  return useMemo<PresenceLabeler>(
    () => ({
      agentLabel: (agent) =>
        duplicateNames.has(agent.agentName) && agent.sessionTitle
          ? `${agent.agentName} · ${agent.sessionTitle}`
          : agent.agentName,
      agentDoing: (agent) => {
        const where = agentWhere(agent)
        if (agent.writingNow) {
          if (where) return t('presence.writingWhere', { where })
          if (agent.activeBatchId) return t('presence.workingComments')
          return t('presence.writing')
        }
        return where ? t('presence.readingWhere', { where }) : t('presence.reading')
      },
      deviceLabel: (client) => {
        const name = client.kind === 'host' ? t('board.device.host') : client.name
        return t('presence.device.yours', { device: name })
      },
      deviceDoing: (client) => {
        const page = pageName(client.page)
        return page ? t('presence.readingWhere', { where: page }) : t('presence.here')
      },
    }),
    [duplicateNames, agentWhere, pageName, t],
  )
}

export function deviceAvatar(identity: Identity, hideAccount: boolean, menu = false): ReactNode {
  if (identity.avatar && !hideAccount) {
    return (
      <img
        className={menu ? 'k-pfc-menu-img' : 'k-pfc__img'}
        src={identity.avatar}
        alt=""
        draggable={false}
      />
    )
  }
  return (
    <span className={menu ? 'k-pfc-menu-you' : 'k-pfc__you'} aria-hidden>
      {identity.initial && !hideAccount ? (
        identity.initial
      ) : (
        <Icon icon={UserCircleIcon} size={menu ? 12 : 13} />
      )}
    </span>
  )
}

/** Builds dropdown menu items for `+N` and `More > Who is here`. */
export function usePresenceMenuItems(
  entries: readonly PresenceEntry[],
  presence: ViewerPresence | null,
  onOpenShare: (() => void) | null,
): MenuItem[] {
  const { t } = useTranslation('artifacts')
  const status = useAccountStore((s) => s.status)
  const hideAccount = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const identity = useMemo(() => identityOf(status), [status])
  const labels = usePresenceLabels(
    presence?.agents ?? [],
    presence?.agentWhere ?? (() => null),
    presence?.pageName ?? (() => null),
  )

  return useMemo(() => {
    if (!presence || entries.length === 0) return []
    return entries.map((entry): MenuItem => {
      if (entry.kind === 'agent') {
        const { agent } = entry
        const active = presence.following === agent.sessionId
        return {
          label: labels.agentLabel(agent),
          description: labels.agentDoing(agent),
          logo: <AgentMark agent={agent.agentId} size={16} hostId={agent.hostId} />,
          checked: active || undefined,
          onSelect: () => presence.onFollow(active ? null : agent.sessionId),
        }
      }
      if (entry.kind === 'device') {
        const { client } = entry
        return {
          label: labels.deviceLabel(client),
          description: labels.deviceDoing(client),
          logo: deviceAvatar(identity, hideAccount, true),
          onSelect: () => presence.onVisitDevice(client),
        }
      }
      return {
        label: t('presence.visitors.label'),
        description: t('board.visitors.count', { count: entry.count }),
        icon: Globe02Icon,
        onSelect: () => onOpenShare?.(),
      }
    })
  }, [entries, presence, labels, identity, hideAccount, onOpenShare, t])
}
