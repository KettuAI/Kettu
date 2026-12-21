// ZCode 订阅登录（Z.AI / BigModel 双站点宿主托管 OAuth + 终端回退）、安全登出与鉴权错误识别。

import os from 'node:os'
import type { AgentAccount } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { AgentRequestError, type AuthMethodInfo, type SignInClient } from '../connection'
import type { HostedSpawn } from '../driver'
import type { Env } from '../find-command'
import { t } from '../i18n'
import { isTransientOrProxyNetworkError } from '../proxy-health'
import {
  applyZCodeEnvCompat,
  clearZCodeAccountCache,
  ensureZCodeIsolatedSecret,
  inspectZCodeSignIn,
  writeZCodeAccountCache,
  zcodeProviderLabel,
  type ZCodeAccountCache,
} from './credentials'

/** Z.AI 国际区 Coding Plan 订阅 OAuth 登录方法 ID。 */
export const ZCODE_OAUTH_ZAI = 'zcode-oauth-zai'
/** BigModel Coding Plan 订阅 OAuth 登录方法 ID。 */
export const ZCODE_OAUTH_BIGMODEL = 'zcode-oauth-bigmodel'
/** 终端回退登录方法 ID（Z.AI / BigModel）。 */
export const ZCODE_TERMINAL_ZAI = 'zcode-terminal-zai'
export const ZCODE_TERMINAL_BIGMODEL = 'zcode-terminal-bigmodel'

/** Kettu 支持向发起端透传浏览器授权链接的 ZCode 认证方法列表。 */
export const ZCODE_PAGE_SIGN_INS: readonly string[] = [ZCODE_OAUTH_ZAI, ZCODE_OAUTH_BIGMODEL]

