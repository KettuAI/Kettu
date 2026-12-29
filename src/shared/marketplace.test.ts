import { describe, expect, it } from 'vitest'
import { displayTitle, serverName, type MarketServer } from './marketplace'

function keptServer(name: string): MarketServer {
  return {
    id: `manual:${name}`,
    name,
    title: name,
    source: 'manual',
    version: null,
    spec: {
      type: 'http',
      transport: 'streamable-http',
      url: 'https://example.com/mcp',
      headers: [],
    },
    agents: 'all',
    on: true,
  }
}

describe('displayTitle', () => {
  it('formats common technical acronyms and brand slugs cleanly', () => {
    expect(displayTitle('aspnet-core')).toBe('ASP.NET Core')
    expect(displayTitle('cf-cli')).toBe('CF CLI')
    expect(displayTitle('chatgpt-apps')).toBe('ChatGPT Apps')
    expect(displayTitle('gh-fix-ci')).toBe('gh fix CI')
    expect(displayTitle('oauth-helper')).toBe('OAuth helper')
    expect(displayTitle('nextjs-patterns')).toBe('Next.js patterns')
    expect(displayTitle('code-review')).toBe('Code review')
    expect(displayTitle('brand-guidelines')).toBe('Brand guidelines')
  })

  it('leaves already formatted or mixed-case titles untouched', () => {
    expect(displayTitle('GitHub Issues')).toBe('GitHub Issues')
    expect(displayTitle('Test-first feature')).toBe('Test-first feature')
  })
})

describe('serverName', () => {
  it('derives handles from title or vendor namespace when a registry id ends with /mcp or /mcp-server (#13474)', () => {
    expect(serverName('com.notion/mcp', [], 'Notion')).toBe('notion')
    expect(serverName('com.notion/mcp', [])).toBe('notion')
    expect(serverName('com.stripe/mcp', [keptServer('notion')], 'Stripe')).toBe('stripe')
    expect(serverName('com.supabase/mcp', [], 'Supabase MCP Server')).toBe('supabase')
    expect(serverName('com.gitlab/mcp', [], 'GitLab')).toBe('gitlab')
    expect(serverName('com.neon/mcp', [])).toBe('neon')
    expect(serverName('com.posthog/mcp', [])).toBe('posthog')
    expect(serverName('com.cloudflare.mcp/mcp', [], 'Cloudflare Docs')).toBe('cloudflare-docs')
    expect(serverName('com.cloudflare.mcp/mcp', [])).toBe('cloudflare')
    expect(serverName('com.figma.mcp/mcp', [])).toBe('figma')
    expect(serverName('com.canva.mcp/mcp', [])).toBe('canva')
    expect(serverName('com.paypal.mcp/mcp', [])).toBe('paypal')
    expect(serverName('io.sanity.www/mcp', [])).toBe('sanity')
    expect(serverName('io.github.miroapp/mcp-server', [], 'Miro')).toBe('miro')
    expect(serverName('io.github.miroapp/mcp-server', [])).toBe('miroapp')
    expect(serverName('io.github.mapbox/mcp-server', [], 'Mapbox')).toBe('mapbox')
    // Non-ASCII or generic fallback titles still fall back to the vendor namespace.
    expect(serverName('com.acme/mcp', [], 'MCP Server')).toBe('acme')
    expect(serverName('com.acme/mcp', [], '本地服务')).toBe('acme')
  })

  it('deduplicates collisions and keeps non-generic registry ids and reserved kettu handling intact', () => {
    expect(serverName('com.notion/mcp', [keptServer('notion')], 'Notion')).toBe('notion-2')
    expect(serverName('com.kettu/mcp', [], 'Kettu')).toBe('kettu-2')
    expect(serverName('io.github.github/github-mcp-server', [], 'GitHub')).toBe('github')
    expect(serverName('io.github.upstash/context7', [], 'Context7')).toBe('context7')
    expect(serverName('io.github.ChromeDevTools/chrome-devtools-mcp', [], 'Chrome DevTools')).toBe(
      'chrome-devtools',
    )
    expect(serverName('mcp', [])).toBe('mcp')
  })
})
