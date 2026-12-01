import { describe, expect, it, vi } from 'vitest'
import { accountAvatarRequestUrl, avatarRequestUrl, Avatars, type AvatarFetch } from './avatars'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)
const SAMPLE_SHA256 = '2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae'
const SAMPLE_MD5 = '55502f40dc8b7c769880b10874abc9d0'

function imageResponse(body: Buffer = TINY_PNG, type = 'image/png'): Response {
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: { 'content-type': type },
  })
}

describe('avatarRequestUrl', () => {
  it('accepts GitHub avatar CDN URLs and normalizes size to 64', () => {
    expect(avatarRequestUrl('https://avatars.githubusercontent.com/u/12345?s=40')).toBe(
      'https://avatars.githubusercontent.com/u/12345?s=64',
    )
    expect(avatarRequestUrl('https://avatars.githubusercontent.com/u/1?v=4')).toBe(
      'https://avatars.githubusercontent.com/u/1?v=4&s=64',
    )
  })

  it('accepts GitHub legacy username PNG URLs and strips extra query parameters', () => {
    expect(avatarRequestUrl('https://github.com/octocat.png?size=40&foo=bar#frag')).toBe(
      'https://github.com/octocat.png?size=64',
    )
    expect(avatarRequestUrl('https://github.com/a.png')).toBe('https://github.com/a.png?size=64')
    expect(avatarRequestUrl('https://github.com/user-name-1.png')).toBe(
      'https://github.com/user-name-1.png?size=64',
    )
  })

  it('accepts Gravatar SHA-256 and MD5 URLs and enforces d=404', () => {
    expect(
      avatarRequestUrl(`https://www.gravatar.com/avatar/${SAMPLE_SHA256.toUpperCase()}?s=40&d=404`),
    ).toBe(`https://www.gravatar.com/avatar/${SAMPLE_SHA256}?s=64&d=404`)
    expect(
      avatarRequestUrl(
        `https://gravatar.com/avatar/${SAMPLE_MD5}?s=20&d=https://evil.example/track.png`,
      ),
    ).toBe(`https://www.gravatar.com/avatar/${SAMPLE_MD5}?s=64&d=404`)
  })

  it('rejects untrusted hosts, insecure protocols, credentials, and invalid paths', () => {
    expect(avatarRequestUrl('http://avatars.githubusercontent.com/u/1')).toBeNull()
    expect(avatarRequestUrl('https://user:pass@avatars.githubusercontent.com/u/1')).toBeNull()
    expect(avatarRequestUrl('https://evil.example/avatar.png')).toBeNull()
    expect(avatarRequestUrl('https://github.com/org/repo.png')).toBeNull()
    expect(avatarRequestUrl('https://github.com/-bad.png')).toBeNull()
    expect(avatarRequestUrl('https://github.com/octocat')).toBeNull()
    expect(avatarRequestUrl('https://www.gravatar.com/avatar/not-a-hash?d=404')).toBeNull()
    expect(avatarRequestUrl('https://www.gravatar.com/avatar/1234?d=404')).toBeNull()
    expect(avatarRequestUrl('not-a-url')).toBeNull()
  })

  it('keeps accountAvatarRequestUrl scoped to GitHub CDN, Google, and uploaded avatars', () => {
    expect(
      accountAvatarRequestUrl('https://avatars.githubusercontent.com/u/1?s=40', 'https://kettu.sh'),
    ).toBe('https://avatars.githubusercontent.com/u/1?s=96')
    expect(
      accountAvatarRequestUrl(
        `https://www.gravatar.com/avatar/${SAMPLE_SHA256}?s=40&d=404`,
        'https://kettu.sh',
      ),
    ).toBeNull()
    expect(
      accountAvatarRequestUrl('https://github.com/octocat.png?size=40', 'https://kettu.sh'),
    ).toBeNull()
  })
})

describe('Avatars', () => {
  it('caches loaded images and deduplicates concurrent requests', async () => {
    const fetchMock = vi.fn<AvatarFetch>(async () => imageResponse())
    const avatars = new Avatars(fetchMock)

    const [a, b] = await Promise.all([
      avatars.load('https://avatars.githubusercontent.com/u/42?s=40'),
      avatars.load('https://avatars.githubusercontent.com/u/42?s=80'),
    ])
    expect(a).toBe(`data:image/png;base64,${TINY_PNG.toString('base64')}`)
    expect(b).toBe(a)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const c = await avatars.load('https://avatars.githubusercontent.com/u/42?s=40')
    expect(c).toBe(a)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('follows a single trusted redirect from github.com PNG to GitHub avatar CDN', async () => {
    const fetchMock = vi.fn<AvatarFetch>(async (url) => {
      if (url === 'https://github.com/octocat.png?size=64') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://avatars.githubusercontent.com/u/583231?v=4&s=64' },
        })
      }
      if (url === 'https://avatars.githubusercontent.com/u/583231?v=4&s=64') {
        return imageResponse()
      }
      return new Response(null, { status: 404 })
    })

    const avatars = new Avatars(fetchMock)
    const dataUrl = await avatars.load('https://github.com/octocat.png?size=40')
    expect(dataUrl).toBe(`data:image/png;base64,${TINY_PNG.toString('base64')}`)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe('manual')
    expect(fetchMock.mock.calls[1]?.[1]?.redirect).toBe('error')
  })

  it('rejects redirects to untrusted hosts', async () => {
    const fetchMock = vi.fn<AvatarFetch>(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/phish.png' },
      })
    })

    const avatars = new Avatars(fetchMock)
    const dataUrl = await avatars.load('https://github.com/octocat.png?size=40')
    expect(dataUrl).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('negative-caches 404 responses for the miss TTL and retries after expiry', async () => {
    let clock = 1_000_000
    const fetchMock = vi.fn<AvatarFetch>(async () => new Response(null, { status: 404 }))
    const avatars = new Avatars(fetchMock, avatarRequestUrl, () => clock)
    const url = `https://www.gravatar.com/avatar/${SAMPLE_SHA256}?s=40&d=404`

    expect(await avatars.load(url)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Still within the 404 negative-cache window.
    clock += 60_000
    expect(await avatars.load(url)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Past the 404 negative-cache TTL: retries and caches the picture on success.
    clock += 10 * 60_000
    fetchMock.mockResolvedValueOnce(imageResponse())
    expect(await avatars.load(url)).toBe(`data:image/png;base64,${TINY_PNG.toString('base64')}`)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not long-term negative-cache transient network failures', async () => {
    const fetchMock = vi
      .fn<AvatarFetch>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(imageResponse())
    const avatars = new Avatars(fetchMock)
    const url = 'https://avatars.githubusercontent.com/u/99?s=40'

    expect(await avatars.load(url)).toBeNull()
    expect(await avatars.load(url)).toBe(`data:image/png;base64,${TINY_PNG.toString('base64')}`)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