const AUTH_URL_RE = /https?:\/\/[^\s"'<>]+/i
const AUTH_ERROR_RE =
  /\b(?:not logged in|authentication required|unauthorized|unauthenticated|invalid[_ ]?(?:token|api[_ ]?key|credentials?)|token[_ ]?expired|missing[_ ]?oauth|authorization failed|authorization timed out|no provider configured|no model configured|model is not configured|select a model before sending a message|please run [`']?zcode login|status(?:\s+code)?\s*401|http\s*401|credential_secure_storage_unavailable|system credential storage is unavailable|project_token_(?:unauthorized|rejected|missing_oauth))\b/i
const SECURE_STORAGE_RE =
  /CREDENTIAL_SECURE_STORAGE_UNAVAILABLE|system credential storage is unavailable/i
const MODEL_NOT_SELECTED_RE =
  /\b(?:select a model before sending a message|no model configured|model is not configured)\b/i
const LOGIN_TIMEOUT_MS = 10 * 60_000
const LOGOUT_TIMEOUT_MS = 30_000

export type ZCodeLoginProvider = 'zai' | 'bigmodel'

/** 构建 ZCode 声明给 Kettu 的登录方式列表（托管 OAuth 优先，保留终端命令回退）。 */
export function zcodeAuthMethods(): AuthMethodInfo[] {
  return [
    {
      id: ZCODE_OAUTH_ZAI,
      name: t('zcode.auth.zai'),
      description: t('zcode.auth.zaiDescription'),
      type: 'agent',
      args: [],
      env: {},
    },
    {
      id: ZCODE_OAUTH_BIGMODEL,
      name: t('zcode.auth.bigmodel'),
      description: t('zcode.auth.bigmodelDescription'),
      type: 'agent',
      args: [],
      env: {},
    },
    {
      id: ZCODE_TERMINAL_ZAI,
      name: t('zcode.auth.terminalZai'),
      description: t('zcode.auth.terminalDescription'),
      type: 'terminal',
      args: ['login', 'zai'],
      env: {},
    },
    {
      id: ZCODE_TERMINAL_BIGMODEL,
      name: t('zcode.auth.terminalBigmodel'),
      description: t('zcode.auth.terminalDescription'),
      type: 'terminal',
      args: ['login', 'bigmodel'],
      env: {},
    },
  ]
}

/** 将认证方法 ID 映射为 ZCode CLI `login` 子命令的 provider 参数。 */
export function zcodeProviderForMethod(methodId: string): ZCodeLoginProvider | null {
  if (methodId === ZCODE_OAUTH_ZAI || methodId === ZCODE_TERMINAL_ZAI) return 'zai'
  if (methodId === ZCODE_OAUTH_BIGMODEL || methodId === ZCODE_TERMINAL_BIGMODEL) return 'bigmodel'
  return null
}

/** 判断一段错误信息是否表示 ZCode 未登录、令牌过期、未配置凭据或系统安全存储不可用。 */
export function isZCodeAuthError(text: string): boolean {
  if (isTransientOrProxyNetworkError(text)) return false
  return AUTH_ERROR_RE.test(text)
}

/** 格式化 ZCode 登录/运行时错误，对系统安全存储不可用及未选模型场景补充可执行排查说明。 */
export function formatZCodeError(raw: string): string {
  const trimmed = raw.trim()
  if (SECURE_STORAGE_RE.test(trimmed)) {
    return t('zcode.secureStorageUnavailable')
  }
  if (MODEL_NOT_SELECTED_RE.test(trimmed)) {
    return t('zcode.modelNotSelected')
  }
  return trimmed || t('zcode.loginFailed')
}

/** 从 ZCode `login --json --no-browser` 的 stderr/stdout 文本中提取首次出现的 http(s) 授权链接。 */
export function extractAuthorizeUrl(text: string): string | null {
  const match = AUTH_URL_RE.exec(text)
  if (!match) return null
  // 去掉行尾可能附带的标点符号。
  return match[0].replace(/[),.;]+$/, '')
}

export interface ZCodeLoginJsonResult {
  provider: ZCodeLoginProvider
  user: {
    userId: string | null
    email: string | null
    name: string | null
  }
  model: string | null
}

/** 解析 `zcode login [zai|bigmodel] --json` 成功输出的结构化 JSON。 */
export function parseZCodeLoginJson(
  stdout: string,
  fallbackProvider: ZCodeLoginProvider,
): ZCodeLoginJsonResult | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()]
  for (const candidate of candidates) {
    const text = candidate.trim()
    if (!text.startsWith('{') || !text.endsWith('}')) continue
    try {
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const obj = parsed as Record<string, unknown>
      if (obj.status !== 'ready') continue
      const provider: ZCodeLoginProvider =
        obj.provider === 'bigmodel' ? 'bigmodel' : obj.provider === 'zai' ? 'zai' : fallbackProvider
      const userObj =
        obj.user && typeof obj.user === 'object' && !Array.isArray(obj.user)
          ? (obj.user as Record<string, unknown>)
          : {}
      const str = (v: unknown): string | null =>
        typeof v === 'string' && v.trim().length > 0 ? v.trim() : null
      return {
        provider,
        user: {
          userId: str(userObj.user_id),
          email: str(userObj.email),
          name: str(userObj.name),
        },
        model: str(obj.model),
      }
    } catch {
      // 继续尝试下一行，兼容可能混入的非 JSON 日志行。
    }
  }
  return null
}

export interface RunZCodeLoginOptions {
  command: string
  baseArgs: readonly string[]
  provider: ZCodeLoginProvider
  env: Env
  platform: Platform
  home?: string
  cacheFile?: string | null
  spawn: HostedSpawn
  client?: SignInClient
  timeoutMs?: number
}

export interface RunZCodeLoginOutcome {
  account: AgentAccount
  provider: ZCodeLoginProvider
  model: string | null
}

/**
 * 以宿主托管模式执行 `zcode login <zai|bigmodel> --json --no-browser`：
 * 1. 若为 Kettu 独立多账号隔离目录，先确保 0600 受管 credential-secret 就绪；
 * 2. 注入 ZCODE_HTTP_PROXY / ZCODE_NO_PROXY 等防清洗网络变量；
 * 3. 实时捕获 stderr 授权 URL 并通过 `client.openLink(url)` 交由发起端打开浏览器；
 * 4. 登录完成后解析 stdout JSON，将非敏感用户元数据写入 Kettu 缓存并关联当前修订摘要。
 */
export async function runZCodeOAuthLogin(
  options: RunZCodeLoginOptions,
): Promise<RunZCodeLoginOutcome> {
  const home = options.home ?? os.homedir()
  await ensureZCodeIsolatedSecret({
    env: options.env,
    home,
    platform: options.platform,
  })
  const env = applyZCodeEnvCompat(options.env, options.platform)
  const useNoBrowser = options.client !== undefined
  const args = [
    ...options.baseArgs,
    'login',
    options.provider,
    '--json',
    ...(useNoBrowser ? ['--no-browser'] : []),
  ]

  const timeoutController = new AbortController()
  const timer = setTimeout(
    () => timeoutController.abort(new Error(t('zcode.loginTimedOut'))),
    options.timeoutMs ?? LOGIN_TIMEOUT_MS,
  )
  const signal = options.client?.signal
    ? AbortSignal.any([options.client.signal, timeoutController.signal])
    : timeoutController.signal

  let stdout = ''
  let stderr = ''
  let openedUrl = false
  const maybeOpenUrl = (chunk: string): void => {
    if (openedUrl || !options.client) return
    const url = extractAuthorizeUrl(chunk)
    if (!url) return
    openedUrl = true
    options.client.openLink(url)
  }

  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      if (signal.aborted) {
        reject(new AgentRequestError('agent_error', t('zcode.loginCancelled')))
        return
      }
      const child = options.spawn({
        command: options.command,
        args,
        cwd: home,
        env,
        signal,
      })
      child.stdin?.end()
      child.stdout?.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        stdout += text
        maybeOpenUrl(stdout)
      })
      child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        stderr += text
        maybeOpenUrl(stderr)
      })
      child.once('error', (error) => {
        reject(new AgentRequestError('agent_error', formatZCodeError(error.message)))
      })
      child.once('close', (code, termSignal) => {
        if (options.client?.signal.aborted) {
          reject(new AgentRequestError('agent_error', t('zcode.loginCancelled')))
          return
        }
        if (timeoutController.signal.aborted) {
          reject(new AgentRequestError('agent_error', t('zcode.loginTimedOut')))
          return
        }
        if (code === 0) {
          resolve(0)
          return
        }
        const detail =
          stderr.trim() ||
          stdout.trim() ||
          (termSignal ? `signal ${termSignal}` : `exit code ${code ?? 'unknown'}`)
        reject(new AgentRequestError('agent_error', formatZCodeError(detail)))
      })
    })
    void exitCode
  } finally {
    clearTimeout(timer)
  }

  const parsed = parseZCodeLoginJson(stdout, options.provider)
  const provider = parsed?.provider ?? options.provider
  const inspected = await inspectZCodeSignIn({
    env,
    home,
    platform: options.platform,
  })
  const email = parsed?.user.email ?? parsed?.user.name ?? parsed?.user.userId ?? null
  if (options.cacheFile) {
    const cache: ZCodeAccountCache = {
      version: 1,
      provider,
      email: parsed?.user.email ?? null,
      name: parsed?.user.name ?? null,
      userId: parsed?.user.userId ?? null,
      model: parsed?.model ?? null,
      sessionRevisionHash: inspected.sessionRevisionHash,
      updatedAt: Date.now(),
    }
    await writeZCodeAccountCache(options.cacheFile, cache).catch(() => {})
  }

  return {
    account: {
      kind: 'account',
      label: zcodeProviderLabel(provider),
      email,
    },
    provider,
    model: parsed?.model ?? null,
  }
}

export interface RunZCodeLogoutOptions {
  command: string
  baseArgs: readonly string[]
  env: Env
  platform: Platform
  home?: string
  cacheFile?: string | null
  spawn: HostedSpawn
  timeoutMs?: number
}

/** 执行 `zcode logout --json` 并同步清理 Kettu 账号缓存。 */
export async function runZCodeLogout(options: RunZCodeLogoutOptions): Promise<void> {
  const home = options.home ?? os.homedir()
  const env = applyZCodeEnvCompat(options.env, options.platform)
  const args = [...options.baseArgs, 'logout', '--json']
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error('zcode logout timed out')),
    options.timeoutMs ?? LOGOUT_TIMEOUT_MS,
  )

  let stderr = ''
  try {
    await new Promise<void>((resolve, reject) => {
      const child = options.spawn({
        command: options.command,
        args,
        cwd: home,
        env,
        signal: controller.signal,
      })
      child.stdin?.end()
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      })
      child.once('error', (error) => {
        reject(new AgentRequestError('agent_error', formatZCodeError(error.message)))
      })
      child.once('close', (code) => {
        if (code === 0) {
          resolve()
          return
        }
        reject(
          new AgentRequestError(
            'agent_error',
            formatZCodeError(stderr.trim() || `zcode logout failed (exit ${code ?? 'unknown'})`),
          ),
        )
      })
    })
  } finally {
    clearTimeout(timer)
    if (options.cacheFile) {
      await clearZCodeAccountCache(options.cacheFile)
    }
  }
}
