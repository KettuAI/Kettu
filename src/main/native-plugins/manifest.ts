// 客户端原生插件（Tier 3）的签名发版清单验签、双线路下载、SHA-256 核验、
// 原子落盘（按版本隔离目录）与版本回滚模块。
// 遵循 on-demand.md 约束：验签或哈希校验不通过时严格拒绝写盘与执行。

import {
  createHash,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto'
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs'
import { access, chmod, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Writable } from 'node:stream'
import {
  compareNativePluginVersions,
  DYNAMIC_ISLAND_PLUGIN_ID,
  isNativePluginCompatible,
  isNativePluginId,
  isSafeNativeBinaryName,
  type NativePluginArch,
  type NativePluginDownloadUrls,
  type NativePluginId,
  type NativePluginInstallProgress,
  type NativePluginLocaleText,
  type NativePluginManifestEntry,
  type NativePluginPlatform,
  type SignedNativePluginChannelManifest,
  type SignedReleaseManifest,
} from '@shared/native-plugins'
import { isPluginPermission } from '@shared/plugins'
import { recoverFolders, replacedName, replaceFolder } from '../../agent-host/replace-folder'
import {
  BUILT_IN_SOURCES,
  DOWNLOADS_URL,
  GITHUB_SOURCE,
  RELEASE_KEYS,
  releaseFileUrl,
  updateFileMessage,
  updaterUserAgent,
  verifySignature,
  verifySourceList,
  type SignedSourceList,
  type SourceChoice,
  type UpdateSource,
} from '../update-sources'

/** 随 Kettu 发版上传到下载服务与 GitHub Release 的原生插件清单文件名。 */
export const NATIVE_PLUGINS_MANIFEST_FILE = 'native-plugins-manifest.json'

/** 清单签名域分隔前缀，防止跨用途签名重放。 */
const MANIFEST_SIGNING_DOMAIN = 'kettu-native-plugins-manifest-v1\n'

/** 独立原生插件频道清单（schema v2）的签名域分隔前缀，与主程序版本解耦。 */
export const CHANNEL_MANIFEST_SIGNING_DOMAIN = 'kettu-native-plugin-channel-v1\n'

/** 官方独立插件仓库的 GitHub Releases 根地址。 */
export const PLUGINS_GITHUB_RELEASES_URL = 'https://github.com/KettuAI/plugins/releases'

/** 单个原生插件二进制最大允许体积（256 MiB）。 */
export const MAX_NATIVE_BINARY_BYTES = 256 * 1024 * 1024

/** 清单文件最大允许文本字节数（512 KiB）。 */
const MAX_MANIFEST_BYTES = 512 * 1024

/** 默认拉取清单与等待二进制响应头的单次超时时间（毫秒）。 */
export const DEFAULT_MANIFEST_TIMEOUT_MS = 15_000
export const DEFAULT_BINARY_CONNECT_TIMEOUT_MS = 15_000
/** 默认二进制流式下载相邻分片之间的最大停滞时间（毫秒）。 */
export const DEFAULT_BINARY_STALL_TIMEOUT_MS = 20_000

const MIN_SIGNED_TIMEOUT_MS = 3_000
const MAX_SIGNED_TIMEOUT_MS = 60_000

/** 单个清单最多包含的插件条目数量。 */
const MAX_MANIFEST_PLUGINS = 64

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const VALID_PLATFORMS = new Set<NativePluginPlatform>(['darwin', 'win32', 'linux'])
const VALID_ARCHES = new Set<NativePluginArch>(['arm64', 'x64'])

export type NativePluginErrorCode =
  'untrusted' | 'integrity' | 'network' | 'invalid' | 'not_found' | 'io'

/** 原生插件分发与校验阶段的显式错误类型。 */
export class NativePluginError extends Error {
  constructor(
    readonly code: NativePluginErrorCode,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'NativePluginError'
  }
}

/** 最小化可注入 HTTP 响应抽象，便于在无网络单元测试中模拟双线路与流式进度。 */
export interface NativePluginFetchResponse {
  ok: boolean
  status: number
  headers?: { get(name: string): string | null }
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
  body?: ReadableStream<Uint8Array> | null
}

/** 可注入的 HTTP 请求函数类型（默认使用运行时的 globalThis.fetch）。 */
export type NativePluginFetcher = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<NativePluginFetchResponse>

/** 下载线路偏好配置，严格遵循设置里的下载源与云服务开关。 */
export interface DownloadRouteOptions {
  /** `auto` 优先走下载服务镜像再回退 GitHub；`github` 仅走 GitHub。 */
  downloadSource: SourceChoice
  /** 关闭云服务（本地自托管模式）时禁止触达 Kettu 下载服务，只走 GitHub。 */
  cloudEnabled: boolean
  /** 可选自定义镜像基地址列表（默认使用 `download.kettu.sh`）。 */
  mirrorSources?: readonly UpdateSource[]
  /** 单源连接/响应头超时（毫秒），超时后自动切换下一个候选源。 */
  connectTimeoutMs?: number
  /** 二进制流式下载停滞超时（毫秒），长时间无新分片时切换下一个候选源。 */
  stallTimeoutMs?: number
}

function clampTimeoutMs(ms: number): number {
  return Math.max(MIN_SIGNED_TIMEOUT_MS, Math.min(MAX_SIGNED_TIMEOUT_MS, Math.round(ms)))
}

/**
 * 从已缓存的签名下载源清单（`sources.json`）解析可用的区域镜像源与超时参数；
 * 未缓存或验签失败时安全回退至内置下载源，保证不弱化信任边界。
 */
export function mirrorSourcesFromSignedList(signed: SignedSourceList | null | undefined): {
  mirrorSources: UpdateSource[]
  connectTimeoutMs: number
  stallTimeoutMs: number
} {
  let list = BUILT_IN_SOURCES
  if (signed) {
    const verified = verifySourceList(signed, BUILT_IN_SOURCES.serial)
    if (verified.ok) list = verified.list
  }
  const mirrors = list.sources.filter((source) => source.url !== GITHUB_SOURCE.url)
  return {
    mirrorSources: mirrors.length > 0 ? mirrors : [{ id: 'kettu', url: DOWNLOADS_URL }],
    connectTimeoutMs: clampTimeoutMs(list.connectTimeoutSeconds * 1000),
    stallTimeoutMs: clampTimeoutMs(list.stallSeconds * 1000),
  }
}

/** 清单验签可选项。 */
export interface VerifyManifestOptions {
  /** 允许的 Ed25519 公钥列表（原始 32 字节 base64 编码），默认使用 Kettu 发布公钥。 */
  keys?: readonly string[]
  /** 指定时仅接受与当前 Kettu 应用版本匹配的清单。 */
  expectedKettuVersion?: string
}

export type ManifestVerifyResult =
  | { ok: true; manifest: SignedReleaseManifest }
  | { ok: false; reason: 'untrusted' | 'invalid' | 'version_mismatch'; message: string }

/** 已完成校验并原子落盘的安装结果。 */
export interface InstalledBinaryResult {
  version: string
  binaryPath: string
  sizeBytes: number
  sha256: string
  source: 'mirror' | 'github' | 'direct' | 'bundled'
}

export interface InstallBinaryOptions {
  /** 原生插件受管根目录（通常为 `<userData>/native-plugins`）。 */
  baseDir: string
  route: DownloadRouteOptions
  /** 应用版本号，用于请求头标识。 */
  appVersion: string
  platform?: NodeJS.Platform
  arch?: string
  /** 可选验证条目级签名所用公钥列表，默认使用 Kettu 发布公钥。 */
  keys?: readonly string[]
  /** 可选保留的上一可用版本号，清理冗余旧版时绝不删除它。 */
  keepPreviousVersion?: string | null
  /** 可选本地随包 / 开发产物路径（如 `out/helpers/kettu-island` 或 `resources/helpers/kettu-island`）。 */
  bundledSourcePath?: string | null
  /**
   * 仅用于本地开发期动态生成的内置条目：当从受信任随包目录安装且清单没有远端签名哈希时，
   * 允许以本地随包文件的实测 SHA-256 与体积装入受管目录。网络下载永远不会启用此开关。
   */
  trustBundledDigest?: boolean
  /** 优先使用本地随包文件安装（离线或本地随包模式）；若为 false 则优先走网络下载，失败再回退随包。 */
  preferBundled?: boolean
  fetcher?: NativePluginFetcher
  signal?: AbortSignal
  /**
   * 可选磁盘提交临界区包装器：用于在将暂存目录原子切换至正式版本目录前，
   * 与并发卸载串行化并复核取消状态。
   */
  withCommitLock?: <T>(fn: () => Promise<T>) => Promise<T>
  onProgress?: (progress: NativePluginInstallProgress) => void
}

function abortReasonError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const message = typeof reason === 'string' && reason.trim() ? reason : '原生插件操作已取消'
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReasonError(signal)
}

function positiveTimeoutMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

interface AttemptSignalHandle {
  signal: AbortSignal
  clearTimer(): void
  abort(reason: Error): void
  dispose(): void
}

/**
 * 为单次源尝试创建带连接超时的组合 AbortSignal：
 * - 外部 `outerSignal` 中止时立即透传取消原因（中止整次操作，不再切源）；
 * - 单源超时仅中止当前尝试并抛出 `NativePluginError('network')`，允许调用方立即回退下一源。
 */
function createAttemptSignal(
  outerSignal: AbortSignal | undefined,
  timeoutMs: number,
  timeoutMessage: string,
): AttemptSignalHandle {
  const controller = new AbortController()
  const onOuterAbort = (): void => {
    clearTimer()
    if (!controller.signal.aborted) {
      controller.abort(outerSignal ? abortReasonError(outerSignal) : new Error('Aborted'))
    }
  }
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    timer = null
    if (!controller.signal.aborted) {
      controller.abort(new NativePluginError('network', timeoutMessage))
    }
  }, timeoutMs)
  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }
  if (outerSignal) {
    if (outerSignal.aborted) {
      onOuterAbort()
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true })
    }
  }
  return {
    signal: controller.signal,
    clearTimer,
    abort(reason: Error) {
      clearTimer()
      if (!controller.signal.aborted) controller.abort(reason)
    },
    dispose() {
      clearTimer()
      outerSignal?.removeEventListener('abort', onOuterAbort)
    },
  }
}

function isChannelMirrorSource(mirror: UpdateSource): boolean {
  if (mirror.url === GITHUB_SOURCE.url) return false
  if (mirror.id === 'kettu') return true
  const parsed = URL.parse(mirror.url)
  return Boolean(parsed && (parsed.pathname === '/' || parsed.pathname === ''))
}

function releaseAssetPathOfMirrorUrl(url: string): string | null {
  const prefix = `${DOWNLOADS_URL.replace(/\/+$/, '')}/download/`
  if (!url.startsWith(prefix)) return null
  return url.slice(DOWNLOADS_URL.replace(/\/+$/, '').length)
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    void promise.then(
      (value) => onLateResolve?.(value),
      () => {},
    )
    return Promise.reject(abortReasonError(signal))
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(abortReasonError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) {
          onLateResolve?.(value)
          return
        }
        settled = true
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) return
        settled = true
        reject(error)
      },
    )
  })
}

function destroyStreamAndWaitClose(stream: Writable): Promise<void> {
  if (stream.closed) {
    if (!stream.destroyed) stream.destroy()
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    stream.once('close', finish)
    if (!stream.destroyed) stream.destroy()
    if (stream.closed) finish()
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 安全校验版本号路径段，拒绝空值、分隔符与路径穿越。 */
export function isSafeVersionSegment(version: unknown): version is string {
  return typeof version === 'string' && SAFE_VERSION_RE.test(version) && !version.includes('..')
}

/** 校验下载链接是否为不含凭据与控制字符的 HTTPS 地址。 */
export function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false
  if (/[\s\\\p{Cc}]/u.test(value)) return false
  const parsed = URL.parse(value)
  if (!parsed || parsed.protocol !== 'https:' || !parsed.hostname) return false
  if (parsed.username || parsed.password) return false
  return true
}

/** 解码 64 字节 Ed25519 签名，兼容 standard base64 与 base64url。 */
export function decodeEd25519Signature(encoded: string): Buffer | null {
  const trimmed = encoded.trim()
  if (!trimmed || trimmed.length > 128) return null
  if (/^[A-Za-z0-9+/]+=*$/.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64')
    return buf.length === 64 ? buf : null
  }
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64url')
    return buf.length === 64 ? buf : null
  }
  return null
}

/** 递归按字典序规范化序列化 JSON，确保签名字节在任意运行环境下完全一致。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`)
    .join(',')}}`
}

/** 构造发版清单的 Ed25519 签名原始字节载荷。 */
export function manifestSigningBytes(unsigned: Omit<SignedReleaseManifest, 'signature'>): Buffer {
  return Buffer.concat([
    Buffer.from(MANIFEST_SIGNING_DOMAIN, 'utf8'),
    Buffer.from(canonicalJson(unsigned), 'utf8'),
  ])
}

/** 使用 Ed25519 私钥对原生插件发版清单签名（供发版工具与单测使用）。 */
export function signReleaseManifest(
  unsigned: Omit<SignedReleaseManifest, 'signature'>,
  privateKey: KeyObject | string,
): SignedReleaseManifest {
  const payload = manifestSigningBytes(unsigned)
  const signature = cryptoSign(null, payload, privateKey).toString('base64')
  return { ...unsigned, signature }
}

/** 从 Ed25519 公钥对象导出与 `update-keys.json` 一致的 32 字节原始 base64 公钥字符串。 */
export function exportRawEd25519PublicKey(publicKey: KeyObject | string): string {
  const keyObj = typeof publicKey === 'string' ? createPublicKey(publicKey) : publicKey
  const jwk = keyObj.export({ format: 'jwk' }) as { x?: string }
  if (!jwk.x) throw new Error('无效的 Ed25519 公钥')
  return Buffer.from(jwk.x, 'base64url').toString('base64')
}

/** 校验单个原生插件二进制文件的 Ed25519 签名（按 `binaryName\n + bytes` 签名规则）。 */
export function verifyEntryBinarySignature(
  binaryName: string,
  bytes: Uint8Array,
  signature: string,
  keys: readonly string[] = RELEASE_KEYS,
): boolean {
  const sigBytes = decodeEd25519Signature(signature)
  if (!sigBytes) return false
  return verifySignature(updateFileMessage(binaryName, bytes), sigBytes, keys)
}

function parseLocales(raw: unknown): Record<string, NativePluginLocaleText> | undefined | null {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return null
  const out: Record<string, NativePluginLocaleText> = {}
  for (const [lang, item] of Object.entries(raw)) {
    if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang) || !isRecord(item)) return null
    if (typeof item.title !== 'string' || typeof item.description !== 'string') return null
    if (item.summary !== undefined && typeof item.summary !== 'string') return null
    out[lang] = {
      title: item.title,
      description: item.description,
      ...(item.summary !== undefined ? { summary: item.summary } : {}),
    }
  }
  return out
}

function parseDownloadUrls(raw: unknown): NativePluginDownloadUrls | null {
  if (!isRecord(raw)) return null
  const out: NativePluginDownloadUrls = {}
  for (const key of ['mirror', 'github', 'direct'] as const) {
    const val = raw[key]
    if (val === undefined) continue
    if (!isSafeHttpsUrl(val)) return null
    out[key] = val
  }
  if (!out.mirror && !out.github && !out.direct) return null
  return out
}

