// Host RPC contract for Marketplace Bot templates (`bot-template`) and Role templates (`role`).

import type { BotTemplatePreview, BotTemplateProblem, InstalledBotTemplate } from './bot-templates'
import type {
  InstalledMarketRole,
  MarketRoleSuggests,
  RoleTemplatePreview,
  RoleTemplateProblem,
} from './role-templates'
import type { TemplateLocales } from './template-view'
import type { CommandOrigin } from './thread'

/** Role surfaced to New session and tools. */
export interface KettuRole {
  ref: string
  title: string
  description: string
  /** Its title and description by language, for a role from the Marketplace. */
  locales?: TemplateLocales
  suggests: MarketRoleSuggests
  origin: CommandOrigin
}

/** Skill and MCP server names a role declares in its front matter. */
export interface RoleNeeds {
  skills: string[]
  mcp: string[]
}

/** Full editable/inspectable representation of a role on a host. */
export interface EditableKettuRole {
  ref: string
  slug: string
  title: string
  description: string
  locales?: TemplateLocales
  suggests: MarketRoleSuggests
  needs: RoleNeeds
  body: string
  origin: CommandOrigin
  enabled?: boolean
  file: string
}

/** Input to create or update a user-owned role under `marketplace/roles/<slug>.md`. */
export interface SaveKettuRoleParams {
  slug: string
  previousSlug?: string
  title: string
  description?: string
  suggests?: MarketRoleSuggests
  needs?: RoleNeeds
  body: string
}

export interface TemplateContract {
  /** Lists downloaded Bot templates cached on this host (used by Installed › Templates). */
  'botTemplates.list': {
    params: void
    result: { templates: InstalledBotTemplate[] }
  }
  /** Downloads and validates a Marketplace Bot template for listing-page preview (does not cache). */
  'botTemplates.preview': {
    params: { id: string }
    result: BotTemplatePreview
  }
  /** Downloads, verifies SHA-256, and caches a Marketplace Bot template locally. */
  'botTemplates.installMarketplace': {
    params: { id: string }
    result: { template: InstalledBotTemplate }
  }
  /** Installs a Bot template from a local folder containing `bot.yaml` + `ROLE.md`. */
  'botTemplates.installFolder': {
    params: { path: string }
    result:
      { ok: true; template: InstalledBotTemplate } | { ok: false; problems: BotTemplateProblem[] }
  }
  /** Removes a cached Bot template without affecting any Bots already created from it. */
  'botTemplates.remove': {
    params: { id: string }
    result: void
  }
  /** Exports a sanitized offline Bot template folder (`bot.yaml` + `ROLE.md`) from an existing Bot. */
  'botTemplates.exportFromBot': {
    params: { botId: string; targetDir: string }
    result: { folder: string; stripped: string[]; warnings: string[] }
  }
  /** Stages a sanitized Bot template folder ready for the unified Marketplace Publish flow. */
  'botTemplates.preparePublishFromBot': {
    params: { botId: string }
    result: { folder: string; stripped: string[]; warnings: string[] }
  }
  /** Lists Marketplace-installed role templates on this host (including disabled ones). */
  'roles.listMarket': {
    params: void
    result: { roles: InstalledMarketRole[] }
  }
  /** Downloads and validates a Marketplace role template for listing-page preview. */
  'roles.previewMarketplace': {
    params: { id: string }
    result: RoleTemplatePreview
  }
  /** Downloads, verifies SHA-256, and installs a Marketplace role template into the host role library. */
  'roles.installMarketplace': {
    params: { id: string }
    result: { role: InstalledMarketRole }
  }
  /** Installs a standalone role template folder containing `ROLE.md`. */
  'roles.installFolder': {
    params: { path: string }
    result: { ok: true; role: InstalledMarketRole } | { ok: false; problems: RoleTemplateProblem[] }
  }
  /** Enables or disables a Marketplace-installed role template without uninstalling it. */
  'roles.setMarketEnabled': {
    params: { id: string; enabled: boolean }
    result: void
  }
  /** Uninstalls a Marketplace-installed role template. */
  'roles.uninstallMarket': {
    params: { id: string }
    result: void
  }
  /** Stages a sanitized user-authored role folder ready for the unified Marketplace Publish flow. */
  'roles.preparePublish': {
    params: { slug: string }
    result: { folder: string; stripped: string[]; warnings: string[] }
  }
}

export const TEMPLATE_METHODS = [
  'botTemplates.list',
  'botTemplates.preview',
  'botTemplates.installMarketplace',
  'botTemplates.installFolder',
  'botTemplates.remove',
  'botTemplates.exportFromBot',
  'botTemplates.preparePublishFromBot',
  'roles.listMarket',
  'roles.previewMarketplace',
  'roles.installMarketplace',
  'roles.installFolder',
  'roles.setMarketEnabled',
  'roles.uninstallMarket',
  'roles.preparePublish',
] as const satisfies readonly (keyof TemplateContract)[]
