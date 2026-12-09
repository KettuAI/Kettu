// 拉取 PR 作者、提交作者及 Kettu 账号头像。由于渲染进程 CSP 禁止加载远程图片，
// 主进程仅从白名单头像主机拉取图片并以 data: URL 返回给渲染进程。

import { createLogger, describeError } from './log'
import { readBody } from './theme-catalog'

const log = createLogger('avatars')

const GITHUB_AVATAR_HOST = 'avatars.githubusercontent.com'
const GITHUB_WEB_HOST = 'github.com'
const GITHUB_PNG_PATH = /^\/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)\.png$/
const GRAVATAR_HOSTS: ReadonlySet<string> = new Set([
  'www.gravatar.com',
  'gravatar.com',
  'secure.gravatar.com',
])
const GRAVATAR_AVATAR_PATH = /^\/avatar\/([0-9a-f]{64}|[0-9a-f]{32})$/i
// 官方账号服务等价域名（支持裸域与 www 之间 30x 跳转及互认）。
const OFFICIAL_ACCOUNT_HOSTS: ReadonlySet<string> = new Set(['www.kettu.sh', 'kettu.sh'])
// 卡片与分支图行内头像为 18-20 px，64 px 在 3x 屏下仍清晰。
const AVATAR_SIZE = '64'
/** 头像图片最大允许体积（512 KB）。 */
export const MAX_AVATAR_BYTES = 512 * 1024
/** 白名单域名内安全 30x 重定向允许的最大跳转次数。 */
export const MAX_AVATAR_REDIRECTS = 3
/** 通用拉取失败（网络波动、5xx、超限或被拒重定向等）的短 TTL 退避缓存时长（30 秒）。 */
export const AVATAR_FAILURE_TTL_MS = 30_000
/** 404 未找到头像的退避缓存时长（10 分钟）。 */
export const AVATAR_MISS_TTL_MS = 10 * 60_000
const CACHE_SIZE = 300
const FAILURE_CACHE_SIZE = 500
const TIMEOUT_MS = 15_000
const TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+\-.]*:/

export type AvatarFetch = (url: string, init: RequestInit) => Promise<Response>

export interface AvatarLoadOptions {
  /** 跳过当前 URL 的失败/404 退避缓存，立即重新发起拉取。 */
  bypassFailureCache?: boolean
}

function githubAvatarCdnUrl(raw: string, size = AVATAR_SIZE): string | null {
  const url = URL.parse(raw)
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.host !== GITHUB_AVATAR_HOST ||
    url.username ||
    url.password
  ) {
    return null
  }
  url.searchParams.set('s', size)
  return url.href
}

function githubLegacyAvatarUrl(raw: string, size = AVATAR_SIZE): string | null {
  const url = URL.parse(raw)
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.host !== GITHUB_WEB_HOST ||
    url.username ||
    url.password
  ) {
    return null
  }
  const match = GITHUB_PNG_PATH.exec(url.pathname)
  if (!match) return null
  return `https://${GITHUB_WEB_HOST}/${match[1]}.png?size=${size}`
}

function gravatarAvatarUrl(raw: string, size = AVATAR_SIZE): string | null {
  const url = URL.parse(raw)
  if (
    !url ||
    url.protocol !== 'https:' ||
    !GRAVATAR_HOSTS.has(url.host) ||
    url.username ||
    url.password
  ) {
    return null
  }
  const match = GRAVATAR_AVATAR_PATH.exec(url.pathname)
  if (!match) return null
  // 强制附加 d=404，缺失 Gravatar 时返回 404，避免拉取默认占位图或不可信回退地址。
  return `https://${url.host}/avatar/${match[1]!.toLowerCase()}?s=${size}&d=404`
}

/**
 * 校验并规范化 Git/GitHub/Gravatar 头像请求地址（64 px）；不在受信任白名单主机或路径不合法时返回 null。
 */
export function avatarRequestUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  return githubAvatarCdnUrl(trimmed) ?? githubLegacyAvatarUrl(trimmed) ?? gravatarAvatarUrl(trimmed)
}

