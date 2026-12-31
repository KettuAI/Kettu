// Bot template (`bot-template`) and Role template (`role`) helpers for Kettu's built-in
// Marketplace extension MCP tools (keeps `extension-tools.ts` focused and under size limits).

import type { InstalledBotTemplate } from '@shared/bot-templates'
import type { BotView } from '@shared/bots'
import type { CommunityListing } from '@shared/market-community'
import type { InstalledMarketRole } from '@shared/role-templates'
import type {
  ExtensionChangeOutcome,
  ExtensionInstallPreview,
  ExtensionRestore,
} from '@shared/thread'

export interface TemplateExtensionDeps {
  getListing(id: string): Promise<CommunityListing>
  listBotTemplates?(): Promise<InstalledBotTemplate[]>
  installMarketplaceBotTemplate?(listingId: string): Promise<InstalledBotTemplate>
  removeBotTemplate?(id: string): Promise<void>
  listBots?(): Promise<BotView[]>
  listMarketRoles?(): Promise<InstalledMarketRole[]>
  installMarketplaceRole?(listingId: string): Promise<InstalledMarketRole>
  setMarketRoleEnabled?(id: string, enabled: boolean): Promise<void>
  uninstallMarketRole?(id: string): Promise<void>
}

export interface TemplatePlan {
  ask: { action: 'install'; install: ExtensionInstallPreview; items: [] }
  what: string
  canDirect: false
  apply(asked: boolean): Promise<{
    text: string
    data: Record<string, unknown>
    outcome: ExtensionChangeOutcome
    restore: ExtensionRestore[]
    install: ExtensionInstallPreview
  }>
}

export function formatThemeInstallError(code: string): string {
  switch (code) {
    case 'cloud-off':
      return 'Kettu’s Marketplace catalog is turned off in Local mode, so Marketplace themes cannot be downloaded.'
    case 'signed-out':
      return 'Sign in to a Kettu account to install this Marketplace theme.'
    case 'not-found':
      return 'Theme listing was not found on the Kettu Marketplace.'
    case 'taken-down':
      return 'This theme listing has been taken down from the Kettu Marketplace.'
    case 'unreachable':
      return 'Could not reach the Kettu Marketplace to download this theme.'
    case 'mismatch':
      return 'Downloaded theme files failed integrity verification.'
    default:
      return `Theme package could not be installed (${code}).`
  }
}

/** Verifies template/role restore entries before Undo mutates any state. */
export function checkTemplateRestore(
  item: Extract<
    ExtensionRestore,
    { kind: 'remove_bot_template' | 'uninstall_role' | 'role_enabled' }
  >,
  botTemplates: readonly InstalledBotTemplate[],
  marketRoles: readonly InstalledMarketRole[],
): string | null {
  if (item.kind === 'remove_bot_template') {
    return botTemplates.some((t) => t.id === item.templateId)
      ? null
      : 'The installed Bot template is no longer present.'
  }
  if (item.kind === 'uninstall_role') {
    return marketRoles.some((r) => r.id === item.roleId)
      ? null
      : 'The installed role template is no longer present.'
  }
  const role = marketRoles.find((r) => r.id === item.roleId)
  if (!role) return 'A role this change switched is no longer installed.'
  if (role.enabled !== item.to) {
    return `${role.title} was changed again since, so nothing was undone.`
  }
  return null
}

