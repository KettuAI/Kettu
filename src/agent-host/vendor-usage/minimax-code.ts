// MiniMax Code 套餐用量读取（兼容 0.7.x 与 0.8.x）：
// - API key 走官方文档接口 `/v1/token_plan/remains`；
// - 账号登录态走 MiniMax Code 自身请求的 `coding_plan/remains`。
// 两者返回相同的 5 小时与周配额窗口；OpenCode 的 MiniMax 套餐同样复用前者解析逻辑。
// 响应解析参考 Magpie：
// https://github.com/yetone/magpie/blob/3b643f3/internal/provider/planquota.go
// Copyright (c) 2026 yetone. MIT License.

import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { parse } from 'yaml'
import type { PlanLimit } from '@shared/agent-host'
import { t } from '../i18n'
import { number, object, percentLimit, time, type VendorUsage } from './common'
import {
  askVendor,
  parseSignIn,
  readSignInFile,
  SignInMissingError,
  tokenExpired,
  UsageReadError,
  variable,
  type SignInPlace,
} from './stored-sign-in'

const VENDOR = 'MiniMax Code'
const REGIONS = ['cn', 'en'] as const
type MiniMaxRegion = (typeof REGIONS)[number]

const OAUTH_CLIENT_ID = 'mcode-public'
/** 服务端窗口状态码 3 表示该窗口不限额（例如无 5 小时限制的套餐）。 */
const UNLIMITED_STATUS = 3

const KEY_ORIGINS = { cn: 'https://api.minimaxi.com', en: 'https://api.minimax.io' } as const
const ACCOUNT_ORIGINS = {
  cn: 'https://www.minimaxi.com',
  en: 'https://platform.minimax.io',
} as const
/** 账号登录态请求的配额接口（附带 Bearer token）。 */
const ACCOUNT_REMAINS =
  '/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode'

export const MINIMAX_CODE_ORIGINS = [
  ...Object.values(KEY_ORIGINS),
  ...Object.values(ACCOUNT_ORIGINS),
] as const

/** 提取单个窗口的剩余百分比（0-100）；状态为不限额或缺少字段时返回 null。 */
function remainingPercent(
  pool: Record<string, unknown>,
  prefix: 'current_interval' | 'current_weekly',
): number | null {
  if (number(pool[`${prefix}_status`]) === UNLIMITED_STATUS) return null
  const direct = number(pool[`${prefix}_remaining_percent`])
  if (direct !== null) return direct
  // 部分响应未直接给百分比时，按剩余量（usage_count）与总量（total_count）换算。
  const total = number(pool[`${prefix}_total_count`])
  const remaining = number(pool[`${prefix}_usage_count`])
  if (total !== null && total > 0 && remaining !== null) {
    return (remaining / total) * 100
  }
  return null
}

/**
 * 解析文本/编码资源池的 5 小时与周配额窗口；响应被拒绝或无可用资源池时返回 null。
 * 视频等其他独立计费资源池会被跳过。
 */
export function parseMiniMaxRemains(value: unknown, now: number): VendorUsage | null {
  const root = object(value)
  if (!root) return null
  const code = number(object(root.base_resp)?.status_code)
  if (code !== null && code !== 0) return null
  if (!Array.isArray(root.model_remains)) return null
  const rows = root.model_remains.flatMap((item) => {
    const row = object(item)
    return row ? [row] : []
  })
  // Token Plan 的文本池命名为 "general"；账号登录态则取首个非视频模型池。
  const pool =
    rows.find((row) => row.model_name === 'general') ??
    rows.find((row) => typeof row.model_name !== 'string' || !/video/i.test(row.model_name))
  if (!pool) return null
  const limits: PlanLimit[] = []
  const remaining = remainingPercent(pool, 'current_interval')
  if (remaining !== null) {
    limits.push(percentLimit('five_hour', '5-hour', 100 - remaining, now, time(pool.end_time)))
  }
  const weeklyRemaining = remainingPercent(pool, 'current_weekly')
  if (weeklyRemaining !== null) {
    limits.push(
      percentLimit('weekly', 'Weekly', 100 - weeklyRemaining, now, time(pool.weekly_end_time)),
    )
  }
  return limits.length > 0 ? { limits, balances: [] } : null
}

/** 将区域名称规范化为 `cn` / `en`（大小写不敏感，兼容 `global` 别名）。 */
function parseRegion(value: unknown): MiniMaxRegion | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (normalized === 'en' || normalized === 'global') return 'en'
  if (normalized === 'cn') return 'cn'
  return null
}

