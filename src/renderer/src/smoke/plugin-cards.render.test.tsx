// Overview shows the cards of the computers its filter leaves (#10210).
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { PanoramaView } from '@renderer/features/overview/panorama-view'
import { applyLanguage } from '@renderer/lib/i18n'
import { usePluginSurfacesStore } from '@renderer/stores/plugin-surfaces'
import { THIS_COMPUTER } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

const surfaces = (...names: string[]) => {
  const plugins = names.map((name) => ({
    pluginId: name,
    name,
    title: name,
    titles: {},
    icon: null,
    revision: '1',
    views: [{ id: 'main', kind: 'list', title: { en: name } }],
    panes: [],
    actions: [],
    missing: [],
  }))
  const cards = plugins.map((plugin) => ({
    decl: { slot: 'overview.card', id: 'card', title: { en: `${plugin.name} card` }, view: 'main' },
    plugin,
    offered: false,
  }))
  const slots = { 'overview.card': cards }
  return { plugins, settings: [], installed: names, names: {}, slots, loaded: true }
}

async function cardsWith(hostFilter: string | null): Promise<string[]> {
  render(
    <TooltipProvider>
      <PanoramaView
        hostFilter={hostFilter}
        loading={false}
        reviewCounts={{ total: 0, blocking: 0, delivery: 0, failure: 0 }}
        liveJobs={[]}
        onGoToReview={() => {}}
      />
    </TooltipProvider>,
  )
  await settle()
  return screen
    .queryAllByRole('region')
    .filter((region) => region.classList.contains('k-slot-card'))
    .map((region) => region.getAttribute('aria-label')!)
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  act(() =>
    usePluginSurfacesStore.setState({
      byHost: { '': surfaces('Both'), studio: surfaces('Both', 'Far') },
    } as never),
  )
})
afterEach(cleanup)

it('leaves out what only another computer has', async () => {
  expect(await cardsWith(THIS_COMPUTER)).toEqual(['Both card'])
})

it('shows the picked computer’s own copy', async () => {
  expect(await cardsWith('studio')).toEqual(['Both card', 'Far card'])
})

it('shows each copy with its computer when all are shown', async () => {
  expect(await cardsWith(null)).toEqual(['Both card, This Mac', 'Both card, Studio', 'Far card'])
})
