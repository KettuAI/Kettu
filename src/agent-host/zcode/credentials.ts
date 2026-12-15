// ZCode 凭据状态探测、多账号受管密钥隔离、代理环境变量映射与个人模型配置读取。
// 设计原则：绝不解密 ~/.zcode/v2/credentials.json 中的任何密文，也不访问操作系统钥匙串，
// 仅依据明文键名、不透明修订摘要与明文 provider_config.json 判断登录与配置状态。

import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AgentAccount } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { deleteEnv, getEnv, type Env } from '../find-command'
import { uniqueAtomicTempPath } from '../settings-file'
import { mergeLoopbackNoProxy } from '../shell-env'
import { notifyStorageWrite } from '../storage'

/** ZCode 用于隔离数据基目录（凭据、个人 provider 配置等）的环境变量。 */
export const ZCODE_DATA_BASE_DIR_VAR = 'ZCODE_DATA_BASE_DIR'
/** ZCode 显式指定凭据文件路径的环境变量。 */
export const ZCODE_CREDENTIALS_FILE_VAR = 'ZCODE_CREDENTIALS_FILE'
/** ZCode 显式指定内置模型供应商目录文件路径的环境变量（ZCode Desktop 自带 CLI 必需）。 */
export const ZCODE_BUILTIN_PROVIDER_CONFIG_VAR = 'ZCODE_BUILTIN_PROVIDER_CONFIG_FILE'
/** ZCode 显式指定个人模型配置文件路径的环境变量。 */
export const ZCODE_PERSONAL_PROVIDER_CONFIG_VAR = 'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE'
/** ZCode 显式受管密钥内容与路径环境变量（上游禁止同时设置）。 */
export const ZCODE_CREDENTIAL_SECRET_VAR = 'ZCODE_CREDENTIAL_SECRET'
export const ZCODE_CREDENTIAL_SECRET_FILE_VAR = 'ZCODE_CREDENTIAL_SECRET_FILE'

/** ZCode 客户端识别的网络代理与证书环境变量（标准 HTTP_PROXY/HTTPS_PROXY 会被其启动时清洗）。 */
export const ZCODE_HTTP_PROXY_VAR = 'ZCODE_HTTP_PROXY'
export const ZCODE_NO_PROXY_VAR = 'ZCODE_NO_PROXY'
export const ZCODE_AGENT_CA_CERT_VAR = 'ZCODE_AGENT_CA_CERT'

/** ZCode 共享凭据库中的明文键名（与 zai-org/ZCode shared-credentials.ts 对齐）。 */
export const ZCODE_CREDENTIAL_KEYS = {
  activeProvider: 'oauth:active_provider',
  sessionRevision: 'oauth:session_revision',
  linkedBigModel: 'oauth:linked_bigmodel',
  zaiAccessToken: 'oauth:zai:access_token',
  zaiRefreshToken: 'oauth:zai:refresh_token',
  zaiUserInfo: 'oauth:zai:user_info',
  bigmodelAccessToken: 'oauth:bigmodel:access_token',
  bigmodelRefreshToken: 'oauth:bigmodel:refresh_token',
  bigmodelUserInfo: 'oauth:bigmodel:user_info',
  zaiCnAccessToken: 'oauth:zai_cn:access_token',
  zaiCnRefreshToken: 'oauth:zai_cn:refresh_token',
  zaiCnUserInfo: 'oauth:zai_cn:user_info',
  zcodeJwtToken: 'zcodejwttoken',
} as const

export type ZCodeAuthProvider = 'zai' | 'bigmodel' | 'zai_cn' | 'api_key' | 'personal' | 'oauth'

export type ZCodeEncryptionSource = 'os' | 'env' | 'legacy' | 'none'

/** Kettu 侧保存的 ZCode 非敏感账号元数据缓存（不含任何令牌或密文）。 */
export interface ZCodeAccountCache {
  version: 1
  provider: 'zai' | 'bigmodel'
  email: string | null
  name: string | null
  userId: string | null
  model: string | null
  /** 写入缓存时 credentials.json 中 oauth:session_revision 原值的 SHA-256 摘要，用于检测外部切号或登出。 */
  sessionRevisionHash: string | null
  updatedAt: number
}

