import { describe, expect, it, vi } from 'vitest'
import { parseInlineCodeWebUrl } from '@shared/inline-code-url'
import { isPreviewableWebUrl, WebPreviewService } from './web-preview'

describe('web preview private-network privacy boundary', () => {
  const privateInlineCodes = [
    'http://192.168.10.12',
    '192.168.10.12:8080',
    'http://10.0.0.5/admin',
    'http://172.16.0.1:9000',
    'http://127.0.0.1:4173',
    '127.0.0.1:4173',
    'http://localhost:5173',
    'localhost:3000',
    'http://app.localhost:3000',
    'http://[::1]:3000',
    '[::1]:3000',
    'http://[fd00::1]',
    'http://[fe80::1]:8080',
    'http://nas.local',
    'http://router.lan',
    'http://intranet/docs',
    'http://mybox.internal',
    'http://mybox.home.arpa',
    'http://service.test',
    'https://example.com:8443/custom-port',
  ]

  it('rejects private, loopback, IP literal, intranet, and non-default-port URLs from previewing', () => {
    for (const raw of privateInlineCodes) {
      const parsed = parseInlineCodeWebUrl(raw)
      expect(parsed, raw).not.toBeNull()
      expect(isPreviewableWebUrl(parsed!), `${raw} -> ${parsed}`).toBeNull()
    }
  })

  it('issues zero outbound transport requests for private and LAN inline-code URLs', async () => {
    const transport = vi.fn()
    const resolve = vi.fn()
    const service = new WebPreviewService({
      transport,
      images: { resolve },
      log: () => {},
    })

    for (const raw of privateInlineCodes) {
      const parsed = parseInlineCodeWebUrl(raw)!
      const result = await service.preview(parsed)
      expect(result, `${raw} -> ${parsed}`).toEqual({ ok: false })
    }

    expect(transport).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('allows ordinary public ICANN web URLs on default ports', () => {
    const url = parseInlineCodeWebUrl('https://example.com/docs')
    expect(url).toBe('https://example.com/docs')
    expect(isPreviewableWebUrl(url!)?.href).toBe('https://example.com/docs')
  })
})
