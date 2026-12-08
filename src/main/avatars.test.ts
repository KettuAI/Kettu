import { describe, expect, it, vi } from 'vitest'
import { accountAvatarRequestUrl, Avatars } from './avatars'

const GOOGLE_AVATAR = 'https://lh3.googleusercontent.com/a/example'
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function pngResponse(): Response {
  return new Response(PNG_BYTES, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })
}

describe('Avatars.resetRetryState', () => {
  it('clears 404 miss cache so a subsequent load retries immediately', async () => {
    const fetcher = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(pngResponse())

    let now = 10_000
    const avatars = new Avatars(
      fetcher,
      (url) => accountAvatarRequestUrl(url, 'https://www.kettu.sh'),
      () => now,
    )

    // 首次返回 404 进入 10 分钟 miss 缓存。
    expect(await avatars.load(GOOGLE_AVATAR)).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(1)

    // 仍在 TTL 内直接命中 miss 缓存。
    now += 5_000
    expect(await avatars.load(GOOGLE_AVATAR)).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(1)

    // 代理切换调用 resetRetryState() 后清空 miss 缓存，立即重拉成功。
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

    const avatars = new Avatars(fetcher, (url) =>
      accountAvatarRequestUrl(url, 'https://www.kettu.sh'),
    )

    // 首次请求在旧代理上挂起。
    const firstLoad = avatars.load(GOOGLE_AVATAR)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(firstSignal?.aborted).toBe(false)

    // 切换代理重置挂起状态：旧请求被立刻中止，新请求不复用旧 Promise。
    avatars.resetRetryState()
    expect(firstSignal?.aborted).toBe(true)

    const secondPicture = await avatars.load(GOOGLE_AVATAR)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(secondPicture).toMatch(/^data:image\/png;base64,/)
    expect(await firstLoad).toBeNull()
  })
})