/** 根据 MiniMax 官方域名推导区域；未知域名返回 null。 */
function regionOf(value: string | undefined): MiniMaxRegion | null {
  if (!value) return null
  let host: string
  try {
    host = new URL(value).hostname.toLowerCase()
  } catch {
    return null
  }
  if (host === 'minimax.io' || host.endsWith('.minimax.io')) return 'en'
  if (
    host === 'minimaxi.com' ||
    host.endsWith('.minimaxi.com') ||
    host === 'minimax.cn' ||
    host.endsWith('.minimax.cn')
  ) {
    return 'cn'
  }
  return null
}

interface StoredConfig {
  key: string
  /** 来自 `minimax_api.baseURL` 的区域，与 API key 绑定。 */
  apiRegion: MiniMaxRegion | null
  /** 来自顶层 `region` 或 `provider.minimax.options.baseURL` 的区域偏好。 */
  configRegion: MiniMaxRegion | null
  /** Whether it holds a provider of the user's own, which runs without a MiniMax sign-in. */
  ownProvider: boolean
}

/** 读取 `config.yaml` 中的 API key 以及明确标注的区域配置。 */
async function storedConfig(dataDir: string): Promise<StoredConfig> {
  const text = await readSignInFile(path.join(dataDir, 'config.yaml'))
  if (text === null) {
    return { key: '', apiRegion: null, configRegion: null, ownProvider: false }
  }
  let config: unknown
  try {
    config = parse(text)
  } catch {
    throw new UsageReadError(t('usageRead.storedUnreadable'))
  }
  const root = object(config)
  const api = object(root?.minimax_api)
  const key = typeof api?.apiKey === 'string' ? api.apiKey.trim() : ''
  const apiRegion = regionOf(typeof api?.baseURL === 'string' ? api.baseURL : undefined)
  const providerBase = object(object(object(root?.provider)?.minimax)?.options)?.baseURL
  const configRegion =
    parseRegion(root?.region) ??
    regionOf(typeof providerBase === 'string' ? providerBase : undefined)
  const ownProvider =
    Object.keys(object(root?.custom_provider) ?? {}).length > 0 ||
    Object.entries(object(root?.provider) ?? {}).some(
      ([id, value]) => id !== 'minimax' || !!object(object(value)?.options)?.apiKey,
    )
  return { key, apiRegion, configRegion, ownProvider }
}

/** 读取 MiniMax Code 0.8.x 持久化的区域偏好文件 `preferences/mcode-region.json`。 */
async function readRegionPreference(dataDir: string): Promise<MiniMaxRegion | null> {
  let text: string | null
  try {
    text = await readSignInFile(path.join(dataDir, 'preferences', 'mcode-region.json'))
  } catch {
    return null
  }
  if (text === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return null
  }
  const root = object(parsed)
  if (root?.version !== 1) return null
  return parseRegion(object(root.regions)?.prod)
}

interface AccountCredential {
  region: MiniMaxRegion
  token: string
  /** 文件修改时间（ms），获取失败时为 0。 */
  mtimeMs: number
  /** 凭据文件内记录的 updatedAtMs（ms），缺失时为 0。 */
  updatedAtMs: number
}

type CredentialRead =
  | { kind: 'found'; credential: AccountCredential }
  | { kind: 'signed_out'; mtimeMs: number }
  | { kind: 'expired'; error: UsageReadError; mtimeMs: number }
  | { kind: 'missing' }
  | { kind: 'error'; error: UsageReadError }

async function fileMtimeMs(file: string): Promise<number> {
  try {
    const info = await stat(file)
    return Number.isFinite(info.mtimeMs) ? info.mtimeMs : 0
  } catch {
    return 0
  }
}

/** 比较两份凭据的新旧：优先比较文件 mtimeMs，相同时比较 JSON 内的 updatedAtMs。 */
function isNewer(a: AccountCredential, b: AccountCredential): boolean {
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs > b.mtimeMs
  return a.updatedAtMs > b.updatedAtMs
}

/** 读取 `cli-auth/prod/<region>/local-runtime.auth.json` 中的访问令牌。 */
async function readRuntimeAuth(dataDir: string, region: MiniMaxRegion): Promise<CredentialRead> {
  const file = path.join(dataDir, 'cli-auth', 'prod', region, 'local-runtime.auth.json')
  try {
    const text = await readSignInFile(file)
    if (text === null) return { kind: 'missing' }
    const root = object(parseSignIn(text))
    const auth = object(root?.auth)
    const token = typeof auth?.accessToken === 'string' ? auth.accessToken.trim() : ''
    if (!token) return { kind: 'missing' }
    const mtimeMs = await fileMtimeMs(file)
    const updatedAtMs = number(root?.updatedAtMs) ?? 0
    return { kind: 'found', credential: { region, token, mtimeMs, updatedAtMs } }
  } catch (error) {
    if (error instanceof UsageReadError) return { kind: 'error', error }
    throw error
  }
}

