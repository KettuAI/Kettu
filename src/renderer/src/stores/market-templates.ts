// Host-scoped store for downloaded Bot templates (`bot-template`) and Marketplace role templates (`role`).

import { create } from 'zustand'
import type {
  BotTemplatePreview,
  BotTemplateProblem,
  InstalledBotTemplate,
} from '@shared/bot-templates'
import type {
  InstalledMarketRole,
  RoleTemplatePreview,
  RoleTemplateProblem,
} from '@shared/role-templates'
import { hostAt } from '@renderer/lib/host'
import { loadKettuRoles } from './kettu-roles'

export interface HostBotTemplates {
  templates: readonly InstalledBotTemplate[]
  at: number
}

export interface HostMarketRoles {
  roles: readonly InstalledMarketRole[]
  at: number
}

interface MarketTemplatesStore {
  botTemplatesByHost: Readonly<Record<string, HostBotTemplates>>
  rolesByHost: Readonly<Record<string, HostMarketRoles>>
}

export const NO_BOT_TEMPLATES: readonly InstalledBotTemplate[] = []
export const NO_MARKET_ROLES: readonly InstalledMarketRole[] = []

const MAX_PREVIEWS = 24
const keyOf = (hostId: string | null): string => hostId ?? 'local'

export const useMarketTemplatesStore = create<MarketTemplatesStore>()(() => ({
  botTemplatesByHost: {},
  rolesByHost: {},
}))

const readingBots = new Map<string, Promise<void>>()
const readingRoles = new Map<string, Promise<void>>()

/** Reads cached Bot templates on `hostId`. */
export function loadBotTemplates(hostId: string | null, maxAge = 0): Promise<void> {
  const key = keyOf(hostId)
  const known = useMarketTemplatesStore.getState().botTemplatesByHost[key]
  if (known && Date.now() - known.at < maxAge) return Promise.resolve()
  const running = readingBots.get(key)
  if (running) return running
  const read = hostAt(hostId, 'botTemplates.list', undefined)
    .then(
      (res) => (Array.isArray(res?.templates) ? res.templates : NO_BOT_TEMPLATES),
      () => known?.templates ?? NO_BOT_TEMPLATES,
    )
    .then((templates) => {
      useMarketTemplatesStore.setState((s) => ({
        botTemplatesByHost: {
          ...s.botTemplatesByHost,
          [key]: { templates, at: Date.now() },
        },
      }))
    })
    .finally(() => readingBots.delete(key))
  readingBots.set(key, read)
  return read
}

/** Reads Marketplace-installed role templates on `hostId`. */
export function loadMarketRoles(hostId: string | null, maxAge = 0): Promise<void> {
  const key = keyOf(hostId)
  const known = useMarketTemplatesStore.getState().rolesByHost[key]
  if (known && Date.now() - known.at < maxAge) return Promise.resolve()
  const running = readingRoles.get(key)
  if (running) return running
  const read = hostAt(hostId, 'roles.listMarket', undefined)
    .then(
      (res) => (Array.isArray(res?.roles) ? res.roles : NO_MARKET_ROLES),
      () => known?.roles ?? NO_MARKET_ROLES,
    )
    .then((roles) => {
      useMarketTemplatesStore.setState((s) => ({
        rolesByHost: {
          ...s.rolesByHost,
          [key]: { roles, at: Date.now() },
        },
      }))
    })
    .finally(() => readingRoles.delete(key))
  readingRoles.set(key, read)
  return read
}

export function useBotTemplates(hostId: string | null): readonly InstalledBotTemplate[] | null {
  return useMarketTemplatesStore((s) => s.botTemplatesByHost[keyOf(hostId)]?.templates ?? null)
}

export function useMarketRoles(hostId: string | null): readonly InstalledMarketRole[] | null {
  return useMarketTemplatesStore((s) => s.rolesByHost[keyOf(hostId)]?.roles ?? null)
}

export function botTemplatesChanged(hostId: string | null): void {
  if (useMarketTemplatesStore.getState().botTemplatesByHost[keyOf(hostId)]) {
    void refreshBotTemplates(hostId)
  }
}

export function marketRolesChanged(hostId: string | null): void {
  if (useMarketTemplatesStore.getState().rolesByHost[keyOf(hostId)]) {
    void refreshMarketRoles(hostId)
  }
}

