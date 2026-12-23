// The plugin API: the host functions a plugin's script may call, and nothing else. Each names the
// permission it needs, and the client answers it only to a plugin that has it. Within one major
// version a call is only ever added, never changed or removed.

import { randomBytes } from 'node:crypto'
import type { Locale } from '@shared/locale'
import { PLUGIN_API_VERSIONS } from '@shared/plugins'
import {
  cryptoHmacSha256,
  cryptoSha256,
  encodingBase64Decode,
  encodingBase64Encode,
} from '../../plugin-host/host-functions'
import type { PluginApiCall } from './call'
import { relayCall, type PluginChannels } from './channels'
import type { PluginFiles } from './files'
import {
  createBinaryHttpsTransport,
  httpsTransport,
  networkDownload,
  networkFetch,
  type BinaryHttpTransport,
  type HttpTransport,
} from './network'
import type { OutboundFiles } from './outbound-files'
import { ownCalls, type PluginOwnDeps } from './own-api'
import type { PluginProjectRefs } from './project-refs'
import { projectCalls, type PluginProjectsDeps } from './projects-api'
import { providersCalls, type PluginProvidersDeps } from './providers-api'
import { quotaCalls, type PluginQuotaInvalidateDeps } from './quota-source'
import { remoteCalls, type PluginRemoteDeps } from './remote-api'
import { sessionCalls, type PluginSessionsDeps } from './sessions-api'
import { networkUpload } from './upload'
import { usageCalls, type PluginUsageDeps } from './usage-api'
import { wsCalls, type PluginWebSockets } from './ws'

export type ColorMode = 'light' | 'dark'

/** The most bytes one `random.bytes` call gives. */
export const RANDOM_BYTES_MAX = 256

/** Cryptographic random bytes as lowercase hex, since the script has only `Math.random`. */
function randomHex([length]: unknown[]): string {
  if (
    !Number.isInteger(length) ||
    (length as number) < 1 ||
    (length as number) > RANDOM_BYTES_MAX
  ) {
    throw new Error(`The length must be a whole number of 1 to ${RANDOM_BYTES_MAX}`)
  }
  return randomBytes(length as number).toString('hex')
}

export interface PluginBotBridgeDeps {
  list(pluginId: string, rawOptions: unknown): unknown
  inbound(pluginId: string, rawMessage: unknown): Promise<unknown>
  channelStatus(pluginId: string, rawOptions: unknown): unknown
  /** A connection's credentials, for the plugin whose channel the connection is on. */
  credentials(pluginId: string, rawOptions: unknown): unknown
}

export interface PluginConnectorDeps {
  session(pluginId: string): Promise<{
    signedIn: boolean
    connectorUrl: string
    hostId: string
    accessToken: string | null
  }>
}

export interface PluginApiDeps {
  locale(): Locale
  /** The window's color mode; null where there is no window, as under the daemon. */
  colorMode(): ColorMode | null
  sessions: PluginSessionsDeps
  own: PluginOwnDeps
  /** Where a relayed answer goes. */
  channels: Pick<PluginChannels, 'answer'>
  transport?: HttpTransport
  customOrigins?: (pluginId: string) => readonly string[]
  customTransport?: HttpTransport
  /** Whether a plugin declares `syncBackend` and receives expanded `network.fetch` payload caps. */
  isSyncBackend?: (pluginId: string) => boolean
  /** Told the status of each answer to `network.fetch`. */
  answered?: (pluginId: string, status: number) => void
  /** Where `network.download` keeps what it fetched, until `bots.inbound` or `remote.inbox.send` takes it. */
  files?: PluginFiles
  /** The files lent to a plugin with a message to send, which `network.upload` reads. */
  outboundFiles?: OutboundFiles
  binaryTransport?: BinaryHttpTransport
  customBinaryTransport?: BinaryHttpTransport
  ws?: PluginWebSockets
  bots?: PluginBotBridgeDeps
  connector?: PluginConnectorDeps
  /** Tier 2 插件远程数据原语（`remote.hosts` / `remote.forward` / `remote.inbox` / `remote.stream`）。 */
  remote?: PluginRemoteDeps
  /** Read-only cached per-account subscription quota snapshots (`usage.limits.list`). */
  usage?: PluginUsageDeps
  /** Read-only sanitized Model Provider metadata (`providers.list`). */
  providers?: PluginProvidersDeps
  /** Throttled refresh invalidation for `quotaSource` plugins (`quota.invalidate`). */
  quota?: PluginQuotaInvalidateDeps
  /** User-confirmed local folder project registration (`projects.add`). */
  projects?: PluginProjectsDeps
  /** The key and name a plugin gets for a folder. */
  projectRefs?: Pick<PluginProjectRefs, 'one'>
  /** The calls of the parts in `domains/`, by name. */
  domains?: Readonly<Record<string, PluginApiCall>>
}