function parseManifestEntry(raw: unknown): NativePluginManifestEntry | null {
  if (!isRecord(raw)) return null
  if (!isNativePluginId(raw.id)) return null
  if (typeof raw.name !== 'string' || raw.name.trim() === '') return null
  if (!isSafeVersionSegment(raw.version)) return null
  if (typeof raw.publisher !== 'string' || raw.publisher.trim() === '') return null
  if (typeof raw.official !== 'boolean') return null
  if (raw.runtimeTier !== 3) return null
  if (typeof raw.category !== 'string' || raw.category.trim() === '') return null
  if (
    !Array.isArray(raw.platforms) ||
    raw.platforms.length === 0 ||
    !raw.platforms.every((p) => VALID_PLATFORMS.has(p as NativePluginPlatform))
  ) {
    return null
  }
  let arches: NativePluginArch[] | undefined
  if (raw.arches !== undefined) {
    if (
      !Array.isArray(raw.arches) ||
      raw.arches.length === 0 ||
      !raw.arches.every((a) => VALID_ARCHES.has(a as NativePluginArch))
    ) {
      return null
    }
    arches = [...new Set(raw.arches as NativePluginArch[])]
  }
  if (!isSafeNativeBinaryName(raw.binaryName)) return null
  if (
    typeof raw.sizeBytes !== 'number' ||
    !Number.isSafeInteger(raw.sizeBytes) ||
    raw.sizeBytes <= 0 ||
    raw.sizeBytes > MAX_NATIVE_BINARY_BYTES
  ) {
    return null
  }
  if (typeof raw.sha256 !== 'string' || !SHA256_HEX_RE.test(raw.sha256)) return null
  const urls = parseDownloadUrls(raw.urls)
  if (!urls) return null
  if (
    typeof raw.minProtocolVersion !== 'number' ||
    !Number.isInteger(raw.minProtocolVersion) ||
    raw.minProtocolVersion < 1 ||
    typeof raw.maxProtocolVersion !== 'number' ||
    !Number.isInteger(raw.maxProtocolVersion) ||
    raw.maxProtocolVersion < raw.minProtocolVersion
  ) {
    return null
  }
  if (raw.signature !== undefined) {
    if (typeof raw.signature !== 'string' || !decodeEd25519Signature(raw.signature)) return null
  }
  if (raw.signingIdentity !== undefined && typeof raw.signingIdentity !== 'string') return null
  if (raw.license !== undefined && typeof raw.license !== 'string') return null
  if (raw.notarized !== undefined && typeof raw.notarized !== 'boolean') return null
  if (raw.headless !== undefined && typeof raw.headless !== 'boolean') return null
  if (raw.streamBus !== undefined && typeof raw.streamBus !== 'boolean') return null
  if (raw.minKettuVersion !== undefined && !isSafeVersionSegment(raw.minKettuVersion)) return null
  let permissions: string[] | undefined
  if (raw.permissions !== undefined) {
    if (
      !Array.isArray(raw.permissions) ||
      raw.permissions.length > 32 ||
      !raw.permissions.every((p) => typeof p === 'string' && isPluginPermission(p))
    ) {
      return null
    }
    permissions = [...new Set(raw.permissions as string[])]
  }
  const locales = parseLocales(raw.locales)
  if (locales === null) return null

  let releaseNotes: Record<string, string> | undefined
  if (raw.releaseNotes !== undefined) {
    if (!isRecord(raw.releaseNotes)) return null
    releaseNotes = {}
    for (const [lang, value] of Object.entries(raw.releaseNotes)) {
      if (typeof value !== 'string' || value.length > 2000) return null
      releaseNotes[lang] = value
    }
  }

  return {
    id: raw.id,
    name: raw.name,
    version: raw.version,
    publisher: raw.publisher,
    official: raw.official,
    runtimeTier: 3,
    category: raw.category,
    ...(raw.headless !== undefined ? { headless: raw.headless } : {}),
    ...(raw.streamBus !== undefined ? { streamBus: raw.streamBus } : {}),
    ...(permissions !== undefined ? { permissions } : {}),
    platforms: [...new Set(raw.platforms as NativePluginPlatform[])],
    ...(arches ? { arches } : {}),
    binaryName: raw.binaryName,
    sizeBytes: raw.sizeBytes,
    sha256: raw.sha256,
    urls,
    minProtocolVersion: raw.minProtocolVersion,
    maxProtocolVersion: raw.maxProtocolVersion,
    ...(raw.minKettuVersion !== undefined ? { minKettuVersion: raw.minKettuVersion } : {}),
    ...(raw.signature !== undefined ? { signature: raw.signature } : {}),
    ...(raw.signingIdentity !== undefined ? { signingIdentity: raw.signingIdentity } : {}),
    ...(raw.license !== undefined ? { license: raw.license } : {}),
    ...(raw.notarized !== undefined ? { notarized: raw.notarized } : {}),
    ...(locales !== undefined ? { locales } : {}),
    ...(releaseNotes !== undefined ? { releaseNotes } : {}),
  }
}

function entryTargets(entry: NativePluginManifestEntry): string[] {
  const arches = entry.arches ?? [...VALID_ARCHES]
  return entry.platforms.flatMap((platform) => arches.map((arch) => `${platform}-${arch}`))
}

/**
 * 校验发版清单的结构合法性与 Ed25519 签名。
 * 验签不通过时返回 `reason: 'untrusted'`，调用方必须严格拒绝写盘或启动任何二进制。
 */
export function verifyReleaseManifest(
  raw: unknown,
  options: VerifyManifestOptions = {},
): ManifestVerifyResult {
  if (!isRecord(raw)) {
    return { ok: false, reason: 'invalid', message: '清单格式无效：根节点不是对象' }
  }
  if (!isSafeVersionSegment(raw.kettuVersion)) {
    return { ok: false, reason: 'invalid', message: '清单缺少合法的 kettuVersion' }
  }
  if (typeof raw.releasedAt !== 'string' || raw.releasedAt.trim() === '') {
    return { ok: false, reason: 'invalid', message: '清单缺少合法的 releasedAt' }
  }
  if (typeof raw.signature !== 'string') {
    return { ok: false, reason: 'untrusted', message: '清单缺少 Ed25519 签名' }
  }
  const sigBytes = decodeEd25519Signature(raw.signature)
  if (!sigBytes) {
    return { ok: false, reason: 'untrusted', message: '清单 Ed25519 签名格式无效' }
  }
  if (!Array.isArray(raw.plugins) || raw.plugins.length > MAX_MANIFEST_PLUGINS) {
    return { ok: false, reason: 'invalid', message: '清单 plugins 字段无效或超过数量上限' }
  }

  // 先基于原始未修改的字段执行 Ed25519 验签，防止解析归一化遮蔽篡改。
  const { signature: rawSignature, ...rawUnsigned } = raw
  const keys = options.keys ?? RELEASE_KEYS
  const validSig = verifySignature(
    manifestSigningBytes(rawUnsigned as Omit<SignedReleaseManifest, 'signature'>),
    sigBytes,
    keys,
  )
  if (!validSig) {
    return { ok: false, reason: 'untrusted', message: '清单 Ed25519 签名校验失败，已拒绝信任' }
  }

  // One ID may list a build per platform and architecture, all of one version, never two builds
  // for the same target.
  const seenTargets = new Map<string, { version: string; targets: Set<string> }>()
  const plugins: NativePluginManifestEntry[] = []
  for (const item of raw.plugins) {
    const parsed = parseManifestEntry(item)
    if (!parsed) {
      return { ok: false, reason: 'invalid', message: '清单中存在字段不合法的原生插件条目' }
    }
    const targets = entryTargets(parsed)
    const seen = seenTargets.get(parsed.id)
    if (seen) {
      if (seen.version !== parsed.version || targets.some((target) => seen.targets.has(target))) {
        return { ok: false, reason: 'invalid', message: `清单中存在重复的插件 ID: ${parsed.id}` }
      }
      for (const target of targets) seen.targets.add(target)
    } else {
      seenTargets.set(parsed.id, { version: parsed.version, targets: new Set(targets) })
    }
    plugins.push(parsed)
  }

  if (options.expectedKettuVersion && raw.kettuVersion !== options.expectedKettuVersion) {
    return {
      ok: false,
      reason: 'version_mismatch',
      message: `清单版本 ${raw.kettuVersion} 与当前 Kettu 版本 ${options.expectedKettuVersion} 不匹配`,
    }
  }

  return {
    ok: true,
    manifest: {
      kettuVersion: raw.kettuVersion,
      releasedAt: raw.releasedAt,
      plugins,
      signature: rawSignature,
    },
  }
}

