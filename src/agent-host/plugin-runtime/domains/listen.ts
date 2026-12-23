// Bodies in parts, and an HTTP entry on this computer that the plugin answers.

import { PLUGIN_REQUEST_EVENT } from '@shared/plugin-events'
import type { PluginHostParts } from '../../host/plugin-domains'
import { options, text, whole, type Args } from '../args'
import type { PluginDomain } from '../call'
import { PluginListeners } from '../listeners'
import { PluginLives } from '../lives'
import { openCalls } from '../network-open'
import { PluginStreams } from '../streams'

const NAME_CHARS = 60
const NAMES_MAX = 50
const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/
const ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^\s/?#@*]+$/

function names(o: Readonly<Args>, key: string): string[] {
  const value = o[key]
  if (value === undefined) return []
  if (
    !Array.isArray(value) ||
    value.length > NAMES_MAX ||
    !value.every((item) => typeof item === 'string' && item.length <= 300)
  ) {
    throw new Error(`${key} must be a list of at most ${NAMES_MAX} texts`)
  }
  return (value as string[]).map((item) => item.trim().toLowerCase())
}

function originsOf(o: Readonly<Args>): Set<string> {
  return new Set(
    names(o, 'origins').map((origin) => {
      if (!ORIGIN.test(origin)) {
        throw new Error(
          `"${origin}" in origins is not a site, as "https://example.com" is; each site is named in full`,
        )
      }
      const url = URL.parse(origin)
      return url && url.origin !== 'null' ? url.origin : origin
    }),
  )
}

function hostsOf(o: Readonly<Args>): Set<string> {
  return new Set(
    names(o, 'hosts').map((host) => {
      if (!HOST_NAME.test(host)) {
        throw new Error(`"${host}" in hosts is not a host name, as "hooks.example.com" is`)
      }
      return host
    }),
  )
}

export function listenDomain(parts: () => PluginHostParts): PluginDomain {
  const lives = new PluginLives()
  const streams = new PluginStreams()
  const listeners = new PluginListeners({
    streams,
    lives,
    files: () => parts().downloads,
    folder: (pluginId) => parts().plugins.folderOf(pluginId),
    lan: (pluginId) => parts().plugins.listensOnLan(pluginId),
    async ask(pluginId, request) {
      const { pluginHost } = parts()
      const { answers, errors } = await pluginHost.hookReply(
        pluginId,
        PLUGIN_REQUEST_EVENT,
        request,
        'call',
      )
      const answer = answers.find((item) => typeof item === 'object' && item !== null)
      if (answer === undefined) {
        throw new Error(errors[0] ?? `No "${PLUGIN_REQUEST_EVENT}" listener answered the request`)
      }
      return answer
    },
    note: (pluginId, line) =>
      parts().pluginHost.recordLog(pluginId, 'warn', line, { source: 'host' }),
    record: (pluginId, fact) => parts().activity.record(pluginId, fact),
    changed: () => parts().hub.broadcast({ type: 'plugins.changed' }),
    log: (level, message) => parts().log(level, message),
  })
  return {
    calls: {
      ...streams.calls(),
      ...openCalls(() => {
        const { http, downloads, customOrigins } = parts()
        return { open: http, streams, lives, files: downloads, customOrigins }
      }),
      'network.listen': {
        permission: 'network.listen',
        run({ pluginId }, [input]) {
          const o = options(input, ['name', 'port', 'origins', 'hosts'], 'The listener')
          return listeners.listen(pluginId, {
            name: text(o, 'name', NAME_CHARS).trim(),
            port: o.port === undefined ? null : whole(o, 'port', 1024, 65_535, 0),
            origins: originsOf(o),
            hosts: hostsOf(o),
          })
        },
      },
    },
    page: (pluginId) => ({ listeners: listeners.list(pluginId) }),
    async changed(pluginId, what) {
      if (what === 'lan') await listeners.reopen(pluginId)
    },
    stopped(pluginId) {
      lives.end(pluginId)
      streams.end(pluginId)
      listeners.end(pluginId)
    },
    dispose() {
      lives.dispose()
      streams.dispose()
    },
  }
}
