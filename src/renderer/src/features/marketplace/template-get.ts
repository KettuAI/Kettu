// Hooks and helpers for installing, instantiating, updating, and removing Bot templates and
// Marketplace Role templates on the active host.

import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { InstalledBotTemplate } from '@shared/bot-templates'
import { DEFAULT_BOT_LIMITS, type BotAvatar, type BotView } from '@shared/bots'
import type { InstalledMarketRole } from '@shared/role-templates'
import type { AgentId } from '@shared/thread'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  installBotTemplate,
  installMarketRole,
  removeBotTemplate,
  uninstallMarketRole,
  useBotTemplates,
  useMarketRoles,
} from '@renderer/stores/market-templates'
import { openBotEditor, type BotPrefillDraft } from '@renderer/stores/view'
import { readyToast } from './ready'

/** The cached Bot template brought in by `listingId`, if downloaded on this host. */
export function useListingBotTemplate(listingId: string): InstalledBotTemplate | undefined {
  const templates = useBotTemplates(useHostScope().hostId)
  return templates?.find(
    ({ source }) => source.kind === 'marketplace' && source.listingId === listingId,
  )
}

/** The Marketplace role installed from `listingId` on this host, if present. */
export function useListingMarketRole(listingId: string): InstalledMarketRole | undefined {
  const roles = useMarketRoles(useHostScope().hostId)
  return roles?.find(
    ({ source }) => source.kind === 'marketplace' && source.listingId === listingId,
  )
}

