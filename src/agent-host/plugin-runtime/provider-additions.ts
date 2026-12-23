// `providers.register`: model providers a plugin adds. One is kept in the user's provider library
// like any other, under an id that names the plugin, so it is there after a restart before the
// script runs; it goes when the plugin is turned off, removed or no longer has the permission, and
// comes back with it. Its key is the plugin's own secret, copied to where provider keys are kept
// and never given back.

import { pluginProvider, PLUGIN_PROVIDER_NAME, pluginProviderId } from '@shared/plugin-additions'
import {
  PROVIDER_MAX_MODELS,
  PROVIDER_MAX_NAME_CHARS,
  PROVIDER_MAX_MODEL_ID_CHARS,
  PROVIDER_PROTOCOLS,
  type ProviderModel,
  type ProviderUpdatePatch as ProviderPatch,
} from '@shared/providers'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { PluginHostParts } from '../host/plugin-domains'
import { flag, oneOf, options, optionalText, text, whole, type Args } from './args'
import { addedServer, FETCH_URL_CHARS } from './network'
import { PluginQueue } from './plugin-queue'
import type { PluginStorage } from './storage'

export type { ProviderUpdatePatch as ProviderPatch } from '@shared/providers'

const TOKENS_MAX = 100_000_000
const FIELDS = ['name', 'protocol', 'baseUrl', 'models', 'keySetting', 'auth'] as const

export interface RegisteredProvider {
  /** The id sessions, `models.ask` and `providers.list` know it by. */
  provider: string
}

/**
 * Refuses a change the user makes to a plugin's provider that is not theirs to make: `patch` for an
 * update, none for its key or its removal. The plugin says those anew each time it registers it.
 * Which models are in the menu, and whether it is on, is up to the user.
 */
export function refuseOfPlugin(
  providerId: string,
  titleOf: (pluginId: string) => string | null,
  patch?: ProviderPatch,
): void {
  const owner = pluginProvider(providerId)
  if (!owner) return
  const own = ['name', 'icon', 'routeId', 'endpoints', 'authKind'] as const
  if (patch && own.every((field) => patch[field] === undefined)) return
  const plugin = titleOf(owner.pluginId)
  if (plugin) throw new HostError('restricted', t('plugins.providerOfPlugin', { plugin }))
}

function modelsOf(value: unknown): ProviderModel[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > PROVIDER_MAX_MODELS) {
    throw new Error(`models must be a list of 1 to ${PROVIDER_MAX_MODELS} models`)
  }
  const models = value.map((item: unknown): ProviderModel => {
    const o = options(
      typeof item === 'string' ? { id: item } : item,
      ['id', 'name', 'contextWindow', 'maxOutputTokens', 'reasoning'],
      'A model',
    )
    const name = optionalText(o, 'name', PROVIDER_MAX_NAME_CHARS)
    const contextWindow = whole(o, 'contextWindow', 1, TOKENS_MAX, 0)
    const maxOutputTokens = whole(o, 'maxOutputTokens', 1, TOKENS_MAX, 0)
    return {
      id: text(o, 'id', PROVIDER_MAX_MODEL_ID_CHARS),
      ...(name === undefined ? {} : { name }),
      contextWindow: contextWindow === 0 ? null : contextWindow,
      ...(maxOutputTokens === 0 ? {} : { maxOutputTokens }),
      ...(flag(o, 'reasoning') ? { reasoning: true } : {}),
      price: null,
      enabled: true,
      source: 'custom',
    }
  })
  if (new Set(models.map(({ id }) => id)).size < models.length) {
    throw new Error('models names one model twice')
  }
  return models
}

function idOf(id: unknown): string {
  if (typeof id !== 'string' || !PLUGIN_PROVIDER_NAME.test(id)) {
    throw new Error(
      'id must be at most 48 lowercase letters, digits, "-" and "_", as "my-provider" is, and stay the same',
    )
  }
  return id
}

export class PluginProviders {
  private readonly queue = new PluginQueue()

  constructor(
    private readonly parts: () => PluginHostParts,
    private readonly kept: PluginStorage,
  ) {}

  /** Adds a provider, or puts what it says now in place of what it said before. */
  register(pluginId: string, input: unknown): Promise<RegisteredProvider> {
    const { id, ...given } = options(input, ['id', ...FIELDS], 'The provider')
    const name = idOf(id)
    return this.queue.run(pluginId, () => this.put(pluginId, name, given))
  }

  /** Changes what is given of a provider the plugin added. */
  update(pluginId: string, input: unknown): Promise<RegisteredProvider> {
    const { id, ...given } = options(input, ['id', ...FIELDS], 'The provider')
    const name = idOf(id)
    return this.queue.run(pluginId, async () => {
      const before = (await this.kept.get(pluginId, name)) as Args | null
      if (!before) throw new Error(`The plugin has registered no provider "${name}"`)
      return this.put(pluginId, name, { ...before, ...given })
    })
  }

  unregister(pluginId: string, id: unknown): Promise<null> {
    const name = idOf(id)
    return this.queue.run(pluginId, async () => {
      await this.kept.delete(pluginId, name)
      await this.remove(pluginProviderId(pluginId, name))
      return null
    })
  }

  /** The user changed a secret, which may be the key of one of the plugin's providers. */
  changed(pluginId: string): Promise<void> {
    if (!this.allowed(pluginId)) return Promise.resolve()
    return this.queue.run(pluginId, async () => {
      for (const { providerId, name } of this.of(pluginId)) {
        const { keySetting } = ((await this.kept.get(pluginId, name)) ?? {}) as Args
        await this.syncKey(pluginId, providerId, keySetting)
      }
    })
  }

