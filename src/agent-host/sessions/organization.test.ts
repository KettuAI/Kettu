// Settling sessions for the sidebar's status arrangement: who may be settled, what blocks it, and
// how an undo holds only while nothing else changed the session.

import { describe, expect, it } from 'vitest'
import type { SessionRecord } from '../storage'
import { SessionOrganization, type SessionOrganizationHost } from './organization'

function record(id: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    agentId: 'claude-code',
    acpSessionId: `acp-${id}`,
    projectPath: '/work/app',
    title: id,
    createdAt: 1,
    updatedAt: 1,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    ...extra,
  } as SessionRecord
}

function setup(records: SessionRecord[]) {
  const byId = new Map(records.map((item) => [item.id, item]))
  const waiting = new Set<string>()
  const busy = new Set<string>()
  const saved: string[] = []
  let now = 1_000
  const disk: {
    writable: boolean
    ok: boolean
    during?: () => void
    /** Holds the next write until the test answers it. */
    hold?: (answer: (ok: boolean) => void) => void
  } = { writable: true, ok: true }
  const unlisted = new Set<string>()
  const host: SessionOrganizationHost = {
    now: () => now,
    recordOf: (id) => {
      const found = byId.get(id)
      if (!found) throw new Error(`no ${id}`)
      return found
    },
    find: (id) => byId.get(id),
    descendants: (id) => {
      const out: SessionRecord[] = []
      const walk = (parent: string) => {
        for (const item of byId.values()) {
          if (item.parentId === parent) {
            out.push(item)
            walk(item.id)
          }
        }
      }
      walk(id)
      return out
    },
    waiting: (item) => waiting.has(item.id),
    busy: (item) => busy.has(item.id),
    saveRecord: (id) => saved.push(id),
    listed: (id) => !unlisted.has(id),
    writable: () => disk.writable,
    durable: async () => {
      const hold = disk.hold
      if (hold) {
        disk.hold = undefined
        return new Promise<boolean>((resolve) => hold(resolve))
      }
      // The write in flight; a session changed meanwhile is changed before it settles.
      await Promise.resolve()
      disk.during?.()
      return disk.ok
    },
  }
  return {
    organization: new SessionOrganization(host),
    byId,
    waiting,
    busy,
    saved,
    disk,
    unlisted,
    advance: (ms: number) => {
      now += ms
    },
  }
}

const reasonOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return (error as { code?: string; data?: { reason?: string } }).data?.reason ?? error
  }
  return null
}

