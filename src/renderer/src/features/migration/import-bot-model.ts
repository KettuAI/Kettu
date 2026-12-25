// Pure view-model helpers for the Unified Import Bot dialog (#6809).

import {
  BOT_AVATAR_PALETTES,
  BOT_AVATAR_PRESETS,
  type BotAvatar,
  type BotGrant,
} from '@shared/bots'
import {
  MIGRATION_SOURCE_LABELS,
  proposeStandaloneBotIdentity,
  type MigratedBot,
  type MigrationBotOrigin,
  type MigrationPlanV1,
  type SkippedItem,
} from '@shared/migration-contract'

export type BotAccessChoice = 'none' | 'read' | 'write'

export interface ImportBotCandidate {
  key: string
  kind: 'detected' | 'zip' | 'folder'
  origin: MigrationBotOrigin
  bot: MigratedBot
  plan: MigrationPlanV1
  offlineHandle?: string
  /** Filename or folder basename for compact display. */
  packageLabel: string
  /** Optional byte size for verified `.zip` archives. */
  archiveSizeBytes?: number
}

function hashString(input: string): number {
  let hash = 2166136261
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** Picks a stable origami avatar for external Bots that do not carry a Kettu `bot.json` avatar. */
export function resolvePreviewBotAvatar(bot: MigratedBot): BotAvatar {
  if (bot.avatar && (bot.avatar.kind === 'preset' || bot.avatar.kind === 'monogram')) {
    return bot.avatar
  }
  const seed = `${bot.handle || bot.name}`.toLowerCase()
  const h = hashString(seed)
  const preset = BOT_AVATAR_PRESETS[h % BOT_AVATAR_PRESETS.length] ?? 'fox'
  const palette = BOT_AVATAR_PALETTES[(h >>> 5) % BOT_AVATAR_PALETTES.length] ?? 'indigo'
  return { kind: 'preset', preset, palette }
}

export function resolveBotOrigin(bot: MigratedBot, plan: MigrationPlanV1): MigrationBotOrigin {
  if (bot.origin) return bot.origin
  if (plan.migratorVersion === 'offline-zip') return 'kettu-zip'
  if (plan.migratorVersion === 'offline-folder') return 'folder'
  return bot.source
}

export function originLabelKey(origin: MigrationBotOrigin) {
  switch (origin) {
    case 'kettu-zip':
      return 'importDialog.origin.kettuZip' as const
    case 'folder':
      return 'importDialog.origin.folder' as const
    case 't3':
      return 'importDialog.origin.t3' as const
    case 'paseo':
      return 'importDialog.origin.paseo' as const
    default:
      return 'importDialog.origin.orca' as const
  }
}

export function originDisplayName(origin: MigrationBotOrigin): string {
  if (origin === 'kettu-zip') return 'Kettu export'
  if (origin === 'folder') return 'folder'
  return MIGRATION_SOURCE_LABELS[origin]
}

/** Shortens `/Users/alice/.orca/bots/devops` to `~/.orca/bots/devops` for compact display. */
export function formatCompactSourcePath(rawPath: string, origin: MigrationBotOrigin): string {
  const normalized = rawPath.replace(/\\/g, '/')
  if (origin === 'kettu-zip') {
    const parts = normalized.split('/').filter(Boolean)
    return parts[parts.length - 1] ?? rawPath
  }
  const homeMatch = /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(\/.*)?$/.exec(
    normalized,
  )
  if (homeMatch) return `~${homeMatch[1] ?? ''}`
  return rawPath
}

export function pathBasename(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

export function byteLengthUtf8(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

export function formatProposedIdentity(
  bot: MigratedBot,
  existingBots: readonly { name: string; handle: string }[],
): { name: string; handle: string; collided: boolean; existingName: string | null } {
  return proposeStandaloneBotIdentity(bot.name, bot.handle, existingBots)
}

export function buildProjectGrantsFromChoices(
  projects: readonly { path: string; hostPath?: string; name: string }[],
  choices: Readonly<Record<string, BotAccessChoice>>,
  hostName: string | undefined,
): BotGrant[] {
  const grants: BotGrant[] = []
  for (const project of projects) {
    const choice = choices[project.path] ?? 'none'
    if (choice === 'none') continue
    grants.push({
      kind: 'project',
      // `hostId: null` names the Bot's own home computer.
      hostId: null,
      ...(hostName ? { hostName } : {}),
      path: project.hostPath ?? project.path,
      name: project.name,
      level: choice,
    })
  }
  return grants
}

/** Filters plan `skipped` items relevant to the selected Bot for an accurate safety note. */
export function skippedItemsForBot(plan: MigrationPlanV1, bot: MigratedBot): SkippedItem[] {
  const prefix = `${bot.name}/`
  const baseName = pathBasename(bot.sourcePath)
  const relevant = plan.skipped.filter((item) => {
    if (item.label.startsWith(prefix) || item.label === bot.name) return true
    if (item.label.startsWith(`${bot.name} (`)) return true
    if (item.path && (item.path.includes(bot.sourcePath) || item.path.includes(baseName))) {
      return true
    }
    if (item.category === 'credential' || item.category === 'symlink-escape') return true
    if (item.category === 'secret-memory' && plan.bots.length === 1) return true
    return false
  })
  return relevant
}

/** Extracts display filenames for secret-flagged memory entries (e.g. `memory/leaked.md`). */
export function secretMemoryLabels(items: readonly SkippedItem[]): string[] {
  const labels: string[] = []
  for (const item of items) {
    if (item.category !== 'secret-memory') continue
    const raw = item.path || item.label
    const clean = raw.replace(/\\/g, '/')
    if (!labels.includes(clean)) labels.push(clean)
  }
  return labels
}

/** Extracts display paths for workspace files skipped due to size or file-count limits. */
export function skippedWorkspaceFileLabels(items: readonly SkippedItem[]): string[] {
  const labels: string[] = []
  for (const item of items) {
    if (item.category !== 'unsupported') continue
    const raw = item.path || item.label.replace(/^[^/]+\/space\//, '')
    const clean = raw.replace(/\\/g, '/')
    if (clean && !labels.includes(clean)) labels.push(clean)
  }
  return labels
}
