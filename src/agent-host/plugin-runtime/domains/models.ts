// Asking models, and the providers and agents a plugin adds.

import type { PluginHostParts } from '../../host/plugin-domains'
import { PluginAgents } from '../agent-additions'
import type { PluginCallContext, PluginDomain } from '../call'
import { PluginLives } from '../lives'
import { ModelAsk } from '../model-ask'
import { PluginProviders } from '../provider-additions'
import { PluginStorage } from '../storage'

const PROVIDERS_FILE = 'providers.json'
const AGENTS_FILE = 'agents.json'

export function modelsDomain(parts: () => PluginHostParts): PluginDomain {
  const lives = new PluginLives()
  const kept = (file: string): PluginStorage =>
    new PluginStorage(
      (pluginId) => parts().plugins.folderOf(pluginId),
      (level, message) => parts().log(level === 'info' ? 'info' : 'warn', message),
      file,
    )
  const models = new ModelAsk(parts, lives)
  const providers = new PluginProviders(parts, kept(PROVIDERS_FILE))
  const agents = new PluginAgents(parts, kept(AGENTS_FILE))
  const warn = (error: unknown): void => parts().log('warn', (error as Error).message)
  /** Counts what a plugin added or changed under the name the user sees. */
  const counted = <T>(context: PluginCallContext, name: string | undefined, value: T): T => {
    if (name) context.record?.({ kind: 'setting', target: name })
    return value
  }
  const providerNamed = (id: string): string | undefined => parts().providers.get(id)?.name

  return {
    calls: {
      'models.ask': {
        permission: 'models.ask',
        run: (context, [question]) => models.ask(context, question),
      },
      'providers.register': {
        permission: 'providers.register',
        async run(context, [provider]) {
          const added = await providers.register(context.pluginId, provider)
          return counted(context, providerNamed(added.provider), added)
        },
      },
      'providers.update': {
        permission: 'providers.register',
        async run(context, [provider]) {
          const updated = await providers.update(context.pluginId, provider)
          return counted(context, providerNamed(updated.provider), updated)
        },
      },
      'providers.unregister': {
        permission: 'providers.register',
        run: ({ pluginId }, [id]) => providers.unregister(pluginId, id),
      },
      'agents.register': {
        permission: 'agents.register',
        async run(context, [agent]) {
          const added = await agents.register(context.pluginId, agent)
          return counted(context, (agent as { name: string }).name.trim(), added)
        },
      },
      'agents.unregister': {
        permission: 'agents.register',
        run: ({ pluginId }, [id]) => agents.unregister(pluginId, id),
      },
    },
    async start() {
      const on = parts()
        .plugins.scripts()
        .map(({ id }) => id)
      // Those of a plugin removed or turned off while the host was not running go too.
      for (const pluginId of new Set([...on, ...providers.owners()])) {
        await agents.settle(pluginId)
        void providers.settle(pluginId).catch(warn)
      }
    },
    async changed(pluginId, what) {
      if (what === 'lan') return
      const follow = what === 'on' ? providers.settle(pluginId) : providers.changed(pluginId)
      await Promise.all([follow, agents.settle(pluginId)])
    },
    stopped(pluginId) {
      lives.end(pluginId)
      void providers.settle(pluginId).catch(warn)
      void agents.settle(pluginId).catch(warn)
    },
    dispose() {
      lives.dispose()
    },
  }
}
