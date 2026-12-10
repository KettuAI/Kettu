import { describe, expect, it } from 'vitest'
import { parseInlineCodeWebUrl } from '@shared/inline-code-url'
import { linkIconUrl, linkIconUrls } from './site-icons'

describe('site icon private-network privacy boundary', () => {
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
    'http://[fd00::1]:8080',
    'http://[fe80::1]',
    'http://nas.local:5000',
    'http://router.lan',
    'http://intranet',
    'http://mybox.internal',
    'http://8.8.8.8',
  ]

  it('never builds external favicon service URLs for private, LAN, IP, or intranet inline-code URLs', () => {
    for (const raw of privateInlineCodes) {
      const parsed = parseInlineCodeWebUrl(raw)
      expect(parsed, raw).not.toBeNull()
      expect(linkIconUrls(parsed!), `${raw} -> ${parsed}`).toEqual([])
      expect(linkIconUrl(parsed!), `${raw} -> ${parsed}`).toBeNull()
    }
  })

  it('resolves external favicon service URLs only for public ICANN domains', () => {
    const parsed = parseInlineCodeWebUrl('https://docs.example.com/guide')
    expect(parsed).toBe('https://docs.example.com/guide')
    expect(linkIconUrls(parsed!)).toEqual([
      'https://www.google.com/s2/favicons?domain=docs.example.com&sz=64',
      'https://www.google.com/s2/favicons?domain=example.com&sz=64',
    ])
  })
})
