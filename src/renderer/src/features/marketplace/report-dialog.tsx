// Reporting a listing of the Kettu Marketplace, or an installed plugin wherever it came from: a
// reason, a few words, and for a plugin what it did, when the user attaches it. What is sent beside
// the words is shown as it is sent.

import { useEffect, useId, useMemo, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { communityName } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import { PLUGIN_ACTIVITY_OTHERS, reportActivity } from '@shared/plugin-activity'
import {
  PLUGIN_REPORT_CATEGORIES,
  PLUGIN_REPORT_REASON_CHARS,
  repositoryAddress,
  type PluginReportCategory,
} from '@shared/plugin-recalls'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { RadioGroup, RadioGroupTile } from '@renderer/components/ui/radio-group'
import { Textarea } from '@renderer/components/ui/textarea'
import { SetButton, SettingSwitch } from '@renderer/features/settings/controls'
import {
  SETTINGS_TILE,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '@renderer/features/settings/settings-dialog'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { signIn, useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { openSettings } from '@renderer/stores/view'
import { reportCommunity, reportPlugin } from './actions'
import { ActivityTable } from './plugin-activity'
import { usePluginActivity } from './plugin-activity-read'
import { pluginTitle } from './plugin-model'
import { usePublishedStore } from './published-hooks'
import { QuietNote } from './rows'
import './report-dialog.css'

/** A listing, or an installed plugin: one that came from the Marketplace is reported as its listing. */
type Reported =
  | { listing: Pick<MarketListing, 'id' | 'name' | 'locales'>; plugin?: undefined }
  | { listing?: undefined; plugin: InstalledKettuPlugin }

export function ReportDialog({
  open,
  onOpenChange,
  ...reported
}: Reported & {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="flex flex-col overflow-y-hidden sm:max-w-125">
        {open && <ReportForm reported={reported} onDone={() => onOpenChange(false)} />}
      </SettingsDialogContent>
    </Dialog>
  )
}

function ReportForm({ reported, onDone }: { reported: Reported; onDone: () => void }) {
  const { t, i18n } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const id = useId()
  const { listing, plugin = null } = reported
  const [category, setCategory] = useState<PluginReportCategory | null>(null)
  const [message, setMessage] = useState('')
  const [attach, setAttach] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { entries } = usePluginActivity(plugin, false)
  const activity = useMemo(() => reportActivity(entries ?? []), [entries])
  const name = plugin
    ? pluginTitle(plugin.contents, i18n.language)
    : communityName(listing!, i18n.language)
  const reason = message.trim()
  const signedOut = useSignedOut()
  const ready = category !== null && reason !== '' && !signedOut
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (category === null || !ready || busy) return
    setBusy(true)
    setError(null)
    try {
      if (plugin) {
        await reportPlugin(scope, plugin, {
          category,
          reason,
          ...(attach && activity.length > 0 ? { activity } : {}),
        })
      } else {
        await reportCommunity(scope, listing!.id, reason, category)
      }
      onDone()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="flex min-h-0 flex-col" onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={t('community.reportTitle', { name })}>
        {t('community.reportDescription')}
      </SettingsDialogHeader>
      <SettingsDialogBody className="min-h-0 overflow-y-auto">
        {signedOut && (
          <div className="k-report__signin">
            <SignInNote />
          </div>
        )}
        <SettingsField label={t('report.reason')}>
          <RadioGroup
            aria-label={t('report.reason')}
            value={category}
            onValueChange={(value) => setCategory(value as PluginReportCategory)}
            className="k-report__reasons"
          >
            {PLUGIN_REPORT_CATEGORIES.map((value) => (
              <RadioGroupTile key={value} value={value} className={SETTINGS_TILE}>
                {t(`report.category.${value}`)}
              </RadioGroupTile>
            ))}
          </RadioGroup>
        </SettingsField>
        <SettingsField label={t('community.reportLabel')} htmlFor={`${id}-message`}>
          <Textarea
            id={`${id}-message`}
            rows={3}
            maxLength={PLUGIN_REPORT_REASON_CHARS}
            placeholder={t('community.reportPlaceholder')}
            value={message}
            onChange={(event) => setMessage(event.target.value)}
          />
        </SettingsField>
        {plugin && activity.length > 0 && (
          <div className="k-report__attach">
            <span>
              <b>{t('report.attach')}</b>
              <small>{t('report.attachNote')}</small>
            </span>
            <SettingSwitch label={t('report.attach')} checked={attach} onChange={setAttach} />
          </div>
        )}
        {plugin && (attach || plugin.source.kind !== 'kettu') && (
          <SettingsField
            label={[
              t('report.alsoSent'),
              attach && t('plugin.diagnostics.entryCount', { count: activity.length }),
            ]
              .filter(Boolean)
              .join(' · ')}
          >
            <div className="k-report__sent" tabIndex={0} data-selectable="">
              {plugin.source.kind !== 'kettu' && <PackageFacts plugin={plugin} />}
              {attach && (
                <ActivityTable
                  exact
                  rows={activity.map((entry, index) => ({
                    ...entry,
                    key: String(index),
                    name: [
                      t(`report.kind.${entry.kind}`),
                      entry.target === PLUGIN_ACTIVITY_OTHERS ? t('activity.others') : entry.target,
                    ]
                      .filter(Boolean)
                      .join(' · '),
                  }))}
                />
              )}
            </div>
          </SettingsField>
        )}
        {error && (
          <p className="kettu-sd__error" role="alert" data-selectable="">
            {error}
          </p>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <SetButton size="md" variant="primary" type="submit" loading={busy} disabled={!ready}>
          {t('community.reportSend')}
        </SetButton>
      </SettingsDialogFooter>
    </form>
  )
}

/** Whether the host has no account to send a report as; false until it answered. */
function useSignedOut(): boolean {
  const { hostId } = useHostScope()
  const store = usePublishedStore()
  // Signing in on this computer while the dialog is open asks again.
  const here = useAccountStore((s) => (hostId === null ? s.status?.state : undefined))
  useEffect(() => void store.getState().loadAccount(), [store, here])
  return store((s) => s.account === null)
}

function SignInNote() {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const signedIn = useAccountStore((s) => s.status?.state === 'signed-in')
  return (
    <QuietNote
      action={
        hostId === null && !isWeb ? (
          <SetButton
            size="md"
            variant="ghost"
            onClick={() => (signedIn ? openSettings('account') : void signIn())}
          >
            {t(signedIn ? 'community.openAccount' : 'community.signIn')}
          </SetButton>
        ) : undefined
      }
    >
      {t('report.signedOut')}
    </QuietNote>
  )
}

/** What names a plugin that has no listing: its repository, its version and its files' fingerprint. */
function PackageFacts({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const { source, contents, fingerprint } = plugin
  const repository = source.kind === 'github' ? repositoryAddress(source.url) : null
  const facts = [
    [t('report.plugin'), [contents.name, contents.version].filter(Boolean).join(' ')],
    [t('report.source'), repository ?? t('report.folder')],
    ...(fingerprint ? [[t('report.fingerprint'), fingerprint]] : []),
  ]
  return (
    <dl>
      {facts.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}