/** Formats downloaded Bot templates and installed Marketplace roles for `list_extensions`. */
export function formatTemplateLists(input: {
  wantBotTemplates: boolean
  wantRoles: boolean
  explicitKind?: string
  rawBotTemplates: readonly InstalledBotTemplate[]
  rawBots: readonly BotView[]
  rawMarketRoles: readonly InstalledMarketRole[]
}): { sections: string[]; data: Record<string, unknown> } {
  const sections: string[] = []
  const data: Record<string, unknown> = {}

  if (input.wantBotTemplates) {
    const botTemplates = input.rawBotTemplates.map((tpl) => {
      const usedByBots = input.rawBots.filter(
        (bot) =>
          bot.fromTemplate?.templateId === tpl.id ||
          (tpl.source.kind === 'marketplace' &&
            bot.fromTemplate?.listingId === tpl.source.listingId),
      ).length
      return {
        id: tpl.id,
        slug: tpl.slug,
        name: tpl.name,
        version: tpl.version,
        source:
          tpl.source.kind === 'marketplace'
            ? `kettu:${tpl.source.listingId}`
            : (tpl.source.path ?? 'local'),
        usedByBots,
      }
    })
    if (input.explicitKind === 'bot-template' || botTemplates.length > 0) {
      data.botTemplates = botTemplates
      sections.push(
        botTemplates.length === 0
          ? 'Bot templates: none downloaded.'
          : `Bot templates (${botTemplates.length}):\n` +
              botTemplates
                .map(
                  (tpl) =>
                    `- ${tpl.id} "${tpl.name}" (v${tpl.version}): ${tpl.source}; used by ${tpl.usedByBots} bot${tpl.usedByBots === 1 ? '' : 's'}`,
                )
                .join('\n'),
      )
    }
  }

  if (input.wantRoles) {
    const roles = input.rawMarketRoles.map((role) => ({
      id: role.id,
      slug: role.slug,
      title: role.title,
      version: role.version,
      enabled: role.enabled,
      source:
        role.source.kind === 'marketplace'
          ? `kettu:${role.source.listingId}`
          : (role.source.path ?? 'local'),
    }))
    if (input.explicitKind === 'role' || roles.length > 0) {
      data.roles = roles
      sections.push(
        roles.length === 0
          ? 'Roles (Marketplace): none installed.'
          : `Roles (${roles.length}):\n` +
              roles
                .map(
                  (role) =>
                    `- ${role.id} "${role.title}" (${role.slug}, v${role.version}): ${role.enabled ? 'on' : 'off'}; ${role.source}`,
                )
                .join('\n'),
      )
    }
  }

  return { sections, data }
}

/** Plans a confirmation-gated Marketplace Bot template download. */
export async function planInstallBotTemplate(
  deps: TemplateExtensionDeps,
  listingId: string | null,
  rawId: string | undefined,
  source: string | undefined,
  refuse: (message: string) => never,
): Promise<TemplatePlan> {
  if (!deps.installMarketplaceBotTemplate) {
    refuse('Bot template installation is not available on this host.')
  }
  if (source !== undefined) {
    refuse(
      'Bot templates can only be installed from the Kettu Marketplace by listing id (use id, not source).',
    )
  }
  if (!listingId) {
    refuse(
      `Not a Kettu Marketplace Bot template listing id: ${rawId}. Use search_marketplace with kind "bot-template".`,
    )
  }
  const found = await deps.getListing(listingId)
  if (found.state !== 'listed') {
    refuse(
      found.state === 'taken-down'
        ? `Bot template listing ${listingId} has been taken down.`
        : `Bot template listing ${listingId} was not found on the Kettu Marketplace.`,
    )
  }
  if (found.listing.kind !== 'bot-template') {
    refuse(
      `Listing ${listingId} is a ${found.listing.kind}, not a bot-template. Match kind to the listing.`,
    )
  }
  const existing = (await deps.listBotTemplates?.()) ?? []
  if (existing.some((t) => t.source.kind === 'marketplace' && t.source.listingId === listingId)) {
    refuse(
      `Nothing was done: Bot template "${found.listing.name}" is already downloaded on this host.`,
    )
  }

  const preview: ExtensionInstallPreview = {
    kind: 'bot-template',
    installedId: null,
    listingId,
    name: found.listing.slug,
    title: found.listing.name,
    publisher: `@${found.listing.handle}`,
    trust:
      found.listing.visibility === 'private'
        ? 'private'
        : found.listing.official
          ? 'official'
          : 'community',
    sourceKind: 'kettu',
    sourceLabel: `@${found.listing.handle}/${found.listing.slug}`,
    risk: 'caution',
    ...(found.listing.botTemplate?.rolePreview
      ? { rolePreview: found.listing.botTemplate.rolePreview }
      : {}),
  }

  return {
    ask: { action: 'install', install: preview, items: [] },
    what: `download Bot template "${found.listing.name}"`,
    canDirect: false,
    apply: async () => {
      const installed = await deps.installMarketplaceBotTemplate!(listingId)
      return {
        text:
          `Downloaded Bot template "${installed.name}" (v${installed.version}). ` +
          'The user can now create a Bot from it in Marketplace › Installed › Templates.',
        data: {
          kind: 'bot-template',
          id: installed.id,
          title: installed.name,
          version: installed.version,
        },
        outcome: { kind: 'done' },
        restore: [{ kind: 'remove_bot_template', templateId: installed.id }],
        install: {
          ...preview,
          installedId: installed.id,
          suggestedTools: {
            skills: installed.manifest.tools.skills.map((s) => s.ref),
            mcp: installed.manifest.tools.mcp.map((m) => m.ref),
          },
        },
      }
    },
  }
}

