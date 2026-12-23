// The protocol conversion sidecar as an official native component, shared by the desktop app and
// the daemon: installed the first time a provider needs conversion and started by the agent host's
// supervisor, never by the component host, which only keeps its files.

import {
  PROTOCOL_BRIDGE_PLUGIN_ID,
  type NativePluginInstallProgress,
  type NativePluginManifestEntry,
  type NativePluginPermissionInfo,
} from '@shared/native-plugins'
import type { Platform } from '@shared/platform'
import { recallText } from '@shared/plugin-recalls'
import {
  protocolBridgeAssetName,
  protocolBridgeFile,
  type ProtocolBridgeFailureCode,
} from '@shared/protocol-bridge'
import bridgeVersion from '../../../native/bridge/version.json'
import { locale, t } from '../i18n'
import { DOWNLOADS_URL, GITHUB_SOURCE, releaseFileUrl } from '../update-sources'
import type { ClientNativePluginHost, NativePluginDriver } from './host'
import { NativePluginError } from './manifest'

/** The bridge version this build pins; the release's signed manifest lists the same one. */
export const PROTOCOL_BRIDGE_VERSION: string = bridgeVersion.version

// Shown before the signed manifest gives the exact size.
const ESTIMATED_SIZE_BYTES = 18 * 1024 * 1024

const SUMMARY_EN =
  'Lets agents use model providers that speak another API protocol. Downloaded the first time a provider needs it.'
const SUMMARY_ZH = '让智能体使用 API 协议不同的模型服务商。首次需要时才下载。'
const DESCRIPTION_EN =
  'Converts requests and responses between the protocol an agent speaks and the one its provider offers. Runs only while a session uses such a provider.'
const DESCRIPTION_ZH =
  '在智能体使用的协议与服务商提供的协议之间转换请求和响应。只在会话使用这类服务商时运行。'

/**
 * The entry the component host knows before the release's signed manifest is read. Its digest is
 * a placeholder, so nothing is downloaded against it: installing reads the signed manifest first.
 */
export function createProtocolBridgeManifestEntry(
  appVersion: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): NativePluginManifestEntry {
  const asset = protocolBridgeAssetName(PROTOCOL_BRIDGE_VERSION, platform as Platform, arch)
  return {
    id: PROTOCOL_BRIDGE_PLUGIN_ID,
    name: 'Protocol converter',
    version: PROTOCOL_BRIDGE_VERSION,
    publisher: '@kettu-labs',
    official: true,
    runtimeTier: 3,
    category: 'automation',
    headless: true,
    platforms: ['darwin', 'linux', 'win32'],
    arches: ['arm64', 'x64'],
    binaryName: protocolBridgeFile(platform as Platform),
    sizeBytes: ESTIMATED_SIZE_BYTES,
    sha256: '0'.repeat(64),
    urls: {
      mirror: releaseFileUrl({ id: 'kettu', url: DOWNLOADS_URL }, appVersion, asset),
      github: releaseFileUrl(GITHUB_SOURCE, appVersion, asset),
    },
    minProtocolVersion: 1,
    maxProtocolVersion: 1,
    license: 'AGPL-3.0',
    locales: {
      en: { title: 'Protocol converter', summary: SUMMARY_EN, description: DESCRIPTION_EN },
      'zh-CN': { title: '协议转换组件', summary: SUMMARY_ZH, description: DESCRIPTION_ZH },
    },
  }
}

function bridgePermissions(
  entry: NativePluginManifestEntry,
  sha256Verified: boolean,
): NativePluginPermissionInfo {
  const summary =
    "Starts only while a session uses a converted provider, listens on 127.0.0.1 alone and passes that session's requests to its provider."
  return {
    transport: 'stdio-json',
    tccPermissions: [],
    notarized: Boolean(entry.notarized),
    sha256Verified,
    signingIdentity: entry.signingIdentity ?? null,
    summary,
    locales: {
      en: { title: 'Loopback only · No system permissions', description: summary },
      'zh-CN': {
        title: '仅本机回环地址 · 无需系统权限',
        description:
          '只在会话使用需要转换的服务商时启动，仅监听 127.0.0.1，把该会话的请求转发给对应的服务商。',
      },
    },
  }
}

// The agent host's supervisor runs the bridge; the component host must never start it itself.
const protocolBridgeDriver: NativePluginDriver = {
  id: PROTOCOL_BRIDGE_PLUGIN_ID,
  getRunState: () => ({ state: 'off' }),
  sync: () => undefined,
  restart: () => undefined,
  stop: () => undefined,
  getPermissions: ({ entry, sha256Verified }) => bridgePermissions(entry, sha256Verified),
}

/** Adds the bridge to a component host; call before its `init`, which would start it otherwise. */
export function registerProtocolBridge(
  host: Pick<ClientNativePluginHost, 'registerEntry' | 'registerDriver'>,
  options: {
    appVersion: string
    platform?: NodeJS.Platform
    arch?: string
    /** Has the agent host end the bridge it runs, once the component is recalled. */
    stop?: () => void
  },
): void {
  host.registerEntry(
    createProtocolBridgeManifestEntry(options.appVersion, options.platform, options.arch),
  )
  host.registerDriver({ ...protocolBridgeDriver, recalled: options.stop })
}

/**
 * The installed bridge's binary, downloaded first when it is missing or not the pinned version.
 * An installed bridge of the pinned version is used as it is, so a Kettu update that keeps the
 * bridge's version downloads nothing.
 */
export async function ensureProtocolBridge(
  host: Pick<ClientNativePluginHost, 'get' | 'getInstalledBinaryPath' | 'install'>,
  onProgress?: (progress: NativePluginInstallProgress) => void,
): Promise<string> {
  const record = host.get(PROTOCOL_BRIDGE_PLUGIN_ID)
  if (!record) {
    throw new NativePluginError('invalid', 'The protocol converter does not run on this system')
  }
  if (record.recall?.stopped) {
    const reason = recallText(record.recall.reason, locale())
    throw new NativePluginError('untrusted', t('nativePlugins.recalled', { reason }))
  }
  const installed = host.getInstalledBinaryPath(PROTOCOL_BRIDGE_PLUGIN_ID)
  if (installed && record.installedVersion === record.manifest.version) return installed
  const next = await host.install(PROTOCOL_BRIDGE_PLUGIN_ID, onProgress)
  if (!next.installedPath) {
    throw new NativePluginError('io', 'The protocol converter installed without its binary')
  }
  return next.installedPath
}

export function protocolBridgeFailure(error: unknown): {
  code: ProtocolBridgeFailureCode
  message: string
} {
  const message = error instanceof Error ? error.message : String(error)
  return { code: error instanceof NativePluginError ? error.code : 'unknown', message }
}
