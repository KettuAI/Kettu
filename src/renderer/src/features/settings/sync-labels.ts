import type { TFunction } from 'i18next'
import type { ConfigSyncConflictItem, SyncBackupSnapshot } from '@shared/config-sync'

/** What is in conflict: a setting by its name, with the entry of it when it is only one. */
export function syncConflictTitle(
  t: TFunction<'settings'>,
  { itemId, entry, title }: Pick<ConfigSyncConflictItem, 'itemId' | 'entry' | 'title'>,
): string {
  const names: Partial<Record<string, string>> = {
    'general.sessionTitleConstraints': t('general.sessionTitleConstraints.name'),
    'workflow.customModelTiers': t('sync.dialogs.conflict.settings.modelTiers'),
    'thread.alwaysOpenIn': t('sync.dialogs.conflict.settings.linkSites'),
    'appearance.trayWidgets': t('sync.dialogs.conflict.settings.trayWidgets'),
    startModes: t('sync.dialogs.conflict.settings.startModes'),
    atLimit: t('sync.dialogs.conflict.settings.atLimit'),
  }
  const name = names[itemId] ?? title
  return entry?.[0]
    ? t('sync.dialogs.conflict.entryTitle', { setting: name, entry: entry[0] })
    : name
}

/** Which kind of item is in conflict. */
export function syncConflictBadge(
  t: TFunction<'settings'>,
  { domain, itemId }: Pick<ConfigSyncConflictItem, 'domain' | 'itemId'>,
): string {
  switch (domain) {
    case 'settings':
    case 'client-prefs':
      return t('sync.dialogs.conflict.badge.setting')
    case 'themes':
      return t('sync.dialogs.conflict.badge.theme')
    case 'skills':
      return t('sync.dialogs.conflict.badge.skill')
    case 'mcp':
      return t('sync.dialogs.conflict.badge.mcp')
    case 'workflows':
      return t('sync.dialogs.conflict.badge.workflow')
    case 'commands-roles':
      return itemId.startsWith('role:')
        ? t('sync.dialogs.conflict.badge.role')
        : t('sync.dialogs.conflict.badge.command')
    case 'plugins':
      return t('sync.dialogs.conflict.badge.plugin')
    case 'memory':
      return t('sync.dialogs.conflict.badge.memory')
    case 'secrets':
      return t('sync.dialogs.conflict.badge.secret')
    case 'tasks-board':
      return t('sync.dialogs.conflict.badge.project')
    case 'hosts-network':
    case 'optional':
      if (itemId.startsWith('bot-persona:')) return t('sync.dialogs.conflict.badge.bot')
      if (itemId.startsWith('routine:')) return t('sync.dialogs.conflict.badge.routine')
      if (itemId.startsWith('model-provider:')) return t('sync.dialogs.conflict.badge.provider')
      if (itemId.startsWith('ssh-')) return t('sync.dialogs.conflict.badge.ssh')
      return t('sync.dialogs.conflict.badge.network')
  }
}

/** What a snapshot was taken before. */
export function syncSnapshotKind(t: TFunction<'settings'>, snapshot: SyncBackupSnapshot): string {
  if (snapshot.automatic) return t('sync.dialogs.conflict.kind.automatic')
  return snapshot.reason === 'pre-approval-apply'
    ? t('sync.dialogs.conflict.kind.approval')
    : t('sync.dialogs.conflict.kind.manual')
}
