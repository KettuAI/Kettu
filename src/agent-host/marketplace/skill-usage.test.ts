import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MarketSkill } from '@shared/marketplace'
import { SkillUsageStore, skillUsageFile } from './skill-usage'

const DAY = 24 * 60 * 60 * 1000

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-skill-usage-'))
  await mkdir(dir, { recursive: true })
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function skill(id: string, name: string, on = true): Pick<MarketSkill, 'id' | 'name' | 'on'> {
  return { id, name, on }
}

describe('SkillUsageStore', () => {
  it('records usage by name, tracks disable timestamps, and persists across restarts', async () => {
    let clock = Date.UTC(2026, 10, 1, 9, 0, 0)
    const log = () => {}
    const store1 = new SkillUsageStore(
      skillUsageFile(dir, log, () => clock),
      () => clock,
    )

    const initial = [skill('cat:pdf', 'pdf', true), skill('cat:docx', 'docx', true)]
    await store1.syncInstalled(initial)

    clock += 5 * DAY
    await store1.recordUsedByName(['pdf'], initial)

    clock += 10 * DAY
    await store1.syncInstalled([skill('cat:pdf', 'pdf', true), skill('cat:docx', 'docx', false)])
    await store1.flush()

    // Reload from disk in a fresh store instance.
    const store2 = new SkillUsageStore(
      skillUsageFile(dir, log, () => clock),
      () => clock,
    )
    const snap = await store2.snapshot([
      skill('cat:pdf', 'pdf', true),
      skill('cat:docx', 'docx', false),
    ])

    expect(snap.trackedSince).toBe(Date.UTC(2026, 10, 1, 9, 0, 0))
    expect(snap.usage['cat:pdf']).toEqual({
      firstSeenAt: Date.UTC(2026, 10, 1, 9, 0, 0),
      lastUsedAt: Date.UTC(2026, 10, 6, 9, 0, 0),
      disabledAt: null,
    })
    expect(snap.usage['cat:docx']).toEqual({
      firstSeenAt: Date.UTC(2026, 10, 1, 9, 0, 0),
      lastUsedAt: null,
      disabledAt: Date.UTC(2026, 10, 16, 9, 0, 0),
    })

    // Re-enabling clears disabledAt, and removing drops the entry.
    clock += DAY
    const snapAfter = await store2.snapshot([skill('cat:docx', 'docx', true)])
    expect(snapAfter.usage['cat:pdf']).toBeUndefined()
    expect(snapAfter.usage['cat:docx']?.disabledAt).toBeNull()
  })

  it('ignores unknown skill names and keeps lastUsedAt monotonic', async () => {
    const t1 = Date.UTC(2026, 11, 10, 10, 0, 0)
    const t2 = t1 + 2 * DAY
    const log = () => {}
    const store = new SkillUsageStore(
      skillUsageFile(dir, log, () => t1),
      () => t1,
    )
    const skills = [skill('cat:pdf', 'pdf', true)]

    await store.recordUsedByName(['pdf', 'nonexistent'], skills, t2)
    await store.recordUsedByName(['pdf'], skills, t1)

    const snap = await store.snapshot(skills, t2)
    expect(Object.keys(snap.usage)).toEqual(['cat:pdf'])
    expect(snap.usage['cat:pdf']?.lastUsedAt).toBe(t2)
  })
})
