// Card 4: Hard-block security alert entry in the session thread.
// Renders either a red host-key mismatch card (Expected vs Received fingerprint) or an amber
// unverified-host warning bar, each with a direct button to open Settings › SSH Servers.

import { memo } from 'react'
import { Alert02Icon, ArrowRight01Icon, Shield01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import { cn } from '@renderer/lib/utils'
import { useEntry, useEntryAnimation } from '../use-thread'
import { useSessionHost } from './session-host'

export const SshAlertEntry = memo(function SshAlertEntry({
  sessionId,
  entryId,
}: {
  sessionId: string
  entryId: string
}) {
  const { t } = useTranslation('session')
  const entry = useEntry(sessionId, entryId, 'ssh_alert')
  const animation = useEntryAnimation(sessionId, entryId)
  const { hostId } = useSessionHost(sessionId)

  if (!entry) return null

  const openSshSettings = (): void => {
    openHostSettingsItem(hostId, 'ssh-servers', null)
  }

  if (entry.alertKind === 'host_key_mismatch') {
    return (
      <div data-entry-id={entry.id} className={cn('min-w-0', animation)}>
        <section
          role="alert"
          className="overflow-hidden rounded-2xl border border-(--danger-border) bg-(--danger-tint) p-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-2.5 text-(--danger)">
              <HugeiconsIcon
                icon={Alert02Icon}
                size={18}
                strokeWidth={1.9}
                className="mt-0.5 shrink-0"
              />
              <div className="min-w-0">
                <p className="text-ui font-semibold wrap-anywhere">
                  {t('ssh.alert.mismatchTitle', { alias: entry.alias })}
                </p>
                <p className="mt-0.5 text-hint wrap-anywhere opacity-90">
                  {t('ssh.alert.mismatchBody')}
                </p>
              </div>
            </div>

            <Button
              type="button"
              variant="destructive-outline"
              size="dialog"
              onClick={openSshSettings}
            >
              <span>{t('ssh.alert.inspectInSettings')}</span>
              <HugeiconsIcon icon={ArrowRight01Icon} size={13} strokeWidth={1.9} />
            </Button>
          </div>

          <div
            data-selectable=""
            className="mt-3 grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5 rounded-xl border border-(--danger-border) bg-surface p-3 font-mono text-[calc(11px*var(--ui-scale))] break-all"
          >
            <div className="text-secondary">
              <span className="font-sans font-semibold text-tertiary">{t('ssh.alert.host')}: </span>
              {entry.alias} ({entry.endpoint})
            </div>
            {entry.expectedFingerprint && (
              <div className="text-secondary">
                <span className="font-sans font-semibold text-tertiary">
                  {t('ssh.alert.expected')}:{' '}
                </span>
                {entry.expectedAlgorithm ? `${entry.expectedAlgorithm} ` : ''}
                {entry.expectedFingerprint}
              </div>
            )}
            {entry.receivedFingerprint && (
              <div className="text-(--danger)">
                <span className="font-sans font-semibold">{t('ssh.alert.received')}: </span>
                {entry.receivedAlgorithm ? `${entry.receivedAlgorithm} ` : ''}
                {entry.receivedFingerprint}
              </div>
            )}
          </div>
        </section>
      </div>
    )
  }

  return (
    <div data-entry-id={entry.id} className={cn('min-w-0', animation)}>
      <section
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-subtle bg-(--warning-tint) px-3.5 py-2.5 text-hint text-(--warning)"
      >
        <div className="flex min-w-0 items-start gap-2">
          <HugeiconsIcon
            icon={Shield01Icon}
            size={16}
            strokeWidth={1.9}
            className="mt-0.5 shrink-0"
          />
          <div className="min-w-0">
            <p className="font-medium wrap-anywhere">
              {t('ssh.alert.unverifiedTitle', { alias: entry.alias })}
            </p>
            <p className="wrap-anywhere opacity-90">
              {t('ssh.alert.unverifiedBody', { host: entry.endpoint })}
            </p>
          </div>
        </div>
        <Button type="button" variant="outline" size="xs" onClick={openSshSettings}>
          <span>{t('ssh.alert.openSettings')}</span>
          <HugeiconsIcon icon={ArrowRight01Icon} size={12} strokeWidth={1.8} />
        </Button>
      </section>
    </div>
  )
})
