// Quiet, non-blocking first-run onboarding banner shown at the bottom of the Welcome screen
// only when millisecond-level directory existence checks detect external coding workbenches.

import './migration.css'
import { useEffect, useMemo } from 'react'
import { ArrowDataTransferHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { MIGRATION_SOURCE_LABELS, type DetectedSource } from '@shared/migration-contract'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import {
  detectMigration,
  dismissOnboardingMigrationStrip,
  migrationHostKey,
  useMigrationStore,
} from '@renderer/stores/migration'
import { openSettingsRow } from '@renderer/stores/view'

function joinToolLabels(sources: readonly DetectedSource[], conjunction: string): string {
  const labels = sources.map((s) => MIGRATION_SOURCE_LABELS[s.source])
  if (labels.length <= 1) return labels[0] ?? ''
  if (labels.length === 2) return `${labels[0]}${conjunction}${labels[1]}`
  return `${labels.slice(0, -1).join(', ')}${conjunction}${labels.at(-1)}`
}

/**
 * Non-blocking migration prompt strip for the Onboarding Welcome step.
 * Uses only millisecond-level directory existence checks (`migration.detect`) — never opens
 * external SQLite databases or spawns the migrator passively.
 */
export function OnboardingMigrationStrip() {
  const { t } = useTranslation('onboarding')
  const dismissed = useMigrationStore((s) => s.onboardingDismissed)
  const localKey = migrationHostKey(null)
  const sources = useMigrationStore((s) => s.byHost[localKey]?.sources)

  useEffect(() => {
    if (dismissed) return
    void detectMigration(null)
  }, [dismissed])

  const detected = useMemo(() => (sources ?? []).filter((item) => item.detected), [sources])

  if (dismissed || detected.length === 0) return null

  const tools = joinToolLabels(detected, t('migrationStrip.conjunction'))
  const primary = detected[0]!

  return (
    <aside
      className="k-mig-strip"
      role="region"
      aria-label={t('migrationStrip.title', { tools })}
      data-testid="onboarding-migration-strip"
    >
      <span className="k-mig-tile" aria-hidden>
        <Icon icon={ArrowDataTransferHorizontalIcon} size={16} />
      </span>
      <span className="k-mig-strip__text">
        <b>{t('migrationStrip.title', { tools })}</b>
        <small>{t('migrationStrip.description')}</small>
      </span>
      <span className="k-mig-strip__actions">
        <Button
          variant="ghost"
          size="sm"
          onClick={dismissOnboardingMigrationStrip}
          data-testid="onboarding-migration-dismiss"
        >
          {t('migrationStrip.notNow')}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          className="k-mig-strip__primary"
          onClick={() => openSettingsRow('storage', null, `migration-${primary.source}`)}
          data-testid="onboarding-migration-start"
        >
          {t('migrationStrip.migrate')}
        </Button>
      </span>
    </aside>
  )
}