// GitHub 与 Google 登录身份使用的头像域名白名单（仅允许 Google 头像专用 lh[1-9] 子域，禁止通配以免命中 GCE 等非头像子域）。
const GOOGLE_AVATAR_HOST = /^lh[1-9]\.googleusercontent\.com$/
// 官网/账号服务上传头像路径格式：/api/v1/avatars/<account-uuid>/<32-hex>.<ext>
const UPLOADED_AVATAR_PATH =
  /^\/api\/v1\/avatars\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{32}\.(?:png|jpg|jpeg|webp)$/i
// 侧边栏账号行头像约 30 px，96 px 在高分屏下清晰。
const ACCOUNT_AVATAR_SIZE = '96'

function googleAvatarUrl(raw: string): string | null {
  const url = URL.parse(raw)
  if (
    !url ||
    url.protocol !== 'https:' ||
    !GOOGLE_AVATAR_HOST.test(url.host) ||
    url.username ||
    url.password
  ) {
    return null
  }
  return url.href
}

function parseServiceBase(base: string): URL | null {
  const service = URL.parse(base.trim())
  if (
    !service ||
    (service.protocol !== 'https:' && service.protocol !== 'http:') ||
    service.username ||
    service.password
  ) {
    return null
  }
  return service
}

function isOfficialAccountOrigin(url: URL, service: URL): boolean {
  return (
    url.protocol === 'https:' &&
    service.protocol === 'https:' &&
    url.port === '' &&
    service.port === '' &&
    OFFICIAL_ACCOUNT_HOSTS.has(url.hostname) &&
    OFFICIAL_ACCOUNT_HOSTS.has(service.hostname)
  )
}

/**
 * 校验并规范化 Kettu 账号头像地址：支持受信任第三方头像域名（GitHub/Google/Gravatar）、
 * 账号服务绝对地址以及相对于 `base`（官方/账号域名基地址）的相对路径上传头像。
 */
export function accountAvatarRequestUrl(raw: string, base: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('//')) return null

  if (!URL_SCHEME_RE.test(trimmed)) {
    return resolveRelativeUploadedAvatar(trimmed, base)
  }

  const github =
    githubAvatarCdnUrl(trimmed, ACCOUNT_AVATAR_SIZE) ??
    githubLegacyAvatarUrl(trimmed, ACCOUNT_AVATAR_SIZE)
  if (github) return github

  const google = googleAvatarUrl(trimmed)
  if (google) return google

  const gravatar = gravatarAvatarUrl(trimmed, ACCOUNT_AVATAR_SIZE)
  if (gravatar) return gravatar

  const url = URL.parse(trimmed)
  const service = parseServiceBase(base)
  if (!url || !service) return null
  return isUploadedAvatar(url, service) ? url.href : null
}

/** 将相对路径头像地址安全补全为账号服务 `base` 下的绝对地址，并严格校验路径白名单。 */
function resolveRelativeUploadedAvatar(relativePath: string, base: string): string | null {
  // 拒绝反斜杠，避免 WHATWG URL 将 "/\\evil.com/..." 归一化为跨站主机地址。
  if (relativePath.includes('\\')) return null
  const service = parseServiceBase(base)
  if (!service) return null

  const prefix = service.pathname.replace(/\/+$/, '')
  const baseWithSlash = `${service.origin}${prefix}/`

  if (relativePath.startsWith('/')) {
    const direct = URL.parse(relativePath, `${service.origin}/`)
    if (direct && isUploadedAvatar(direct, service)) return direct.href
    // 若账号服务部署在子路径下（如 https://example.com/kettu）而接口返回根相对路径 /api/v1/avatars/...，则挂到子路径下补全。
    if (prefix) {
      const underPrefix = URL.parse(relativePath.slice(1), baseWithSlash)
      if (underPrefix && isUploadedAvatar(underPrefix, service)) return underPrefix.href
    }
    return null
  }

  const resolved = URL.parse(relativePath, baseWithSlash)
  return resolved && isUploadedAvatar(resolved, service) ? resolved.href : null
}

