// Regression tests for #13474 (Marketplace UI <vendor>/mcp handle naming + Context popover
// rendering server.title) and #13478 (dark-mode start-page glow .kettu-pickup contrast using
// theme-aware --composer-ink instead of light-only --canvas-ink).

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import * as csstree from 'css-tree'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactSummary } from '@shared/artifacts'
import type { CatalogServer, MarketServer } from '@shared/marketplace'
import type { SessionMcpServer } from '@shared/mcp-insight'
import type { ListEdit } from '@shared/settings'
import type { SessionUsage } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { installServer } from '@renderer/features/marketplace/actions'
import { ContextButton } from '@renderer/features/session/composer/usage'
import { RecentArtifacts } from '@renderer/features/session/new-session/recent-artifacts'
import { applyLanguage } from '@renderer/lib/i18n'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import type { HostScope } from '@renderer/stores/host-scope'
import tokensCss from '@renderer/styles/tokens.css?raw'

const origAgents = window.kettu.agents

beforeEach(() => {
  applyLanguage('en')
})

afterEach(() => {
  cleanup()
  useArtifactsStore.setState({ list: null, deleted: null, openedAt: {} })
  document.documentElement.removeAttribute('data-theme')
  Object.assign(window.kettu, { agents: origAgents })
  vi.restoreAllMocks()
})

function catalogEntry(id: string, title: string, url: string): CatalogServer {
  return {
    id,
    title,
    publisher: title.toLowerCase(),
    official: true,
    description: `${title} MCP`,
    version: '1.0.0',
    updated: null,
    repository: null,
    website: null,
    brand: title.toLowerCase(),
    spec: {
      type: 'http',
      transport: 'streamable-http',
      url,
      headers: [],
      oauth: { flow: 'browser' },
    },
  }
}

describe('Marketplace UI installServer naming for <vendor>/mcp (#13474)', () => {
  it('derives handles from title/vendor instead of generic mcp / mcp-2', async () => {
    let kept: MarketServer[] = []
    const busy: string[] = []
    const marketState = {
      get busy() {
        return busy
      },
      setKeys: vi.fn(async () => {}),
    }
    const scope = {
      forBot: null,
      request: vi.fn(async () => undefined),
      useMarketplaceStore: {
        getState: () => marketState,
        setState: (updater: unknown) => {
          if (typeof updater === 'function') {
            const next = (
              updater as (s: {
                busy: string[]
                skillProgress: Record<string, unknown>
                pluginProgress: Record<string, unknown>
              }) => {
                busy?: string[]
              }
            )({ busy, skillProgress: {}, pluginProgress: {} })
            if (next.busy) {
              busy.length = 0
              busy.push(...next.busy)
            }
          }
        },
      },
      useSettingsStore: {
        getState: () => ({
          settings: { marketplace: { mcp: kept, skills: [] } },
          update: async (patch: { marketplace?: { mcpEdit?: ListEdit<MarketServer> } }) => {
            const put = patch.marketplace?.mcpEdit?.put ?? []
            const byId = new Map(kept.map((server) => [server.id, server]))
            for (const server of put) byId.set(server.id, server)
            kept = [...byId.values()]
          },
        }),
      },
    } as unknown as HostScope

    expect(
      await installServer(
        scope,
        catalogEntry('com.notion/mcp', 'Notion', 'https://mcp.notion.com/mcp'),
        'all',
        {},
        { silentToast: true },
      ),
    ).toBe(true)
    expect(
      await installServer(
        scope,
        catalogEntry('com.stripe/mcp', 'Stripe', 'https://mcp.stripe.com/mcp'),
        'all',
        {},
        { silentToast: true },
      ),
    ).toBe(true)
    expect(
      await installServer(
        scope,
        catalogEntry(
          'com.cloudflare.mcp/mcp',
          'Cloudflare Docs',
          'https://docs.mcp.cloudflare.com/mcp',
        ),
        'all',
        {},
        { silentToast: true },
      ),
    ).toBe(true)

    expect(
      kept.map((server) => ({ id: server.id, name: server.name, title: server.title })),
    ).toEqual([
      { id: 'com.notion/mcp', name: 'notion', title: 'Notion' },
      { id: 'com.stripe/mcp', name: 'stripe', title: 'Stripe' },
      { id: 'com.cloudflare.mcp/mcp', name: 'cloudflare-docs', title: 'Cloudflare Docs' },
    ])
  })
})