async function refreshBotTemplates(hostId: string | null): Promise<void> {
  await readingBots.get(keyOf(hostId))
  await loadBotTemplates(hostId)
}

async function refreshMarketRoles(hostId: string | null): Promise<void> {
  await readingRoles.get(keyOf(hostId))
  await loadMarketRoles(hostId)
  void loadKettuRoles(hostId)
}

export async function installBotTemplate(
  hostId: string | null,
  listingId: string,
): Promise<InstalledBotTemplate> {
  const { template } = await hostAt(hostId, 'botTemplates.installMarketplace', { id: listingId })
  await refreshBotTemplates(hostId)
  return template
}

export async function installBotTemplateFolder(
  hostId: string | null,
  path: string,
): Promise<
  { ok: true; template: InstalledBotTemplate } | { ok: false; problems: BotTemplateProblem[] }
> {
  const outcome = await hostAt(hostId, 'botTemplates.installFolder', { path })
  if (outcome.ok) await refreshBotTemplates(hostId)
  return outcome
}

export async function removeBotTemplate(hostId: string | null, id: string): Promise<void> {
  await hostAt(hostId, 'botTemplates.remove', { id })
  await refreshBotTemplates(hostId)
}

export async function exportBotTemplateFromBot(
  hostId: string | null,
  botId: string,
  targetDir: string,
): Promise<{ folder: string; stripped: string[]; warnings: string[] }> {
  return hostAt(hostId, 'botTemplates.exportFromBot', { botId, targetDir })
}

export async function preparePublishBotTemplateFromBot(
  hostId: string | null,
  botId: string,
): Promise<{ folder: string; stripped: string[]; warnings: string[] }> {
  return hostAt(hostId, 'botTemplates.preparePublishFromBot', { botId })
}

export async function installMarketRole(
  hostId: string | null,
  listingId: string,
): Promise<InstalledMarketRole> {
  const { role } = await hostAt(hostId, 'roles.installMarketplace', { id: listingId })
  await refreshMarketRoles(hostId)
  return role
}

export async function installMarketRoleFolder(
  hostId: string | null,
  path: string,
): Promise<
  { ok: true; role: InstalledMarketRole } | { ok: false; problems: RoleTemplateProblem[] }
> {
  const outcome = await hostAt(hostId, 'roles.installFolder', { path })
  if (outcome.ok) await refreshMarketRoles(hostId)
  return outcome
}

export async function setMarketRoleEnabled(
  hostId: string | null,
  id: string,
  enabled: boolean,
): Promise<void> {
  await hostAt(hostId, 'roles.setMarketEnabled', { id, enabled })
  await refreshMarketRoles(hostId)
}

export async function uninstallMarketRole(hostId: string | null, id: string): Promise<void> {
  await hostAt(hostId, 'roles.uninstallMarket', { id })
  await refreshMarketRoles(hostId)
}

export async function preparePublishUserRole(
  hostId: string | null,
  slug: string,
): Promise<{ folder: string; stripped: string[]; warnings: string[] }> {
  return hostAt(hostId, 'roles.preparePublish', { slug })
}

const botPreviews = new Map<string, Promise<BotTemplatePreview>>()
const rolePreviews = new Map<string, Promise<RoleTemplatePreview>>()

function cached<T>(map: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  const hit = map.get(key)
  if (hit) {
    map.delete(key)
    map.set(key, hit)
    return hit
  }
  const promise = read().catch((error: unknown) => {
    map.delete(key)
    throw error
  })
  map.set(key, promise)
  for (const old of [...map.keys()].slice(0, -MAX_PREVIEWS)) map.delete(old)
  return promise
}

export function botTemplatePreview(
  hostId: string | null,
  listingId: string,
  version: string,
): Promise<BotTemplatePreview> {
  return cached(botPreviews, `${keyOf(hostId)}\0${listingId}\0${version}`, () =>
    hostAt(hostId, 'botTemplates.preview', { id: listingId }),
  )
}

export function roleTemplatePreview(
  hostId: string | null,
  listingId: string,
  version: string,
): Promise<RoleTemplatePreview> {
  return cached(rolePreviews, `${keyOf(hostId)}\0${listingId}\0${version}`, () =>
    hostAt(hostId, 'roles.previewMarketplace', { id: listingId }),
  )
}