/** 按设置中的下载源与云服务状态解析发版清单的尝试顺序。 */
export function resolveManifestUrls(
  kettuVersion: string,
  route: DownloadRouteOptions,
): { source: 'mirror' | 'github'; url: string }[] {
  const githubOnly = route.downloadSource === 'github' || !route.cloudEnabled
  const github = {
    source: 'github' as const,
    url: releaseFileUrl(GITHUB_SOURCE, kettuVersion, NATIVE_PLUGINS_MANIFEST_FILE),
  }
  if (githubOnly) return [github]
  const mirrors =
    route.mirrorSources && route.mirrorSources.length > 0
      ? route.mirrorSources
      : [{ id: 'kettu', url: DOWNLOADS_URL }]
  const out: { source: 'mirror' | 'github'; url: string }[] = []
  const seen = new Set<string>()
  for (const mirror of mirrors) {
    if (mirror.url === GITHUB_SOURCE.url) continue
    const url = releaseFileUrl(mirror, kettuVersion, NATIVE_PLUGINS_MANIFEST_FILE)
    if (!seen.has(url)) {
      seen.add(url)
      out.push({ source: 'mirror', url })
    }
  }
  if (!seen.has(github.url)) out.push(github)
  return out
}

/** 按设置中的下载源与云服务状态解析单个二进制的尝试 URL 顺序。 */
export function resolveBinaryUrls(
  entry: Pick<NativePluginManifestEntry, 'urls'>,
  route: DownloadRouteOptions,
): { source: 'mirror' | 'github' | 'direct'; url: string }[] {
  const githubOnly = route.downloadSource === 'github' || !route.cloudEnabled
  const order: ('mirror' | 'github' | 'direct')[] = githubOnly
    ? ['github', 'direct']
    : ['mirror', 'github', 'direct']
  const out: { source: 'mirror' | 'github' | 'direct'; url: string }[] = []
  const seen = new Set<string>()
  const push = (source: 'mirror' | 'github' | 'direct', url: string | undefined): void => {
    if (url && isSafeHttpsUrl(url) && !seen.has(url)) {
      seen.add(url)
      out.push({ source, url })
    }
  }
  for (const kind of order) {
    const url = entry.urls[kind]
    if (kind === 'mirror' && url && route.mirrorSources && route.mirrorSources.length > 0) {
      const releasePath = releaseAssetPathOfMirrorUrl(url)
      if (releasePath) {
        for (const mirror of route.mirrorSources) {
          if (mirror.url === GITHUB_SOURCE.url) continue
          push('mirror', `${mirror.url.replace(/\/+$/, '')}${releasePath}`)
        }
      }
    }
    push(kind, url)
  }
  return out
}

