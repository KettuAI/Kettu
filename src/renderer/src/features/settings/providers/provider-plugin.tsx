// What marks a model provider that a plugin added: whose it is, that its key and address are set in
// the plugin, and that the user decides which agents use it.

import { useTranslation } from 'react-i18next'
import { pluginProvider } from '@shared/plugin-additions'
import { usePluginName } from '@renderer/features/marketplace/plugin-hooks'
import { useHostScope } from '@renderer/stores/host-scope'
import { openProviderPlugin } from './provider-owner'

function FromPlugin({ pluginId }: { pluginId: string }) {
  const { t } = useTranslation('marketplace')
  const plugin = usePluginName(pluginId, t('plugin.from.unknown'))
  return <>{t('plugin.from.name', { plugin })}</>
}

/** A provider's name in the list, over the plugin it is from. */
export function ProviderRowName({ providerId, name }: { providerId: string; name: string }) {
  const owner = pluginProvider(providerId)
  if (!owner) return <b>{name}</b>
  return (
    <span className="kmp-name__from">
      <b>{name}</b>
      <em>
        <FromPlugin pluginId={owner.pluginId} />
      </em>
    </span>
  )
}

/** Under the header of its page: the way to the plugin, and how the provider comes to be used. */
export function ProviderPluginLine({ providerId }: { providerId: string }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const owner = pluginProvider(providerId)
  if (!owner) return null
  return (
    <p className="ui-sg-hint" data-wrap="">
      <button
        type="button"
        className="k-link"
        onClick={() => openProviderPlugin(providerId, hostId)}
      >
        <FromPlugin pluginId={owner.pluginId} />
      </button>
      {' · '}
      {t('providers.detail.pluginNote')}
    </p>
  )
}
