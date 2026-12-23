import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, it } from 'vitest'
import type { MarketListing, PublishKind } from '@shared/market-publish'
import type { CatalogServer, CatalogSkill } from '@shared/marketplace'
import { Root } from '@renderer/app/root'
import { itemKey } from '@renderer/features/marketplace/model'
import { applyLanguage } from '@renderer/lib/i18n'
import { useMarketplaceStore } from '@renderer/stores/marketplace'
import { useSettingsStore } from '@renderer/stores/settings'
import { openMarketplace } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

afterEach(cleanup)

const SERVER: CatalogServer = {
  id: 'io.github.example/notes',
  title: 'Notes',
  publisher: 'Example',
  official: false,
  description: 'Reads and writes your notes.\n\nWorks with every agent.',
  version: '1.2.0',
  updated: '2026-12-01T00:00:00.000Z',
  repository: 'https://github.com/example/notes',
  website: 'https://example.com',
  brand: null,
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: 'https://notes.example.com/mcp',
    headers: [],
    oauth: { flow: 'browser' },
  },
}

const SKILL: CatalogSkill = {
  id: 'example/skills:frontend-design',
  name: 'frontend-design',
  description: 'Builds pages that do not look generic.',
  publisher: 'Example',
  official: false,
  repository: 'https://github.com/example/skills',
  path: 'frontend-design',
  version: '3f2a1c9e',
  license: 'Apache-2.0',
  allowedTools: [],
}

function listing(kind: PublishKind, id: string): MarketListing {
  return {
    id,
    handle: 'kettu-labs',
    slug: id,
    name: `Sample ${kind}`,
    kind,
    description: 'A sample listing for the render smoke test.',
    about: 'What it does, in the original language.',
    locales: { 'zh-CN': { title: '示例', description: '一个示例条目。', about: '它能做什么。' } },
    visibility: 'public',
    official: true,
    version: '1.0.0',
    versions: ['1.0.0'],
    installs: 81,
    homepage: 'https://example.com',
    source: { url: 'https://github.com/example/notes' },
    updatedAt: '2026-12-06T00:00:00.000Z',
    mine: false,
    ...(kind === 'theme'
      ? {
          theme: {
            modes: ['light', 'dark'] as ('light' | 'dark')[],
            preview: {},
            parts: ['colors' as const],
            contrast: {},
            css: false,
          },
        }
      : {}),
  }
}

const KINDS: readonly PublishKind[] = [
  'agent-plugin',
  'skill',
  'workflow',
  'mcp-server',
  'theme',
  'avatar-pack',
]

describe.each(['en', 'zh-CN'] as const)('Marketplace item pages mount (%s)', (locale) => {
  it('opens every kind of item page without a crash', { timeout: 40_000 }, async () => {
    applyLanguage(locale)
    seedStores()
    useSettingsStore.setState((s) => ({
      settings: { ...s.settings, onboarding: { ...s.settings.onboarding, done: true } },
    }))
    useMarketplaceStore.setState({
      catalog: { sections: [{ id: 'development', items: [SERVER] }], fetchedAt: 1, error: null },
      skills: { catalog: [SKILL], own: [], error: null },
      communityListings: Object.fromEntries(
        KINDS.map((kind) => [
          `smoke-${kind}`,
          {
            listing: {
              state: 'listed' as const,
              listing: listing(kind, `smoke-${kind}`),
              server: kind === 'mcp-server' ? SERVER : null,
              bundle: null,
            },
            error: null,
          },
        ]),
      ),
    })

    const guard = mountGuard()
    try {
      render(<Root />, guard.rootOptions)
      await settle()
      const items = [
        itemKey({ kind: 'mcp', id: SERVER.id }),
        itemKey({ kind: 'skill', id: SKILL.id }),
        ...KINDS.map((kind) => itemKey({ kind: 'community', id: `smoke-${kind}` })),
      ]
      for (const item of items) {
        act(() => openMarketplace({ item, tab: 'all' }))
        await settle()
        guard.expectNoCrash(`Marketplace › ${item}`)
      }
      act(() => openMarketplace({ tab: 'themes' }))
      await settle()
      guard.expectNoCrash('Marketplace › Appearance')
    } finally {
      guard.restore()
    }
  })
})