// 仅接受与账号服务同源（或官方 www.kettu.sh / kettu.sh 等价域）的上传头像路径；明文 http 仅限本地开发 base。
function isUploadedAvatar(url: URL, service: URL): boolean {
  if (url.username || url.password || url.search || url.hash) return false
  if (url.origin !== service.origin && !isOfficialAccountOrigin(url, service)) return false
  const prefix = service.pathname.replace(/\/+$/, '')
  return (
    url.pathname.startsWith(prefix) && UPLOADED_AVATAR_PATH.test(url.pathname.slice(prefix.length))
  )
}

/** 校验 30x 重定向前后的协议与信任边界，防止协议降级与跨边界 SSRF。 */
function isAllowedRedirectBoundary(source: URL, target: URL): boolean {
  if (target.username || target.password) return false
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return false
  // 严禁从 HTTPS 降级跳转到 HTTP。
  if (source.protocol === 'https:' && target.protocol !== 'https:') return false
  // 明文 HTTP（仅开发环境本地账号服务）禁止跨源跳转到其他 HTTP 地址。
  if (target.protocol === 'http:' && target.origin !== source.origin) return false

  if (source.host === GITHUB_WEB_HOST || source.host === GITHUB_AVATAR_HOST) {
    return target.host === GITHUB_AVATAR_HOST || target.host === GITHUB_WEB_HOST
  }
  if (GRAVATAR_HOSTS.has(source.host)) {
    return GRAVATAR_HOSTS.has(target.host)
  }
  if (GOOGLE_AVATAR_HOST.test(source.host)) {
    return GOOGLE_AVATAR_HOST.test(target.host)
  }
  // 账号服务自身允许跳转到受白名单校验通过的同源/官方路径或 HTTPS 白名单头像主机。
  return true
}

export class Avatars {
  private readonly pictures = new Map<string, string>()
  /** 失败与 404 退避缓存：键为规范化后的请求 URL，值为过期时间戳（ms）。 */
  private readonly failures = new Map<string, number>()
  private readonly loads = new Map<
    string,
    { promise: Promise<string | null>; abort: AbortController }
  >()

  constructor(
    private readonly fetch: AvatarFetch,
    private readonly requestUrl: (raw: string) => string | null = avatarRequestUrl,
    private readonly now: () => number = Date.now,
  ) {}

  /** 加载头像并返回 data: URL；地址非法、未找到或拉取失败时返回 null（绝不写入空图缓存）。 */
  load(raw: string, options?: AvatarLoadOptions): Promise<string | null> {
    const url = this.requestUrl(raw)
    if (!url) return Promise.resolve(null)
    const picture = this.pictures.get(url)
    if (picture) {
      // 命中成功缓存时刷新 LRU 位置。
      this.pictures.delete(url)
      this.pictures.set(url, picture)
      return Promise.resolve(picture)
    }
    if (options?.bypassFailureCache) {
      this.failures.delete(url)
    } else {
      const expiresAt = this.failures.get(url)
      if (expiresAt !== undefined) {
        if (this.now() < expiresAt) return Promise.resolve(null)
        this.failures.delete(url)
      }
    }
    const existing = this.loads.get(url)
    if (existing) return existing.promise
    const abort = new AbortController()
    const entry: { promise: Promise<string | null>; abort: AbortController } = {
      promise: Promise.resolve(null),
      abort,
    }
    entry.promise = this.read(url, abort.signal).finally(() => {
      if (this.loads.get(url) === entry) this.loads.delete(url)
    })
    this.loads.set(url, entry)
    return entry.promise
  }

  /**
   * 清理失败/404 退避缓存并中止正在进行的旧拉取请求（例如刷新账号恢复、重连或切换代理时调用），
   * 确保新请求立即发起而不受旧失败缓存或挂起请求阻塞。
   */
  resetRetryState(): void {
    this.failures.clear()
    const pending = [...this.loads.values()]
    this.loads.clear()
    for (const entry of pending) {
      entry.abort.abort()
    }
  }

