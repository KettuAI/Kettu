import { describe, expect, it, vi } from 'vitest'
import {
  AVATAR_FAILURE_TTL_MS,
  AVATAR_MISS_TTL_MS,
  Avatars,
  MAX_AVATAR_BYTES,
  MAX_AVATAR_REDIRECTS,
  accountAvatarRequestUrl,
  avatarRequestUrl,
} from './avatars'

const ACCOUNT_BASE = 'https://www.kettu.sh'
const ACCOUNT_UUID = '11111111-1111-1111-1111-111111111111'
const FILE_HEX_1 = '0123456789abcdef0123456789abcdef'
const FILE_HEX_2 = 'fedcba9876543210fedcba9876543210'
const RELATIVE_UPLOADED_PATH = `/api/v1/avatars/${ACCOUNT_UUID}/${FILE_HEX_1}.png`
const ABSOLUTE_UPLOADED_URL = `${ACCOUNT_BASE}${RELATIVE_UPLOADED_PATH}`
const ABSOLUTE_UPLOADED_URL_2 = `${ACCOUNT_BASE}/api/v1/avatars/${ACCOUNT_UUID}/${FILE_HEX_2}.webp`
const GOOGLE_AVATAR = 'https://lh3.googleusercontent.com/a/example'
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function pngResponse(bytes: Uint8Array = PNG_BYTES): Response {
  const payload = new Uint8Array(bytes)
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })
}

function redirectResponse(location: string | null, status = 302): Response {
  const headers = new Headers()
  if (location !== null) headers.set('location', location)
  return new Response(null, { status, headers })
}

describe('accountAvatarRequestUrl', () => {
  it('resolves relative uploaded avatar paths against the account base URL', () => {
    expect(accountAvatarRequestUrl(RELATIVE_UPLOADED_PATH, ACCOUNT_BASE)).toBe(
      ABSOLUTE_UPLOADED_URL,
    )
    expect(
      accountAvatarRequestUrl(`  api/v1/avatars/${ACCOUNT_UUID}/${FILE_HEX_1}.jpg  `, ACCOUNT_BASE),
    ).toBe(`${ACCOUNT_BASE}/api/v1/avatars/${ACCOUNT_UUID}/${FILE_HEX_1}.jpg`)
    expect(
      accountAvatarRequestUrl(`./api/v1/avatars/${ACCOUNT_UUID}/${FILE_HEX_2}.jpeg`, ACCOUNT_BASE),
    ).toBe(`${ACCOUNT_BASE}/api/v1/avatars/${ACCOUNT_UUID}/${FILE_HEX_2}.jpeg`)

    // 账号服务部署在子路径下时，根相对路径与子路径相对路径均可正确补全。
    const subBase = 'https://example.com/kettu'
    expect(accountAvatarRequestUrl(RELATIVE_UPLOADED_PATH, subBase)).toBe(
      `https://example.com/kettu${RELATIVE_UPLOADED_PATH}`,
    )
    expect(accountAvatarRequestUrl(`/kettu${RELATIVE_UPLOADED_PATH}`, subBase)).toBe(
      `https://example.com/kettu${RELATIVE_UPLOADED_PATH}`,
    )
    expect(
      accountAvatarRequestUrl(`api/v1/avatars/${ACCOUNT_UUID}/${FILE_HEX_1}.webp`, `${subBase}/`),
    ).toBe(`https://example.com/kettu/api/v1/avatars/${ACCOUNT_UUID}/${FILE_HEX_1}.webp`)
  })

  it('accepts trusted third-party avatar hosts and official apex/www account origins', () => {
    expect(
      accountAvatarRequestUrl('https://avatars.githubusercontent.com/u/42?v=4', ACCOUNT_BASE),
    ).toBe('https://avatars.githubusercontent.com/u/42?v=4&s=96')
    expect(accountAvatarRequestUrl('https://github.com/octocat.png', ACCOUNT_BASE)).toBe(
      'https://github.com/octocat.png?size=96',
    )
    expect(accountAvatarRequestUrl('https://lh5.googleusercontent.com/a/photo', ACCOUNT_BASE)).toBe(
      'https://lh5.googleusercontent.com/a/photo',
    )
    expect(accountAvatarRequestUrl(`https://gravatar.com/avatar/${FILE_HEX_1}`, ACCOUNT_BASE)).toBe(
      `https://gravatar.com/avatar/${FILE_HEX_1}?s=96&d=404`,
    )
    expect(accountAvatarRequestUrl(`https://kettu.sh${RELATIVE_UPLOADED_PATH}`, ACCOUNT_BASE)).toBe(
      `https://kettu.sh${RELATIVE_UPLOADED_PATH}`,
    )
  })

  it('rejects untrusted hosts, protocol-relative URLs, path traversal, and invalid paths', () => {
    const invalidInputs = [
      '',
      '   ',
      `//evil.example${RELATIVE_UPLOADED_PATH}`,
      `//avatars.githubusercontent.com/u/1`,
      `/\\evil.example${RELATIVE_UPLOADED_PATH}`,
      '/api/v1/me',
      `/api/v1/avatars/${ACCOUNT_UUID}/../../etc/passwd`,
      `/api/v1/avatars/${ACCOUNT_UUID}/${FILE_HEX_1}.svg`,
      `${RELATIVE_UPLOADED_PATH}?download=1`,
      `${RELATIVE_UPLOADED_PATH}#frag`,
      `http://www.kettu.sh${RELATIVE_UPLOADED_PATH}`,
      `https://evil.kettu.sh${RELATIVE_UPLOADED_PATH}`,
      `https://user:pass@www.kettu.sh${RELATIVE_UPLOADED_PATH}`,
      'https://1.2.3.4.bc.googleusercontent.com/a/photo',
      'https://avatars.githubusercontent.com.evil.example/u/1',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:image/png;base64,iVBORw0KGgo=',
    ]

    for (const input of invalidInputs) {
      expect(accountAvatarRequestUrl(input, ACCOUNT_BASE), `should reject: ${input}`).toBeNull()
    }
  })
})

