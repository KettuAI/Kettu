// Settings › Import & Migration (`id: 'migration'`) placed directly above Storage (#3451).
// Uses flat hairline `ui-sg-card` / `ui-sg-row` groups with quiet neutral 32x32 monogram tiles,
// millisecond-level directory existence pills, offline package chooser (with #6809 hook),
// direct navigation to Session Import 2.0 & existing settings sections, and migrator cache controls.

import { useMemo } from 'react'
import { ArrowDataTransferHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MIGRATION_SOURCE_IDS,
  MIGRATION_SOURCE_LABELS,
  type DetectedSource,
  type MigrationSourceId,
} from '@shared/migration-contract'
import { useMigrationAvailability } from '@renderer/features/migration/use-migration-availability'
import { useHostContext } from '@renderer/lib/host-features'
import { useHostScope } from '@renderer/stores/host-scope'
import { migrationHostKey, useMigrationStore } from '@renderer/stores/migration'
import { useViewStore } from '@renderer/stores/view'
import {
  CliSessionsNavRow,
  MigratorCacheRow,
  OfflinePackageRow,
  OtherSettingsNavRow,
  WorkbenchRow,
} from './migration-rows'
import type { GroupDef, RowDef, SectionDef } from './model'

function group(id: string, label: string, description?: string): GroupDef {
  return { id, label, description }
}

/**
 * Settings › Import & Migration section definition.
 * Performs millisecond-level directory existence checks only while this section is open.
 */
export function useMigrationSection(): SectionDef {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'storage')
  const hostKey = migrationHostKey(hostId)
  const state = useMigrationStore((s) => s.byHost[hostKey])

  const onHost = useHostContext()
  const availability = useMigrationAvailability(hostId, active)
  const unavailable = availability === 'unavailable'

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

  const workbenchesGroup = group(
    'workbenches',
    t('migration.groups.workbenches'),
    unavailable ? t('migration.unavailable.instead', onHost) : undefined,
  )
  const offlineGroup = group('offline', t('migration.groups.offline'))
  const cliAndOtherGroup = group('cli-other', t('migration.groups.cliAndOther'))
  const cacheGroup = group('cache', t('migration.groups.cache'))

  const sourceRows: RowDef[] = MIGRATION_SOURCE_IDS.map((source) => {
    const description = unavailable
      ? t('migration.unavailable.source', { ...onHost, tool: MIGRATION_SOURCE_LABELS[source] })
      : availability === 'failed'
        ? t('migration.checkFailed')
        : t(`migration.sources.${source}.description`)
    return {
      id: `migration-${source}`,
      setting: `migration.${source}` as const,
      description,
      group: workbenchesGroup,
      layout: 'custom',
      render: () => (
        <WorkbenchRow
          source={source}
          hostId={hostId}
          detected={detectedBySource.get(source)?.detected === true}
          isPrimary={primaryDetectedSource === source}
          availability={availability}
          description={description}
        />
      ),
    }
  })

  const cacheDescription = t(
    state?.cache?.cached
      ? 'migration.cache.cachedDescription'
      : unavailable
        ? 'migration.cache.unavailableDescription'
        : 'migration.cache.emptyDescription',
  )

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
        description: cacheDescription,
        group: cacheGroup,
        layout: 'custom',
        render: () => <MigratorCacheRow hostId={hostId} description={cacheDescription} />,
      },
    ],
  }
}