/** 零解密读取到的 ZCode 凭据与登录态快照。 */
export interface ZCodeSignInState {
  signedIn: boolean
  provider: ZCodeAuthProvider | null
  /** 是否检测到 ZCode 桌面端中国区登录会话（oauth:zai_cn:* 或 oauth:linked_bigmodel）。 */
  hasDesktopChinaSession: boolean
  /** 凭据库使用的加密来源：os（系统钥匙串）、env（受管密钥/credential-secret）、legacy、none。 */
  encryptionSource: ZCodeEncryptionSource
  /** 当前凭据库中 oauth:session_revision 原始密文的 SHA-256 摘要（永不暴露原文）。 */
  sessionRevisionHash: string | null
  /** 当前实例是否使用独立 ZCODE_DATA_BASE_DIR 隔离目录。 */
  isolated: boolean
  credentialsFile: string
  providerConfigFile: string
  /** 若由个人 provider_config.json 识别到 API Key，记录其展示名称。 */
  personalProviderName: string | null
  /** 综合本地凭据与缓存元数据生成的账号对象，未登录时为 null。 */
  account: AgentAccount | null
}

/** ZCode 个人模型配置摘要。 */
export interface ZCodeModelCatalog {
  defaultProviderId: string | null
  defaultModelId: string | null
  models: { id: string; name: string }[]
}

/** Lightweight file metadata snapshot for ZCode's `provider_config.json`. */
export interface ZCodeProviderConfigSnapshot {
  file: string
  exists: boolean
  mtimeMs: number
  fingerprint: string
}

const DEFAULT_ZCODE_MODELS: readonly { id: string; name: string }[] = [
  { id: 'GLM-5.4', name: 'GLM-5.4' },
  { id: 'GLM-5.3', name: 'GLM-5.3' },
  { id: 'GLM-5.3-Flash', name: 'GLM-5.3 Flash' },
  { id: 'GLM-5-Turbo', name: 'GLM-5 Turbo' },
]