describe('Avatars redirect security and relative URL fetching', () => {
  it('loads a relative community avatar and follows safe 30x redirects within allowlisted hosts', async () => {
    const requested: Array<{ url: string; redirect: RequestInit['redirect'] }> = []
    const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async (url, init) => {
        requested.push({ url, redirect: init.redirect })
        if (url === ABSOLUTE_UPLOADED_URL) {
          return redirectResponse(`/api/v1/avatars/${ACCOUNT_UUID}/${FILE_HEX_2}.webp`, 301)
        }
        if (url === ABSOLUTE_UPLOADED_URL_2) {
          return redirectResponse('https://avatars.githubusercontent.com/u/101?v=4', 302)
        }
        return pngResponse()
      },
    )

    const avatars = new Avatars(fetcher, (url) => accountAvatarRequestUrl(url, ACCOUNT_BASE))
    const picture = await avatars.load(RELATIVE_UPLOADED_PATH)

    expect(picture).toMatch(/^data:image\/png;base64,/)
    expect(requested).toEqual([
      { url: ABSOLUTE_UPLOADED_URL, redirect: 'manual' },
      { url: ABSOLUTE_UPLOADED_URL_2, redirect: 'manual' },
      { url: 'https://avatars.githubusercontent.com/u/101?v=4&s=96', redirect: 'manual' },
    ])
  })

  it('follows trusted 30x redirects across Google and official apex/www hosts up to MAX_AVATAR_REDIRECTS', async () => {
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(redirectResponse('https://lh4.googleusercontent.com/a/hop-1', 302))
      .mockResolvedValueOnce(redirectResponse('https://lh5.googleusercontent.com/a/hop-2', 307))
      .mockResolvedValueOnce(redirectResponse('https://lh6.googleusercontent.com/a/hop-3', 308))
      .mockResolvedValueOnce(pngResponse())

    const avatars = new Avatars(fetcher, (url) => accountAvatarRequestUrl(url, ACCOUNT_BASE))
    const picture = await avatars.load(GOOGLE_AVATAR)

    expect(picture).toMatch(/^data:image\/png;base64,/)
    expect(fetcher).toHaveBeenCalledTimes(MAX_AVATAR_REDIRECTS + 1)

    // 官方裸域 301 重定向到 www 官方域应正常放行。
    const apexFetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(redirectResponse(ABSOLUTE_UPLOADED_URL, 301))
      .mockResolvedValueOnce(pngResponse())
    const apexAvatars = new Avatars(apexFetcher, (url) =>
      accountAvatarRequestUrl(url, ACCOUNT_BASE),
    )
    expect(await apexAvatars.load(`https://kettu.sh${RELATIVE_UPLOADED_PATH}`)).toMatch(
      /^data:image\/png;base64,/,
    )
    expect(apexFetcher).toHaveBeenCalledTimes(2)
  })

  it('blocks non-allowlisted redirects, SSRF targets, protocol downgrades, and cross-boundary hops', async () => {
    const blockedTargets = [
      'https://evil.example/steal.png',
      'http://127.0.0.1:8080/internal.png',
      'http://169.254.169.254/latest/meta-data',
      'http://lh3.googleusercontent.com/a/downgraded',
      'https://1.2.3.4.bc.googleusercontent.com/a/gce',
      'https://avatars.githubusercontent.com.evil.example/u/1',
      'file:///etc/passwd',
      'https://user:pass@lh4.googleusercontent.com/a/creds',
      // 第三方头像域名不允许跨边界重定向到账号服务本身。
      ABSOLUTE_UPLOADED_URL,
    ]

    for (const target of blockedTargets) {
      const fetcher = vi
        .fn<(url: string, init: RequestInit) => Promise<Response>>()
        .mockResolvedValueOnce(redirectResponse(target, 302))
      const avatars = new Avatars(fetcher, (url) => accountAvatarRequestUrl(url, ACCOUNT_BASE))

      expect(await avatars.load(GOOGLE_AVATAR), `should block redirect to ${target}`).toBeNull()
      // 跳转被拦截后绝不向非白名单目标发起第二次请求。
      expect(fetcher).toHaveBeenCalledTimes(1)
    }

    // 账号服务同源但非头像白名单路径的重定向也必须拦截。
    const nonAvatarPathFetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(redirectResponse('/api/v1/me', 302))
    const nonAvatarAvatars = new Avatars(nonAvatarPathFetcher, (url) =>
      accountAvatarRequestUrl(url, ACCOUNT_BASE),
    )
    expect(await nonAvatarAvatars.load(RELATIVE_UPLOADED_PATH)).toBeNull()
    expect(nonAvatarPathFetcher).toHaveBeenCalledTimes(1)
  })

  it('blocks redirect chains exceeding MAX_AVATAR_REDIRECTS, redirect loops, and missing locations', async () => {
    // 超过 MAX_AVATAR_REDIRECTS 次跳转被拦截。
    let hop = 0
    const tooManyHops = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
      hop += 1
      return redirectResponse(`https://lh4.googleusercontent.com/a/${hop}`, 302)
    })
    const avatars1 = new Avatars(tooManyHops, (url) => accountAvatarRequestUrl(url, ACCOUNT_BASE))
    expect(await avatars1.load(GOOGLE_AVATAR)).toBeNull()
    expect(tooManyHops).toHaveBeenCalledTimes(MAX_AVATAR_REDIRECTS + 1)

    // 重定向环路（A -> B -> A）在回到已访问 URL 时立即拦截。
    const loopFetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(redirectResponse('https://lh4.googleusercontent.com/a/loop', 302))
      .mockResolvedValueOnce(redirectResponse(GOOGLE_AVATAR, 302))
    const avatars2 = new Avatars(loopFetcher, (url) => accountAvatarRequestUrl(url, ACCOUNT_BASE))
    expect(await avatars2.load(GOOGLE_AVATAR)).toBeNull()
    expect(loopFetcher).toHaveBeenCalledTimes(2)

    // 缺少 Location 头的 302 立即拦截。
    const missingLocation = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(redirectResponse(null, 302))
    const avatars3 = new Avatars(missingLocation, (url) =>
      accountAvatarRequestUrl(url, ACCOUNT_BASE),
    )
    expect(await avatars3.load(GOOGLE_AVATAR)).toBeNull()
    expect(missingLocation).toHaveBeenCalledTimes(1)
  })

  it('keeps default Git/Gravatar avatarRequestUrl redirects working across GitHub and Gravatar hosts', async () => {
    const githubFetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(redirectResponse('https://avatars.githubusercontent.com/u/1?v=4', 302))
      .mockResolvedValueOnce(pngResponse())
    const gitAvatars = new Avatars(githubFetcher, avatarRequestUrl)
    expect(await gitAvatars.load('https://github.com/octocat.png')).toMatch(
      /^data:image\/png;base64,/,
    )
    expect(githubFetcher).toHaveBeenNthCalledWith(
      2,
      'https://avatars.githubusercontent.com/u/1?v=4&s=64',
      expect.objectContaining({ redirect: 'manual' }),
    )

    const gravatarFetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(
        redirectResponse(`https://secure.gravatar.com/avatar/${FILE_HEX_1}`, 301),
      )
      .mockResolvedValueOnce(pngResponse())
    const gravatarAvatars = new Avatars(gravatarFetcher, avatarRequestUrl)
    expect(await gravatarAvatars.load(`https://gravatar.com/avatar/${FILE_HEX_1}`)).toMatch(
      /^data:image\/png;base64,/,
    )
    expect(gravatarFetcher).toHaveBeenNthCalledWith(
      2,
      `https://secure.gravatar.com/avatar/${FILE_HEX_1}?s=64&d=404`,
      expect.objectContaining({ redirect: 'manual' }),
    )
  })
})