/** Reads a manifest body as UTF-8 text, giving up as soon as it passes `MAX_MANIFEST_BYTES`. */
async function readManifestText(
  response: NativePluginFetchResponse,
  signal: AbortSignal,
  tooLargeMessage: string,
): Promise<string> {
  if (!response.body) {
    const text = await raceWithAbort(response.text(), signal)
    if (Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) {
      throw new NativePluginError('invalid', tooLargeMessage)
    }
    return text
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let receivedBytes = 0
  try {
    while (true) {
      const { done, value } = await raceWithAbort(reader.read(), signal)
      if (done) break
      receivedBytes += value.byteLength
      if (receivedBytes > MAX_MANIFEST_BYTES) {
        throw new NativePluginError('invalid', tooLargeMessage)
      }
      chunks.push(value)
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

/** 按双线路策略拉取并严格验签原生插件发版清单。 */
export async function fetchSignedReleaseManifest(options: {
  kettuVersion: string
  route: DownloadRouteOptions
  keys?: readonly string[]
  platform?: NodeJS.Platform
  arch?: string
  fetcher?: NativePluginFetcher
  signal?: AbortSignal
}): Promise<{ manifest: SignedReleaseManifest; source: 'mirror' | 'github' }> {
  const fetcher: NativePluginFetcher = options.fetcher ?? ((url, init) => fetch(url, init))
  const candidates = resolveManifestUrls(options.kettuVersion, options.route)
  const timeoutMs = positiveTimeoutMs(options.route.connectTimeoutMs, DEFAULT_MANIFEST_TIMEOUT_MS)
  const headers = {
    'User-Agent': updaterUserAgent(
      options.kettuVersion,
      options.platform ?? process.platform,
      options.arch ?? process.arch,
    ),
    Accept: 'application/json',
  }

  let untrustedError: NativePluginError | null = null
  let lastError: unknown = null

  throwIfAborted(options.signal)

  for (const candidate of candidates) {
    throwIfAborted(options.signal)
    const attempt = createAttemptSignal(
      options.signal,
      timeoutMs,
      `拉取原生插件发版清单超时 (${candidate.url})`,
    )
    try {
      const response = await raceWithAbort(
        fetcher(candidate.url, { headers, signal: attempt.signal }),
        attempt.signal,
        (res) => {
          void res.body?.cancel().catch(() => {})
        },
      )
      if (attempt.signal.aborted) {
        void response.body?.cancel().catch(() => {})
        throw abortReasonError(attempt.signal)
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        lastError = new Error(`HTTP ${response.status} (${candidate.url})`)
        continue
      }
      const text = await readManifestText(response, attempt.signal, '发版清单体积超过上限')
      throwIfAborted(attempt.signal)
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        lastError = new NativePluginError('invalid', '发版清单不是合法的 JSON', error)
        continue
      }
      const verified = verifyReleaseManifest(parsed, {
        keys: options.keys,
        expectedKettuVersion: options.kettuVersion,
      })
      if (!verified.ok) {
        if (verified.reason === 'untrusted') {
          untrustedError = new NativePluginError('untrusted', verified.message)
        } else {
          lastError = new NativePluginError('invalid', verified.message)
        }
        continue
      }
      return { manifest: verified.manifest, source: candidate.source }
    } catch (error) {
      if (options.signal?.aborted) {
        throw error instanceof Error && error.name === 'AbortError'
          ? error
          : abortReasonError(options.signal)
      }
      lastError = error
    } finally {
      attempt.dispose()
    }
  }

  if (untrustedError) throw untrustedError
  throw new NativePluginError(
    'network',
    `无法获取原生插件发版清单: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    lastError,
  )
}

export type ChannelManifestVerifyResult =
  | { ok: true; manifest: SignedNativePluginChannelManifest }
  | { ok: false; reason: 'untrusted' | 'invalid'; message: string }

/** 构造独立原生插件频道清单的 Ed25519 签名字节序列。 */
export function channelManifestSigningBytes(
  payload: Omit<SignedNativePluginChannelManifest, 'signature'>,
): Buffer {
  return Buffer.from(`${CHANNEL_MANIFEST_SIGNING_DOMAIN}${canonicalJson(payload)}`, 'utf8')
}

/** 校验独立原生插件频道清单（schema v2）的结构与 Ed25519 签名（不绑定 kettuVersion）。 */
export function verifyChannelManifest(
  raw: unknown,
  options: { keys?: readonly string[]; expectedPluginId?: NativePluginId } = {},
): ChannelManifestVerifyResult {
  if (!isRecord(raw)) {
    return { ok: false, reason: 'invalid', message: '频道清单格式无效：根节点不是对象' }
  }
  if (raw.schemaVersion !== 2) {
    return { ok: false, reason: 'invalid', message: '频道清单 schemaVersion 必须为 2' }
  }
  if (!isNativePluginId(raw.pluginId)) {
    return { ok: false, reason: 'invalid', message: '频道清单缺少合法的 pluginId' }
  }
  if (options.expectedPluginId && raw.pluginId !== options.expectedPluginId) {
    return {
      ok: false,
      reason: 'invalid',
      message: `频道清单 pluginId (${raw.pluginId}) 与目标插件 (${options.expectedPluginId}) 不匹配`,
    }
  }
  if (typeof raw.releasedAt !== 'string' || raw.releasedAt.trim() === '') {
    return { ok: false, reason: 'invalid', message: '频道清单缺少合法的 releasedAt' }
  }
  if (typeof raw.signature !== 'string') {
    return { ok: false, reason: 'untrusted', message: '频道清单缺少 Ed25519 签名' }
  }
  const sigBytes = decodeEd25519Signature(raw.signature)
  if (!sigBytes) {
    return { ok: false, reason: 'untrusted', message: '频道清单 Ed25519 签名格式无效' }
  }
  if (
    !Array.isArray(raw.releases) ||
    raw.releases.length === 0 ||
    raw.releases.length > MAX_MANIFEST_PLUGINS
  ) {
    return { ok: false, reason: 'invalid', message: '频道清单 releases 字段无效或为空' }
  }

  const { signature: rawSignature, ...rawUnsigned } = raw
  const keys = options.keys ?? RELEASE_KEYS
  const validSig = verifySignature(
    channelManifestSigningBytes(
      rawUnsigned as Omit<SignedNativePluginChannelManifest, 'signature'>,
    ),
    sigBytes,
    keys,
  )
  if (!validSig) {
    return { ok: false, reason: 'untrusted', message: '频道清单 Ed25519 签名校验失败，已拒绝信任' }
  }

  const releases: NativePluginManifestEntry[] = []
  for (const item of raw.releases) {
    const parsed = parseManifestEntry(item)
    if (!parsed || parsed.id !== raw.pluginId) {
      return {
        ok: false,
        reason: 'invalid',
        message: '频道清单中存在字段不合法或 ID 不匹配的发布条目',
      }
    }
    releases.push(parsed)
  }

  return {
    ok: true,
    manifest: {
      schemaVersion: 2,
      pluginId: raw.pluginId,
      releasedAt: raw.releasedAt,
      releases,
      signature: rawSignature,
    },
  }
}

/** 根据当前平台、架构、宿主协议版本与 Kettu 版本，从独立频道清单中选出兼容的最高版本条目。 */
export function selectCompatibleChannelRelease(
  manifest: SignedNativePluginChannelManifest,
  options: {
    platform: NodeJS.Platform | string
    arch?: string
    headlessOnly?: boolean
    hostProtocolVersion?: number | null
    appVersion?: string
  },
): NativePluginManifestEntry | null {
  const compatible = manifest.releases.filter((entry) => {
    if (
      !isNativePluginCompatible(entry, options.platform, options.arch, {
        headlessOnly: options.headlessOnly,
      })
    ) {
      return false
    }
    if (
      typeof options.hostProtocolVersion === 'number' &&
      (options.hostProtocolVersion < entry.minProtocolVersion ||
        options.hostProtocolVersion > entry.maxProtocolVersion)
    ) {
      return false
    }
    if (
      entry.minKettuVersion &&
      options.appVersion &&
      options.appVersion !== '0.0.0' &&
      compareNativePluginVersions(options.appVersion, entry.minKettuVersion) < 0
    ) {
      return false
    }
    return true
  })
  if (compatible.length === 0) return null
  compatible.sort((a, b) => compareNativePluginVersions(b.version, a.version))
  return compatible[0] ?? null
}

/** 将插件 ID 映射为 `KettuAI/plugins` 仓库中独立发布频道的 rolling latest tag。 */
export function pluginChannelLatestTag(pluginId: NativePluginId): string {
  if (pluginId === DYNAMIC_ISLAND_PLUGIN_ID) return 'dynamic-island-latest'
  const slug = pluginId.replace(/^sh\.kettu\./, '').replace(/[^a-z0-9-]/gi, '-')
  return `${slug}-latest`
}

/** 按双线路策略解析独立原生插件频道清单的尝试顺序（镜像优先，回退 GitHub `KettuAI/plugins`）。 */
export function resolveChannelManifestUrls(
  pluginId: NativePluginId,
  route: DownloadRouteOptions,
): { source: 'mirror' | 'github'; url: string }[] {
  const githubOnly = route.downloadSource === 'github' || !route.cloudEnabled
  const github = {
    source: 'github' as const,
    url: `${PLUGINS_GITHUB_RELEASES_URL}/download/${encodeURIComponent(pluginChannelLatestTag(pluginId))}/manifest.json`,
  }
  if (githubOnly) return [github]
  const mirrors =
    route.mirrorSources && route.mirrorSources.length > 0
      ? route.mirrorSources.filter(isChannelMirrorSource)
      : [{ id: 'kettu', url: DOWNLOADS_URL }]
  const effectiveMirrors = mirrors.length > 0 ? mirrors : [{ id: 'kettu', url: DOWNLOADS_URL }]
  const out: { source: 'mirror' | 'github'; url: string }[] = []
  const seen = new Set<string>()
  for (const mirror of effectiveMirrors) {
    if (mirror.url === GITHUB_SOURCE.url) continue
    const base = mirror.url.replace(/\/+$/, '')
    const url = `${base}/native-plugins/${encodeURIComponent(pluginId)}/latest/manifest.json`
    if (!seen.has(url)) {
      seen.add(url)
      out.push({ source: 'mirror', url })
    }
  }
  if (!seen.has(github.url)) out.push(github)
  return out
}

/** 拉取并严格验签单个原生插件的独立频道清单（schema v2）。 */
export async function fetchSignedChannelManifest(options: {
  pluginId: NativePluginId
  appVersion: string
  route: DownloadRouteOptions
  keys?: readonly string[]
  platform?: NodeJS.Platform
  arch?: string
  fetcher?: NativePluginFetcher
  signal?: AbortSignal
}): Promise<{ manifest: SignedNativePluginChannelManifest; source: 'mirror' | 'github' }> {
  const fetcher: NativePluginFetcher = options.fetcher ?? ((url, init) => fetch(url, init))
  const candidates = resolveChannelManifestUrls(options.pluginId, options.route)
  const timeoutMs = positiveTimeoutMs(options.route.connectTimeoutMs, DEFAULT_MANIFEST_TIMEOUT_MS)
  const headers = {
    'User-Agent': updaterUserAgent(
      options.appVersion,
      options.platform ?? process.platform,
      options.arch ?? process.arch,
    ),
    Accept: 'application/json',
  }

  let untrustedError: NativePluginError | null = null
  let lastError: unknown = null

  throwIfAborted(options.signal)

  for (const candidate of candidates) {
    throwIfAborted(options.signal)
    const attempt = createAttemptSignal(
      options.signal,
      timeoutMs,
      `拉取 ${options.pluginId} 独立频道清单超时 (${candidate.url})`,
    )
    try {
      const response = await raceWithAbort(
        fetcher(candidate.url, { headers, signal: attempt.signal }),
        attempt.signal,
        (res) => {
          void res.body?.cancel().catch(() => {})
        },
      )
      if (attempt.signal.aborted) {
        void response.body?.cancel().catch(() => {})
        throw abortReasonError(attempt.signal)
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        lastError = new Error(`HTTP ${response.status} (${candidate.url})`)
        continue
      }
      const text = await readManifestText(response, attempt.signal, '频道清单体积超过上限')
      throwIfAborted(attempt.signal)
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        lastError = new NativePluginError('invalid', '频道清单不是合法的 JSON', error)
        continue
      }
      const verified = verifyChannelManifest(parsed, {
        keys: options.keys,
        expectedPluginId: options.pluginId,
      })
      if (!verified.ok) {
        if (verified.reason === 'untrusted') {
          untrustedError = new NativePluginError('untrusted', verified.message)
        } else {
          lastError = new NativePluginError('invalid', verified.message)
        }
        continue
      }
      return { manifest: verified.manifest, source: candidate.source }
    } catch (error) {
      if (options.signal?.aborted) {
        throw error instanceof Error && error.name === 'AbortError'
          ? error
          : abortReasonError(options.signal)
      }
      lastError = error
    } finally {
      attempt.dispose()
    }
  }

  if (untrustedError) throw untrustedError
  throw new NativePluginError(
    'network',
    `无法获取 ${options.pluginId} 独立频道清单: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    lastError,
  )
}

/** 返回单个插件在受管根目录下的文件夹路径。 */
export function pluginRootDir(baseDir: string, pluginId: string): string {
  if (!isNativePluginId(pluginId)) {
    throw new NativePluginError('invalid', `非法的原生插件 ID: ${pluginId}`)
  }
  return join(baseDir, pluginId)
}

/** 返回单个插件指定版本的隔离存放目录路径。 */
export function pluginVersionDir(baseDir: string, pluginId: string, version: string): string {
  if (!isSafeVersionSegment(version)) {
    throw new NativePluginError('invalid', `非法的版本号: ${version}`)
  }
  return join(pluginRootDir(baseDir, pluginId), version)
}

/** 返回单个插件指定版本的受管二进制绝对路径。 */
export function pluginBinaryPath(
  baseDir: string,
  pluginId: string,
  version: string,
  binaryName: string,
): string {
  if (!isSafeNativeBinaryName(binaryName)) {
    throw new NativePluginError('invalid', `非法的二进制文件名: ${binaryName}`)
  }
  return join(pluginVersionDir(baseDir, pluginId, version), binaryName)
}

/** 计算本地文件的 SHA-256（小写 hex）与精确字节数。 */
export async function hashFileSha256(
  filePath: string,
): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = createHash('sha256')
  let sizeBytes = 0
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath)
    stream.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      sizeBytes += buf.length
      hash.update(buf)
    })
    stream.on('error', reject)
    stream.on('end', () => resolve())
  })
  return { sha256: hash.digest('hex'), sizeBytes }
}