function pathFor(platform: Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function normalizePathKey(file: string, platform: Platform): string {
  const p = pathFor(platform)
  const resolved = p.resolve(file)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** 解析 ZCode 数据基目录：优先 ZCODE_DATA_BASE_DIR，缺省回退用户主目录。 */
export function zcodeDataBaseDir(env: Env, home: string, platform: Platform): string {
  const p = pathFor(platform)
  const explicit = nonEmpty(getEnv(env, ZCODE_DATA_BASE_DIR_VAR, platform))
  return explicit ? p.resolve(home, explicit) : p.resolve(home)
}

/** 判断当前环境是否指向与用户默认主目录隔离的独立数据基目录。 */
export function isZCodeIsolatedDir(env: Env, home: string, platform: Platform): boolean {
  const baseDir = zcodeDataBaseDir(env, home, platform)
  return normalizePathKey(baseDir, platform) !== normalizePathKey(home, platform)
}

/** 解析 ZCode 凭据文件路径（与 auth-login.md 契约顺序一致）。 */
export function zcodeCredentialsFile(env: Env, home: string, platform: Platform): string {
  const p = pathFor(platform)
  const explicit = nonEmpty(getEnv(env, ZCODE_CREDENTIALS_FILE_VAR, platform))
  if (explicit) return p.resolve(home, explicit)
  return p.join(zcodeDataBaseDir(env, home, platform), '.zcode', 'v2', 'credentials.json')
}

/** 解析与凭据库同目录的受管私有密钥文件路径。 */
export function zcodeManagedSecretFile(credentialsFile: string, platform: Platform): string {
  const p = pathFor(platform)
  return p.join(p.dirname(credentialsFile), 'credential-secret')
}

/** 解析与凭据库同目录的 OS 来源锁定标记文件路径。 */
export function zcodeSourceMarkerFile(credentialsFile: string, platform: Platform): string {
  const p = pathFor(platform)
  return p.join(p.dirname(credentialsFile), 'credential-source')
}

/** 解析 ZCode 个人模型配置文件路径。 */
export function zcodeProviderConfigFile(env: Env, home: string, platform: Platform): string {
  const p = pathFor(platform)
  const explicit = nonEmpty(getEnv(env, ZCODE_PERSONAL_PROVIDER_CONFIG_VAR, platform))
  if (explicit) return p.resolve(home, explicit)
  return p.join(zcodeDataBaseDir(env, home, platform), '.zcode', 'v2', 'provider_config.json')
}

/**
 * Merges launch spec env and instance env while preventing isolated `ZCODE_DATA_BASE_DIR`
 * instances from inheriting the default home's personal `provider_config.json`.
 */
export function resolveZCodeConfigEnv(input: {
  env: Env
  specEnv?: Env
  home: string
  platform: Platform
}): Env {
  const specEnv = input.specEnv ?? {}
  const merged: Env = { ...specEnv, ...input.env }
  const explicitPersonal = nonEmpty(
    getEnv(input.env, ZCODE_PERSONAL_PROVIDER_CONFIG_VAR, input.platform),
  )
  const specPersonal = nonEmpty(getEnv(specEnv, ZCODE_PERSONAL_PROVIDER_CONFIG_VAR, input.platform))
  if (
    !explicitPersonal &&
    specPersonal &&
    isZCodeIsolatedDir(input.env, input.home, input.platform)
  ) {
    deleteEnv(merged, ZCODE_PERSONAL_PROVIDER_CONFIG_VAR, input.platform)
    merged[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR] = zcodeProviderConfigFile(
      input.env,
      input.home,
      input.platform,
    )
  }
  return merged
}

/** Lightweight stat fingerprint for ZCode's `provider_config.json` stale-cache detection. */
export async function fingerprintZCodeProviderConfig(input: {
  env: Env
  home: string
  platform: Platform
}): Promise<ZCodeProviderConfigSnapshot> {
  const file = zcodeProviderConfigFile(input.env, input.home, input.platform)
  try {
    const info = await stat(file, { bigint: true })
    if (!info.isFile()) {
      return { file, exists: false, mtimeMs: 0, fingerprint: `zcode:missing:${file}` }
    }
    const mtimeMs =
      Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1_000_000
    return {
      file,
      exists: true,
      mtimeMs,
      fingerprint: `zcode:${file}:${info.ino}:${info.size}:${info.mtimeNs}`,
    }
  } catch {
    return { file, exists: false, mtimeMs: 0, fingerprint: `zcode:missing:${file}` }
  }
}

/** 解析 Kettu 侧保存的 ZCode 账号元数据缓存路径（按凭据文件路径哈希隔离，不写入 ~/.zcode）。 */
export function zcodeAccountCacheFile(
  kettuDir: string,
  credentialsFile: string,
  platform: Platform,
): string {
  const key = sha256Hex(normalizePathKey(credentialsFile, platform)).slice(0, 24)
  return path.join(kettuDir, 'accounts', `${key}.json`)
}

/**
 * 为 ZCode 进程构建兼容环境变量：
 * 1. ZCode 启动时会清洗标准 HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY/CA 变量，
 *    仅认 ZCODE_HTTP_PROXY / ZCODE_NO_PROXY / ZCODE_AGENT_CA_CERT，此处自动补齐映射；
 * 2. 若环境中同时存在 ZCODE_CREDENTIAL_SECRET 与 ZCODE_CREDENTIAL_SECRET_FILE，
 *    按显式文件优先清理冲突键，避免触发 ZCode 的 stage="config" 安全存储报错。
 */
export function applyZCodeEnvCompat(env: Env, platform: Platform): Env {
  const out: Env = { ...env }

  const existingZCodeProxy = nonEmpty(getEnv(out, ZCODE_HTTP_PROXY_VAR, platform))
  if (!existingZCodeProxy) {
    const proxy =
      nonEmpty(getEnv(out, 'HTTPS_PROXY', platform)) ??
      nonEmpty(getEnv(out, 'https_proxy', platform)) ??
      nonEmpty(getEnv(out, 'HTTP_PROXY', platform)) ??
      nonEmpty(getEnv(out, 'http_proxy', platform)) ??
      nonEmpty(getEnv(out, 'ALL_PROXY', platform)) ??
      nonEmpty(getEnv(out, 'all_proxy', platform))
    if (proxy) {
      deleteEnv(out, ZCODE_HTTP_PROXY_VAR, platform)
      out[ZCODE_HTTP_PROXY_VAR] = proxy
    }
  }

  const existingZCodeNoProxy = nonEmpty(getEnv(out, ZCODE_NO_PROXY_VAR, platform))
  const standardNoProxy =
    nonEmpty(getEnv(out, 'NO_PROXY', platform)) ?? nonEmpty(getEnv(out, 'no_proxy', platform))
  if (!existingZCodeNoProxy && (standardNoProxy || getEnv(out, ZCODE_HTTP_PROXY_VAR, platform))) {
    deleteEnv(out, ZCODE_NO_PROXY_VAR, platform)
    out[ZCODE_NO_PROXY_VAR] = mergeLoopbackNoProxy(standardNoProxy ?? '')
  }

  const existingZCodeCa = nonEmpty(getEnv(out, ZCODE_AGENT_CA_CERT_VAR, platform))
  if (!existingZCodeCa) {
    const ca =
      nonEmpty(getEnv(out, 'NODE_EXTRA_CA_CERTS', platform)) ??
      nonEmpty(getEnv(out, 'SSL_CERT_FILE', platform))
    if (ca) {
      deleteEnv(out, ZCODE_AGENT_CA_CERT_VAR, platform)
      out[ZCODE_AGENT_CA_CERT_VAR] = ca
    }
  }

  const hasSecret = nonEmpty(getEnv(out, ZCODE_CREDENTIAL_SECRET_VAR, platform)) !== null
  const hasSecretFile = nonEmpty(getEnv(out, ZCODE_CREDENTIAL_SECRET_FILE_VAR, platform)) !== null
  if (hasSecret && hasSecretFile) {
    // 上游严禁二者共存，保留文件路径来源并移除环境变量明文来源，防止直接失败。
    deleteEnv(out, ZCODE_CREDENTIAL_SECRET_VAR, platform)
  }

  return out
}

/**
 * 为 Kettu 托管的独立 ZCode 实例目录排他初始化受管私有密钥文件 `<dir>/.zcode/v2/credential-secret`：
 * - 仅对独立隔离目录生效，绝不修改用户默认 ~/.zcode/v2；
 * - 若目录已绑定 OS 钥匙串（存在 credential-source 或密文含 enc:v2:os:）或已显式配置密钥环境变量，则跳过；
 * - 若尚无 credential-secret，以 0600 权限原子排他写入 43 字节高熵随机密钥（满足 ZCode 32~4096 字节契约）。
 */
export async function ensureZCodeIsolatedSecret(input: {
  env: Env
  home: string
  platform: Platform
}): Promise<string | null> {
  if (!isZCodeIsolatedDir(input.env, input.home, input.platform)) return null
  if (
    nonEmpty(getEnv(input.env, ZCODE_CREDENTIAL_SECRET_VAR, input.platform)) !== null ||
    nonEmpty(getEnv(input.env, ZCODE_CREDENTIAL_SECRET_FILE_VAR, input.platform)) !== null
  ) {
    return null
  }

  const credFile = zcodeCredentialsFile(input.env, input.home, input.platform)
  const dir = pathFor(input.platform).dirname(credFile)
  const sourceFile = zcodeSourceMarkerFile(credFile, input.platform)
  const secretFile = zcodeManagedSecretFile(credFile, input.platform)

  const hasSourceMarker = (await stat(sourceFile).catch(() => null))?.isFile() ?? false
  if (hasSourceMarker) return null

  const rawCreds = await readFile(credFile, 'utf8').catch(() => '')
  if (rawCreds.includes('enc:v2:os:')) return null

  const existingSecret = await stat(secretFile).catch(() => null)
  if (existingSecret?.isFile()) return secretFile

  await mkdir(dir, { recursive: true, mode: 0o700 })
  // 32 字节随机熵编码为 43 字符 base64url，严格满足 32-4096 字节长度要求且无空白问题。
  const secretValue = randomBytes(32).toString('base64url')
  try {
    const handle = await open(secretFile, 'wx', 0o600)
    try {
      await handle.writeFile(secretValue, 'utf8')
    } finally {
      await handle.close()
    }
    if (input.platform !== 'win32') {
      await chmod(secretFile, 0o600).catch(() => {})
    }
    notifyStorageWrite(secretFile, true)
    return secretFile
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return secretFile
    }
    notifyStorageWrite(secretFile, false, error)
    throw error
  }
}

/** 读取 Kettu 侧保存的 ZCode 非敏感账号元数据缓存。 */
export async function readZCodeAccountCache(file: string): Promise<ZCodeAccountCache | null> {
  try {
    const raw = await readFile(file, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || parsed.version !== 1) return null
    if (parsed.provider !== 'zai' && parsed.provider !== 'bigmodel') return null
    return {
      version: 1,
      provider: parsed.provider,
      email: nonEmpty(parsed.email),
      name: nonEmpty(parsed.name),
      userId: nonEmpty(parsed.userId),
      model: nonEmpty(parsed.model),
      sessionRevisionHash: nonEmpty(parsed.sessionRevisionHash),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    }
  } catch {
    return null
  }
}

/** 原子写入 Kettu 侧保存的 ZCode 非敏感账号元数据缓存。 */
export async function writeZCodeAccountCache(
  file: string,
  cache: ZCodeAccountCache,
): Promise<void> {
  const temp = uniqueAtomicTempPath(file)
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(temp, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 })
    await rename(temp, file)
    notifyStorageWrite(file, true)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    notifyStorageWrite(file, false, error)
    throw error
  }
}

