import { expect, it } from 'vitest'
import type { MarketSkill } from '@shared/marketplace'
import { applySyncedSkillRefUpserts } from './market-apply'

it("keeps the projects a skill goes to on this device as another device's change comes in", () => {
  const kept: MarketSkill = {
    id: 'github:owner/repo',
    name: 'pdf',
    description: 'Before.',
    source: 'github',
    origin: 'https://github.com/owner/repo',
    version: '1',
    agents: 'all',
    on: true,
    projects: { mode: 'except', paths: ['/work/app'] },
  }
  const list = [kept]
  const { projects, ...synced } = { ...kept, description: 'After.', version: '2' }
  applySyncedSkillRefUpserts({
    upserts: [
      {
        itemId: `ref:${kept.id}`,
        item: { ...synced, kind: 'ref', source: 'github', agents: 'all' },
      },
    ],
    ensureList: () => list,
    outcomes: [],
  })
  expect(list).toEqual([{ ...synced, projects }])
})