/** 常量时间比较两个 64 位小写 SHA-256 十六进制字符串。 */
function sha256Equals(actual: string, expected: string): boolean {
  if (!SHA256_HEX_RE.test(actual) || !SHA256_HEX_RE.test(expected)) return false
  return timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'))
}

/** 核验已落盘二进制是否存在、可执行（如需要）且与预期 SHA-256 / 体积完全一致。 */
export async function verifyInstalledBinary(
  filePath: string,
  expectedSha256?: string | null,
  expectedSizeBytes?: number | null,
): Promise<{ ok: true; sha256: string; sizeBytes: number } | { ok: false; reason: string }> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return { ok: false, reason: '目标路径不是普通文件' }
    if (expectedSizeBytes != null && info.size !== expectedSizeBytes) {
      return { ok: false, reason: `文件大小不匹配（实际 ${info.size}，预期 ${expectedSizeBytes}）` }
    }
    const digest = await hashFileSha256(filePath)
    if (expectedSha256 && !sha256Equals(digest.sha256, expectedSha256.toLowerCase())) {
      return { ok: false, reason: '文件 SHA-256 校验不匹配' }
    }
    return { ok: true, ...digest }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** 检查路径是否可读取（开发/随包回退探测）。 */
export async function canReadFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.R_OK)
    const info = await stat(filePath)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

export interface DownloadToTempFileOptions {
  createWriteStream?: (filePath: string, options: { mode: number }) => Writable
  signal?: AbortSignal
  /** 相邻分片之间的最大停滞时间（毫秒）；超时抛出 `NativePluginError('network')`。 */
  stallTimeoutMs?: number
  /** Aborts the underlying request when the download stalls, before the body is cancelled. */
  abortRequest?: (reason: Error) => void
}

/** 将 HTTP 响应流式写入临时文件，同时实时计算 SHA-256 并执行体积上限保护。 */
export async function downloadToTempFile(
  response: NativePluginFetchResponse,
  tempFilePath: string,
  expectedSizeBytes: number,
  pluginId: string,
  onProgress?: (progress: NativePluginInstallProgress) => void,
  options?: DownloadToTempFileOptions,
): Promise<{ sha256: string; sizeBytes: number }> {
  const signal = options?.signal
  const stallTimeoutMs =
    typeof options?.stallTimeoutMs === 'number' &&
    Number.isFinite(options.stallTimeoutMs) &&
    options.stallTimeoutMs > 0
      ? options.stallTimeoutMs
      : null
  throwIfAborted(signal)
  await mkdir(dirname(tempFilePath), { recursive: true })
  throwIfAborted(signal)
  const openWriteStream = options?.createWriteStream ?? createWriteStream
  const hash = createHash('sha256')
  let receivedBytes = 0
  const maxAllowed = Math.min(expectedSizeBytes, MAX_NATIVE_BINARY_BYTES)

  const report = (): void => {
    if (signal?.aborted) return
    const percent =
      expectedSizeBytes > 0
        ? Math.min(99, Math.floor((receivedBytes / expectedSizeBytes) * 100))
        : 0
    onProgress?.({
      id: pluginId,
      stage: 'downloading',
      receivedBytes,
      totalBytes: expectedSizeBytes,
      percent,
    })
  }

  report()

  if (response.body) {
    const reader = response.body.getReader()
    const out = openWriteStream(tempFilePath, { mode: 0o600 })
    let writeError: Error | null = null
    let abortedError: Error | null = signal?.aborted ? abortReasonError(signal) : null
    let activeWaiterReject: ((err: Error) => void) | null = null

    const onError = (raw: unknown): void => {
      const err = raw instanceof Error ? raw : new Error(String(raw))
      if (!writeError) {
        writeError = err
      }
      const rejectWaiter = activeWaiterReject
      activeWaiterReject = null
      rejectWaiter?.(abortedError ?? writeError)
    }

    const onAbort = (): void => {
      if (!signal) return
      if (!abortedError) {
        abortedError = abortReasonError(signal)
      }
      const rejectWaiter = activeWaiterReject
      activeWaiterReject = null
      rejectWaiter?.(abortedError)
    }

    // Attach a single persistent error listener immediately so async open/write failures
    // never become uncaught EventEmitter errors and drain cycles never accumulate listeners.
    out.on('error', onError)
    if (signal && !abortedError) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    const throwIfStreamFailed = (): void => {
      if (abortedError) throw abortedError
      const existing = writeError ?? out.errored
      if (existing) throw existing
      if (out.destroyed) {
        throw new NativePluginError('io', 'Download write stream closed unexpectedly')
      }
    }

    const readNext = (): ReturnType<typeof reader.read> => {
      if (abortedError) return Promise.reject(abortedError)
      if (writeError) return Promise.reject(writeError)
      if (out.errored) return Promise.reject(out.errored)
      if (out.destroyed) {
        return Promise.reject(
          new NativePluginError('io', 'Download write stream closed unexpectedly'),
        )
      }
      return new Promise((resolve, reject) => {
        let settled = false
        let stallTimer: ReturnType<typeof setTimeout> | null = null
        const clearStall = (): void => {
          if (stallTimer !== null) {
            clearTimeout(stallTimer)
            stallTimer = null
          }
        }
        const rejectOnStreamError = (err: Error): void => {
          if (settled) return
          settled = true
          clearStall()
          reject(err)
        }
        if (stallTimeoutMs !== null) {
          stallTimer = setTimeout(() => {
            stallTimer = null
            if (activeWaiterReject === rejectOnStreamError) activeWaiterReject = null
            const stalled = new NativePluginError('network', '下载连接超时（长时间未收到数据）')
            rejectOnStreamError(stalled)
            options?.abortRequest?.(stalled)
          }, stallTimeoutMs)
        }
        activeWaiterReject = rejectOnStreamError
        reader.read().then(
          (result) => {
            clearStall()
            if (activeWaiterReject === rejectOnStreamError) activeWaiterReject = null
            if (settled) return
            settled = true
            if (abortedError) reject(abortedError)
            else if (writeError) reject(writeError)
            else resolve(result)
          },
          (err) => {
            clearStall()
            if (activeWaiterReject === rejectOnStreamError) activeWaiterReject = null
            if (settled) return
            settled = true
            reject(abortedError ?? writeError ?? err)
          },
        )
      })
    }

    const waitForDrain = (): Promise<void> => {
      if (abortedError) return Promise.reject(abortedError)
      if (writeError) return Promise.reject(writeError)
      if (out.errored) return Promise.reject(out.errored)
      if (out.destroyed) {
        return Promise.reject(
          new NativePluginError('io', 'Download write stream closed before drain'),
        )
      }
      return new Promise<void>((resolve, reject) => {
        let settled = false
        const cleanup = (): void => {
          out.off('drain', onDrain)
          out.off('close', onClose)
          if (activeWaiterReject === onStreamError) activeWaiterReject = null
        }
        const onDrain = (): void => {
          if (settled) return
          settled = true
          cleanup()
          if (abortedError) reject(abortedError)
          else if (writeError) reject(writeError)
          else resolve()
        }
        const onClose = (): void => {
          if (settled) return
          settled = true
          cleanup()
          reject(
            abortedError ??
              writeError ??
              out.errored ??
              new NativePluginError('io', 'Download write stream closed before drain'),
          )
        }
        const onStreamError = (err: Error): void => {
          if (settled) return
          settled = true
          cleanup()
          reject(err)
        }
        activeWaiterReject = onStreamError
        out.once('drain', onDrain)
        out.once('close', onClose)
      })
    }

    try {
      while (true) {
        const { done, value } = await readNext()
        if (abortedError) throw abortedError
        if (done) break
        if (!value || value.byteLength === 0) continue
        receivedBytes += value.byteLength
        if (receivedBytes > maxAllowed) {
          throw new NativePluginError(
            'integrity',
            `下载体积超出清单声明上限（已接收 ${receivedBytes}，声明 ${expectedSizeBytes}）`,
          )
        }
        hash.update(value)
        throwIfStreamFailed()
        const ok = out.write(value)
        if (abortedError) throw abortedError
        if (writeError) throw writeError
        if (!ok) {
          await waitForDrain()
        }
        report()
      }
      throwIfStreamFailed()
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const cleanup = (): void => {
          out.off('finish', onFinish)
          out.off('close', onClose)
          if (activeWaiterReject === onStreamError) activeWaiterReject = null
        }
        const onFinish = (): void => {
          if (settled) return
          settled = true
          cleanup()
          if (abortedError) reject(abortedError)
          else if (writeError) reject(writeError)
          else resolve()
        }
        const onClose = (): void => {
          if (settled) return
          settled = true
          cleanup()
          reject(
            abortedError ??
              writeError ??
              out.errored ??
              new NativePluginError('io', 'Download write stream closed before finish'),
          )
        }
        const onStreamError = (err: Error): void => {
          if (settled) return
          settled = true
          cleanup()
          reject(err)
        }
        activeWaiterReject = onStreamError
        out.once('finish', onFinish)
        out.once('close', onClose)
        out.end()
      })
      out.off('error', onError)
    } catch (error) {
      activeWaiterReject = null
      await destroyStreamAndWaitClose(out)
      // Not awaited: on a half-open connection it may never settle, which would block the fallback.
      void reader.cancel().catch(() => {})
      throw error
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  } else {
    const readArrayBuffer = async (): Promise<ArrayBuffer> => {
      if (stallTimeoutMs === null) {
        return raceWithAbort(response.arrayBuffer(), signal)
      }
      const attempt = createAttemptSignal(
        signal,
        stallTimeoutMs,
        '下载连接超时（长时间未收到数据）',
      )
      try {
        return await raceWithAbort(response.arrayBuffer(), attempt.signal)
      } finally {
        attempt.dispose()
      }
    }
    const rawBuffer = await readArrayBuffer()
    throwIfAborted(signal)
    const buf = Buffer.from(rawBuffer)
    receivedBytes = buf.byteLength
    if (receivedBytes > maxAllowed) {
      throw new NativePluginError(
        'integrity',
        `下载体积超出清单声明上限（已接收 ${receivedBytes}，声明 ${expectedSizeBytes}）`,
      )
    }
    hash.update(buf)
    await new Promise<void>((resolve, reject) => {
      const out = openWriteStream(tempFilePath, { mode: 0o600 })
      let settled = false
      const cleanup = (): void => {
        out.off('finish', onFinish)
        out.off('close', onClose)
        out.off('error', onError)
        signal?.removeEventListener('abort', onAbort)
      }
      const onFinish = (): void => {
        if (settled) return
        settled = true
        cleanup()
        if (signal?.aborted) reject(abortReasonError(signal))
        else resolve()
      }
      const onError = (raw: unknown): void => {
        if (settled) return
        settled = true
        out.off('finish', onFinish)
        out.off('close', onClose)
        signal?.removeEventListener('abort', onAbort)
        reject(raw instanceof Error ? raw : new Error(String(raw)))
      }
      const onClose = (): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(
          signal?.aborted
            ? abortReasonError(signal)
            : (out.errored ??
                new NativePluginError('io', 'Download write stream closed before finish')),
        )
      }
      const onAbort = (): void => {
        if (settled || !signal) return
        settled = true
        out.off('finish', onFinish)
        out.off('close', onClose)
        signal.removeEventListener('abort', onAbort)
        const err = abortReasonError(signal)
        void destroyStreamAndWaitClose(out).finally(() => reject(err))
      }
      out.on('error', onError)
      out.once('finish', onFinish)
      out.once('close', onClose)
      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      out.end(buf)
    })
    throwIfAborted(signal)
    report()
  }

  return { sha256: hash.digest('hex'), sizeBytes: receivedBytes }
}