/** Plans a confirmation-gated Marketplace Role template installation. */
export async function planInstallRole(
  deps: TemplateExtensionDeps,
  listingId: string | null,
  rawId: string | undefined,
  source: string | undefined,
  refuse: (message: string) => never,
): Promise<TemplatePlan> {
  if (!deps.installMarketplaceRole) {
    refuse('Role template installation is not available on this host.')
  }
  if (source !== undefined) {
    refuse(
      'Role templates can only be installed from the Kettu Marketplace by listing id (use id, not source).',
    )
  }
  if (!listingId) {
    refuse(
      `Not a Kettu Marketplace role listing id: ${rawId}. Use search_marketplace with kind "role".`,
    )
  }
  const found = await deps.getListing(listingId)
  if (found.state !== 'listed') {
    refuse(
      found.state === 'taken-down'
        ? `Role listing ${listingId} has been taken down.`
        : `Role listing ${listingId} was not found on the Kettu Marketplace.`,
    )
  }
  if (found.listing.kind !== 'role') {
    refuse(
      `Listing ${listingId} is a ${found.listing.kind}, not a role. Match kind to the listing.`,
    )
  }
  const existing = (await deps.listMarketRoles?.()) ?? []
  const installedAlready = existing.find(
    (r) => r.source.kind === 'marketplace' && r.source.listingId === listingId,
  )
  if (installedAlready) {
    refuse(
      `Nothing was done: role "${installedAlready.title}" is already installed (id ${installedAlready.id}). ` +
        `Use switch_extension with { kind: "role", id: "${installedAlready.id}", enabled: true } to turn it on.`,
    )
  }

  const preview: ExtensionInstallPreview = {
    kind: 'role',
    installedId: null,
    listingId,
    name: found.listing.slug,
    title: found.listing.name,
    publisher: `@${found.listing.handle}`,
    trust:
      found.listing.visibility === 'private'
        ? 'private'
        : found.listing.official
          ? 'official'
          : 'community',
    sourceKind: 'kettu',
    sourceLabel: `@${found.listing.handle}/${found.listing.slug}`,
    risk: 'caution',
    ...(found.listing.role?.bodyPreview ? { rolePreview: found.listing.role.bodyPreview } : {}),
    ...(found.listing.role &&
    (found.listing.role.skills.length > 0 || found.listing.role.mcp.length > 0)
      ? { suggestedTools: { skills: found.listing.role.skills, mcp: found.listing.role.mcp } }
      : {}),
  }

  return {
    ask: { action: 'install', install: preview, items: [] },
    what: `install role "${found.listing.name}"`,
    canDirect: false,
    apply: async () => {
      const installed = await deps.installMarketplaceRole!(listingId)
      return {
        text: `Installed role "${installed.title}" (${installed.slug}, v${installed.version}).`,
        data: {
          kind: 'role',
          id: installed.id,
          slug: installed.slug,
          title: installed.title,
          version: installed.version,
        },
        outcome: { kind: 'done' },
        restore: [{ kind: 'uninstall_role', roleId: installed.id }],
        install: { ...preview, installedId: installed.id },
      }
    },
  }
}