/** 清理 Kettu 侧保存的 ZCode 账号元数据缓存。 */
export async function clearZCodeAccountCache(file: string): Promise<void> {
  await rm(file, { force: true }).catch(() => {})
}

function detectEncryptionSource(
  record: Record<string, unknown>,
  hasOsMarker: boolean,
): ZCodeEncryptionSource {
  if (hasOsMarker) return 'os'
  let sawEnv = false
  let sawLegacy = false
  for (const value of Object.values(record)) {
    if (typeof value !== 'string') continue
    if (value.startsWith('enc:v2:os:')) return 'os'
    if (value.startsWith('enc:v2:env:')) sawEnv = true
    else if (value.startsWith('enc:v1:') || value.length > 0) sawLegacy = true
  }
  if (sawEnv) return 'env'
  if (sawLegacy) return 'legacy'
  return 'none'
}

/** 读取个人 provider_config.json 中配置的第一个含非空 apiKey 的自定义服务商名称。 */
async function readPersonalApiKeyProvider(file: string): Promise<string | null> {
  try {
    const raw = await readFile(file, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || !isRecord(parsed.config)) return null
    const providerConfigRules = parsed.config.providerConfigRules
    if (!isRecord(providerConfigRules) || !Array.isArray(providerConfigRules.providerRules)) {
      return null
    }
    for (const rule of providerConfigRules.providerRules) {
      if (!isRecord(rule) || !isRecord(rule.config)) continue
      const access = rule.config.access
      if (!isRecord(access)) continue
      if (nonEmpty(access.apiKey)) {
        return nonEmpty(rule.providerName) ?? nonEmpty(rule.providerId) ?? 'Custom API'
      }
    }
    return null
  } catch {
    return null
  }
}