/** 检查 0.8.x 共享 OAuth 状态文件是否已明确标记为登出（anonymous），并返回其修改时间。 */
async function readSharedOAuthSignedOut(namespaceDir: string): Promise<number | null> {
  const file = path.join(namespaceDir, 'auth-state.json')
  try {
    const text = await readSignInFile(file)
    if (text === null) return null
    if (object(JSON.parse(text))?.status !== 'anonymous') return null
    return await fileMtimeMs(file)
  } catch {
    return null
  }
}

/** 读取 0.8.x 共享 OAuth 凭据文件 `auth/prod/<region>/mcode-public/auth.json`。 */
async function readSharedOAuth(
  dataDir: string,
  region: MiniMaxRegion,
  now: number,
): Promise<CredentialRead> {
  const authHome = path.resolve(dataDir, 'auth')
  const namespaceDir = path.join(authHome, 'prod', region, OAUTH_CLIENT_ID)
  const signedOutAt = await readSharedOAuthSignedOut(namespaceDir)
  if (signedOutAt !== null) return { kind: 'signed_out', mtimeMs: signedOutAt }
  const file = path.join(namespaceDir, 'auth.json')
  try {
    const text = await readSignInFile(file)
    if (text === null) return { kind: 'missing' }
    const root = object(parseSignIn(text))
    if (root?.schemaVersion !== 1) {
      return { kind: 'error', error: new UsageReadError(t('usageRead.storedUnreadable')) }
    }
    const records = object(root.records)
    if (!records) return { kind: 'missing' }

    const servicePrefix = `com.minimax.mcode.oauth.prod.${region}\0`
    const account = createHash('sha256')
      .update(`${authHome}\0${OAUTH_CLIENT_ID}`)
      .digest('base64url')
    let chosen = object(records[`${servicePrefix}${account}`])
    if (!chosen) {
      // 兼容数据目录经由软链接访问导致路径哈希不同的场景：按同区域服务前缀与最高 generation 选取。
      let bestGeneration = -1
      for (const [key, value] of Object.entries(records)) {
        if (!key.startsWith(servicePrefix)) continue
        const candidate = object(value)
        const candidateToken =
          typeof candidate?.accessToken === 'string' ? candidate.accessToken.trim() : ''
        if (!candidate || !candidateToken) continue
        if (candidate.clientId !== undefined && candidate.clientId !== OAUTH_CLIENT_ID) continue
        const generation = number(candidate.generation) ?? 0
        if (!chosen || generation > bestGeneration) {
          chosen = candidate
          bestGeneration = generation
        }
      }
    }
    const token = typeof chosen?.accessToken === 'string' ? chosen.accessToken.trim() : ''
    if (!token) return { kind: 'missing' }
    const mtimeMs = await fileMtimeMs(file)
    const expiresAtMs = number(chosen?.expiresAtMs)
    if (expiresAtMs !== null && expiresAtMs > 0 && expiresAtMs <= now) {
      const refresh = chosen?.refreshToken ?? chosen?.refresh_token
      return { kind: 'expired', error: tokenExpired(VENDOR, refresh), mtimeMs }
    }
    return { kind: 'found', credential: { region, token, mtimeMs, updatedAtMs: 0 } }
  } catch (error) {
    if (error instanceof UsageReadError) return { kind: 'error', error }
    throw error
  }
}

/** 读取单个区域的账户凭据，同时兼容 `cli-auth` 与 0.8.x 共享 OAuth 存储。 */
async function readRegionAccount(
  dataDir: string,
  region: MiniMaxRegion,
  now: number,
): Promise<CredentialRead> {
  const [runtime, oauth] = await Promise.all([
    readRuntimeAuth(dataDir, region),
    readSharedOAuth(dataDir, region, now),
  ])
  if (oauth.kind === 'signed_out') {
    // 0.8.x 明确登出记录不早于旧版 0.7.x 凭据时，不再回退复活旧版 local-runtime.auth.json。
    if (runtime.kind !== 'found' || oauth.mtimeMs >= runtime.credential.mtimeMs) {
      return { kind: 'missing' }
    }
    return runtime
  }
  if (oauth.kind === 'expired') {
    if (runtime.kind === 'found' && runtime.credential.mtimeMs > oauth.mtimeMs) {
      return runtime
    }
    return { kind: 'error', error: oauth.error }
  }
  if (runtime.kind === 'found' && oauth.kind === 'found') {
    const pick = isNewer(oauth.credential, runtime.credential)
      ? oauth.credential
      : runtime.credential
    return { kind: 'found', credential: pick }
  }
  if (runtime.kind === 'found') return runtime
  if (oauth.kind === 'found') return oauth
  if (runtime.kind === 'error') return runtime
  if (oauth.kind === 'error') return oauth
  return { kind: 'missing' }
}

