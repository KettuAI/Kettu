// Hooks and helpers for installing, instantiating, updating, and removing Bot templates and
// Marketplace Role templates on the active host.

import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { InstalledBotTemplate } from '@shared/bot-templates'
import { BOT_AVATAR_EXT } from '@shared/bot-avatar-image'
import { DEFAULT_BOT_LIMITS, type BotAvatar, type BotLimits, type BotView } from '@shared/bots'
import type { InstalledMarketRole } from '@shared/role-templates'
import { isTimeLimit } from '@shared/routines'
import { roleText, templateAnimal, templateRoutines, templateText } from '@shared/template-view'
import type { AgentId } from '@shared/thread'
import { toast } from '@renderer/components/ui/toast'
import { avatarFromDataUrl } from '@renderer/features/bots/avatar-image'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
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
export async function openNewBotFromTemplate(
  template: InstalledBotTemplate,
  hostId: string | null,
  fallbackAgentId: AgentId,
): Promise<void> {
  const { manifest } = template
  const text = templateText(template, currentLocale())
  const routines = templateRoutines(manifest.suggestedEntries.routines)
  const avatarSpec = manifest.identity?.avatar
  const animal = templateAnimal(avatarSpec)
  const upload = template.staticAvatarDataUrl
    ? await avatarFromDataUrl(template.staticAvatarDataUrl)
    : null
  let avatar: BotAvatar = { kind: 'preset', preset: 'fox', palette: 'fox' }
  if (upload) {
    avatar = { kind: 'image', file: `avatar.${BOT_AVATAR_EXT[upload.mimeType]}` }
  } else if (animal) {
    avatar = animal
  } else if (avatarSpec && avatarSpec.mode !== 'preset' && avatarSpec.fallback) {
    avatar = { kind: 'preset', ...avatarSpec.fallback }
  }

  const { maxConcurrent, maxDailyRuns, maxRunMinutes } = manifest.defaults?.limits ?? {}
  const limits: BotLimits = {
    ...DEFAULT_BOT_LIMITS,
    ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    ...(maxDailyRuns !== undefined ? { maxDaily: maxDailyRuns } : {}),
    ...(isTimeLimit(maxRunMinutes) ? { timeLimitMinutes: maxRunMinutes } : {}),
  }

  const prefill: BotPrefillDraft = {
    name: text.name,
    handle: manifest.identity?.handle ?? template.slug,
    description: text.description,
    avatar,
    ...(upload ? { upload } : {}),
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
      templateName: text.name,
      templateVersion: template.version,
      ...(template.source.kind === 'marketplace' ? { listingId: template.source.listingId } : {}),
      ...(avatarSpec?.mode === 'pack' && !animal
        ? { packRef: avatarSpec.pack, packAvatarId: avatarSpec.avatarId }
        : {}),
      grants: manifest.grants,
      skills: manifest.tools.skills,
      mcp: manifest.tools.mcp,
      routines: routines.ready,
      incompleteRoutines: routines.incomplete,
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
            name: templateText(template, currentLocale()).name,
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
      await openNewBotFromTemplate(ready, hostId, fallbackAgent)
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
        const { name } = templateText(template, currentLocale())
        toast(t('templates.botCacheRemoved', { name }), undefined, { tone: 'success' })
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
            name: roleText(role, currentLocale()).name,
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
      const { name } = roleText(role, currentLocale())
      const back = async (id: string) => {
        try {
          await installMarketRole(hostId, id)
          toast(t('market.get.back', { name }), undefined, { tone: 'success' })
        } catch (error) {
          toast(errorMessage(error), undefined, { tone: 'warning' })
        }
      }
      try {
        await uninstallMarketRole(hostId, role.id)
        toast(
          t('market.get.gone', { name }),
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
