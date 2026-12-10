// Row and empty/loading/error state components for Settings › Project config.

import { useState } from 'react'
import { Folder01Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ProjectConfigConsentRow } from '@shared/agent-host'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, PathText, Pill, SetButton } from './controls'
import { EmptyCard, Notice, PendingCard, Thing } from './rows'

/** One folder row in Settings › Project config: path, allow/skip pill, and Allow / Reset actions. */
export function ProjectConfigRow({ row }: { row: ProjectConfigConsentRow }) {
  const { t } = useTranslation('settings')
  const { request } = useHostScope()
  const [busy, setBusy] = useState<'allow' | 'reset' | null>(null)
  const [error, setError] = useState<string | null>(null)

  const allow = async (): Promise<void> => {
    setBusy('allow')
    setError(null)
    try {
      await request('projectConfig.allow', { folder: row.folder })
      toast(t('projectConfig.allowedToast', { name: row.name }))
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(null)
    }
  }

  const reset = async (): Promise<void> => {
    setBusy('reset')
    setError(null)
    try {
      await request('projectConfig.reset', { folder: row.folder })
      toast(t('projectConfig.resetToast', { name: row.name }))
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(null)
    }
  }

  const isAllowed = row.status === 'allowed'
  const statusLabel =
    row.status === 'allowed'
      ? t('projectConfig.status.allowed')
      : row.status === 'mixed'
        ? t('projectConfig.status.mixed')
        : t('projectConfig.status.skipped')

  return (
    <div className="ui-sg-row">
      <Thing
        mark={<Icon icon={Folder01Icon} size={20} />}
        name={<span className="k-name">{row.name}</span>}
      >
        <PathText path={row.path} />
      </Thing>
      <span className="ui-sg-control">
        <ControlError error={error} />
        <Pill tone={isAllowed ? 'success' : 'warning'}>{statusLabel}</Pill>
        {!isAllowed && (
          <SetButton
            variant="secondary"
            loading={busy === 'allow'}
            disabled={busy !== null}
            onClick={() => void allow()}
          >
            {t('projectConfig.allow')}
          </SetButton>
        )}
        <SetButton
          variant={isAllowed ? 'secondary' : 'ghost'}
          loading={busy === 'reset'}
          disabled={busy !== null}
          onClick={() => void reset()}
        >
          {t('projectConfig.reset')}
        </SetButton>
      </span>
    </div>
  )
}

/** Loading, error, or empty state shown below Settings › Project config when there are no rows. */
export function ProjectConfigState({
  state,
  error,
  onRetry,
}: {
  state: 'loading' | 'failed' | 'empty'
  error?: string | null
  onRetry?: () => void
}) {
  const { t } = useTranslation('settings')
  if (state === 'loading') {
    return <PendingCard label={t('projectConfig.loading')} />
  }
  if (state === 'failed') {
    return (
      <Notice
        variant="error"
        className="k-pending"
        title={t('projectConfig.loadFailed', { error: error ?? '' })}
        action={
          <SetButton icon={<Icon icon={RefreshIcon} size={14} />} onClick={onRetry}>
            {t('projectConfig.retry')}
          </SetButton>
        }
      />
    )
  }
  return <EmptyCard title={t('projectConfig.emptyTitle')} hint={t('projectConfig.emptyHint')} />
}