describe('Avatars size limits and failure backoff caching', () => {
  it('allows avatars up to 512KB (including >100KB) and rejects payloads over 512KB or empty bodies', async () => {
    expect(MAX_AVATAR_BYTES).toBe(512 * 1024)

    const exactLimitBytes = new Uint8Array(MAX_AVATAR_BYTES)
    exactLimitBytes.set(PNG_BYTES, 0)
    const overLimitBytes = new Uint8Array(MAX_AVATAR_BYTES + 1)
    overLimitBytes.set(PNG_BYTES, 0)

    let now = 50_000
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      // 1. 超过 512KB：拦截且不缓存空图。
      .mockResolvedValueOnce(pngResponse(overLimitBytes))
      // 2. 空响应体（0 字节）：拦截且不缓存空图。
      .mockResolvedValueOnce(pngResponse(new Uint8Array(0)))
      // 3. 恰好 512KB：放行并正确缓存。
      .mockResolvedValueOnce(pngResponse(exactLimitBytes))

    const avatars = new Avatars(
      fetcher,
      (url) => accountAvatarRequestUrl(url, ACCOUNT_BASE),
      () => now,
    )

    expect(await avatars.load(RELATIVE_UPLOADED_PATH)).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(1)

    // 短 TTL 过期后重试遇到 0 字节空响应体，同样拒绝且不永久缓存空图。
    now += AVATAR_FAILURE_TTL_MS
    expect(await avatars.load(RELATIVE_UPLOADED_PATH)).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(2)

    // 再次过期后重试拿到 512KB 合法头像，成功返回并写入成功缓存。
    now += AVATAR_FAILURE_TTL_MS
    const picture = await avatars.load(RELATIVE_UPLOADED_PATH)
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(picture).toMatch(/^data:image\/png;base64,/)
    expect(await avatars.load(RELATIVE_UPLOADED_PATH)).toBe(picture)
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('uses short TTL backoff on transient failures without permanently caching empty pictures', async () => {
    let now = 100_000
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(pngResponse())

    const avatars = new Avatars(
      fetcher,
      (url) => accountAvatarRequestUrl(url, ACCOUNT_BASE),
      () => now,
    )

    // 首次网络异常失败进入短 TTL 退避缓存。
    expect(await avatars.load(GOOGLE_AVATAR)).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(1)

    // 短 TTL 窗口内重复拉取命中退避缓存，不刷请求。
    now += AVATAR_FAILURE_TTL_MS - 1
    expect(await avatars.load(GOOGLE_AVATAR)).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(1)

    // 短 TTL 到期后自动重试；若再次遇到 503，重新进入短 TTL 退避。
    now += 1
    expect(await avatars.load(GOOGLE_AVATAR)).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(2)

    // 显式传 bypassFailureCache 可跳过退避立即重拉成功。
    const picture = await avatars.load(GOOGLE_AVATAR, { bypassFailureCache: true })
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(picture).toMatch(/^data:image\/png;base64,/)
  })
})

describe('Avatars.resetRetryState', () => {
  it('clears 404 miss and failure backoff cache so a subsequent load retries immediately', async () => {
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(pngResponse())

    let now = 10_000
    const avatars = new Avatars(
      fetcher,
      (url) => accountAvatarRequestUrl(url, ACCOUNT_BASE),
      () => now,
    )

    // 首次返回 404 进入 miss 缓存。
    expect(await avatars.load(GOOGLE_AVATAR)).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(1)

    // 仍在 404 TTL 内直接命中 miss 缓存。
    now += AVATAR_MISS_TTL_MS - 1
    expect(await avatars.load(GOOGLE_AVATAR)).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(1)

    // 代理切换或重连调用 resetRetryState() 后清空 miss 缓存，立即重拉成功。
    avatars.resetRetryState()
    const picture = await avatars.load(GOOGLE_AVATAR)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(picture).toMatch(/^data:image\/png;base64,/)
  })

  it('aborts hung in-flight requests and starts a fresh fetch on reload', async () => {
    let firstSignal: AbortSignal | undefined
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockImplementationOnce(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            firstSignal = init.signal ?? undefined
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'))
            })
          }),
      )
      .mockResolvedValueOnce(pngResponse())

    const avatars = new Avatars(fetcher, (url) => accountAvatarRequestUrl(url, ACCOUNT_BASE))

    // 首次请求在旧代理上挂起。
    const firstLoad = avatars.load(GOOGLE_AVATAR)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(firstSignal?.aborted).toBe(false)

    // 切换代理重置挂起状态：旧请求被立刻中止，新请求不复用旧 Promise 且不被误记为失败缓存。
    avatars.resetRetryState()
    expect(firstSignal?.aborted).toBe(true)

    const secondPicture = await avatars.load(GOOGLE_AVATAR)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(secondPicture).toMatch(/^data:image\/png;base64,/)
    expect(await firstLoad).toBeNull()
  })
})