/** 读取 ZCode 默认与个人模型列表，供会话配置菜单展示。 */
export async function readZCodeModelCatalog(input: {
  env: Env
  home: string
  platform: Platform
}): Promise<ZCodeModelCatalog> {
  const file = zcodeProviderConfigFile(input.env, input.home, input.platform)
  const models: { id: string; name: string }[] = []
  const seen = new Set<string>()
  const add = (id: string, name?: string): void => {
    const trimmed = id.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    models.push({ id: trimmed, name: name?.trim() || trimmed })
  }

  let defaultProviderId: string | null = null
  let defaultModelId: string | null = null
  try {
    const raw = await readFile(file, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed) && isRecord(parsed.config)) {
      const defSel = parsed.config.defaultModelSelection
      if (isRecord(defSel)) {
        defaultProviderId = nonEmpty(defSel.providerId)
        defaultModelId = nonEmpty(defSel.modelId)
        if (defaultModelId) add(defaultModelId)
      }
      const providerConfigRules = parsed.config.providerConfigRules
      if (isRecord(providerConfigRules) && Array.isArray(providerConfigRules.providerRules)) {
        for (const rule of providerConfigRules.providerRules) {
          if (!isRecord(rule) || !isRecord(rule.config)) continue
          const ids = rule.config.personalModelIds
          if (Array.isArray(ids)) {
            for (const id of ids) {
              if (typeof id === 'string') add(id)
            }
          }
        }
      }
    }
  } catch {
    // 无个人配置或解析失败时回退内置主力模型列表。
  }

  for (const item of DEFAULT_ZCODE_MODELS) add(item.id, item.name)
  return { defaultProviderId, defaultModelId, models }
}

/** 将识别到的 ZCode 供应商标识映射为展示标签。 */
export function zcodeProviderLabel(
  provider: ZCodeAuthProvider,
  personalName?: string | null,
): string {
  switch (provider) {
    case 'zai':
      return 'Z.AI Coding Plan'
    case 'bigmodel':
      return 'BigModel Coding Plan'
    case 'zai_cn':
      return 'ZCode (CN)'
    case 'api_key':
      return 'Coding Plan API key'
    case 'personal':
      return personalName || 'Custom provider'
    case 'oauth':
      return 'ZCode account'
  }
}

/**
 * 零解密探测 ZCode 当前登录状态与凭据特征：
 * - 不触碰操作系统钥匙串，不解密任何密文；
 * - 通过凭据键名精准区分 Z.AI / BigModel / 桌面中国区 zai_cn / Coding Plan API Key / 个人 Provider；
 * - 通过比对 oauth:session_revision 密文摘要判断 Kettu 缓存的账号邮箱是否仍然属于当前会话。
 */
