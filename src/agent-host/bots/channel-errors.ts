import { HostError } from '../errors'
import {
  BotChannelError,
  type BotChannelCredentials,
  type BotChannelPluginTransport,
} from './channels/manager'

export const NO_CHANNEL_PLUGINS: BotChannelPluginTransport = {
  installedChannels: () => [],
  deliver: async () => {},
  hook: async () => [],
}

/** Where no key store is given, as in tests: credentials last as long as the process. */
export function memoryCredentials(): BotChannelCredentials {
  const held = new Map<string, Readonly<Record<string, string>>>()
  return {
    loaded: () => true,
    get: (id) => held.get(id) ?? null,
    set: async (id, values) => {
      if (values) held.set(id, values)
      else held.delete(id)
    },
  }
}

/** A channel error as the client is told it. */
export function channelError(error: unknown): unknown {
  if (!(error instanceof BotChannelError)) return error
  return new HostError(
    error.code === 'unavailable' ? 'unavailable' : 'invalid_params',
    error.message,
    {
      reason: error.code,
    },
  )
}