export function createPluginApi(deps: PluginApiDeps): Readonly<Record<string, PluginApiCall>> {
  const unavailable = (name: string) => () => {
    throw new Error(`${name} is unavailable in this host`)
  }
  const botCalls: Record<string, PluginApiCall> = {
    'bots.list': {
      permission: 'bots.bridge',
      run: deps.bots
        ? ({ pluginId }, [options]) => deps.bots!.list(pluginId, options)
        : unavailable('bots.list'),
    },
    'bots.inbound': {
      permission: 'bots.bridge',
      run: deps.bots
        ? ({ pluginId }, [message]) =>
            deps.bots!.inbound(pluginId, deps.files?.claimFiles(pluginId, message) ?? message)
        : unavailable('bots.inbound'),
    },
    'bots.channelStatus': {
      permission: 'bots.bridge',
      run: deps.bots
        ? ({ pluginId }, [options]) => deps.bots!.channelStatus(pluginId, options)
        : unavailable('bots.channelStatus'),
    },
    'bots.credentials': {
      permission: 'bots.bridge',
      run: deps.bots
        ? ({ pluginId }, [options]) => deps.bots!.credentials(pluginId, options)
        : unavailable('bots.credentials'),
    },
  }
  const connectorCalls: Record<string, PluginApiCall> = {
    'connector.session': {
      permission: 'kettu.connector',
      run: deps.connector
        ? ({ pluginId }) => deps.connector!.session(pluginId)
        : unavailable('connector.session'),
    },
  }
  const socketCalls: Record<string, PluginApiCall> = deps.ws
    ? wsCalls(deps.ws)
    : {
        'network.ws.open': { permission: 'network', run: unavailable('network.ws.open') },
        'network.ws.send': { permission: 'network', run: unavailable('network.ws.send') },
        'network.ws.close': { permission: 'network', run: unavailable('network.ws.close') },
      }
  return Object.freeze({
    'api.version': { permission: null, run: () => PLUGIN_API_VERSIONS.at(-1) },
    'app.locale': { permission: null, run: () => deps.locale() },
    'app.colorMode': { permission: null, run: () => deps.colorMode() },
    'random.bytes': { permission: null, run: (_, args) => randomHex(args) },
    'crypto.sha256': { permission: null, run: (_, [input]) => cryptoSha256(input) },
    'crypto.hmacSha256': { permission: null, run: (_, [input]) => cryptoHmacSha256(input) },
    'encoding.base64Encode': { permission: null, run: (_, [input]) => encodingBase64Encode(input) },
    'encoding.base64Decode': { permission: null, run: (_, [input]) => encodingBase64Decode(input) },
    'network.fetch': networkFetch(deps.transport ?? httpsTransport, {
      customOrigins: deps.customOrigins,
      customTransport: deps.customTransport,
      isSyncBackend: deps.isSyncBackend,
      answered: deps.answered,
      files: deps.files,
    }),
    'network.download': deps.files
      ? networkDownload(deps.binaryTransport ?? createBinaryHttpsTransport(), {
          files: deps.files,
          customOrigins: deps.customOrigins,
          customTransport: deps.customBinaryTransport,
        })
      : { permission: 'network', run: unavailable('network.download') },
    'network.upload': deps.outboundFiles
      ? networkUpload(deps.transport ?? httpsTransport, {
          files: deps.outboundFiles,
          customOrigins: deps.customOrigins,
          customTransport: deps.customTransport,
        })
      : { permission: 'network', run: unavailable('network.upload') },
    ...socketCalls,
    ...ownCalls(deps.own),
    'requests.answer': relayCall(deps.channels),
    ...sessionCalls(deps.sessions),
    ...botCalls,
    ...connectorCalls,
    ...remoteCalls(deps.remote, deps.files),
    ...usageCalls(deps.usage),
    ...providersCalls(deps.providers),
    ...quotaCalls(deps.quota),
    ...projectCalls(deps.projects, deps.projectRefs),
    ...deps.domains,
  })
}