/** 将本地随包文件复制到临时文件并计算 SHA-256 与字节数。 */
async function copyFileToTemp(
  sourcePath: string,
  tempFilePath: string,
  pluginId: string,
  onProgress?: (progress: NativePluginInstallProgress) => void,
  signal?: AbortSignal,
): Promise<{ sha256: string; sizeBytes: number }> {
  throwIfAborted(signal)
  await mkdir(dirname(tempFilePath), { recursive: true })
  throwIfAborted(signal)
  const info = await stat(sourcePath)
  throwIfAborted(signal)
  if (!info.isFile() || info.size <= 0 || info.size > MAX_NATIVE_BINARY_BYTES) {
    throw new NativePluginError('integrity', `本地随包文件体积异常: ${sourcePath}`)
  }
  const hash = createHash('sha256')
  let receivedBytes = 0
  await new Promise<void>((resolve, reject) => {
    const input = createReadStream(sourcePath)
    const output = createWriteStream(tempFilePath, { mode: 0o600 })
    let settled = false
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      input.destroy()
      void destroyStreamAndWaitClose(output).finally(() => reject(err))
    }
    const onAbort = (): void => {
      if (!signal) return
      fail(abortReasonError(signal))
    }
    input.on('data', (chunk: Buffer | string) => {
      if (settled || signal?.aborted) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      receivedBytes += buf.length
      hash.update(buf)
      const percent = Math.min(99, Math.floor((receivedBytes / info.size) * 100))
      onProgress?.({
        id: pluginId,
        stage: 'downloading',
        receivedBytes,
        totalBytes: info.size,
        percent,
      })
    })
    input.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))))
    output.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))))
    output.on('finish', () => {
      if (settled) return
      settled = true
      cleanup()
      if (signal?.aborted) reject(abortReasonError(signal))
      else resolve()
    })
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    input.pipe(output)
  })
  throwIfAborted(signal)
  return { sha256: hash.digest('hex'), sizeBytes: receivedBytes }
}

/** 原子将临时目录替换为版本目标目录，失败时恢复旧目录，绝不留下半成品。 */
async function commitVersionDirectoryAtomically(
  stagingDir: string,
  targetDir: string,
): Promise<void> {
  await mkdir(dirname(targetDir), { recursive: true })
  await replaceFolder(stagingDir, targetDir)
}

/** 启动时处理替换中途退出留下的旧版本目录：正式目录缺失时放回，完好时清理。 */
export async function recoverVersions(
  baseDir: string,
  stored: ReadonlyMap<string, { version: string | null; previousVersion: string | null }>,
): Promise<void> {
  for (const [id, { version, previousVersion }] of stored) {
    const wanted = (name: string): boolean => name === version || name === previousVersion
    await recoverFolders(pluginRootDir(baseDir, id), wanted)
  }
}

