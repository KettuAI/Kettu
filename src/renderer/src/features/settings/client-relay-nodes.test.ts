import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import enSettings from '@shared/locales/en/settings.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import type { ClientRelayNodes } from '@shared/remote/hosts'

vi.mock('@renderer/lib/platform', () => ({
  hasBand: false,
  isMac: false,
  isRelayPage: false,
  isWeb: true,
  platform: 'web',
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, params?: Record<string, unknown>) => translate(key, params),
      i18n: { language: 'en' },
    }),
  }
})

import { ClientRelayNodesCard, ClientRelayNodesSummary } from './client-relay-nodes'
import { officialRelayPreference, summarizeOfficialRelay } from './relay-ui-model'
import {
  RELAY_LATENCY_LOW_MAX_MS,
  RELAY_LATENCY_MEDIUM_MAX_MS,
  relayLatencyTier,
} from './relay-latency'

function lookup(catalog: Record<string, unknown>, key: string): string {
  const clean = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
  const found = clean.split('.').reduce<unknown>((cur, part) => {
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
      return (cur as Record<string, unknown>)[part]
    }
    return undefined
  }, catalog)
  return typeof found === 'string' ? found : key
}

function translate(key: string, params?: Record<string, unknown>): string {
  const template = lookup(enSettings as Record<string, unknown>, key)
  if (!params) return template
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
    params[name] !== undefined ? String(params[name]) : `{{${name}}}`,
  )
}

function extractRow(html: string, label: string): string {
  const items = html.match(/<li class="k-relay-node-item">[\s\S]*?<\/li>/g) ?? []
  const row = items.find((item) => item.includes(`>${label}<`))
  expect(row, `expected relay node row for "${label}"`).toBeDefined()
  return row!
}

describe('relayLatencyTier', () => {
  it('exposes the 100 ms and 250 ms thresholds', () => {
    expect(RELAY_LATENCY_LOW_MAX_MS).toBe(100)
    expect(RELAY_LATENCY_MEDIUM_MAX_MS).toBe(250)
  })

  it('classifies low, medium, and high thresholds including rounding boundaries', () => {
    expect(relayLatencyTier(0)).toBe('low')
    expect(relayLatencyTier(-0)).toBe('low')
    expect(relayLatencyTier(32)).toBe('low')
    expect(relayLatencyTier(99)).toBe('low')
    expect(relayLatencyTier(99.4)).toBe('low')

    expect(relayLatencyTier(99.5)).toBe('medium')
    expect(relayLatencyTier(100)).toBe('medium')
    expect(relayLatencyTier(180)).toBe('medium')
    expect(relayLatencyTier(250)).toBe('medium')
    expect(relayLatencyTier(250.4)).toBe('medium')

    expect(relayLatencyTier(250.5)).toBe('high')
    expect(relayLatencyTier(251)).toBe('high')
    expect(relayLatencyTier(381)).toBe('high')
  })

  it('returns null for unmeasured or invalid values', () => {
    expect(relayLatencyTier(null)).toBeNull()
    expect(relayLatencyTier(undefined)).toBeNull()
    expect(relayLatencyTier(Number.NaN)).toBeNull()
    expect(relayLatencyTier(Number.POSITIVE_INFINITY)).toBeNull()
    expect(relayLatencyTier(Number.NEGATIVE_INFINITY)).toBeNull()
    expect(relayLatencyTier(-1)).toBeNull()
    expect(relayLatencyTier(-0.1)).toBeNull()
  })
})