export async function inspectZCodeSignIn(input: {
  env: Env
  home: string
  platform: Platform
  cacheFile?: string | null
}): Promise<ZCodeSignInState> {
  const credentialsFile = zcodeCredentialsFile(input.env, input.home, input.platform)
  const providerConfigFile = zcodeProviderConfigFile(input.env, input.home, input.platform)
  const isolated = isZCodeIsolatedDir(input.env, input.home, input.platform)
  const hasOsMarker =
    (
      await stat(zcodeSourceMarkerFile(credentialsFile, input.platform)).catch(() => null)
    )?.isFile() ?? false

  let record: Record<string, unknown> = {}
  try {
    const raw = await readFile(credentialsFile, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed)) record = parsed
  } catch {
    record = {}
  }

  const hasKey = (key: string): boolean => nonEmpty(record[key]) !== null
  const hasZaiOAuth = hasKey(ZCODE_CREDENTIAL_KEYS.zaiAccessToken)
  const hasBigModelOAuth = hasKey(ZCODE_CREDENTIAL_KEYS.bigmodelAccessToken)
  const hasDesktopChinaSession =
    hasKey(ZCODE_CREDENTIAL_KEYS.zaiCnAccessToken) || hasKey(ZCODE_CREDENTIAL_KEYS.linkedBigModel)
  const hasGenericOAuth =
    hasKey(ZCODE_CREDENTIAL_KEYS.activeProvider) || hasKey(ZCODE_CREDENTIAL_KEYS.zcodeJwtToken)
  const hasAccountApiKey = Object.keys(record).some(
    (key) => key.startsWith('account-provider:') && key.endsWith(':api-key') && hasKey(key),
  )

  const rawRevision = nonEmpty(record[ZCODE_CREDENTIAL_KEYS.sessionRevision])
  const sessionRevisionHash = rawRevision ? sha256Hex(rawRevision) : null
  const encryptionSource = detectEncryptionSource(record, hasOsMarker)

  let provider: ZCodeAuthProvider | null = null
  if (hasZaiOAuth) provider = 'zai'
  else if (hasBigModelOAuth) provider = 'bigmodel'
  else if (hasDesktopChinaSession) provider = 'zai_cn'
  else if (hasGenericOAuth) provider = 'oauth'
  else if (hasAccountApiKey) provider = 'api_key'

  let personalProviderName: string | null = null
  if (provider === null) {
    personalProviderName = await readPersonalApiKeyProvider(providerConfigFile)
    if (personalProviderName !== null) provider = 'personal'
  }

  const cache = input.cacheFile ? await readZCodeAccountCache(input.cacheFile) : null
  // 若本地凭据中同时存在 zai 与 bigmodel 键，且缓存修订号一致，以缓存记录的活跃 provider 为准。
  const cacheMatchesRevision =
    cache !== null &&
    (cache.sessionRevisionHash === null || cache.sessionRevisionHash === sessionRevisionHash)
  if (cacheMatchesRevision && cache && (hasZaiOAuth || hasBigModelOAuth)) {
    if (cache.provider === 'bigmodel' && hasBigModelOAuth) provider = 'bigmodel'
    else if (cache.provider === 'zai' && hasZaiOAuth) provider = 'zai'
  }

  let account: AgentAccount | null = null
  if (provider !== null) {
    if (provider === 'api_key' || provider === 'personal') {
      account = {
        kind: 'api_key',
        label: zcodeProviderLabel(provider, personalProviderName),
        email: null,
      }
    } else {
      const matchesCachedProvider =
        cacheMatchesRevision &&
        cache !== null &&
        (provider === cache.provider || provider === 'oauth')
      const resolvedProvider: ZCodeAuthProvider =
        provider === 'oauth' && matchesCachedProvider && cache ? cache.provider : provider
      const email = matchesCachedProvider
        ? (cache?.email ?? cache?.name ?? cache?.userId ?? null)
        : null
      account = {
        kind: 'account',
        label: zcodeProviderLabel(resolvedProvider),
        email,
      }
    }
  }

  return {
    signedIn: provider !== null,
    provider,
    hasDesktopChinaSession,
    encryptionSource,
    sessionRevisionHash,
    isolated,
    credentialsFile,
    providerConfigFile,
    personalProviderName,
    account,
  }
}