/**
 * 解析账户登录态凭据与所属区域：
 * 1. 显式环境变量 `MAVIS_REGION` 优先级最高，直接锁定该区域；
 * 2. 否则同时探测 `cn` / `en` 两个区域：仅单区域有效时直接采用；
 * 3. 双区域均有效时，优先采用配置文件或区域偏好文件指定的区域，否则取最近修改的凭据（相同默认 `cn`）。
 */
async function resolveAccountCredential(
  dataDir: string,
  envRegion: MiniMaxRegion | null,
  preferredRegion: MiniMaxRegion | null,
  now: number,
): Promise<AccountCredential> {
  if (envRegion) {
    const result = await readRegionAccount(dataDir, envRegion, now)
    if (result.kind === 'found') return result.credential
    if (result.kind === 'error') throw result.error
    throw new SignInMissingError(VENDOR)
  }

  const results = await Promise.all(
    REGIONS.map(async (region) => [region, await readRegionAccount(dataDir, region, now)] as const),
  )
  const found = new Map<MiniMaxRegion, AccountCredential>()
  let firstError: UsageReadError | null = null
  for (const [region, result] of results) {
    if (result.kind === 'found') found.set(region, result.credential)
    else if (result.kind === 'error' && !firstError) firstError = result.error
  }

  if (found.size === 1) {
    return [...found.values()][0]!
  }
  if (found.size > 1) {
    if (preferredRegion) {
      const preferred = found.get(preferredRegion)
      if (preferred) return preferred
    }
    const cn = found.get('cn')!
    const en = found.get('en')!
    return isNewer(en, cn) ? en : cn
  }
  if (firstError) throw firstError
  throw new SignInMissingError(VENDOR)
}

/**
 * 读取 MiniMax Code 数据目录（`MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR`，默认 `~/.minimax`）中的套餐用量：
 * 优先使用 `config.yaml` 中的 API key，否则探测账号登录态凭据。
 * MiniMax Code 还会额外查询工作区 `X-Group-Id`，该接口不在公开白名单内，因此此处不附带该请求头。
 */
export async function readMiniMaxCodeUsage(place: SignInPlace): Promise<VendorUsage> {
  const dataDir =
    variable(place, 'MINIMAX_DATA_DIR') ??
    variable(place, 'MAVIS_DATA_DIR') ??
    path.join(place.home, '.minimax')
  const envRegion = parseRegion(variable(place, 'MAVIS_REGION'))
  const stored = await storedConfig(dataDir)
  const prefRegion = envRegion ? null : await readRegionPreference(dataDir)
  let reply: unknown
  if (stored.key) {
    const region = stored.apiRegion ?? envRegion ?? stored.configRegion ?? prefRegion ?? 'cn'
    reply = await askVendor(
      {
        vendor: VENDOR,
        origins: MINIMAX_CODE_ORIGINS,
        url: `${KEY_ORIGINS[region]}/v1/token_plan/remains`,
        headers: { authorization: `Bearer ${stored.key}` },
      },
      place,
    )
  } else {
    const preferredRegion = stored.configRegion ?? stored.apiRegion ?? prefRegion
    const account = await resolveAccountCredential(
      dataDir,
      envRegion,
      preferredRegion,
      place.now,
    ).catch((error: unknown) => {
      // A provider of the user's own, or a profile, whose folder is another, is no missing sign-in.
      if (
        error instanceof SignInMissingError &&
        (stored.ownProvider || variable(place, 'MINIMAX_PROFILE'))
      ) {
        throw new UsageReadError(error.message)
      }
      throw error
    })
    reply = await askVendor(
      {
        vendor: VENDOR,
        origins: MINIMAX_CODE_ORIGINS,
        url: `${ACCOUNT_ORIGINS[account.region]}${ACCOUNT_REMAINS}`,
        headers: { authorization: `Bearer ${account.token}` },
      },
      place,
    )
  }
  const usage = parseMiniMaxRemains(reply, place.now)
  if (!usage) throw new UsageReadError(t('usageRead.noPlanUsage', { vendor: VENDOR }))
  return usage
}
