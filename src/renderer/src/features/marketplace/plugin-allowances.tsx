// What a plugin's skills and commands let an agent do without asking, as its install card, its page
// and an update that adds to it list them.

import { Alert02Icon, CommandLineIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { allowanceRows, type AllowanceRow, type PluginAllowance } from '@shared/plugin-allowances'
import { Icon } from '@renderer/components/affect/app-shell'
import { currentLocale } from '@renderer/lib/i18n'
import { Group, Line } from './plugin-install'

type Allows = readonly PluginAllowance[] | undefined

function AllowanceLine({ row, added }: { row: AllowanceRow; added: boolean }) {
  const { t } = useTranslation('marketplace')
  const items = new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(row.items)
  return (
    <Line
      icon={CommandLineIcon}
      risk={row.high ? 'high' : undefined}
      title={
        row.kind === 'unknown' ? (
          t('plugin.allows.unknown')
        ) : (
          <code className="k-mkt-mono">{row.what}</code>
        )
      }
      note={t(added && row.kind !== 'unknown' ? 'plugin.allows.addedIn' : 'plugin.allows.in', {
        items,
      })}
      tag={
        row.high && (
          <span className="mx-risk">
            <Icon icon={Alert02Icon} size={12} />
            <span>{t('plugin.risk.high')}</span>
          </span>
        )
      }
    />
  )
}

/** One line for each thing; `added` for those an update brings, which stand among its other news. */
export function AllowanceLines({ allows, added = false }: { allows: Allows; added?: boolean }) {
  return allowanceRows(allows).map((row) => (
    <AllowanceLine key={`${row.kind}:${row.what}`} row={row} added={added} />
  ))
}

/** The group of the install card; nothing for a package that allows nothing. */
export function AllowanceGroup({ allows }: { allows: Allows }) {
  const { t } = useTranslation('marketplace')
  if (!allows?.length) return null
  return (
    <Group heading={t('get.skillSheet.toolsTitle')}>
      <AllowanceLines allows={allows} />
    </Group>
  )
}

/** The section of the plugin's page; nothing for one that allows nothing. */
export function AllowanceSection({ allows }: { allows: Allows }) {
  const { t } = useTranslation('marketplace')
  if (!allows?.length) return null
  return (
    <section className="k-plug-sec">
      <h3>
        {t('get.skillSheet.toolsTitle')}
        <span className="k-plug-sec__count">{allowanceRows(allows).length}</span>
      </h3>
      <div className="k-mkt-list">
        <AllowanceLines allows={allows} />
      </div>
    </section>
  )
}