describe('Context popover MCP server title rendering (#13474)', () => {
  it('renders server.title instead of raw handle name and shows the handle in tooltip when distinct', async () => {
    const notionServer: SessionMcpServer = {
      serverId: 'com.notion/mcp',
      name: 'mcp',
      title: 'Notion',
      site: 'https://mcp.notion.com/mcp',
      state: { state: 'running', instances: 1 },
      tools: 12,
      tokens: 1800,
      off: false,
      routed: true,
    }

    Object.assign(window.kettu, {
      agents: {
        request: vi.fn(async (method: string) => {
          if (method === 'sessions.mcpServers') return [notionServer]
          return undefined
        }),
      },
    })

    render(
      <TooltipProvider>
        <ContextButton
          sessionId="sess-notion-13474"
          agentId={'codex' as never}
          agentName="Codex"
          limitAgentId={null}
          idle
          closed={false}
          reports={false}
          direct={false}
          live={false}
          usage={{ used: 1000, size: 100_000, cost: null, tokens: null } as SessionUsage}
          limits={[]}
          holding={[]}
          account={null}
          model="gpt-6.1-sol"
        />
      </TooltipProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Context/i }))
    fireEvent.click(await screen.findByRole('button', { name: /MCP servers/i }))

    const titleText = await screen.findByText('Notion')
    expect(titleText.className).toBe('kettu-ctx__mcp-title-text')
    expect(titleText.parentElement?.getAttribute('title')).toBe('Notion (mcp)')
  })
})