describe('official-only relay preference helpers and compact summary', () => {
  it('normalizes legacy own-relay global preferences back to auto', () => {
    expect(officialRelayPreference('auto')).toBe('auto')
    expect(officialRelayPreference('official:sh-1')).toBe('official:sh-1')
    expect(officialRelayPreference('own:https://relay.example.com')).toBe('auto')
    expect(officialRelayPreference('invalid')).toBe('auto')
  })

  it('summarizes active or fastest official region in automatic mode and pinned region in manual mode', () => {
    const nodes: ClientRelayNodes = {
      preference: 'auto',
      own: [{ origin: 'https://relay.home.example', rtt: 10, inUse: true }],
      official: [
        { id: 'bj-1', url: 'https://bj-1.relay.kettu.sh', name: 'Beijing', rtt: 37, inUse: false },
        { id: 'sh-1', url: 'https://sh-1.relay.kettu.sh', name: 'Shanghai', rtt: 16, inUse: false },
        {
          id: 'hk-1',
          url: 'https://hk-1.relay.kettu.sh',
          name: 'Hong Kong',
          rtt: 311,
          inUse: false,
        },
      ],
    }

    // Automatic picks fastest measured official node when none is currently inUse.
    expect(summarizeOfficialRelay(nodes)).toEqual({
      mode: 'auto',
      activePreference: 'auto',
      activeNode: nodes.official[1],
    })

    // Automatic prefers whichever official node is actively inUse.
    const withInUse: ClientRelayNodes = {
      ...nodes,
      official: [nodes.official[0]!, nodes.official[1]!, { ...nodes.official[2]!, inUse: true }],
    }
    expect(summarizeOfficialRelay(withInUse).activeNode?.id).toBe('hk-1')

    // Manual official region pins to that region.
    expect(summarizeOfficialRelay(nodes, 'official:bj-1')).toEqual({
      mode: 'manual',
      activePreference: 'official:bj-1',
      activeNode: nodes.official[0],
    })

    // Legacy own-relay global preference falls back cleanly to automatic official routing.
    expect(summarizeOfficialRelay(nodes, 'own:https://relay.home.example').mode).toBe('auto')
  })

  it('renders a single compact summary row with probe and Change region trigger and never leaks official domains or own relays', () => {
    const nodes: ClientRelayNodes = {
      preference: 'auto',
      own: [{ origin: 'https://relay.home.example', rtt: 14, inUse: true }],
      official: [
        { id: 'sh-1', url: 'https://sh-1.relay.kettu.sh', name: 'Shanghai', rtt: 16, inUse: true },
        { id: 'bj-1', url: 'https://bj-1.relay.kettu.sh', name: 'Beijing', rtt: 37, inUse: false },
      ],
    }

    const html = renderToStaticMarkup(
      createElement(ClientRelayNodesSummary, {
        nodes,
        onSelect: () => {},
        onMeasure: async () => {},
      }),
    )

    expect(html).toContain('Automatic')
    expect(html).toContain('Shanghai')
    expect(html).toContain('16 ms')
    expect(html).toContain('Test speeds')
    expect(html).toContain('Change region…')
    // Outbound routing description is rendered and wraps instead of truncating mid-sentence.
    expect(html).toContain('data-wrap=""')
    expect(html).toContain(
      lookup(enSettings as Record<string, unknown>, 'hosts.relayNodes.description'),
    )
    expect(html).toContain('connecting to other computers')
    // Must stay a compact 1-row summary (no inline radio list rendered before opening the modal).
    expect(html).not.toContain('role="radiogroup"')
    // Must never leak official hostnames/IPs or mix in own relays.
    expect(html).not.toContain('sh-1.relay.kettu.sh')
    expect(html).not.toContain('bj-1.relay.kettu.sh')
    expect(html).not.toContain('relay.home.example')
  })
})

