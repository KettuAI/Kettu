// Plugins declaring the retired `overview.card` slot still load cleanly without crashing Inbox,
// render no card in Inbox, and are not advertised in Marketplace summaries while `usage.card`
// keeps working as before.

import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PluginContents } from '@shared/plugins'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import InboxPage from '@renderer/features/inbox/inbox-page'
import { contentsCan } from '@renderer/features/marketplace/plugin-can'
import { applyLanguage, i18n } from '@renderer/lib/i18n'
import { usePluginSurfacesStore } from '@renderer/stores/plugin-surfaces'
import { openOverview } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

function makePluginContents(slots: NonNullable<PluginContents['slots']>): PluginContents {
  return {
    name: 'legacy-card-plugin',
    title: 'Legacy Card',
    description: 'Legacy plugin with overview.card and usage.card slots',
    version: '1.0.0',
    author: null,
    homepage: null,
    repository: null,
    license: null,
    titles: {},
    descriptions: {},
    kettu: null,
    icon: null,
    skills: [],
    commands: [],
    roles: [],
    workflows: [],
    themes: [],
    templates: [],
    servers: [],
    views: [{ id: 'main', kind: 'list', title: { en: 'Summary' } }],
    permissions: [],
    events: [],
    tools: [],
    mentions: [],
    links: [],
    actions: [],
    slots,
    script: null,
    settings: [],
    hooks: false,
    warnings: [],
  }
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  openOverview()
  act(() =>
    usePluginSurfacesStore.setState({
      byHost: {
        '': {
          plugins: [
            {
              pluginId: 'legacy-card-plugin',
              name: 'Legacy Card',
              title: 'Legacy Card',
              titles: {},
              icon: null,
              revision: '1',
              views: [{ id: 'main', kind: 'list', title: { en: 'Legacy Card' } }],
              panes: [],
              actions: [],
              missing: [],
            },
          ],
          settings: [],
          installed: ['legacy-card-plugin'],
          names: {},
          slots: {
            'overview.card': [
              {
                decl: {
                  slot: 'overview.card',
                  id: 'card',
                  title: { en: 'Legacy Overview Card' },
                  view: 'main',
                },
                plugin: {
                  pluginId: 'legacy-card-plugin',
                  name: 'Legacy Card',
                  title: 'Legacy Card',
                  titles: {},
                  icon: null,
                  revision: '1',
                  views: [{ id: 'main', kind: 'list', title: { en: 'Legacy Card' } }],
                  panes: [],
                  actions: [],
                  missing: [],
                },
                offered: false,
              },
            ],
          },
          loaded: true,
        },
      },
    } as never),
  )
})

afterEach(cleanup)

describe('retired overview.card plugin slot', () => {
  it('loads cleanly with Inbox without crashing or rendering a slot card', async () => {
    render(
      <TooltipProvider>
        <InboxPage />
      </TooltipProvider>,
    )
    await settle()

    expect(document.querySelector('[data-kettu-region="overview"]')).toBeTruthy()
    expect(document.querySelector('.k-slot-card')).toBeNull()
  })

  it('omits overview.card from Marketplace summaries while keeping usage.card', () => {
    const t = i18n.getFixedT('en', 'marketplace')
    const contents = makePluginContents([
      {
        slot: 'overview.card',
        id: 'old-card',
        title: { en: 'Old Overview Card' },
        view: 'main',
      },
      {
        slot: 'usage.card',
        id: 'usage-card',
        title: { en: 'Quota Breakdown' },
        view: 'main',
      },
    ])

    const lines = contentsCan(t, contents)
    expect(lines.some((line) => line.key === 'slot:overview.card')).toBe(false)
    expect(lines.some((line) => line.key === 'slot:usage.card')).toBe(true)
  })
})