/** Bots on the current host created from a given template cache id or Marketplace listing id. */
export function useBotsFromTemplate(
  templateId: string | null | undefined,
  listingId?: string | null,
): BotView[] {
  const { hostId } = useHostScope()
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  return useMemo(() => {
    if (!templateId && !listingId) return []
    const out: BotView[] = []
    for (const bot of Object.values(byId)) {
      if ((homes[bot.id] ?? null) !== hostId) continue
      const from = bot.fromTemplate
      if (!from) continue
      if (
        (templateId && from.templateId === templateId) ||
        (listingId && from.listingId === listingId)
      ) {
        out.push(bot)
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }, [byId, homes, hostId, templateId, listingId])
}

/** Builds a clean, prefilled New Bot draft from an installed Bot template and opens New Bot. */
export function openNewBotFromTemplate(
  template: InstalledBotTemplate,
  hostId: string | null,
  fallbackAgentId: AgentId,
): void {
  const { manifest } = template
  const avatarSpec = manifest.identity?.avatar
  let avatar: BotAvatar = { kind: 'preset', preset: 'fox', palette: 'fox' }
  if (avatarSpec?.mode === 'preset') {
    avatar = { kind: 'preset', preset: avatarSpec.preset, palette: avatarSpec.palette }
  } else if (avatarSpec?.mode === 'pack' && avatarSpec.fallback) {
    avatar = {
      kind: 'preset',
      preset: avatarSpec.fallback.preset,
      palette: avatarSpec.fallback.palette,
    }
  } else if (avatarSpec?.mode === 'static' && avatarSpec.fallback) {
    avatar = {
      kind: 'preset',
      preset: avatarSpec.fallback.preset,
      palette: avatarSpec.fallback.palette,
    }
  }

  const limits = {
    ...DEFAULT_BOT_LIMITS,
    ...(manifest.defaults?.limits?.maxConcurrent !== undefined
      ? { maxConcurrent: manifest.defaults.limits.maxConcurrent }
      : {}),
    ...(manifest.defaults?.limits?.maxDailyRuns !== undefined
      ? { maxDaily: manifest.defaults.limits.maxDailyRuns }
      : {}),
  }

  const prefill: BotPrefillDraft = {
    name: manifest.name,
    handle: manifest.identity?.handle ?? template.slug,
    description: manifest.description,
    avatar,
    agentId: (manifest.defaults?.agent as AgentId | undefined) ?? fallbackAgentId,
    model: manifest.defaults?.model ?? null,
    effort: manifest.defaults?.effort ?? null,
    grants: [],
    limits,
    roleMarkdown: template.roleMarkdown,
    fromTemplate: {
      templateId: template.id,
      ...(template.source.kind === 'marketplace'
        ? {
            listingId: template.source.listingId,
            handle: template.source.handle,
            slug: template.source.slug,
          }
        : { slug: template.slug }),
      version: template.version,
      roleSha256: template.roleSha256,
      installedAt: Date.now(),
    },
    templateMeta: {
      templateName: manifest.name,
      templateVersion: template.version,
      ...(template.source.kind === 'marketplace' ? { listingId: template.source.listingId } : {}),
      ...(avatarSpec?.mode === 'pack'
        ? { packRef: avatarSpec.pack, packAvatarId: avatarSpec.avatarId }
        : {}),
      ...(template.staticAvatarDataUrl
        ? { staticAvatarDataUrl: template.staticAvatarDataUrl }
        : {}),
      grants: manifest.grants,
      skills: manifest.tools.skills,
      mcp: manifest.tools.mcp,
      routines: manifest.suggestedEntries.routines,
      starters: manifest.starters,
    },
  }

  openBotEditor(null, { hostId, prefill })
}

/** Downloads/updates a Bot template, or downloads it and immediately opens New Bot prefilled. */
export function useGetBotTemplate(): {
  busy: boolean
  get: (listingId: string) => Promise<InstalledBotTemplate | null>
  startFromTemplate: (listingId: string, existing?: InstalledBotTemplate) => Promise<void>
} {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { hostId } = scope
  const templates = useBotTemplates(hostId)
  const agentsById = scope.useAgentsStore((s) => s.byId)
  const [busy, setBusy] = useState(false)

  const get = useCallback(
    async (listingId: string): Promise<InstalledBotTemplate | null> => {
      const before = templates?.some(
        ({ source }) => source.kind === 'marketplace' && source.listingId === listingId,
      )
      setBusy(true)
      try {
        const template = await installBotTemplate(hostId, listingId)
        readyToast(
          t(before ? 'market.get.updated' : 'market.get.installed', {
            name: template.name,
            version: template.version,
          }),
          t('templates.botWhere'),
        )
        return template
      } catch (error) {
        toast(errorMessage(error), undefined, { tone: 'warning' })
        return null
      } finally {
        setBusy(false)
      }
    },
    [hostId, t, templates],
  )

  const startFromTemplate = useCallback(
    async (listingId: string, existing?: InstalledBotTemplate) => {
      const ready = existing ?? (await get(listingId))
      if (!ready) return
      const fallbackAgent = (Object.values(agentsById).find(
        (a) => a !== undefined && a.registered !== false && a.uninstalled !== true,
      )?.id ?? 'claude-code') as AgentId
      openNewBotFromTemplate(ready, hostId, fallbackAgent)
    },
    [agentsById, get, hostId],
  )

  return { busy, get, startFromTemplate }
}

/** Removes a cached Bot template without deleting any Bots created from it. */
export function useRemoveBotTemplate(): (template: InstalledBotTemplate) => Promise<boolean> {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  return useCallback(
    async (template) => {
      try {
        await removeBotTemplate(hostId, template.id)
        toast(t('templates.botCacheRemoved', { name: template.name }), undefined, {
          tone: 'success',
        })
        return true
      } catch (error) {
        toast(errorMessage(error), undefined, { tone: 'warning' })
        return false
      }
    },
    [hostId, t],
  )
}

/** Installs or updates a Marketplace role template. */
export function useGetMarketRole(): {
  busy: boolean
  get: (listingId: string) => Promise<InstalledMarketRole | null>
} {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const roles = useMarketRoles(hostId)
  const [busy, setBusy] = useState(false)
  const get = useCallback(
    async (listingId: string): Promise<InstalledMarketRole | null> => {
      const before = roles?.some(
        ({ source }) => source.kind === 'marketplace' && source.listingId === listingId,
      )
      setBusy(true)
      try {
        const role = await installMarketRole(hostId, listingId)
        const undo = () => void uninstallMarketRole(hostId, role.id).catch(() => {})
        readyToast(
          t(before ? 'market.get.updated' : 'market.get.installed', {
            name: role.title,
            version: role.version,
          }),
          t('templates.roleWhere'),
          undefined,
          before ? undefined : undo,
        )
        return role
      } catch (error) {
        toast(errorMessage(error), undefined, { tone: 'warning' })
        return null
      } finally {
        setBusy(false)
      }
    },
    [hostId, roles, t],
  )
  return { busy, get }
}

/** Uninstalls a Marketplace role template with undo. */
export function useRemoveMarketRole(): (role: InstalledMarketRole) => Promise<boolean> {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  return useCallback(
    async (role) => {
      const { source } = role
      const back = async (id: string) => {
        try {
          await installMarketRole(hostId, id)
          toast(t('market.get.back', { name: role.title }), undefined, { tone: 'success' })
        } catch (error) {
          toast(errorMessage(error), undefined, { tone: 'warning' })
        }
      }
      try {
        await uninstallMarketRole(hostId, role.id)
        toast(
          t('market.get.gone', { name: role.title }),
          source.kind === 'marketplace'
            ? { label: t('market.do.undo'), onClick: () => void back(source.listingId) }
            : undefined,
          { tone: 'success' },
        )
        return true
      } catch (error) {
        toast(errorMessage(error), undefined, { tone: 'warning' })
        return false
      }
    },
    [hostId, t],
  )
}
