import { gzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { CardImageProxy } from './plugin-runtime/card-images'
import type { BinaryHttpRequest, BinaryHttpResponse } from './plugin-runtime/network'
import { isPreviewableWebUrl, parseWebMeta, WebPreviewService } from './web-preview'

const PNG_BASE = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

function pngOf(width: number, height: number): Buffer {
  const buf = Buffer.from(PNG_BASE)
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

describe('isPreviewableWebUrl', () => {
  it('accepts public http and https URLs on default ports', () => {
    expect(isPreviewableWebUrl('https://developer.mozilla.org/en-US/docs/Web')).not.toBeNull()
    expect(isPreviewableWebUrl('http://example.com/post')).not.toBeNull()
    expect(isPreviewableWebUrl('https://example.com:443/post')).not.toBeNull()
  })

  it.each([
    'http://localhost:3000/app',
    'http://127.0.0.1/admin',
    'http://10.0.0.5/internal',
    'http://169.254.169.254/latest/meta-data',
    'https://service.local/docs',
    'https://intranet.internal/home',
    'https://user:pass@example.com/secret',
    'https://example.com:8443/private',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://8.8.8.8/',
  ])('rejects %s', (url) => {
    expect(isPreviewableWebUrl(url)).toBeNull()
  })
})

describe('parseWebMeta', () => {
  it('extracts Open Graph fields, resolves relative images and decodes entities', () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Fallback &amp; Title</title>
          <meta property="og:title" content="Open Graph &amp; Meta &#39;Guide&#39;" />
          <meta property="og:description" content="Learn &lt;meta&gt; tags &mdash; fast." />
          <meta property="og:site_name" content="MDN Web Docs" />
          <meta property="og:image" content="/assets/cover.png" />
          <meta property="og:type" content="article" />
          <meta name="twitter:card" content="summary_large_image" />
          <link rel="icon" href="/favicon.png" />
        </head>
        <body><p>Hello</p></body>
      </html>`
    expect(parseWebMeta(html, 'https://developer.mozilla.org/docs/og')).toEqual({
      title: "Open Graph & Meta 'Guide'",
      description: 'Learn <meta> tags — fast.',
      siteName: 'MDN Web Docs',
      image: 'https://developer.mozilla.org/assets/cover.png',
      favicon: 'https://developer.mozilla.org/favicon.png',
      type: 'article',
      twitterCard: 'summary_large_image',
    })
  })

  it('rejects empty titles and bot challenge pages', () => {
    expect(parseWebMeta('<html><head></head></html>', 'https://example.com')).toBeNull()
    expect(
      parseWebMeta(
        '<html><head><title>Just a moment...</title></head></html>',
        'https://example.com',
      ),
    ).toBeNull()
  })
})

describe('WebPreviewService', () => {
  it('builds media-banner for wide OG images, media-row for square thumbs, and falls back cleanly on errors', async () => {
    const transport = vi.fn(async (req: BinaryHttpRequest): Promise<BinaryHttpResponse> => {
      if (req.url.pathname === '/article') {
        const html = `<html><head>
          <meta property="og:title" content="Kettu Release Notes" />
          <meta property="og:description" content="Structured LinkCard templates." />
          <meta property="og:site_name" content="Kettu Blog" />
          <meta property="og:image" content="https://example.com/banner.png" />
          <meta property="og:type" content="article" />
          <link rel="icon" href="https://example.com/icon.png" />
        </head></html>`
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' },
          body: gzipSync(Buffer.from(html)),
        }
      }
      if (req.url.pathname === '/compact') {
        const html = `<html><head>
          <title>Compact Page</title>
          <meta name="description" content="Square thumbnail preview." />
          <meta property="og:image" content="https://example.com/thumb.png" />
        </head></html>`
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: Buffer.from(html),
        }
      }
      if (req.url.pathname === '/banner.png') {
        return { status: 200, headers: { 'content-type': 'image/png' }, body: pngOf(640, 360) }
      }
      if (req.url.pathname === '/thumb.png') {
        return { status: 200, headers: { 'content-type': 'image/png' }, body: pngOf(120, 120) }
      }
      if (req.url.pathname === '/icon.png') {
        return { status: 200, headers: { 'content-type': 'image/png' }, body: pngOf(32, 32) }
      }
      if (req.url.pathname === '/to-private') {
        return {
          status: 302,
          headers: { location: 'http://127.0.0.1/secret' },
          body: Buffer.alloc(0),
        }
      }
      if (req.url.pathname === '/json') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from('{"ok":true}'),
        }
      }
      return { status: 404, headers: { 'content-type': 'text/html' }, body: Buffer.from('404') }
    })

    const images = new CardImageProxy({ transport, publicTransport: transport })
    const service = new WebPreviewService({ transport, images, log: () => {} })

    const banner = await service.preview('https://example.com/article')
    expect(banner.ok).toBe(true)
    if (banner.ok) {
      expect(banner.card.template).toBe('media-banner')
      expect(banner.card.label).toBe('example.com')
      expect(banner.card.end).toBe('Article')
      expect(banner.card.title).toBe('Kettu Release Notes')
      expect(banner.card.body).toBe('Structured LinkCard templates.')
      expect(banner.card.media?.src.startsWith('data:image/png;base64,')).toBe(true)
      expect(banner.card.footer?.text).toBe('Kettu Blog')
      expect(banner.card.footer?.secondary).toBe('example.com')
      expect(banner.card.footer?.image?.startsWith('data:image/png;base64,')).toBe(true)
    }

    const compact = await service.preview('https://example.com/compact')
    expect(compact.ok).toBe(true)
    if (compact.ok) {
      expect(compact.card.template).toBe('media-row')
      expect(compact.card.title).toBe('Compact Page')
      expect(compact.card.media?.src.startsWith('data:image/png;base64,')).toBe(true)
    }

    // Redirect to loopback, non-HTML, 404 and private URLs all cleanly return `{ ok: false }`.
    expect(await service.preview('https://example.com/to-private')).toEqual({ ok: false })
    expect(await service.preview('https://example.com/json')).toEqual({ ok: false })
    expect(await service.preview('https://example.com/missing')).toEqual({ ok: false })
    expect(await service.preview('http://localhost:3000')).toEqual({ ok: false })
  })

  it('extracts metadata from truncated gzip streams of large pages', async () => {
    const hugeBody = '<p>' + 'abcdefghij'.repeat(80_000) + '</p>'
    const fullHtml = `<html><head><title>Large Page</title><meta property="og:title" content="Truncated Gzip Works" /></head><body>${hugeBody}</body></html>`
    const gzipped = gzipSync(Buffer.from(fullHtml))
    const prefix = gzipped.subarray(0, 1024)
    const transport = vi.fn(async (): Promise<BinaryHttpResponse> => ({
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' },
      body: prefix,
      truncated: true,
    }))
    const images = new CardImageProxy({ transport, publicTransport: transport })
    const service = new WebPreviewService({ transport, images, log: () => {} })
    const res = await service.preview('https://example.com/large')
    expect(res).toMatchObject({
      ok: true,
      card: { title: 'Truncated Gzip Works', label: 'example.com' },
    })
  })
})
