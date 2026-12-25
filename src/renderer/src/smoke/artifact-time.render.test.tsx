import { cleanup, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ArtifactSummary } from '@shared/artifacts'
import { groupArtifacts } from '@renderer/features/artifacts/model'
import { dayGroups, scopeArtifacts } from '@renderer/features/artifacts/side-list-model'
import { RecentArtifacts } from '@renderer/features/session/new-session/recent-artifacts'
import { applyLanguage } from '@renderer/lib/i18n'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { seedStores, settle } from './fixtures'

const DAY = 24 * 60 * 60 * 1000

function makeArtifact(
  id: string,
  title: string,
  updatedAt: number,
  createdAt = updatedAt,
): ArtifactSummary {
  return {
    id,
    title,
    project: '/work/demo',
    scratch: false,
    sessionId: 'sess-1',
    version: 1,
    pages: 1,
    canvas: false,
    files: 1,
    size: 512,
    createdAt,
    updatedAt,
    deletedAt: null,
    editing: [],
    type: 'document',
    seen: 1,
  }
}

beforeEach(async () => {
  MotionGlobalConfig.skipAnimations = true
  applyLanguage('en')
  seedStores()
  await settle()
})

afterEach(() => {
  cleanup()
  useArtifactsStore.setState({ list: null, deleted: null, openedAt: {} })
  MotionGlobalConfig.skipAnimations = false
})

describe('artifact modified time stays consistent after opening (#10998)', () => {
  it('ignores local openedAt for display time and ordering in RecentArtifacts', () => {
    const now = Date.now()
    const older = makeArtifact('art_01J00000000000000000000001', 'Four day doc', now - 4 * DAY)
    const newer = makeArtifact('art_01J00000000000000000000002', 'One day doc', now - 1 * DAY)

    useArtifactsStore.setState({
      list: [newer, older],
      deleted: [],
      // Opening the 4-day-old artifact just now must not make it show "just now" or jump ahead.
      openedAt: { [older.id]: now },
    })

    render(<RecentArtifacts hidden={false} />)

    const buttons = screen
      .getAllByRole('button')
      .filter((btn) => btn.classList.contains('kettu-pickup__row'))
    expect(buttons.map((b) => b.querySelector('.kettu-pickup__title')?.textContent)).toEqual([
      'One day doc',
      'Four day doc',
    ])
    const olderStatus = buttons[1]!.querySelector('.kettu-pickup__status')?.textContent
    expect(olderStatus).toBe('4 days ago')
  })

  it('orders groupArtifacts and side-list scopes identically by content modified time and degrades legacy missing timestamps', () => {
    const now = Date.now()
    const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
    const newer = makeArtifact('art_01J00000000000000000000002', 'One day doc', now - 1 * DAY)
    const fallbackCreated = makeArtifact(
      'art_01J00000000000000000000003',
      'Legacy created only',
      0,
      now - 2 * DAY,
    )
    const older = makeArtifact('art_01J00000000000000000000001', 'Four day doc', now - 4 * DAY)
    const missingBoth = makeArtifact('art_01J00000000000000000000004', 'Legacy no time', 0, 0)

    const groups = groupArtifacts([missingBoth, older, fallbackCreated, newer], 'recent', {
      projects: [],
      collator,
    })
    expect(groups[0]?.artifacts.map((a) => a.id)).toEqual([
      newer.id,
      fallbackCreated.id,
      older.id,
      missingBoth.id,
    ])

    const scoped = scopeArtifacts([missingBoth, older, fallbackCreated, newer], 'computer', {
      sessionId: null,
      written: new Set(),
      projectPath: null,
      hostId: null,
      hostOf: () => null,
    })
    expect(scoped.map((a) => a.id)).toEqual([
      newer.id,
      fallbackCreated.id,
      older.id,
      missingBoth.id,
    ])
    expect(dayGroups(scoped, now).at(-1)?.bucket).toBeNull()

    useArtifactsStore.setState({
      list: [newer, fallbackCreated, missingBoth],
      deleted: [],
      openedAt: { [missingBoth.id]: now },
    })

    render(<RecentArtifacts hidden={false} />)
    const rows = screen
      .getAllByRole('button')
      .filter((btn) => btn.classList.contains('kettu-pickup__row'))
    expect(rows.map((r) => r.querySelector('.kettu-pickup__title')?.textContent)).toEqual([
      'One day doc',
      'Legacy created only',
      'Legacy no time',
    ])
    expect(rows[1]!.querySelector('.kettu-pickup__status')?.textContent).toBe('2 days ago')
    expect(rows[2]!.querySelector('.kettu-pickup__status')).toBeNull()
  })
})
