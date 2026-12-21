import { describe, expect, it } from 'vitest'
import {
  healthyProxyStatus,
  isAgentAffectedByProxyOutage,
  sameProxyHealthStatus,
  sanitizeProxyDisplayUrl,
  type ProxyHealthStatus,
} from './proxy-health'

describe('sanitizeProxyDisplayUrl', () => {
  it('strips embedded credentials, paths, queries, and fragments', () => {
    expect(sanitizeProxyDisplayUrl('http://alice:s3cr3t@127.0.0.1:7890/path?foo=1#bar')).toBe(
      'http://127.0.0.1:7890',
    )
    expect(sanitizeProxyDisplayUrl('https://token-only@proxy.example.com:8443/')).toBe(
      'https://proxy.example.com:8443',
    )
    expect(sanitizeProxyDisplayUrl('socks5h://user:pass@127.0.0.1:10808')).toBe(
      'socks5://127.0.0.1:10808',
    )
    expect(sanitizeProxyDisplayUrl('socks://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080')
    expect(sanitizeProxyDisplayUrl('socks4a://127.0.0.1:1080')).toBe('socks4://127.0.0.1:1080')
  })

  it('normalizes bare host:port and preserves IPv6 brackets', () => {
    expect(sanitizeProxyDisplayUrl('127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(sanitizeProxyDisplayUrl('http://[::1]:7890')).toBe('http://[::1]:7890')
  })

  it('returns null for empty, whitespace, or unsupported proxy schemes', () => {
    expect(sanitizeProxyDisplayUrl('')).toBeNull()
    expect(sanitizeProxyDisplayUrl('   ')).toBeNull()
    expect(sanitizeProxyDisplayUrl('http://127.0.0.1:7890 extra')).toBeNull()
    expect(sanitizeProxyDisplayUrl('ftp://127.0.0.1:21')).toBeNull()
    expect(sanitizeProxyDisplayUrl('file:///etc/passwd')).toBeNull()
    expect(sanitizeProxyDisplayUrl(null)).toBeNull()
  })
})

describe('isAgentAffectedByProxyOutage', () => {
  const globalOutage: ProxyHealthStatus = {
    state: 'unreachable',
    proxyUrl: 'http://127.0.0.1:7890',
    source: 'custom',
    scope: 'global',
    affectedAgents: [],
    errorCode: 'ECONNREFUSED',
    checkedAt: 1000,
  }

  it('returns false when proxy health is ok or missing', () => {
    expect(isAgentAffectedByProxyOutage('codex', null)).toBe(false)
    expect(isAgentAffectedByProxyOutage('codex', healthyProxyStatus(1000))).toBe(false)
  })

  it('suppresses agents following a broken global proxy but spares direct or separate custom proxies', () => {
    const settings = {
      proxy: { mode: 'custom' as const, url: 'http://127.0.0.1:7890', noProxy: '' },
      agentProxies: {
        codex: { mode: 'direct' as const },
        cursor: { mode: 'custom' as const, url: 'http://127.0.0.1:9999', noProxy: '' },
        grok: { mode: 'custom' as const, url: 'http://user:pw@127.0.0.1:7890', noProxy: '' },
      },
    }
    expect(isAgentAffectedByProxyOutage('claude-code', globalOutage, settings)).toBe(true)
    expect(isAgentAffectedByProxyOutage('codex', globalOutage, settings)).toBe(false)
    expect(isAgentAffectedByProxyOutage('cursor', globalOutage, settings)).toBe(false)
    expect(isAgentAffectedByProxyOutage('grok', globalOutage, settings)).toBe(true)
  })

  it('scopes per-agent custom outages strictly to affected agents', () => {
    const agentOutage: ProxyHealthStatus = {
      state: 'unreachable',
      proxyUrl: 'http://127.0.0.1:8899',
      source: 'agent-custom',
      scope: 'agent',
      affectedAgents: ['codex'],
      errorCode: 'ECONNREFUSED',
      checkedAt: 2000,
    }
    expect(isAgentAffectedByProxyOutage('codex', agentOutage)).toBe(true)
    expect(isAgentAffectedByProxyOutage('claude-code', agentOutage)).toBe(false)
  })
})

describe('sameProxyHealthStatus', () => {
  it('compares user-visible health fields regardless of checkedAt timestamp', () => {
    const a: ProxyHealthStatus = {
      state: 'unreachable',
      proxyUrl: 'http://127.0.0.1:7890',
      source: 'env',
      scope: 'global',
      affectedAgents: ['codex'],
      errorCode: 'ECONNREFUSED',
      checkedAt: 1000,
    }
    const b: ProxyHealthStatus = { ...a, checkedAt: 5000 }
    const c: ProxyHealthStatus = { ...a, errorCode: 'ETIMEDOUT' }
    expect(sameProxyHealthStatus(a, b)).toBe(true)
    expect(sameProxyHealthStatus(a, c)).toBe(false)
  })
})
