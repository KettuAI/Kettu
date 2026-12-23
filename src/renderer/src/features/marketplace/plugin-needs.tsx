// What ties a plugin to others, on its page: the plugins it needs as they stand, the functions it
// offers, and the name others call it by.

import { Alert02Icon, FunctionIcon, PuzzleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PluginRequirement } from '@shared/plugin-names'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { CopyAction } from '@renderer/features/settings/controls'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { useInstalledPlugins } from './plugin-hooks'
import { Line } from './plugin-install'
import { openPluginPage } from './plugin-landing'
import { pluginTitle } from './plugin-model'

function NeededLine({ needed }: { needed: PluginRequirement }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const plugin = useInstalledPlugins()?.find((item) => item.id === needed.pluginId) ?? null
  const ready = needed.state === 'installed'
  return (
    <Line
      icon={PuzzleIcon}
      risk={ready ? undefined : 'caution'}
      title={plugin ? pluginTitle(plugin.contents, currentLocale()) : needed.plugin}
      note={t(
        ready
          ? 'plugin.needs.installed'
          : needed.state === 'off'
            ? 'plugin.needs.off'
            : 'plugin.needs.missing',
      )}
      end={
        plugin && (
          <button
            type="button"
            className="k-plug-go"
            onClick={() => openPluginPage(plugin.id, { hostId })}
          >
            {t('plugin.item.open')}
          </button>
        )
      }
    />
  )
}

/** The plugins it needs, and what it offers the others. */
export function PluginNeedsSection({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const { requires = [], address } = plugin
  const { provides = [] } = plugin.contents
  if (requires.length === 0 && provides.length === 0) return null
  return (
    <>
      {requires.length > 0 && (
        <section className="k-plug-sec">
          <h3>{t('plugin.needs.heading')}</h3>
          <div className="k-mkt-list">
            {requires.map((needed) => (
              <NeededLine key={needed.plugin} needed={needed} />
            ))}
          </div>
        </section>
      )}
      {provides.length > 0 && (
        <section className="k-plug-sec">
          <h3>
            {t('plugin.offers.heading')}
            <span className="k-plug-sec__count">{provides.length}</span>
          </h3>
          <div className="k-mkt-list">
            {provides.map((offered) => (
              <Line
                key={offered.name}
                icon={FunctionIcon}
                title={<code className="mx-mono">{offered.name}</code>}
                note={offered.description}
              />
            ))}
          </div>
          {address && (
            <p className="k-plug-sec__hint k-plug-address" data-selectable="">
              {t('plugin.offers.address')} <code className="mx-mono">{address}</code>
              <CopyAction text={address} label={t('plugin.offers.copy')} />
            </p>
          )}
        </section>
      )}
    </>
  )
}

/** On the confirmation of an uninstall: the plugins that need this one. */
export function PluginNeededBy({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const { address } = plugin
  const others = (useInstalledPlugins() ?? []).filter(
    (item) => address && item.requires?.some((needed) => needed.plugin === address),
  )
  if (others.length === 0) return null
  const names = new Intl.ListFormat(locale, { type: 'conjunction' }).format(
    others.map((item) => pluginTitle(item.contents, locale)),
  )
  return (
    <p className="k-plug-missing k-plug-needed-by">
      <Icon icon={Alert02Icon} size={14} />
      {t('get.uninstall.neededBy', { count: others.length, names })}
    </p>
  )
}
