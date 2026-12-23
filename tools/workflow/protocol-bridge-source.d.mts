export interface ReleaseInfo {
  tag: string
  name: string | null
  draft: boolean
  assetCount: number
}

/** The source of a bridge: the hash git gives native/bridge, and the version it holds. */
export interface BridgeSource {
  tree: string
  version: string
}

export interface CheckBridgeOptions {
  tag: string
  bridgeVersion: string
  /** Whether the macOS builds must be notarized, as in a run that signs. */
  needsNotarized: boolean
  readFile: (name: string) => Buffer | undefined
  /** Raw Ed25519 public keys in base64; Kettu's release keys when left out. */
  keys?: readonly string[]
}

export interface BridgeFile {
  name: string
  bytes: Buffer
  /** For a macOS build only. */
  meta: { notarized: boolean; signingIdentity: string } | null
}

export declare const BUILD_RUNNER: string
export declare const REUSE_RUNNER: string
export declare function previousRelease(
  releases: readonly ReleaseInfo[],
  version?: string,
): { previous: ReleaseInfo | null; withdrawn: ReleaseInfo[] }
export declare function planBridge(options: {
  releases: readonly ReleaseInfo[]
  version?: string
  current: BridgeSource
  readSource: (tag: string) => BridgeSource | null
}): { tag: string | null; reason: string }
export declare function checkBridgeFiles(options: CheckBridgeOptions): BridgeFile[]
