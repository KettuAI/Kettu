// Where a plugin takes requests, on its page: the addresses its script has open now, each to copy,
// and the switch that opens them to the local network.

import { useTranslation } from 'react-i18next'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { CopyButton } from '@renderer/features/git/copy-button'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { RowFrame, RowText } from '@renderer/features/settings/rows'
import { useHostScope } from '@renderer/stores/host-scope'
import { setPluginListenLan } from './plugin-actions'

/** The address without most of its secret, so a picture of the page does not give it away. */
function shown(address: string): string {
  const { origin, pathname } = new URL(address)
  return `${origin}${pathname.slice(0, 5)}…`
}

export function PluginListenersSection({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { listeners, contents } = plugin
  if (!listeners || !contents.permissions.includes('network.listen')) return null
  const addresses = listeners.flatMap(({ name, address, lanAddress }) => [
    { name, address },
    ...(lanAddress === null
      ? []
      : [{ name: t('plugin.listen.onNetwork', { name }), address: lanAddress }]),
  ])
  return (
    <section className="k-plug-sec">
      <h3>{t('plugin.listen.title')}</h3>
      <div className="ui-sg-card">
        {addresses.length === 0 && (
          <RowFrame
            text={
              <RowText
                name={t('plugin.listen.none')}
                description={t(plugin.enabled ? 'plugin.listen.noneNote' : 'plugin.listen.off')}
              />
            }
          />
        )}
        {addresses.map(({ name, address }) => (
          <RowFrame
            key={address}
            text={
              <RowText
                name={name}
                description={<span className="k-plug-address">{shown(address)}</span>}
              />
            }
          >
            <CopyButton text={address} label={t('plugin.listen.copy', { name })} size="icon-sm" />
          </RowFrame>
        ))}
        <RowFrame
          text={<RowText name={t('plugin.listen.lan')} description={t('plugin.listen.lanNote')} />}
        >
          <SettingSwitch
            label={t('plugin.listen.lan')}
            checked={plugin.listenLan === true}
            onChange={(open) => void setPluginListenLan(scope, plugin, open)}
          />
        </RowFrame>
      </div>
    </section>
  )
}