function parseTokenDecls(
  css: string,
  predicate: (prelude: string, atRule: string | null) => boolean,
) {
  const ast = csstree.parse(css, { parseRulePrelude: false })
  const decls = new Map<string, string>()
  const walkBlock = (node: csstree.CssNode, atRule: string | null) => {
    if (node.type === 'Atrule' && node.block) {
      const ruleName = `@${node.name} ${node.prelude ? csstree.generate(node.prelude) : ''}`
        .replace(/\s+/g, ' ')
        .trim()
      node.block.children.forEach((child) => walkBlock(child, ruleName))
      return
    }
    if (node.type === 'Rule') {
      const prelude = csstree.generate(node.prelude).replace(/\s+/g, ' ').replace(/"/g, "'").trim()
      if (predicate(prelude, atRule)) {
        node.block.children.forEach((child) => {
          if (child.type === 'Declaration' && child.property.startsWith('--')) {
            decls.set(child.property, csstree.generate(child.value).trim())
          }
        })
      }
    }
  }
  if (ast.type === 'StyleSheet') {
    ast.children.forEach((child) => walkBlock(child, null))
  }
  return decls
}

function resolveVar(name: string, tokens: Map<string, string>, depth = 0): string {
  if (depth > 10) throw new Error(`CSS var cycle: ${name}`)
  const value = tokens.get(name)
  if (!value) throw new Error(`Missing CSS token: ${name}`)
  const ref = /^var\(\s*(--[\w-]+)\s*\)$/.exec(value)
  return ref ? resolveVar(ref[1]!, tokens, depth + 1) : value
}

function parseRgbChannels(value: string): [number, number, number] {
  const hex = /^#([0-9a-f]{6})$/i.exec(value)
  if (hex) {
    const h = hex[1]!
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  const rgb = /^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)(?:\s*\/\s*[\d.]+%?)?\s*\)$/.exec(value)
  if (!rgb) throw new Error(`Unexpected color format: ${value}`)
  return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const [lr, lg, lb] = [r, g, b].map((channel) => {
    const c = channel / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * lr! + 0.7152 * lg! + 0.0722 * lb!
}

function contrastOver(
  fg: [number, number, number],
  alpha: number,
  bg: [number, number, number],
): number {
  const composited: [number, number, number] = [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ]
  const [la, lb] = [relativeLuminance(composited), relativeLuminance(bg)]
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

describe('Dark-mode start-page glow .kettu-pickup theme tokens (#13478)', () => {
  it('flips --composer-ink cleanly across light and dark themes with WCAG AA contrast at 60%/62%', () => {
    const lightTokens = parseTokenDecls(
      tokensCss,
      (prelude, atRule) => atRule === null && prelude === ":root, [data-theme='light']",
    )
    const darkTokens = new Map([
      ...lightTokens,
      ...parseTokenDecls(
        tokensCss,
        (prelude, atRule) => atRule === null && prelude === "[data-theme='dark']",
      ),
    ])
    const mediaDarkTokens = new Map([
      ...lightTokens,
      ...parseTokenDecls(
        tokensCss,
        (prelude, atRule) =>
          atRule?.replace(/\s+/g, '') === '@media(prefers-color-scheme:dark)' &&
          prelude === ":root:not([data-theme='light'])",
      ),
    ])

    const lightInk = parseRgbChannels(resolveVar('--composer-ink', lightTokens))
    const lightBg = parseRgbChannels(resolveVar('--bg-app', lightTokens))
    const darkInk = parseRgbChannels(resolveVar('--composer-ink', darkTokens))
    const mediaDarkInk = parseRgbChannels(resolveVar('--composer-ink', mediaDarkTokens))
    const darkBg = parseRgbChannels(resolveVar('--bg-app', darkTokens))
    const darkCanvasInk = parseRgbChannels(resolveVar('--canvas-ink', darkTokens))

    // --canvas-ink stays black in dark mode (near-1:1 contrast on dark --bg-app), proving why
    // .kettu-pickup must derive from theme-aware --composer-ink instead.
    expect(darkCanvasInk).toEqual([0, 0, 0])
    expect(contrastOver(darkCanvasInk, 0.6, darkBg)).toBeLessThan(1.2)

    // Light mode stays black ink (identical to previous --canvas-ink behavior).
    expect(lightInk).toEqual([0, 0, 0])
    expect(contrastOver(lightInk, 0.6, lightBg)).toBeGreaterThanOrEqual(4.5)
    expect(contrastOver(lightInk, 0.62, lightBg)).toBeGreaterThanOrEqual(4.5)

    // Dark mode (both explicit and media) flips to white ink with >= 4.5:1 AA contrast.
    expect(darkInk).toEqual([255, 255, 255])
    expect(mediaDarkInk).toEqual([255, 255, 255])
    expect(contrastOver(darkInk, 0.6, darkBg)).toBeGreaterThanOrEqual(4.5)
    expect(contrastOver(darkInk, 0.62, darkBg)).toBeGreaterThanOrEqual(4.5)

    // Mount .kettu-pickup under .ks-session-stage__body with .kettu-start-glow > canvas in dark mode.
    const now = Date.now()
    const sampleArtifact: ArtifactSummary = {
      id: 'art_01J00000000000000000000099',
      title: 'Architecture notes',
      project: '/repo/kettu',
      scratch: false,
      sessionId: 's-1',
      version: 1,
      pages: 1,
      canvas: false,
      files: 1,
      size: 512,
      createdAt: now - 60_000,
      updatedAt: now - 60_000,
      deletedAt: null,
      editing: [],
      type: 'document',
      seen: 1,
    }
    useArtifactsStore.setState({ list: [sampleArtifact], deleted: [], openedAt: {} })
    document.documentElement.setAttribute('data-theme', 'dark')
    const { container } = render(
      <div className="ks-session-stage__body">
        <div className="kettu-start-glow">
          <canvas />
        </div>
        <RecentArtifacts hidden={false} />
      </div>,
    )
    expect(container.querySelector('.kettu-pickup__label')).not.toBeNull()
    expect(container.querySelector('.kettu-pickup__status')).not.toBeNull()
    expect(container.querySelector('.kettu-pickup__project')).not.toBeNull()
  })
})
