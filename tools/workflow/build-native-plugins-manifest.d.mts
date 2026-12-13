// Tier 3 原生插件发版清单构建脚本类型声明。

export declare const NATIVE_PLUGINS_MANIFEST_FILE: 'native-plugins-manifest.json'
export declare const MANIFEST_SIGNING_DOMAIN: string
export declare const DYNAMIC_ISLAND_PLUGIN_ID: 'sh.kettu.dynamic-island'
export declare const DYNAMIC_ISLAND_ASSET_NAME: 'kettu-island-darwin-universal'
export declare const PROTOCOL_BRIDGE_PLUGIN_ID: 'sh.kettu.protocol-bridge'
export declare const PROTOCOL_BRIDGE_TARGETS: readonly (readonly [
  'darwin' | 'linux' | 'win32',
  'arm64' | 'x64',
])[]
export declare const DOWNLOADS_BASE_URL: string
export declare const GITHUB_RELEASES_BASE_URL: string

export interface BuildManifestOptions {
  version: string
  islandBinaryPath?: string
  privateKeyPem: string
  publicKeyRawBase64?: string
  islandProtocol?: number
  releasedAt?: string
  notarized?: boolean
  signingIdentity?: string
  assetName?: string
  mirrorBaseUrl?: string
  githubBaseUrl?: string
  /** The folder of the bridge's builds, each named by protocolBridgeAssetName. */
  protocolBridgeDir: string
  protocolBridgeVersion?: string
}

export declare function canonicalJson(value: unknown): string
export declare function readIslandProtocolVersion(protocolFilePath?: string): number
export declare function readCurrentReleasePublicKey(keysFilePath?: string): string
export declare function readProtocolBridgeVersion(versionFilePath?: string): string
export declare function protocolBridgeAssetName(
  version: string,
  platform: string,
  arch: string,
): string
export declare function buildAndSignNativePluginsManifest(options: BuildManifestOptions): {
  kettuVersion: string
  releasedAt: string
  plugins: Record<string, unknown>[]
  signature: string
}