describe('SessionOrganization', () => {
  it('settles a top-level user session and moves it back, bumping the revision', async () => {
    const { organization, byId, saved } = setup([record('a')])
    const settled = await organization.settle('a', true)
    expect(settled).toMatchObject({ sessionId: 'a', revision: 1, settledAt: 1_000 })
    expect(settled.operationId).toEqual(expect.any(String))
    expect(byId.get('a')?.settledAt).toBe(1_000)
    expect(organization.view(byId.get('a')!)).toEqual({ settledAt: 1_000, organizationRevision: 1 })

    // Asking again for what already holds changes nothing and offers no undo.
    expect(await organization.settle('a', true)).toMatchObject({ revision: 1, operationId: null })

    const active = await organization.settle('a', false)
    expect(active).toMatchObject({ revision: 2, settledAt: null })
    expect(byId.get('a')?.settledAt).toBeUndefined()
    expect(saved).toEqual(['a', 'a'])
  })

  it('refuses sub-sessions, other origins, side chats and archived sessions', async () => {
    const { organization } = setup([
      record('parent'),
      record('child', { parentId: 'parent' }),
      record('routine', { origin: 'routine' }),
      record('side', { side: { of: 'parent' } as SessionRecord['side'] }),
      record('gone', { archivedAt: 5 } as Partial<SessionRecord>),
    ])
    expect(await reasonOf(() => organization.settle('child', true))).toBe('not-eligible')
    expect(await reasonOf(() => organization.settle('routine', true))).toBe('not-eligible')
    expect(await reasonOf(() => organization.settle('side', true))).toBe('not-eligible')
    expect(await reasonOf(() => organization.settle('gone', true))).toBe('archived')
  })

  it('refuses while the session or an open descendant waits for the user or works', async () => {
    const { organization, waiting, busy, byId } = setup([
      record('root'),
      record('kid', { parentId: 'root' }),
      record('grandkid', { parentId: 'kid' }),
    ])
    waiting.add('grandkid')
    expect(await reasonOf(() => organization.settle('root', true))).toBe('waiting')
    waiting.clear()
    busy.add('kid')
    expect(await reasonOf(() => organization.settle('root', true))).toBe('running')
    // An archived descendant no longer counts.
    byId.get('kid')!.archivedAt = 9
    expect((await organization.settle('root', true)).settledAt).toBe(1_000)
  })

  it('undoes a settle only with its revision, and once', async () => {
    const { organization, byId } = setup([record('a')])
    const receipt = await organization.settle('a', true)
    const undone = await organization.undo('a', receipt.operationId!, receipt.revision)
    expect(undone).toMatchObject({ settledAt: null, revision: 2 })
    expect(byId.get('a')?.settledAt).toBeUndefined()
    expect(
      await reasonOf(() => organization.undo('a', receipt.operationId!, receipt.revision)),
    ).toBe('expired')
  })

  it('refuses an undo once anything else changed the session', async () => {
    const { organization, byId } = setup([record('a')])
    const receipt = await organization.settle('a', true)
    // Another device moved it back and settled it again in between.
    await organization.settle('a', false)
    await organization.settle('a', true)
    expect(
      await reasonOf(() => organization.undo('a', receipt.operationId!, receipt.revision)),
    ).toBe('stale')
    expect(byId.get('a')?.settledAt).toBe(1_000)

    const other = await organization.settle('a', false)
    expect(
      await reasonOf(() => organization.undo('a', other.operationId!, other.revision - 1)),
    ).toBe('stale')
  })

  it('lets an undo lapse after ten minutes', async () => {
    const { organization, advance } = setup([record('a')])
    const receipt = await organization.settle('a', true)
    advance(10 * 60_000 + 1)
    expect(
      await reasonOf(() => organization.undo('a', receipt.operationId!, receipt.revision)),
    ).toBe('expired')
  })

  it('re-checks the session before an undo settles it again', async () => {
    const { organization, busy } = setup([record('a')])
    await organization.settle('a', true)
    const back = await organization.settle('a', false)
    busy.add('a')
    expect(await reasonOf(() => organization.undo('a', back.operationId!, back.revision))).toBe(
      'running',
    )
  })

  it('restores the pin a settle took away', async () => {
    const { organization, byId } = setup([record('a', { pinnedAt: 7, pinScope: 'sidebar' })])
    const receipt = await organization.settle('a', true)
    expect(byId.get('a')).toMatchObject({ settledAt: 1_000 })
    expect(byId.get('a')?.pinnedAt).toBeUndefined()
    await organization.undo('a', receipt.operationId!, receipt.revision)
    expect(byId.get('a')).toMatchObject({ pinnedAt: 7, pinScope: 'sidebar' })
    expect(byId.get('a')?.settledAt).toBeUndefined()
  })

  it('makes the session and every settled one above it active when the user writes', async () => {
    const { organization, byId, saved } = setup([
      record('root', { settledAt: 3 }),
      record('kid', { parentId: 'root', origin: 'subagent' }),
    ])
    organization.userMessage(byId.get('kid')!)
    expect(byId.get('root')?.settledAt).toBeUndefined()
    expect(byId.get('root')?.organizationRevision).toBe(1)
    expect(saved).toEqual(['root'])
    // Nothing settled: nothing changes or saves.
    organization.userMessage(byId.get('kid')!)
    expect(saved).toEqual(['root'])
  })

  it('a pin or an archive takes a session out of Settled and stales its undo', async () => {
    const { organization, byId } = setup([record('a')])
    const receipt = await organization.settle('a', true)
    organization.placed(byId.get('a')!)
    expect(byId.get('a')?.settledAt).toBeUndefined()
    expect(
      await reasonOf(() => organization.undo('a', receipt.operationId!, receipt.revision)),
    ).toBe('stale')
  })

  it('refuses a settle made against a revision that moved on', async () => {
    const { organization, byId } = setup([record('a')])
    // Another device pinned it after this one saw the session.
    organization.placed(byId.get('a')!)
    expect(await reasonOf(() => organization.settle('a', true, 0))).toBe('stale')
    expect(byId.get('a')?.settledAt).toBeUndefined()
    expect((await organization.settle('a', true, 1)).settledAt).toBe(1_000)
  })

  it('drops the undo of a move to active once the user writes to the session', async () => {
    const { organization, byId } = setup([record('a')])
    await organization.settle('a', true)
    const back = await organization.settle('a', false)
    organization.userMessage(byId.get('a')!)
    expect(await reasonOf(() => organization.undo('a', back.operationId!, back.revision))).toBe(
      'expired',
    )
  })

  it('will not settle again through an undo a session that became a sub-session', async () => {
    const { organization, byId } = setup([record('parent'), record('a')])
    await organization.settle('a', true)
    const back = await organization.settle('a', false)
    byId.get('a')!.parentId = 'parent'
    expect(await reasonOf(() => organization.undo('a', back.operationId!, back.revision))).toBe(
      'not-eligible',
    )
  })

  it('makes a session active again when it, or one under it, asks for the user or fails', () => {
    const { organization, byId, saved } = setup([
      record('root', { settledAt: 3 }),
      record('kid', { parentId: 'root', origin: 'subagent' }),
    ])
    organization.needsUser('kid')
    expect(byId.get('root')?.settledAt).toBeUndefined()
    expect(byId.get('root')?.organizationRevision).toBe(1)
    expect(saved).toEqual(['root'])
    organization.needsUser('missing')
    expect(saved).toEqual(['root'])
  })

  it('drops the undo of a move to active once the session asks for the user', async () => {
    const { organization } = setup([record('a')])
    await organization.settle('a', true)
    const back = await organization.settle('a', false)
    organization.needsUser('a')
    expect(await reasonOf(() => organization.undo('a', back.operationId!, back.revision))).toBe(
      'expired',
    )
  })

  it('lets only who made a change undo it', async () => {
    const { organization, byId } = setup([record('a')])
    const receipt = await organization.settle('a', true, undefined, 'device:phone')
    expect(
      await reasonOf(() => organization.undo('a', receipt.operationId!, receipt.revision)),
    ).toBe('expired')
    expect(
      await reasonOf(() =>
        organization.undo('a', receipt.operationId!, receipt.revision, 'device:tablet'),
      ),
    ).toBe('expired')
    expect(byId.get('a')?.settledAt).toBe(1_000)
    await organization.undo('a', receipt.operationId!, receipt.revision, 'device:phone')
    expect(byId.get('a')?.settledAt).toBeUndefined()
  })

  it('refuses to settle or undo while the session list cannot be written', async () => {
    const { organization, byId, disk, saved } = setup([record('a')])
    const receipt = await organization.settle('a', true)
    disk.writable = false
    expect(await reasonOf(() => organization.settle('a', false))).toBe('unsaved')
    expect(
      await reasonOf(() => organization.undo('a', receipt.operationId!, receipt.revision)),
    ).toBe('unsaved')
    expect(byId.get('a')?.settledAt).toBe(1_000)
    expect(saved).toEqual(['a'])
  })

  it('puts a change back and gives no undo when it did not reach the disk', async () => {
    const { organization, byId, disk } = setup([record('a', { pinnedAt: 7, pinScope: 'sidebar' })])
    disk.ok = false
    expect(await reasonOf(() => organization.settle('a', true))).toBe('unsaved')
    expect(byId.get('a')).toMatchObject({ pinnedAt: 7, pinScope: 'sidebar' })
    expect(byId.get('a')?.settledAt).toBeUndefined()
    // Counted again, so a receipt of the failed change can never undo anything.
    expect(byId.get('a')?.organizationRevision).toBe(2)
  })

  it('keeps a newer change made while a failed write was in flight', async () => {
    const { organization, byId, disk } = setup([record('a')])
    disk.ok = false
    // The user wrote to it before the disk answered.
    disk.during = () => organization.userMessage(byId.get('a')!)
    expect(await reasonOf(() => organization.settle('a', true))).toBe('unsaved')
    expect(byId.get('a')?.settledAt).toBeUndefined()
    expect(byId.get('a')?.organizationRevision).toBe(2)
  })

  it('refuses a session not in the stored list yet', async () => {
    const { organization, byId, unlisted, saved } = setup([record('a')])
    unlisted.add('a')
    expect(await reasonOf(() => organization.settle('a', true))).toBe('not-eligible')
    expect(byId.get('a')?.settledAt).toBeUndefined()
    expect(saved).toEqual([])
  })

  it("runs one session's settles one after another, each on what the last left", async () => {
    const { organization, byId, disk } = setup([record('a')])
    let answer: ((ok: boolean) => void) | undefined
    disk.hold = (resolve) => {
      answer = resolve
    }
    const first = organization.settle('a', true)
    // Asked again while the first write is in flight: it waits rather than answering at once.
    let againDone = false
    const again = organization.settle('a', true).finally(() => {
      againDone = true
    })
    while (!answer) await Promise.resolve()
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(againDone).toBe(false)
    answer(false)
    expect(await reasonOf(() => first)).toBe('unsaved')
    // The first was put back, so the second settles it itself, with an undo of its own.
    const receipt = await again
    expect(receipt.operationId).toEqual(expect.any(String))
    expect(byId.get('a')?.settledAt).toBe(1_000)
  })

  it('waits for an in-flight settle before an undo reads the session', async () => {
    const { organization, byId, disk } = setup([record('a')])
    const receipt = await organization.settle('a', true)
    let answer: ((ok: boolean) => void) | undefined
    disk.hold = (resolve) => {
      answer = resolve
    }
    const back = organization.settle('a', false)
    const undo = organization.undo('a', receipt.operationId!, receipt.revision)
    while (!answer) await Promise.resolve()
    answer(true)
    await back
    // The move to active landed first, so the old undo no longer holds.
    expect(await reasonOf(() => undo)).toBe('stale')
    expect(byId.get('a')?.settledAt).toBeUndefined()
  })
})
