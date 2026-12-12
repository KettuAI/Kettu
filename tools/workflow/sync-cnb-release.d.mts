// GitHub Release -> CNB Release 镜像同步脚本类型声明。

export interface CnbReleaseAsset {
  id: string | number
  name: string
  size?: number
  size_in_byte?: number
}

export interface CnbRelease {
  id: string
  tag_name: string
  name?: string
  body?: string
  draft?: boolean
  prerelease?: boolean
  is_latest?: boolean
  assets?: CnbReleaseAsset[]
}

export interface SyncOptions {
  version: string
  githubRepo: string
  githubToken?: string
  cnbRepo: string
  cnbToken: string
  cnbTagPrefix?: string
  cnbTitlePrefix?: string
  cnbTargetCommitish?: string
  allowLatest?: boolean
  assetAllowlist?: readonly string[]
  skipIfSynced?: boolean
  keepReleases?: number
  concurrency?: number
  verifyPublic?: boolean
  githubApiBase?: string
  cnbApiBase?: string
  cnbWebBase?: string
  workDir?: string
  apiTimeoutMs?: number
  downloadTimeoutMs?: number
  uploadTimeoutMs?: number
  maxAttempts?: number
  retryBaseDelayMs?: number
  fetchImpl?: typeof fetch
  wait?: (ms: number) => Promise<unknown>
}

export interface SyncResult {
  tag: string
  releaseId: string
  isLatest: boolean
  assetCount: number
  prunedTags: string[]
  skipped: boolean
}

export declare function parseSemverTag(
  tag: string,
  prefix?: string,
): [number, number, number] | null
export declare function compareSemverTags(a: string, b: string, prefix?: string): number
export declare function selectReleasesToPrune(
  releases: readonly CnbRelease[],
  keepCount: number,
  protectedTag: string,
  tagPrefix?: string,
): CnbRelease[]
export declare function syncReleaseToCnb(options: SyncOptions): Promise<SyncResult>