/** 清理冗余历史版本目录，仅保留当前生效版本与上一个可用于回滚的版本。 */
async function pruneOldVersions(
  baseDir: string,
  pluginId: string,
  keepVersions: readonly (string | null | undefined)[],
): Promise<void> {
  const keep = new Set(keepVersions.filter((v): v is string => Boolean(v)))
  const root = pluginRootDir(baseDir, pluginId)
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return
  }
  for (const name of entries) {
    // 替换时挪到旁边的旧目录随它所属的版本保留或清理。
    const version = replacedName(name) ?? name
    if (keep.has(version) || version.startsWith('.')) continue
    await rm(join(root, name), { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 原子安装客户端原生插件二进制：
 * 1. 先写入受管临时目录；
 * 2. 严格校验精确字节数、SHA-256 哈希与可选 Ed25519 条目签名；
 * 3. 在 POSIX 平台设置 `0o755` 可执行权限；
 * 4. 原子挪入 `<baseDir>/<pluginId>/<version>/<binaryName>` 并保留上一个可用版本用于回滚；
 * 5. 任意步骤失败均立即清理临时文件，绝不污染受管目录。
 */
export async function installNativePluginBinary(
  entry: NativePluginManifestEntry,
  options: InstallBinaryOptions,
): Promise<InstalledBinaryResult> {
  if (!isNativePluginId(entry.id) || !isSafeVersionSegment(entry.version)) {
    throw new NativePluginError('invalid', '原生插件条目 ID 或版本号非法')
  }
  if (!isSafeNativeBinaryName(entry.binaryName)) {
    throw new NativePluginError('invalid', '原生插件条目 binaryName 非法')
  }
  throwIfAborted(options.signal)

  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const tmpRoot = join(options.baseDir, '.tmp')
  const targetDir = pluginVersionDir(options.baseDir, entry.id, entry.version)
  const targetBinary = join(targetDir, entry.binaryName)

  const finalizeTempBinary = async (
    stagingDir: string,
    tempBinary: string,
    actual: { sha256: string; sizeBytes: number },
    source: InstalledBinaryResult['source'],
    skipDigestCheck: boolean,
  ): Promise<InstalledBinaryResult> => {
    throwIfAborted(options.signal)
    options.onProgress?.({
      id: entry.id,
      stage: 'verifying',
      receivedBytes: actual.sizeBytes,
      totalBytes: actual.sizeBytes,
      percent: 100,
    })

    if (!skipDigestCheck) {
      if (actual.sizeBytes !== entry.sizeBytes) {
        throw new NativePluginError(
          'integrity',
          `文件大小校验失败：实际 ${actual.sizeBytes} 字节，预期 ${entry.sizeBytes} 字节`,
        )
      }
      if (!sha256Equals(actual.sha256, entry.sha256.toLowerCase())) {
        throw new NativePluginError('integrity', '文件 SHA-256 校验失败，已拒绝安装')
      }
      if (entry.signature) {
        const bytes = await readFile(tempBinary)
        throwIfAborted(options.signal)
        const ok = verifyEntryBinarySignature(
          entry.binaryName,
          bytes,
          entry.signature,
          options.keys ?? RELEASE_KEYS,
        )
        if (!ok) {
          throw new NativePluginError('untrusted', '原生插件二进制 Ed25519 签名校验失败')
        }
      }
    }

    if (platform !== 'win32') {
      await chmod(tempBinary, 0o755)
    }

    throwIfAborted(options.signal)
    const commit = async (): Promise<void> => {
      throwIfAborted(options.signal)
      await commitVersionDirectoryAtomically(stagingDir, targetDir)
      await pruneOldVersions(options.baseDir, entry.id, [
        entry.version,
        options.keepPreviousVersion,
      ])
    }
    if (options.withCommitLock) {
      await options.withCommitLock(commit)
    } else {
      await commit()
    }

    return {
      version: entry.version,
      binaryPath: targetBinary,
      sizeBytes: actual.sizeBytes,
      sha256: actual.sha256,
      source,
    }
  }

  const tryInstallFromBundled = async (): Promise<InstalledBinaryResult | null> => {
    throwIfAborted(options.signal)
    if (!options.bundledSourcePath || !(await canReadFile(options.bundledSourcePath))) {
      return null
    }
    throwIfAborted(options.signal)
    const stagingDir = join(
      tmpRoot,
      `${entry.id}-${entry.version}-${randomBytes(6).toString('hex')}`,
    )
    const tempBinary = join(stagingDir, entry.binaryName)
    try {
      const actual = await copyFileToTemp(
        options.bundledSourcePath,
        tempBinary,
        entry.id,
        options.onProgress,
        options.signal,
      )
      return await finalizeTempBinary(
        stagingDir,
        tempBinary,
        actual,
        'bundled',
        Boolean(options.trustBundledDigest),
      )
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  if (options.preferBundled) {
    const bundled = await tryInstallFromBundled()
    if (bundled) return bundled
  }

  const candidates = resolveBinaryUrls(entry, options.route)
  const fetcher: NativePluginFetcher = options.fetcher ?? ((url, init) => fetch(url, init))
  const connectTimeoutMs = positiveTimeoutMs(
    options.route.connectTimeoutMs,
    DEFAULT_BINARY_CONNECT_TIMEOUT_MS,
  )
  const stallTimeoutMs = positiveTimeoutMs(
    options.route.stallTimeoutMs,
    DEFAULT_BINARY_STALL_TIMEOUT_MS,
  )
  const headers = {
    'User-Agent': updaterUserAgent(options.appVersion, platform, arch),
  }

  let integrityOrTrustError: NativePluginError | null = null
  let lastError: unknown = null

  for (const candidate of candidates) {
    throwIfAborted(options.signal)
    const stagingDir = join(
      tmpRoot,
      `${entry.id}-${entry.version}-${randomBytes(6).toString('hex')}`,
    )
    const tempBinary = join(stagingDir, entry.binaryName)
    const attempt = createAttemptSignal(
      options.signal,
      connectTimeoutMs,
      `连接下载服务器超时 (${candidate.url})`,
    )
    let finished = false
    try {
      const response = await raceWithAbort(
        fetcher(candidate.url, { headers, signal: attempt.signal }),
        attempt.signal,
        (res) => {
          void res.body?.cancel().catch(() => {})
        },
      )
      attempt.clearTimer()
      if (attempt.signal.aborted) {
        void response.body?.cancel().catch(() => {})
        throw abortReasonError(attempt.signal)
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        lastError = new Error(`HTTP ${response.status} (${candidate.url})`)
        continue
      }
      const actual = await downloadToTempFile(
        response,
        tempBinary,
        entry.sizeBytes,
        entry.id,
        options.onProgress,
        {
          signal: attempt.signal,
          stallTimeoutMs,
          abortRequest: (reason) => attempt.abort(reason),
        },
      )
      finished = true
      return await finalizeTempBinary(stagingDir, tempBinary, actual, candidate.source, false)
    } catch (error) {
      if (options.signal?.aborted) {
        throw error instanceof Error && error.name === 'AbortError'
          ? error
          : abortReasonError(options.signal)
      }
      if (
        error instanceof NativePluginError &&
        (error.code === 'integrity' || error.code === 'untrusted')
      ) {
        integrityOrTrustError = error
      } else {
        lastError = error
      }
    } finally {
      if (!finished) {
        attempt.abort(new NativePluginError('network', '下载尝试已结束'))
      }
      attempt.dispose()
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  throwIfAborted(options.signal)

  // 若网络均不可达（非签名或哈希篡改失败），允许开发/离线环境回退至本地受信任随包文件。
  if (!integrityOrTrustError && !options.preferBundled) {
    const bundled = await tryInstallFromBundled()
    if (bundled) return bundled
  }

  if (integrityOrTrustError) throw integrityOrTrustError
  throw new NativePluginError(
    'network',
    `下载原生插件 ${entry.id} 失败: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    lastError,
  )
}

/** 回滚到上一个已保留的可用版本，回滚前校验磁盘文件存在且完整性无损。 */
export async function rollbackNativePluginVersion(options: {
  baseDir: string
  pluginId: string
  previousVersion: string
  binaryName: string
  expectedSha256?: string | null
  expectedSizeBytes?: number | null
}): Promise<{ version: string; binaryPath: string; sizeBytes: number; sha256: string }> {
  const binaryPath = pluginBinaryPath(
    options.baseDir,
    options.pluginId,
    options.previousVersion,
    options.binaryName,
  )
  const verified = await verifyInstalledBinary(
    binaryPath,
    options.expectedSha256,
    options.expectedSizeBytes,
  )
  if (!verified.ok) {
    throw new NativePluginError(
      'integrity',
      `无法回滚至版本 ${options.previousVersion}: ${verified.reason}`,
    )
  }
  return {
    version: options.previousVersion,
    binaryPath,
    sizeBytes: verified.sizeBytes,
    sha256: verified.sha256,
  }
}