  /**
   * Takes away the providers of a plugin that is off, gone or may not add any now, and puts back
   * what one that may has registered.
   */
  settle(pluginId: string): Promise<void> {
    return this.queue.run(pluginId, async () => {
      if (!this.allowed(pluginId)) {
        for (const { providerId } of this.of(pluginId)) await this.remove(providerId)
        this.kept.forget(pluginId)
        return
      }
      for (const name of await this.kept.keys(pluginId)) {
        if (this.parts().providers.get(pluginProviderId(pluginId, name))) continue
        const before = (await this.kept.get(pluginId, name)) as Args | null
        if (!before) continue
        await this.put(pluginId, name, before).catch((error: unknown) =>
          this.parts().log(
            'warn',
            `Could not add the provider ${name} of ${pluginId} again: ${(error as Error).message}`,
          ),
        )
      }
    })
  }

  /** The plugins that have a provider in the library. */
  owners(): string[] {
    return this.parts()
      .providers.list()
      .flatMap((provider) => pluginProvider(provider.id)?.pluginId ?? [])
  }

  private async put(pluginId: string, id: string, o: Readonly<Args>): Promise<RegisteredProvider> {
    if (!this.allowed(pluginId)) throw new Error('The plugin has stopped')
    const protocol = oneOf(o, 'protocol', PROVIDER_PROTOCOLS)
    if (!protocol) throw new Error(`protocol must be one of ${PROVIDER_PROTOCOLS.join(', ')}`)
    const name = text(o, 'name', PROVIDER_MAX_NAME_CHARS)
    const endpoints = { [protocol]: this.address(pluginId, o) }
    const models = modelsOf(o.models)
    const auth = oneOf(o, 'auth', ['bearer', 'x-api-key'] as const)
    const keySetting = this.keySetting(pluginId, o)
    const authKind = keySetting === null ? 'none' : (auth ?? 'bearer')
    const { providers } = this.parts()
    const providerId = pluginProviderId(pluginId, id)
    const before = (await this.kept.get(pluginId, id)) as Args | null
    await this.kept.set(pluginId, id, o)
    if (providers.get(providerId)) {
      await providers.update(providerId, {
        name,
        endpoints,
        authKind,
        models: this.merged(providerId, models, before ? modelsOf(before.models) : []),
      })
      await this.syncKey(pluginId, providerId, keySetting)
    } else {
      await providers.create({
        id: providerId,
        name,
        icon: 'custom',
        endpoints,
        authKind,
        apiKey: keySetting === null ? null : this.parts().secret(pluginId, keySetting),
        models,
        balanceSpec: null,
      })
    }
    return { provider: providerId }
  }

  private of(pluginId: string): { providerId: string; name: string }[] {
    return this.parts()
      .providers.list()
      .flatMap(({ id }) => {
        const owner = pluginProvider(id)
        return owner?.pluginId === pluginId ? [{ providerId: id, name: owner.name }] : []
      })
  }

  private allowed(pluginId: string): boolean {
    return this.parts().plugins.permissionsOf(pluginId).includes('providers.register')
  }

  private async remove(providerId: string): Promise<void> {
    const { providers, providerRemoved } = this.parts()
    if (!providers.get(providerId)) return
    await providers.remove(providerId)
    await providerRemoved(providerId)
  }

  /**
   * The models as the plugin names them now, each as the user ticked or unticked it, and the ones
   * that came from elsewhere: the user added them, or the server has them.
   */
  private merged(
    providerId: string,
    models: ProviderModel[],
    before: readonly ProviderModel[],
  ): ProviderModel[] {
    const held = this.parts().providers.get(providerId)?.models ?? []
    const ticked = new Map(held.map((model) => [model.id, model.enabled]))
    const named = new Set([...models, ...before].map(({ id }) => id))
    return [
      ...models.map((model) => ({ ...model, enabled: ticked.get(model.id) ?? true })),
      ...held.filter(({ id }) => !named.has(id)),
    ]
  }

  /** Gives the provider the key its plugin's setting holds now. */
  private async syncKey(pluginId: string, providerId: string, keySetting: unknown): Promise<void> {
    const { plugins, providers, secret } = this.parts()
    const held =
      typeof keySetting === 'string' && plugins.declaresSecret(pluginId, keySetting)
        ? secret(pluginId, keySetting)
        : null
    const key = held?.trim() ?? ''
    if (key === '') {
      if (providers.get(providerId)?.key.set) await providers.clearKey(providerId)
      return
    }
    // Null also while the key it has was entered for another address.
    if (providers.getSecretKey(providerId) !== key) await providers.setKey(providerId, key)
  }

  /** The secret setting the key is in; null for a provider without one. */
  private keySetting(pluginId: string, o: Readonly<Args>): string | null {
    if (o.keySetting === undefined || o.keySetting === null) return null
    const key = text(o, 'keySetting', 200)
    if (!this.parts().plugins.declaresSecret(pluginId, key)) {
      throw new Error(
        `keySetting must be the key of one of the plugin's settings of type "secret"; "${key}" is not`,
      )
    }
    return key
  }

  /** An address on the internet over https, or one the user typed into the plugin's settings. */
  private address(pluginId: string, o: Readonly<Args>): string {
    const { plugins, customOrigins } = this.parts()
    const { url, custom } = addedServer(
      text(o, 'baseUrl', FETCH_URL_CHARS),
      plugins.permissionsOf(pluginId),
      customOrigins(pluginId),
    )
    if (url.username || url.password || url.search || url.hash) {
      throw new Error('baseUrl must be an address alone, with no sign-in, "?" or "#"')
    }
    if (!custom && url.protocol !== 'https:') throw new Error('baseUrl must be https')
    return url.href.replace(/\/+$/, '')
  }
}
