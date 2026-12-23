// The host's answers to the calls that set something about an installed plugin on its page.

import type { PluginChoicesContract } from '@shared/plugin-choices'
import type { PluginsService } from '../plugins/service'
import type { PluginDomains } from './plugin-domains'

/** A secret goes to the key store instead, so the host answers that one itself. */
type Choice = Exclude<keyof PluginChoicesContract, 'plugins.setSecret'>

export function pluginChoiceHandlers(
  plugins: PluginsService,
  domains: Pick<PluginDomains, 'changed'>,
): {
  [M in Choice]: (
    params: PluginChoicesContract[M]['params'],
  ) => Promise<PluginChoicesContract[M]['result']>
} {
  return {
    'plugins.setSetting': ({ pluginId, key, value }) => plugins.setSetting(pluginId, key, value),
    'plugins.setChannelKinds': ({ pluginId, channel, kinds }) =>
      plugins.setChannelKinds(pluginId, channel, kinds),
    'plugins.setToolAgents': ({ pluginId, agents }) => plugins.setToolAgents(pluginId, agents),
    'plugins.setControls': ({ pluginId, controls }) => plugins.setControls(pluginId, controls),
    'plugins.setListenLan': async ({ pluginId, open }) => {
      await plugins.setListenLan(pluginId, open)
      await domains.changed(pluginId, 'lan')
      return plugins.view(pluginId)
    },
  }
}
