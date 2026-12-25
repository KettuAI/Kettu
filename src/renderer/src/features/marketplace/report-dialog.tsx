// Reporting a listing of the Kettu Marketplace, or an installed plugin wherever it came from: a
// reason, a few words, and for a plugin what it did, when the user attaches it. What is sent beside
// the words is shown as it is sent. Something that only does not work is told to its maker instead.

import { useMemo, useState, type ReactNode } from 'react'
import { Clock01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { communityName } from '@shared/market-community'
import type { MarketReportReason } from '@shared/market-people'
import type { MarketListing } from '@shared/market-publish'
import { PLUGIN_ACTIVITY_OTHERS, reportActivity } from '@shared/plugin-activity'
import {
  PLUGIN_REPORT_REASON_CHARS,
  repositoryAddress,
  type PluginReportCategory,
} from '@shared/plugin-recalls'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useHostScope } from '@renderer/stores/host-scope'
import { reportCommunity, reportPlugin } from './actions'
import { DialogPart, MarketDialog } from './market-dialog'
import { ListingTile } from './market-tiles'
import { ActivityTable } from './plugin-activity'
import { usePluginActivity } from './plugin-activity-read'
import { pluginTitle } from './plugin-model'
import { ReportSteps } from './report-someone'
import { Tray, TrayLine } from './market-ui'
import { kettuPluginSubject } from './tile-art'
import { ItemTile } from './tiles'
import { useListingLooks } from './use-work'
import './report-dialog.css'

/** A listing, or an installed plugin: one that came from the Marketplace is reported as its listing. */
type Reported =
  | { listing: Pick<MarketListing, 'id' | 'name' | 'locales'>; plugin?: undefined }
  | { listing?: undefined; plugin: InstalledKettuPlugin }

const REASONS = ['steal', 'harm', 'different', 'copy', 'other'] as const satisfies readonly [
  ...MarketReportReason[],
]
const CATEGORY: Record<(typeof REASONS)[number], PluginReportCategory> = {
  steal: 'steals_data',
  harm: 'malicious',
  different: 'not_as_described',
  copy: 'infringing',
  other: 'other',
}

export function ReportDialog({
  open,
  onOpenChange,
  tile,
  onBroken,
  ...reported
}: Reported & {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Its picture, where the page has a better one than its kind's. */
  tile?: ReactNode
  /** Tells its maker what does not work, where they can be told. */
  onBroken?: () => void
}) {
  return (
    <MarketDialog open={open} onOpenChange={onOpenChange} width="note">
      <ReportForm
        reported={reported}
        tile={tile}
        onBroken={onBroken}
        onDone={() => onOpenChange(false)}
      />
    </MarketDialog>
  )
}

function ReportForm({
  reported,
  tile,
  onBroken,
  onDone,
}: {
  reported: Reported
  tile: ReactNode
  onBroken?: () => void
  onDone: () => void
}) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const { listing, plugin = null } = reported
  const [attach, setAttach] = useState(false)
  const { entries } = usePluginActivity(plugin, false)
  const activity = useMemo(() => reportActivity(entries ?? []), [entries])
  const name = plugin
    ? pluginTitle(plugin.contents, i18n.language)
    : communityName(listing!, i18n.language)
  return (
    <ReportSteps
      name={name}
      tile={
        tile ??
        (plugin ? (
          <ItemTile subject={kettuPluginSubject(plugin.contents)} />
        ) : (
          <ListedTile id={listing!.id} />
        ))
      }
      reasons={REASONS}
      limit={PLUGIN_REPORT_REASON_CHARS}
      onSend={async (reason, message) => {
        // The service asks for words with every report; the reason's own say it when there are none.
        const words = message || t(`market.report.${reason}`)
        if (plugin) {
          await reportPlugin(scope, plugin, {
            category: CATEGORY[reason],
            reason: words,
            ...(attach && activity.length > 0 ? { activity } : {}),
          })
        } else {
          await reportCommunity(scope, listing!.id, words, CATEGORY[reason])
        }
        onDone()
        toast(t('market.report.done'), undefined, {
          tone: 'success',
          description: t('market.report.doneLine'),
        })
      }}
    >
      {plugin && activity.length > 0 && (
        <Tray>
          <TrayLine icon={Clock01Icon} title={t('report.attach')} line={t('report.attachNote')}>
            <SettingSwitch label={t('report.attach')} checked={attach} onChange={setAttach} />
          </TrayLine>
        </Tray>
      )}
      {plugin && (attach || plugin.source.kind !== 'kettu') && (
        <DialogPart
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
        </DialogPart>
      )}
      {onBroken && (
        <p>
          {t('market.report.justBroken')}{' '}
          <button
            type="button"
            className="mkt-textlink"
            onClick={() => {
              onDone()
              onBroken()
            }}
          >
            {t('market.feedback.give')}
          </button>
        </p>
      )}
    </ReportSteps>
  )
}

function ListedTile({ id }: { id: string }) {
  const item = useListingLooks(id)
  return item && <ListingTile item={item} />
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
