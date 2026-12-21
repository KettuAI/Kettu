// Settings › Import & Migration (`id: 'migration'`) placed directly above Storage (#3451).
// Uses flat hairline `ui-sg-card` / `ui-sg-row` groups with quiet neutral 32x32 monogram tiles,
// millisecond-level directory existence pills, offline package chooser (with #6809 hook),
// direct navigation to Session Import 2.0 & existing settings sections, and migrator cache controls.

import { useEffect, useMemo } from 'react'
import { ArrowDataTransferHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MIGRATION_SOURCE_IDS,
  type DetectedSource,
  type MigrationSourceId,
} from '@shared/migration-contract'
import { useHostScope } from '@renderer/stores/host-scope'
import { detectMigration, migrationHostKey, useMigrationStore } from '@renderer/stores/migration'
import { useViewStore } from '@renderer/stores/view'
import {
  CliSessionsNavRow,
  MigratorCacheRow,
  OfflinePackageRow,
  OtherSettingsNavRow,
  WorkbenchRow,
} from './migration-rows'
import type { GroupDef, RowDef, SectionDef } from './model'

function group(id: string, label: string): GroupDef {
  return { id, label }
}

/**
 * Settings › Import & Migration section definition.
 * Performs millisecond-level directory existence checks only while this section is open.
 */
export function useMigrationSection(): SectionDef {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'migration')
  const hostKey = migrationHostKey(hostId)
  const state = useMigrationStore((s) => s.byHost[hostKey])

  useEffect(() => {
    if (!active) return
    void detectMigration(hostId)
  }, [active, hostId])

  const detectedBySource = useMemo(() => {
    const map = new Map<MigrationSourceId, DetectedSource>()
    for (const item of state?.sources ?? []) map.set(item.source, item)
    return map
  }, [state?.sources])

  const primaryDetectedSource = useMemo<MigrationSourceId | null>(() => {
    for (const id of MIGRATION_SOURCE_IDS) {
      if (detectedBySource.get(id)?.detected) return id
    }
    return null
  }, [detectedBySource])

  const workbenchesGroup = group('workbenches', t('migration.groups.workbenches'))
  const offlineGroup = group('offline', t('migration.groups.offline'))
  const cliAndOtherGroup = group('cli-other', t('migration.groups.cliAndOther'))
  const cacheGroup = group('cache', t('migration.groups.cache'))

  const sourceRows: RowDef[] = MIGRATION_SOURCE_IDS.map((source) => ({
    id: `migration-${source}`,
    setting: `migration.${source}` as const,
    group: workbenchesGroup,
    layout: 'custom',
    render: () => (
      <WorkbenchRow
        source={source}
        hostId={hostId}
        detected={detectedBySource.get(source)?.detected === true}
        isPrimary={primaryDetectedSource === source}
      />
    ),
  }))

  return {
    id: 'migration',
    title: t('sections.migration'),
    description: t('pages.migration'),
    icon: ArrowDataTransferHorizontalIcon,
    rows: [
      ...sourceRows,
      {
        id: 'migration-offline',
        setting: 'migration.offline',
        group: offlineGroup,
        layout: 'custom',
        render: () => <OfflinePackageRow hostId={hostId} />,
      },
      {
        id: 'migration-cli-sessions',
        setting: 'migration.cli-sessions',
        group: cliAndOtherGroup,
        layout: 'custom',
        render: () => <CliSessionsNavRow hostId={hostId} />,
      },
      {
        id: 'migration-other-settings',
        setting: 'migration.other-settings',
        group: cliAndOtherGroup,
        layout: 'custom',
        render: () => <OtherSettingsNavRow hostId={hostId} />,
      },
      {
        id: 'migration-cache',
        setting: 'migration.cache',
        group: cacheGroup,
        layout: 'custom',
        render: () => <MigratorCacheRow hostId={hostId} />,
      },
    ],
  }
}
