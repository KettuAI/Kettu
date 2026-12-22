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
  }
  const name = names[itemId] ?? title
  return entry?.[0]
    ? t('sync.dialogs.conflict.entryTitle', { setting: name, entry: entry[0] })
    : name
}

/** What a snapshot was taken before. */
export function syncSnapshotKind(t: TFunction<'settings'>, snapshot: SyncBackupSnapshot): string {
  if (snapshot.automatic) return t('sync.dialogs.conflict.kind.automatic')
  return snapshot.reason === 'pre-approval-apply'
    ? t('sync.dialogs.conflict.kind.approval')
    : t('sync.dialogs.conflict.kind.manual')
}