  private rememberFailure(url: string, ttlMs: number): void {
    this.failures.delete(url)
    this.failures.set(url, this.now() + ttlMs)
    while (this.failures.size > FAILURE_CACHE_SIZE) {
      const oldest = this.failures.keys().next().value
      if (oldest === undefined) break
      this.failures.delete(oldest)
    }
  }

  /** 手动校验 30x 重定向目标：要求目标位于当前实例白名单内且满足协议与跳转边界约束。 */
  private resolveRedirectTarget(sourceUrl: string, location: string): string | null {
    const source = URL.parse(sourceUrl)
    const target = URL.parse(location.trim(), sourceUrl)
    if (!source || !target || !isAllowedRedirectBoundary(source, target)) return null
    const normalized = this.requestUrl(target.href)
    if (!normalized) return null
    const parsedNormalized = URL.parse(normalized)
    if (!parsedNormalized || !isAllowedRedirectBoundary(source, parsedNormalized)) return null
    return normalized
  }

  private async fetchResponse(url: string, signal: AbortSignal): Promise<Response | null> {
    let currentUrl = url
    const visited = new Set<string>([currentUrl])

    for (let redirects = 0; ; redirects++) {
      // 始终手动处理 30x 跳转，确保每一跳都经过白名单与防 SSRF 校验。
      const response = await this.fetch(currentUrl, { redirect: 'manual', signal })
      if (!REDIRECT_STATUSES.has(response.status)) return response

      const location = response.headers.get('location')
      void response.body?.cancel()

      if (redirects >= MAX_AVATAR_REDIRECTS) {
        log.warn(`Avatar redirect limit (${MAX_AVATAR_REDIRECTS}) exceeded for ${url}`)
        return null
      }
      if (!location) {
        log.warn(`${currentUrl} redirected (${response.status}) without a location`)
        return null
      }
      const nextUrl = this.resolveRedirectTarget(currentUrl, location)
      if (!nextUrl) {
        log.warn(`Blocked avatar redirect from ${currentUrl}`)
        return null
      }
      if (visited.has(nextUrl)) {
        log.warn(`Blocked avatar redirect loop from ${currentUrl}`)
        return null
      }
      visited.add(nextUrl)
      currentUrl = nextUrl
    }
  }

  private async read(url: string, resetSignal: AbortSignal): Promise<string | null> {
    try {
      const response = await this.fetchResponse(
        url,
        AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), resetSignal]),
      )
      if (!response) {
        if (!resetSignal.aborted) this.rememberFailure(url, AVATAR_FAILURE_TTL_MS)
        return null
      }
      if (response.status === 404) {
        void response.body?.cancel()
        if (!resetSignal.aborted) this.rememberFailure(url, AVATAR_MISS_TTL_MS)
        return null
      }
      const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
      if (!response.ok || !TYPES.has(type)) {
        void response.body?.cancel()
        log.warn(`${url} answered ${response.status} ${type || 'without a type'}`)
        if (!resetSignal.aborted) this.rememberFailure(url, AVATAR_FAILURE_TTL_MS)
        return null
      }
      const bytes = await readBody(response, MAX_AVATAR_BYTES)
      if (!bytes || bytes.length === 0) {
        log.warn(
          bytes
            ? `${url} returned an empty avatar body`
            : `${url} is larger than ${MAX_AVATAR_BYTES} bytes`,
        )
        if (!resetSignal.aborted) this.rememberFailure(url, AVATAR_FAILURE_TTL_MS)
        return null
      }
      const picture = `data:${type};base64,${bytes.toString('base64')}`
      this.failures.delete(url)
      this.pictures.delete(url)
      this.pictures.set(url, picture)
      while (this.pictures.size > CACHE_SIZE) {
        const oldest = this.pictures.keys().next().value
        if (oldest === undefined) break
        this.pictures.delete(oldest)
      }
      return picture
    } catch (error) {
      if (!resetSignal.aborted) {
        log.warn(`Could not read ${url}: ${describeError(error)}`)
        this.rememberFailure(url, AVATAR_FAILURE_TTL_MS)
      }
      return null
    }
  }
}
