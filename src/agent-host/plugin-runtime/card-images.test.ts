import { describe, expect, it, vi } from 'vitest'
import { CardImageProxy, validateDataImageUrl, validateImageBytes } from './card-images'
import type { BinaryHttpRequest, BinaryHttpResponse } from './network'

// Minimal valid 1x1 PNG (67 bytes).
const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString('base64')}`

// Minimal valid 480x270 PNG header (just IHDR + magic bytes; iconType & iconSize only need the header).
function pngOf(width: number, height: number): Buffer {
  const buf = Buffer.from(PNG_1X1)
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

describe('card image byte and data URL validation', () => {
  it('accepts valid PNG data URLs and normalizes their MIME type', () => {
    const out = validateDataImageUrl(PNG_DATA_URL)
    expect(out).toEqual({ dataUrl: PNG_DATA_URL, width: 1, height: 1 })
    // Mislabelled JPEG header carrying real PNG bytes is normalized to image/png.
    const mislabelled = validateDataImageUrl(`data:image/jpeg;base64,${PNG_1X1.toString('base64')}`)
    expect(mislabelled?.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
  })

  it('rejects SVG, HTML, malformed base64 and oversized payloads', () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    )
    expect(validateDataImageUrl(`data:image/svg+xml;base64,${svg.toString('base64')}`)).toBeNull()
    expect(validateDataImageUrl(`data:image/png;base64,${svg.toString('base64')}`)).toBeNull()
    expect(validateDataImageUrl('data:image/png;base64,not!!base64')).toBeNull()
    expect(validateImageBytes(Buffer.alloc(0))).toBeNull()
    expect(validateImageBytes(PNG_1X1, 10)).toBeNull()
    expect(validateImageBytes(pngOf(5000, 100))).toBeNull()
  })
})

describe('CardImageProxy', () => {
  it('proxies authorized plugin https images, caches them, and strips unauthorized or redirected ones', async () => {
    const calls: string[] = []
    const transport = vi.fn(async (req: BinaryHttpRequest): Promise<BinaryHttpResponse> => {
      calls.push(req.url.href)
      if (req.url.pathname === '/ok.png') {
        return { status: 200, headers: { 'content-type': 'image/png' }, body: pngOf(64, 64) }
      }
      if (req.url.pathname === '/svg.png') {
        return {
          status: 200,
          headers: { 'content-type': 'image/png' },
          body: Buffer.from('<svg></svg>'),
        }
      }
      if (req.url.pathname === '/redirect') {
        return {
          status: 302,
          headers: { location: 'https://cdn.example.com/ok.png' },
          body: Buffer.alloc(0),
        }
      }
      return { status: 404, headers: {}, body: Buffer.alloc(0) }
    })

    const proxy = new CardImageProxy({ transport })
    const auth = {
      kind: 'plugin' as const,
      pluginId: 'p1',
      permissions: ['network:cdn.example.com'],
      customOrigins: [],
    }

    const ok = await proxy.resolve('https://cdn.example.com/ok.png', auth)
    expect(ok).toMatchObject({ width: 64, height: 64 })
    expect(ok?.dataUrl.startsWith('data:image/png;base64,')).toBe(true)

    // Second lookup hits the cache.
    const cached = await proxy.resolve('https://cdn.example.com/ok.png', auth)
    expect(cached).toEqual(ok)
    expect(calls).toEqual(['https://cdn.example.com/ok.png'])

    // Unauthorized domain is never fetched.
    expect(await proxy.resolve('https://evil.example.net/ok.png', auth)).toBeNull()
    // Loopback and http are never fetched for normal network:<domain> plugins.
    expect(await proxy.resolve('https://127.0.0.1/ok.png', auth)).toBeNull()
    expect(await proxy.resolve('http://cdn.example.com/ok.png', auth)).toBeNull()
    // Redirects are not followed for plugin requests.
    expect(await proxy.resolve('https://cdn.example.com/redirect', auth)).toBeNull()
    // SVG masquerading as PNG is rejected by magic bytes.
    expect(await proxy.resolve('https://cdn.example.com/svg.png', auth)).toBeNull()
    expect(calls).not.toContain('https://evil.example.net/ok.png')
  })

  it('follows public redirects only to public hosts and blocks private redirect targets', async () => {
    const seen: string[] = []
    const publicTransport = vi.fn(async (req: BinaryHttpRequest): Promise<BinaryHttpResponse> => {
      seen.push(req.url.href)
      if (req.url.pathname === '/to-public') {
        return {
          status: 301,
          headers: { location: 'https://img.example.com/banner.png' },
          body: Buffer.alloc(0),
        }
      }
      if (req.url.pathname === '/to-private') {
        return {
          status: 302,
          headers: { location: 'http://127.0.0.1/secret.png' },
          body: Buffer.alloc(0),
        }
      }
      return { status: 200, headers: { 'content-type': 'image/png' }, body: pngOf(640, 360) }
    })

    const proxy = new CardImageProxy({ transport: publicTransport, publicTransport })
    const banner = await proxy.resolve('https://example.com/to-public', { kind: 'public' })
    expect(banner).toMatchObject({ width: 640, height: 360 })

    expect(await proxy.resolve('https://example.com/to-private', { kind: 'public' })).toBeNull()
    expect(await proxy.resolve('http://169.254.169.254/latest', { kind: 'public' })).toBeNull()
    expect(await proxy.resolve('https://localhost/a.png', { kind: 'public' })).toBeNull()
    expect(await proxy.resolve('https://service.test/a.png', { kind: 'public' })).toBeNull()
    expect(seen).not.toContain('http://127.0.0.1/secret.png')
  })
})