describe('ClientRelayNodesCard official-only radio list and latency coloring', () => {
  it('excludes own relays completely, shows Automatic (Recommended), and colors only official RTT values', () => {
    const nodes: ClientRelayNodes = {
      preference: 'auto',
      own: [
        {
          origin: 'https://relay.example.com',
          rtt: 180,
          inUse: false,
        },
        {
          origin: 'https://slow-own.example.com',
          rtt: 320,
          inUse: true,
        },
      ],
      official: [
        {
          id: 'bj-1',
          url: 'https://bj-1.relay.kettu.sh',
          name: 'Beijing',
          rtt: 32,
          inUse: true,
        },
        {
          id: 'gz-1',
          url: 'https://gz-1.relay.kettu.sh',
          name: 'Guangzhou',
          rtt: 46,
          inUse: false,
        },
        {
          id: 'tyo-1',
          url: 'https://tyo-1.relay.kettu.sh',
          name: 'Tokyo',
          rtt: 150,
          inUse: false,
        },
        {
          id: 'hk-1',
          url: 'https://hk-1.relay.kettu.sh',
          name: 'Hong Kong',
          rtt: 305,
          inUse: false,
        },
        {
          id: 'sg-1',
          url: 'https://sg-1.relay.kettu.sh',
          name: 'Singapore',
          rtt: null,
          inUse: false,
        },
        {
          id: 'eu-1',
          url: 'https://eu-1.relay.kettu.sh',
          name: 'Frankfurt',
          rtt: null,
          inUse: true,
        },
        {
          id: 'us-1',
          url: 'https://us-1.relay.kettu.sh',
          name: 'Los Angeles',
          rtt: 320,
          inUse: true,
        },
      ],
    }

    const html = renderToStaticMarkup(
      createElement(ClientRelayNodesCard, { nodes, onSelect: () => {} }),
    )

    // Automatic row carries Recommended pill.
    const autoRow = extractRow(html, 'Automatic')
    expect(autoRow).toContain('Recommended')
    expect(autoRow).toContain('aria-checked="true"')

    // Own relays must NEVER appear in the global official relay radio list.
    expect(html).not.toContain('relay.example.com')
    expect(html).not.toContain('slow-own.example.com')

    // Official raw hostnames must NEVER leak into the UI.
    expect(html).not.toContain('bj-1.relay.kettu.sh')
    expect(html).not.toContain('gz-1.relay.kettu.sh')
    expect(html).not.toContain('hk-1.relay.kettu.sh')

    // In use with low latency: green status indicator (data-tone="ok") + low latency tier on ms only.
    const beijing = extractRow(html, 'Beijing')
    expect(beijing).toContain('<span class="ui-ss-badge" data-tone="ok">')
    expect(beijing).toContain('In use')
    expect(beijing).toContain(
      '<span class="k-num k-relay-node__latency" data-latency-tier="low">32 ms</span>',
    )

    // In use with high latency: connection pill stays green (data-tone="ok"), latency value is red (high).
    const losAngeles = extractRow(html, 'Los Angeles')
    expect(losAngeles).toContain('<span class="ui-ss-badge" data-tone="ok">')
    expect(losAngeles).toContain('In use')
    expect(losAngeles).toContain(
      '<span class="k-num k-relay-node__latency" data-latency-tier="high">320 ms</span>',
    )

    // Standby with low latency: pill stays neutral (no data-tone), latency value is green (low).
    const guangzhou = extractRow(html, 'Guangzhou')
    expect(guangzhou).toContain('<span class="ui-ss-badge">')
    expect(guangzhou).not.toContain('data-tone=')
    expect(guangzhou).toContain('Standing by')
    expect(guangzhou).toContain(
      '<span class="k-num k-relay-node__latency" data-latency-tier="low">46 ms</span>',
    )

    // Standby with medium latency: pill stays neutral, latency value is amber (medium).
    const tokyo = extractRow(html, 'Tokyo')
    expect(tokyo).toContain('<span class="ui-ss-badge">')
    expect(tokyo).not.toContain('data-tone=')
    expect(tokyo).toContain(
      '<span class="k-num k-relay-node__latency" data-latency-tier="medium">150 ms</span>',
    )

    // Standby with high latency: pill stays neutral, latency value is red (high).
    const hongKong = extractRow(html, 'Hong Kong')
    expect(hongKong).toContain('<span class="ui-ss-badge">')
    expect(hongKong).not.toContain('data-tone=')
    expect(hongKong).toContain(
      '<span class="k-num k-relay-node__latency" data-latency-tier="high">305 ms</span>',
    )

    // Unmeasured Standby row stays completely neutral with no latency markup.
    const singapore = extractRow(html, 'Singapore')
    expect(singapore).toContain('<span class="ui-ss-badge">Standing by</span>')
    expect(singapore).not.toContain('data-latency-tier')
    expect(singapore).not.toContain('k-relay-node__latency')

    // Unmeasured In use row keeps its green connection status with no latency markup.
    const frankfurt = extractRow(html, 'Frankfurt')
    expect(frankfurt).toContain('<span class="ui-ss-badge" data-tone="ok">In use</span>')
    expect(frankfurt).not.toContain('data-latency-tier')
    expect(frankfurt).not.toContain('k-relay-node__latency')
  })

  it('treats invalid numeric RTT values as unmeasured and avoids negative zero', () => {
    const nodes: ClientRelayNodes = {
      preference: 'auto',
      own: [],
      official: [
        {
          id: 'nan-1',
          url: 'https://nan-1.relay.kettu.sh',
          name: 'Invalid',
          rtt: Number.NaN,
          inUse: false,
        },
        {
          id: 'zero-1',
          url: 'https://zero-1.relay.kettu.sh',
          name: 'Local',
          rtt: -0,
          inUse: false,
        },
      ],
    }

    const html = renderToStaticMarkup(
      createElement(ClientRelayNodesCard, { nodes, onSelect: () => {} }),
    )

    const invalid = extractRow(html, 'Invalid')
    expect(invalid).toContain('<span class="ui-ss-badge">Standing by</span>')
    expect(invalid).not.toContain('data-latency-tier')
    expect(invalid).not.toContain('NaN')

    const local = extractRow(html, 'Local')
    expect(local).toContain(
      '<span class="k-num k-relay-node__latency" data-latency-tier="low">0 ms</span>',
    )
    expect(local).not.toContain('-0 ms')
  })

  it('keeps en and zh-CN official relay modal and routing copy synchronized', () => {
    for (const locale of [
      enSettings as Record<string, unknown>,
      zhSettings as Record<string, unknown>,
    ]) {
      for (const key of [
        'hosts.relayNodes.group',
        'hosts.relayNodes.description',
        'hosts.relayNodes.changeRegion',
        'hosts.relayNodes.probing',
        'hosts.relayNodes.reprobe',
        'hosts.relayNodes.recommended',
        'hosts.relayNodes.modalTitle',
        'hosts.relayNodes.modalDescription',
        'hosts.relayNodes.modalPerHostNote',
        'remote.relay.regionsDescription',
        'remote.relay.regionsDescription_web',
      ]) {
        const resolved = lookup(locale, key)
        expect(resolved, `missing locale key "${key}"`).not.toBe(key)
        expect(resolved.trim().length).toBeGreaterThan(0)
      }
    }
  })

  it('binds latency tiers to semantic CSS tokens in affect.css', () => {
    const affectCss = readFileSync(resolve(__dirname, '../../styles/affect.css'), 'utf8')
    expect(affectCss).toMatch(
      /\.k-relay-node__latency\[data-latency-tier='low'\]\s*\{\s*color:\s*var\(--success\);\s*\}/,
    )
    expect(affectCss).toMatch(
      /\.k-relay-node__latency\[data-latency-tier='medium'\]\s*\{\s*color:\s*var\(--warning\);\s*\}/,
    )
    expect(affectCss).toMatch(
      /\.k-relay-node__latency\[data-latency-tier='high'\]\s*\{\s*color:\s*var\(--danger\);\s*\}/,
    )
  })
})
