import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ArtifactSummary } from '@shared/artifacts'
import { Root } from '@renderer/app/root'
import { OWN_SLOTS } from '@renderer/features/slots/own-slots'
import { applyLanguage } from '@renderer/lib/i18n'
import { useArtifactShelfStore } from '@renderer/stores/artifact-shelf'
import { openArtifactsFolder, setArtifactsArrange } from '@renderer/stores/artifacts-folder'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { useSettingsStore } from '@renderer/stores/settings'
import { leaveArtifactsFolder } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const FILED = 'art_01J00000000000000000000001'
const PINNED = 'art_01J00000000000000000000002'
const LOOSE = 'art_01J00000000000000000000003'

const artifact = (id: string, title: string): ArtifactSummary => ({
  id,
  title,
  project: '/work/demo',
  scratch: false,
  sessionId: 'sess-1',
  version: 2,
  pages: 1,
  canvas: false,
  files: 1,
  size: 512,
  createdAt: 1_000,
  updatedAt: 2_000,
  deletedAt: null,
  editing: [],
  type: 'document',
  seen: 1,
})

const text = (): string =>
  document.querySelector('[data-kettu-region="artifacts"]')?.textContent ?? ''

afterEach(() => {
  cleanup()
  useArtifactsStore.setState({ list: null, deleted: null })
  useArtifactShelfStore.setState({ byHost: {}, older: [] })
})

describe('the Artifacts page with folders and pins', () => {
  it('opens in every arrangement, and opens each folder, an empty and a missing one too', async () => {
    applyLanguage('en')
    seedStores()
    useSettingsStore.setState((s) => ({
      settings: { ...s.settings, onboarding: { ...s.settings.onboarding, done: true } },
    }))
    const seed = (): void => {
      useArtifactsStore.setState({
        list: [artifact(FILED, 'Filed'), artifact(PINNED, 'Kept'), artifact(LOOSE, 'Loose')],
        deleted: [],
      })
      useArtifactShelfStore.setState({
        byHost: {
          '': {
            folders: [
              { id: 'designs', name: 'Designs', rank: 1 },
              { id: 'later', name: 'For later', rank: 2 },
            ],
            members: { [FILED]: 'designs' },
            pins: { [PINNED]: 1 },
            ranks: {},
          },
        },
      })
    }

    const guard = mountGuard()
    try {
      render(<Root />, guard.rootOptions)
      await settle()
      act(OWN_SLOTS['sidebar.page'].find(({ key }) => key === 'artifacts')!.open)
      await settle()
      act(seed)
      await settle()
      for (const arrange of ['recent', 'project', 'session', 'name', 'custom'] as const) {
        act(() => setArtifactsArrange(null, arrange))
        await settle()
        guard.expectNoCrash(`Artifacts › ${arrange}`)
        expect(text()).toContain('Designs')
      }
      for (const [folder, shown] of [
        ['designs', 'Filed'],
        ['later', 'This folder is empty'],
        ['gone', ''],
      ] as const) {
        act(() => openArtifactsFolder(folder))
        await settle()
        guard.expectNoCrash(`Artifacts › folder ${folder}`)
        expect(text()).toContain(shown)
        act(() => leaveArtifactsFolder())
        await settle()
      }
    } finally {
      guard.restore()
    }
  })
})
