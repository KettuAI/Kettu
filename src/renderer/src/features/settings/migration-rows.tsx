// Row components for Settings › Import & Migration (#3451).

import '@renderer/features/migration/migration.css'
import { useState } from 'react'
import { ArrowRight01Icon, Delete02Icon, SecurityCheckIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { MIGRATION_SOURCE_LABELS, type MigrationSourceId } from '@shared/migration-contract'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import {
  dispatchOfflinePackageSelection,
  triggerOpenSessionImport,
} from '@renderer/features/migration/offline-hook'
import { storageBytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { isMac, isWeb } from '@renderer/lib/platform'
import { scopeOfHost } from '@renderer/stores/host-scope'
import {
  clearMigrationCache,
  detectMigration,
  migrationHostKey,
  openMigrationWizard,
  useMigrationStore,
  type MigrationAvailability,
} from '@renderer/stores/migration'
import { closeSettings, openMarketplace, openSettings } from '@renderer/stores/view'
import { SetButton } from './controls'
import { RowText } from './rows'

const SOURCE_MONOGRAM: Readonly<Record<MigrationSourceId, string>> = {
  orca: 'O',
  t3: 'T3',
  paseo: 'P',
}

export function WorkbenchRow({
  source,
  hostId,
  detected,
  isPrimary,
  availability,
  description,
}: {
  source: MigrationSourceId
  hostId: string | null
  detected: boolean
  isPrimary: boolean
  availability: MigrationAvailability
  description: string
}) {
  const { t } = useTranslation(['settings', 'common'])
  const [picking, setPicking] = useState(false)

  const handleAction = async () => {
    if (detected) {
      openMigrationWizard(hostId, { kind: 'source', source })
      return
    }
    setPicking(true)
    try {
      const picked = await scopeOfHost(hostId).api.dialogs.chooseMigrationFolder(null)
      if (!picked) return
      openMigrationWizard(hostId, { kind: 'source', source, sourceDir: picked })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setPicking(false)
    }
  }

  return (
    <div className="ui-sg-row">
      <div className="k-mig-source-row min-w-0 flex-1">
        <span className="k-mig-tile" aria-hidden>
          {SOURCE_MONOGRAM[source]}
        </span>
        <RowText
          name={
            <span className="k-mig-source-head">
              <span>{MIGRATION_SOURCE_LABELS[source]}</span>
              {availability === 'available' && (
                <span className="k-mig-pill" data-tone={detected ? 'detected' : 'muted'}>
                  {t(detected ? 'migration.detected' : 'migration.notDetected')}
                </span>
              )}
              {availability === 'unavailable' && (
                <span className="k-mig-pill" data-tone="muted">
                  {t('migration.unavailable.pill')}
                </span>
              )}
            </span>
          }
          description={description}
        />
      </div>
      {availability === 'available' && (
        <span className="ui-sg-control">
          <SetButton
            variant={detected && isPrimary ? 'primary' : 'secondary'}
            loading={picking}
            disabled={picking}
            onClick={() => void handleAction()}
          >
            {t(detected ? 'migration.migrateButton' : 'migration.chooseFolderButton')}
          </SetButton>
        </span>
      )}
      {availability === 'failed' && (
        <span className="ui-sg-control">
          <SetButton variant="secondary" onClick={() => void detectMigration(hostId, true)}>
            {t('common:actions.retry')}
          </SetButton>
        </span>
      )}
    </div>
  )
}

export function OfflinePackageRow({ hostId }: { hostId: string | null }) {
  const { t } = useTranslation('settings')
  const [picking, setPicking] = useState(false)

  const openPicked = async (mode: 'auto' | 'file' | 'folder') => {
    setPicking(true)
    try {
      const targetPath = await scopeOfHost(hostId).api.dialogs.chooseMigrationPackage(mode)
      if (!targetPath) return
      const handledByHook = await dispatchOfflinePackageSelection({ hostId, targetPath })
      if (handledByHook) return
      openMigrationWizard(hostId, { kind: 'offline', targetPath })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setPicking(false)
    }
  }

  return (
    <div className="ui-sg-row">
      <RowText
        name={t('migration.offline.name')}
        description={t('migration.offline.description')}
      />
      <span className="ui-sg-control">
        {/* Only the macOS dialog takes a file or a folder in one, and another host is asked by path. */}
        {isWeb || (isMac && hostId === null) ? (
          <SetButton
            variant="secondary"
            loading={picking}
            disabled={picking}
            onClick={() => void openPicked('auto')}
          >
            {t('migration.offline.chooseFileButton')}
          </SetButton>
        ) : (
          <Dropdown
            align="end"
            items={[
              {
                label: t('migration.offline.chooseArchiveItem'),
                onSelect: () => void openPicked('file'),
              },
              {
                label: t('migration.offline.chooseFolderItem'),
                onSelect: () => void openPicked('folder'),
              },
            ]}
            trigger={({ open, toggle }) => (
              <SetButton
                variant="secondary"
                loading={picking}
                disabled={picking}
                aria-expanded={open}
                onClick={toggle}
              >
                {t('migration.offline.chooseFileButton')}
              </SetButton>
            )}
          />
        )}
      </span>
    </div>
  )
}

export function CliSessionsNavRow({ hostId }: { hostId: string | null }) {
  const { t } = useTranslation('settings')
  return (
    <div className="ui-sg-row k-item">
      <button
        type="button"
        className="k-hit"
        aria-label={t('migration.cliSessions.name')}
        onClick={() => {
          closeSettings()
          triggerOpenSessionImport(hostId)
        }}
      />
      <RowText
        name={t('migration.cliSessions.name')}
        description={t('migration.cliSessions.description')}
      />
      <span className="k-end">
        <span className="k-chevron" aria-hidden>
          <Icon icon={ArrowRight01Icon} size={14} />
        </span>
      </span>
    </div>
  )
}

export function OtherSettingsNavRow({ hostId }: { hostId: string | null }) {
  const { t } = useTranslation('settings')
  return (
    <Dropdown
      align="end"
      className="k-mig-dropdown-anchor"
      items={[
        {
          label: t('migration.otherSettings.mcpServers'),
          onSelect: () => {
            closeSettings()
            openMarketplace({ tab: 'installed', subtab: 'mcp', hostId })
          },
        },
        {
          label: t('migration.otherSettings.claudeMemories'),
          onSelect: () => openSettings('memory'),
        },
        {
          label: t('migration.otherSettings.browserProfiles'),
          onSelect: () => openSettings('browser'),
        },
      ]}
      trigger={({ open, toggle }) => (
        <div className="ui-sg-row k-item">
          <button
            type="button"
            className="k-hit"
            aria-label={t('migration.otherSettings.name')}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={toggle}
          />
          <RowText
            name={t('migration.otherSettings.name')}
            description={t('migration.otherSettings.description')}
          />
          <span className="k-end">
            <span className="k-chevron" aria-hidden>
              <Icon icon={ArrowRight01Icon} size={14} />
            </span>
          </span>
        </div>
      )}
    />
  )
}

export function MigratorCacheRow({
  hostId,
  description,
}: {
  hostId: string | null
  description: string
}) {
  const { t } = useTranslation('settings')
  const hostKey = migrationHostKey(hostId)
  const cache = useMigrationStore((s) => s.byHost[hostKey]?.cache ?? null)
  const [clearing, setClearing] = useState(false)

  const handleClear = async () => {
    setClearing(true)
    try {
      const cleared = await clearMigrationCache(hostId)
      if (cleared) toast(t('migration.cache.clearedToast'))
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setClearing(false)
    }
  }

  return (
    <div className="ui-sg-row">
      <RowText
        name={
          cache?.cached && cache.version ? (
            <span className="k-mig-source-head">
              <span>{`kettu-migrate v${cache.version} (${storageBytes(cache.sizeBytes)})`}</span>
              {cache.verified && (
                <span className="k-mig-pill" data-tone="verified">
                  <Icon icon={SecurityCheckIcon} size={12} />
                  {t('migration.cache.sha256Verified')}
                </span>
              )}
            </span>
          ) : (
            t('migration.cache.emptyTitle')
          )
        }
        description={description}
      />
      <span className="ui-sg-control">
        <SetButton
          variant="secondary"
          icon={<Icon icon={Delete02Icon} size={14} />}
          loading={clearing}
          disabled={clearing || !cache?.cached}
          onClick={() => void handleClear()}
        >
          {t('migration.cache.clearButton')}
        </SetButton>
      </span>
    </div>
  )
}
