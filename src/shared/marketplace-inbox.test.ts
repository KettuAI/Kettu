import { describe, expect, it } from 'vitest'
import type { ComputerFacts } from './marketplace-computers'
import {
  categoryOfAttention,
  clearToastSuppressions,
  computeSnoozeEntry,
  countByCategory,
  countOccurrencesByCategory,
  detectResolvedThings,
  findNewlyAppearedThings,
  groupInboxByComputer,
  INBOX_HANDLED_RETENTION_MS,
  INBOX_SNOOZE_HOUR_MS,
  INBOX_TOAST_COOLDOWN_MS,
  inboxIssueId,
  isSnoozeActive,
  isToastSuppressed,
  mergeInboxThings,
  nextSnoozeWakeMs,
  partitionSnoozed,
  pickBlockingToast,
  pruneHandled,
  pruneSnoozed,
  pruneToastedAt,
  pruneToastSuppressions,
  recordHandled,
  recordToastSuppressions,
  severityOfCategory,
  type HandledEntry,
  type InboxOccurrence,
  type SnoozeEntry,
} from './marketplace-inbox'

function makeComputer(overrides: Partial<ComputerFacts> = {}): ComputerFacts {
  return {
    id: null,
    name: 'Mac mini',
    platform: 'darwin',
    thisComputer: true,
    online: true,
    connecting: false,
    lastOnlineAt: null,
    desktop: true,
    owned: true,
    ...overrides,
  }
}

function makeOccurrence(overrides: Partial<InboxOccurrence> = {}): InboxOccurrence {
  const why = overrides.why ?? 'sign-in'
  const category = overrides.category ?? categoryOfAttention(why)
  return {
    thingKey: 'mcp:linear',
    hostId: null,
    hostName: 'Mac mini',
    kind: 'mcp',
    name: 'Linear',
    meta: '',
    why,
    category,
    notInstalled: false,
    reason: null,
    ...overrides,
  }
}

describe('marketplace-inbox merging, deduplication, and counting', () => {
  it('merges the same thing across multiple computers into one row and counts it once', () => {
    const merged = mergeInboxThings([
      makeOccurrence({ hostId: null, hostName: 'Mac mini', sinceAt: 2_000 }),
      makeOccurrence({ hostId: 'build-01', hostName: 'build-01', sinceAt: 1_000 }),
      makeOccurrence({ hostId: 'gpu-box', hostName: 'gpu-box', sinceAt: 3_000 }),
    ])

    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({
      id: inboxIssueId('mcp:linear', 'sign-in'),
      name: 'Linear',
      category: 'sign-in',
      severity: 'blocking',
      sinceAt: 1_000,
    })
    expect(merged[0]!.occurrences.map((o) => o.hostName)).toEqual([
      'Mac mini',
      'build-01',
      'gpu-box',
    ])
  })

  it('deduplicates repeated occurrences for the same computer and thing', () => {
    const merged = mergeInboxThings([
      makeOccurrence({ hostId: 'build-01', hostName: 'build-01' }),
      makeOccurrence({ hostId: 'build-01', hostName: 'build-01' }),
    ])

    expect(merged).toHaveLength(1)
    expect(merged[0]!.occurrences).toHaveLength(1)
  })

  it('keeps the highest-priority category when the same thing has mixed states across hosts', () => {
    const merged = mergeInboxThings([
      makeOccurrence({
        thingKey: 'mcp:github',
        name: 'GitHub',
        hostId: null,
        hostName: 'Mac mini',
        why: 'review',
      }),
      makeOccurrence({
        thingKey: 'mcp:github',
        name: 'GitHub',
        hostId: 'build-01',
        hostName: 'build-01',
        why: 'sign-in',
      }),
    ])

    expect(merged).toHaveLength(1)
    expect(merged[0]!.category).toBe('sign-in')
    expect(merged[0]!.severity).toBe('blocking')
  })

  it('orders blocking before waiting, then more affected computers first, and counts categories', () => {
    const merged = mergeInboxThings([
      makeOccurrence({
        thingKey: 'plugins:ntfy',
        kind: 'plugins',
        name: 'ntfy',
        hostId: null,
        hostName: 'Mac mini',
        why: 'review',
      }),
      makeOccurrence({
        thingKey: 'plugins:ntfy',
        kind: 'plugins',
        name: 'ntfy',
        hostId: 'build-01',
        hostName: 'build-01',
        why: 'review',
      }),
      makeOccurrence({
        thingKey: 'plugins:ntfy',
        kind: 'plugins',
        name: 'ntfy',
        hostId: 'gpu-box',
        hostName: 'gpu-box',
        why: 'review',
      }),
      makeOccurrence({
        thingKey: 'mcp:figma',
        name: 'Figma MCP Server',
        hostId: 'studio-pc',
        hostName: 'Studio PC',
        why: 'failed',
        notInstalled: true,
        reason: 'Node 20 not found',
      }),
      makeOccurrence({
        thingKey: 'mcp:linear',
        name: 'Linear',
        hostId: null,
        hostName: 'Mac mini',
        why: 'sign-in',
      }),
      makeOccurrence({
        thingKey: 'mcp:linear',
        name: 'Linear',
        hostId: 'build-01',
        hostName: 'build-01',
        why: 'sign-in',
      }),
      makeOccurrence({
        thingKey: 'plugins:lark',
        kind: 'plugins',
        name: 'Lark Bot',
        hostId: null,
        hostName: 'Mac mini',
        why: 'setup',
      }),
    ])

    expect(merged.map((t) => `${t.name}:${t.severity}`)).toEqual([
      'Linear:blocking',
      'Figma MCP Server:blocking',
      'ntfy:waiting',
      'Lark Bot:waiting',
    ])

    expect(countByCategory(merged)).toEqual({
      all: 4,
      recalled: 0,
      'sign-in': 1,
      'not-installed': 1,
      review: 1,
      setup: 1,
    })
  })

  it('groups by computer sorted by item count descending, supports category and host filters', () => {
    const computers = [
      makeComputer({ id: null, name: 'Mac mini', thisComputer: true }),
      makeComputer({ id: 'build-01', name: 'build-01', thisComputer: false }),
      makeComputer({ id: 'gpu-box', name: 'gpu-box', thisComputer: false }),
    ]
    const merged = mergeInboxThings([
      makeOccurrence({
        thingKey: 'mcp:linear',
        name: 'Linear',
        hostId: null,
        hostName: 'Mac mini',
        why: 'sign-in',
      }),
      makeOccurrence({
        thingKey: 'mcp:linear',
        name: 'Linear',
        hostId: 'build-01',
        hostName: 'build-01',
        why: 'sign-in',
      }),
      makeOccurrence({
        thingKey: 'plugins:ntfy',
        kind: 'plugins',
        name: 'ntfy',
        hostId: 'build-01',
        hostName: 'build-01',
        why: 'review',
      }),
      makeOccurrence({
        thingKey: 'plugins:pulse',
        kind: 'plugins',
        name: 'Pulse',
        hostId: 'build-01',
        hostName: 'build-01',
        why: 'setup',
      }),
      makeOccurrence({
        thingKey: 'mcp:sentry',
        name: 'Sentry',
        hostId: 'gpu-box',
        hostName: 'gpu-box',
        why: 'failed',
      }),
    ])

    const allGroups = groupInboxByComputer(merged, computers)
    expect(allGroups.map((g) => `${g.hostName}:${g.occurrences.length}`)).toEqual([
      'build-01:3',
      'Mac mini:1',
      'gpu-box:1',
    ])
    // Within build-01, blocking sign-in appears before waiting review and setup.
    expect(allGroups[0]!.occurrences.map((o) => o.name)).toEqual(['Linear', 'ntfy', 'Pulse'])

    const onlyReview = groupInboxByComputer(merged, computers, { category: 'review' })
    expect(onlyReview.map((g) => g.hostName)).toEqual(['build-01'])

    const onlyLocal = groupInboxByComputer(merged, computers, { onlyHostId: null })
    expect(onlyLocal.map((g) => g.hostName)).toEqual(['Mac mini'])
  })

  it('filters By computer using each occurrence category instead of the merged thing category', () => {
    const computers = [
      makeComputer({ id: null, name: 'Mac mini', thisComputer: true }),
      makeComputer({ id: 'build-01', name: 'build-01', thisComputer: false }),
      makeComputer({ id: 'gpu-box', name: 'gpu-box', thisComputer: false }),
      makeComputer({ id: 'studio-pc', name: 'Studio PC', thisComputer: false }),
    ]
    const merged = mergeInboxThings([
      // Same MCP server has four different states across four computers; merged category is sign-in.
      makeOccurrence({
        thingKey: 'mcp:linear',
        name: 'Linear',
        hostId: null,
        hostName: 'Mac mini',
        why: 'sign-in',
      }),
      makeOccurrence({
        thingKey: 'mcp:linear',
        name: 'Linear',
        hostId: 'build-01',
        hostName: 'build-01',
        why: 'failed',
        notInstalled: true,
        reason: 'Node 20 not found',
      }),
      makeOccurrence({
        thingKey: 'mcp:linear',
        name: 'Linear',
        hostId: 'gpu-box',
        hostName: 'gpu-box',
        why: 'review',
      }),
      makeOccurrence({
        thingKey: 'mcp:linear',
        name: 'Linear',
        hostId: 'studio-pc',
        hostName: 'Studio PC',
        why: 'setup',
      }),
      // Same plugin has review on build-01 and setup on gpu-box; merged category is review.
      makeOccurrence({
        thingKey: 'plugins:lark',
        kind: 'plugins',
        name: 'Lark Bot',
        hostId: 'build-01',
        hostName: 'build-01',
        why: 'review',
      }),
      makeOccurrence({
        thingKey: 'plugins:lark',
        kind: 'plugins',
        name: 'Lark Bot',
        hostId: 'gpu-box',
        hostName: 'gpu-box',
        why: 'setup',
      }),
    ])

    // By thing counts keep merged lead categories unaffected.
    expect(merged.map((t) => `${t.name}:${t.category}`)).toEqual([
      'Linear:sign-in',
      'Lark Bot:review',
    ])
    expect(countByCategory(merged)).toEqual({
      all: 2,
      recalled: 0,
      'sign-in': 1,
      'not-installed': 0,
      review: 1,
      setup: 0,
    })

    // By computer category counts reflect each computer occurrence's own category.
    expect(countOccurrencesByCategory(merged)).toEqual({
      all: 6,
      recalled: 0,
      'sign-in': 1,
      'not-installed': 1,
      review: 2,
      setup: 2,
    })

    // 'all' includes every computer occurrence, blocking before waiting within each computer.
    const allGroups = groupInboxByComputer(merged, computers, { category: 'all' })
    expect(
      allGroups.map((g) => ({
        host: g.hostName,
        items: g.occurrences.map((o) => `${o.name}:${o.category}`),
      })),
    ).toEqual([
      { host: 'build-01', items: ['Linear:not-installed', 'Lark Bot:review'] },
      { host: 'gpu-box', items: ['Linear:review', 'Lark Bot:setup'] },
      { host: 'Mac mini', items: ['Linear:sign-in'] },
      { host: 'Studio PC', items: ['Linear:setup'] },
    ])

    // 'sign-in' shows ONLY Mac mini — build-01/gpu-box/Studio PC must NOT leak under sign-in.
    const signInGroups = groupInboxByComputer(merged, computers, { category: 'sign-in' })
    expect(
      signInGroups.map((g) => ({
        host: g.hostName,
        items: g.occurrences.map((o) => `${o.name}:${o.category}`),
      })),
    ).toEqual([{ host: 'Mac mini', items: ['Linear:sign-in'] }])

    // 'not-installed' surfaces build-01's failed occurrence even though Linear merged as sign-in.
    const notInstalledGroups = groupInboxByComputer(merged, computers, {
      category: 'not-installed',
    })
    expect(
      notInstalledGroups.map((g) => ({
        host: g.hostName,
        items: g.occurrences.map((o) => `${o.name}:${o.category}:${o.notInstalled}`),
      })),
    ).toEqual([{ host: 'build-01', items: ['Linear:not-installed:true'] }])

    // 'review' includes both gpu-box's Linear review and build-01's Lark Bot review.
    const reviewGroups = groupInboxByComputer(merged, computers, { category: 'review' })
    expect(
      reviewGroups.map((g) => ({
        host: g.hostName,
        items: g.occurrences.map((o) => `${o.name}:${o.category}`),
      })),
    ).toEqual([
      { host: 'build-01', items: ['Lark Bot:review'] },
      { host: 'gpu-box', items: ['Linear:review'] },
    ])

    // 'setup' includes both gpu-box's Lark Bot setup and Studio PC's Linear setup.
    const setupGroups = groupInboxByComputer(merged, computers, { category: 'setup' })
    expect(
      setupGroups.map((g) => ({
        host: g.hostName,
        items: g.occurrences.map((o) => `${o.name}:${o.category}`),
      })),
    ).toEqual([
      { host: 'gpu-box', items: ['Lark Bot:setup'] },
      { host: 'Studio PC', items: ['Linear:setup'] },
    ])

    // Combining onlyHostId + category also filters by that host's actual occurrence category.
    expect(
      groupInboxByComputer(merged, computers, {
        category: 'not-installed',
        onlyHostId: 'build-01',
      }).map((g) => `${g.hostName}:${g.occurrences.map((o) => o.name).join(',')}`),
    ).toEqual(['build-01:Linear'])
    expect(
      groupInboxByComputer(merged, computers, { category: 'sign-in', onlyHostId: 'build-01' }),
    ).toEqual([])

    // Snoozing a mixed-category item removes all of its occurrences from By computer counts/groups.
    const t0 = 1_700_000_000_000
    const { active } = partitionSnoozed(
      merged,
      { [inboxIssueId('mcp:linear', 'sign-in')]: computeSnoozeEntry('1h', t0, 0) },
      t0 + 1_000,
      0,
    )
    expect(countOccurrencesByCategory(active)).toEqual({
      all: 2,
      recalled: 0,
      'sign-in': 0,
      'not-installed': 0,
      review: 1,
      setup: 1,
    })
    expect(groupInboxByComputer(active, computers, { category: 'not-installed' })).toEqual([])
    expect(
      groupInboxByComputer(active, computers, { category: 'setup' }).map((g) => g.hostName),
    ).toEqual(['gpu-box'])
  })

  it('maps severities cleanly for all four categories', () => {
    expect(severityOfCategory('sign-in')).toBe('blocking')
    expect(severityOfCategory('not-installed')).toBe('blocking')
    expect(severityOfCategory('review')).toBe('waiting')
    expect(severityOfCategory('setup')).toBe('waiting')
  })
})

describe('marketplace-inbox snooze scheduling and expiry', () => {
  it('computes 1h, tomorrow morning (09:00 local), and next-check snooze entries', () => {
    const base = new Date(2026, 11, 20, 15, 30, 0, 0).getTime()

    const oneHour = computeSnoozeEntry('1h', base, 3)
    expect(oneHour).toEqual({
      mode: '1h',
      snoozedAt: base,
      dueAt: base + INBOX_SNOOZE_HOUR_MS,
      checkEpoch: 3,
    })

    const tomorrow = computeSnoozeEntry('tomorrow', base, 3)
    expect(tomorrow.dueAt).not.toBeNull()
    const dueDate = new Date(tomorrow.dueAt!)
    expect(dueDate.getFullYear()).toBe(2026)
    expect(dueDate.getMonth()).toBe(11)
    expect(dueDate.getDate()).toBe(21)
    expect(dueDate.getHours()).toBe(9)
    expect(dueDate.getMinutes()).toBe(0)

    const nextCheck = computeSnoozeEntry('next-check', base, 3)
    expect(nextCheck).toEqual({
      mode: 'next-check',
      snoozedAt: base,
      dueAt: null,
      checkEpoch: 3,
    })
  })

  it('expires timed snoozes when due and next-check snoozes when checkEpoch advances', () => {
    const t0 = 1_700_000_000_000
    const hourEntry = computeSnoozeEntry('1h', t0, 1)
    const checkEntry = computeSnoozeEntry('next-check', t0, 1)

    expect(isSnoozeActive(hourEntry, t0 + INBOX_SNOOZE_HOUR_MS - 1, 1)).toBe(true)
    expect(isSnoozeActive(hourEntry, t0 + INBOX_SNOOZE_HOUR_MS, 1)).toBe(false)

    expect(isSnoozeActive(checkEntry, t0 + 10_000_000, 1)).toBe(true)
    expect(isSnoozeActive(checkEntry, t0 + 10_000, 2)).toBe(false)
  })

  it('partitions active vs snoozed items and reports expired ids + earliest wake delay', () => {
    const t0 = 1_700_000_000_000
    const things = mergeInboxThings([
      makeOccurrence({ thingKey: 'mcp:linear', name: 'Linear', why: 'sign-in' }),
      makeOccurrence({ thingKey: 'plugins:ntfy', kind: 'plugins', name: 'ntfy', why: 'review' }),
      makeOccurrence({ thingKey: 'plugins:lark', kind: 'plugins', name: 'Lark', why: 'setup' }),
    ])
    const linearId = inboxIssueId('mcp:linear', 'sign-in')
    const ntfyId = inboxIssueId('plugins:ntfy', 'review')
    const larkId = inboxIssueId('plugins:lark', 'setup')

    const snoozed: Record<string, SnoozeEntry> = {
      [linearId]: computeSnoozeEntry('1h', t0, 0),
      [ntfyId]: computeSnoozeEntry('next-check', t0, 0),
    }

    // Halfway through the hour: Linear & ntfy are snoozed, only Lark is active.
    const mid = partitionSnoozed(things, snoozed, t0 + 30 * 60_000, 0)
    expect(mid.active.map((t) => t.id)).toEqual([larkId])
    expect(mid.snoozed.map((s) => s.thing.id)).toEqual([linearId, ntfyId])
    expect(mid.expiredIds).toEqual([])
    expect(nextSnoozeWakeMs(snoozed, t0 + 30 * 60_000)).toBe(30 * 60_000)

    // After 1 hour (same checkEpoch): Linear returns to active; ntfy remains snoozed.
    const afterHour = partitionSnoozed(things, snoozed, t0 + INBOX_SNOOZE_HOUR_MS, 0)
    expect(afterHour.active.map((t) => t.id)).toEqual([linearId, larkId])
    expect(afterHour.snoozed.map((s) => s.thing.id)).toEqual([ntfyId])
    expect(afterHour.expiredIds).toEqual([linearId])

    const pruned = pruneSnoozed(snoozed, t0 + INBOX_SNOOZE_HOUR_MS, 0)
    expect(pruned.expiredIds).toEqual([linearId])
    expect(Object.keys(pruned.next)).toEqual([ntfyId])
    expect(nextSnoozeWakeMs(pruned.next, t0 + INBOX_SNOOZE_HOUR_MS)).toBeNull()

    // After the next update check, ntfy expires too.
    const afterCheck = pruneSnoozed(pruned.next, t0 + INBOX_SNOOZE_HOUR_MS + 1000, 1)
    expect(afterCheck.expiredIds).toEqual([ntfyId])
    expect(afterCheck.next).toEqual({})
  })
})

describe('marketplace-inbox 24-hour once-only blocking toast rule', () => {
  it('toasts only blocking items, never waiting items, and never while the inbox is open', () => {
    const t0 = 1_700_000_000_000
    const waitingOnly = mergeInboxThings([
      makeOccurrence({ thingKey: 'plugins:ntfy', kind: 'plugins', name: 'ntfy', why: 'review' }),
      makeOccurrence({ thingKey: 'plugins:lark', kind: 'plugins', name: 'Lark', why: 'setup' }),
    ])
    expect(pickBlockingToast(waitingOnly, { inboxOpen: false, toastedAt: {}, now: t0 })).toBeNull()

    const mixed = mergeInboxThings([
      makeOccurrence({ thingKey: 'plugins:ntfy', kind: 'plugins', name: 'ntfy', why: 'review' }),
      makeOccurrence({ thingKey: 'mcp:linear', name: 'Linear', why: 'sign-in' }),
    ])
    expect(pickBlockingToast(mixed, { inboxOpen: true, toastedAt: {}, now: t0 })).toBeNull()

    const picked = pickBlockingToast(mixed, { inboxOpen: false, toastedAt: {}, now: t0 })
    expect(picked?.id).toBe(inboxIssueId('mcp:linear', 'sign-in'))
  })

  it('suppresses repeat toasts for the same thing within 24 hours and allows again at >= 24 hours', () => {
    const t0 = 1_700_000_000_000
    const linearId = inboxIssueId('mcp:linear', 'sign-in')
    const figmaId = inboxIssueId('mcp:figma', 'not-installed')
    const active = mergeInboxThings([
      makeOccurrence({
        thingKey: 'mcp:linear',
        name: 'Linear',
        hostId: null,
        hostName: 'Mac mini',
        why: 'sign-in',
      }),
      makeOccurrence({
        thingKey: 'mcp:linear',
        name: 'Linear',
        hostId: 'build-01',
        hostName: 'build-01',
        why: 'sign-in',
      }),
      makeOccurrence({
        thingKey: 'mcp:figma',
        name: 'Figma',
        hostId: 'gpu-box',
        hostName: 'gpu-box',
        why: 'failed',
        notInstalled: true,
      }),
    ])

    const toastedAt: Record<string, number> = { [linearId]: t0 }

    // 23h59m later: Linear is still cooled down, so Figma is picked instead.
    expect(
      pickBlockingToast(active, {
        inboxOpen: false,
        toastedAt,
        now: t0 + INBOX_TOAST_COOLDOWN_MS - 60_000,
      })?.id,
    ).toBe(figmaId)

    // With both toasted within 24h, nothing toasts.
    const bothToasted = { [linearId]: t0, [figmaId]: t0 + 10_000 }
    expect(
      pickBlockingToast(active, {
        inboxOpen: false,
        toastedAt: bothToasted,
        now: t0 + INBOX_TOAST_COOLDOWN_MS - 1,
      }),
    ).toBeNull()

    // Exactly 24h after Linear toasted, Linear is eligible again.
    expect(
      pickBlockingToast(active, {
        inboxOpen: false,
        toastedAt: bothToasted,
        now: t0 + INBOX_TOAST_COOLDOWN_MS,
      })?.id,
    ).toBe(linearId)
  })

  it('skips suppressed ids (such as snoozed items waking up) and prunes expired cooldown records', () => {
    const t0 = 1_700_000_000_000
    const linearId = inboxIssueId('mcp:linear', 'sign-in')
    const active = mergeInboxThings([
      makeOccurrence({ thingKey: 'mcp:linear', name: 'Linear', why: 'sign-in' }),
    ])

    expect(
      pickBlockingToast(active, {
        inboxOpen: false,
        toastedAt: {},
        suppressIds: new Set([linearId]),
        now: t0,
      }),
    ).toBeNull()

    const pruned = pruneToastedAt(
      {
        old: t0 - INBOX_TOAST_COOLDOWN_MS,
        fresh: t0 - 1_000,
      },
      t0,
    )
    expect(pruned).toEqual({ fresh: t0 - 1_000 })
  })

  it('suppresses immediately after manual unsnooze and allows toasting again after 24 hours', () => {
    const t0 = 1_700_000_000_000
    const linearId = inboxIssueId('mcp:linear', 'sign-in')
    const active = mergeInboxThings([
      makeOccurrence({ thingKey: 'mcp:linear', name: 'Linear', why: 'sign-in' }),
    ])

    // Manual unsnooze records a timestamped suppression at t0.
    const suppressedAt = recordToastSuppressions({}, [linearId], t0)
    expect(isToastSuppressed(suppressedAt, linearId, t0)).toBe(true)
    expect(findNewlyAppearedThings(active, new Set(), suppressedAt, t0)).toEqual([])
    expect(
      pickBlockingToast(active, {
        inboxOpen: false,
        toastedAt: {},
        suppressedAt,
        now: t0,
      }),
    ).toBeNull()

    // Still suppressed 1 ms before the 24-hour cooldown expires.
    expect(
      pickBlockingToast(active, {
        inboxOpen: false,
        toastedAt: {},
        suppressedAt,
        now: t0 + INBOX_TOAST_COOLDOWN_MS - 1,
      }),
    ).toBeNull()

    // Eligible again once 24 hours have elapsed and pruned from memory.
    const afterCooldown = t0 + INBOX_TOAST_COOLDOWN_MS
    expect(isToastSuppressed(suppressedAt, linearId, afterCooldown)).toBe(false)
    expect(pruneToastSuppressions(suppressedAt, afterCooldown)).toEqual({})
    expect(
      pickBlockingToast(active, {
        inboxOpen: false,
        toastedAt: {},
        suppressedAt,
        now: afterCooldown,
      })?.id,
    ).toBe(linearId)
  })

  it('expires suppression after timed and next-check snooze wake-ups once 24 hours pass', () => {
    const t0 = 1_700_000_000_000
    const linearId = inboxIssueId('mcp:linear', 'sign-in')
    const figmaId = inboxIssueId('mcp:figma', 'not-installed')
    const things = mergeInboxThings([
      makeOccurrence({ thingKey: 'mcp:linear', name: 'Linear', why: 'sign-in' }),
      makeOccurrence({
        thingKey: 'mcp:figma',
        name: 'Figma',
        why: 'failed',
        notInstalled: true,
      }),
    ])

    let snoozed: Record<string, SnoozeEntry> = {
      [linearId]: computeSnoozeEntry('1h', t0, 0),
      [figmaId]: computeSnoozeEntry('next-check', t0, 0),
    }
    let suppressedAt: Record<string, number> = {}

    // 1 hour later: Linear's timed snooze expires without an immediate toast.
    const tWakeLinear = t0 + INBOX_SNOOZE_HOUR_MS
    const prunedHour = pruneSnoozed(snoozed, tWakeLinear, 0)
    snoozed = prunedHour.next
    expect(prunedHour.expiredIds).toEqual([linearId])
    suppressedAt = recordToastSuppressions(suppressedAt, prunedHour.expiredIds, tWakeLinear)

    const activeAfterHour = partitionSnoozed(things, snoozed, tWakeLinear, 0).active
    expect(findNewlyAppearedThings(activeAfterHour, new Set(), suppressedAt, tWakeLinear)).toEqual(
      [],
    )
    expect(
      pickBlockingToast(activeAfterHour, {
        inboxOpen: false,
        toastedAt: {},
        suppressedAt,
        now: tWakeLinear,
      }),
    ).toBeNull()

    // 2 hours after t0: an update check wakes Figma's next-check snooze without an immediate toast.
    const tWakeFigma = t0 + 2 * INBOX_SNOOZE_HOUR_MS
    const prunedCheck = pruneSnoozed(snoozed, tWakeFigma, 1)
    snoozed = prunedCheck.next
    expect(prunedCheck.expiredIds).toEqual([figmaId])
    suppressedAt = recordToastSuppressions(suppressedAt, prunedCheck.expiredIds, tWakeFigma)

    const activeAfterCheck = partitionSnoozed(things, snoozed, tWakeFigma, 1).active
    expect(
      pickBlockingToast(activeAfterCheck, {
        inboxOpen: false,
        toastedAt: {},
        suppressedAt,
        now: tWakeFigma,
      }),
    ).toBeNull()

    // 24 hours after Linear woke (before Figma's 24h): only Linear is eligible.
    const tLinearEligible = tWakeLinear + INBOX_TOAST_COOLDOWN_MS
    expect(
      pickBlockingToast(activeAfterCheck, {
        inboxOpen: false,
        toastedAt: {},
        suppressedAt,
        now: tLinearEligible,
      })?.id,
    ).toBe(linearId)

    // After Linear toasts and Figma crosses 24 hours since its wake-up, Figma becomes eligible.
    const tFigmaEligible = tWakeFigma + INBOX_TOAST_COOLDOWN_MS
    expect(
      pickBlockingToast(activeAfterCheck, {
        inboxOpen: false,
        toastedAt: { [linearId]: tLinearEligible },
        suppressedAt,
        now: tFigmaEligible,
      })?.id,
    ).toBe(figmaId)
  })

  it('suppresses items appearing while inbox is open across close, then allows toasting after 24 hours', () => {
    const t0 = 1_700_000_000_000
    const linearId = inboxIssueId('mcp:linear', 'sign-in')
    const active = mergeInboxThings([
      makeOccurrence({ thingKey: 'mcp:linear', name: 'Linear', why: 'sign-in' }),
    ])

    // Appears while inbox is open -> newly appeared, suppressed, no toast.
    let suppressedAt: Record<string, number> = {}
    const newlyAppeared = findNewlyAppearedThings(active, new Set(), suppressedAt, t0)
    expect(newlyAppeared.map((item) => item.id)).toEqual([linearId])
    suppressedAt = recordToastSuppressions(
      suppressedAt,
      newlyAppeared.map((item) => item.id),
      t0,
    )
    expect(
      pickBlockingToast(active, {
        inboxOpen: true,
        toastedAt: {},
        suppressedAt,
        now: t0,
      }),
    ).toBeNull()

    // Closing the inbox shortly afterwards must not immediately toast the item the user just saw.
    const tClose = t0 + 30_000
    expect(
      pickBlockingToast(active, {
        inboxOpen: false,
        toastedAt: {},
        suppressedAt,
        now: tClose,
      }),
    ).toBeNull()

    // Still unresolved 24 hours later with inbox closed -> eligible to toast again.
    const tAfterCooldown = t0 + INBOX_TOAST_COOLDOWN_MS
    expect(
      pickBlockingToast(active, {
        inboxOpen: false,
        toastedAt: {},
        suppressedAt,
        now: tAfterCooldown,
      })?.id,
    ).toBe(linearId)
  })

  it('clears suppression on resolution so a reappearing issue with the same id is newly appeared and toasts immediately', () => {
    const t0 = 1_700_000_000_000
    const linearId = inboxIssueId('mcp:linear', 'sign-in')
    const initial = mergeInboxThings([
      makeOccurrence({ thingKey: 'mcp:linear', name: 'Linear', why: 'sign-in' }),
    ])

    // Issue was suppressed (e.g. unsnoozed or appeared while inbox was open).
    let suppressedAt = recordToastSuppressions({}, [linearId], t0)
    expect(
      pickBlockingToast(initial, {
        inboxOpen: false,
        toastedAt: {},
        suppressedAt,
        now: t0 + 60_000,
      }),
    ).toBeNull()

    // Issue resolves on an online host -> suppression entry is cleared.
    const tResolved = t0 + 5 * 60_000
    const resolved = detectResolvedThings(initial, [], new Set([null]), new Set())
    expect(resolved.map((item) => item.id)).toEqual([linearId])
    suppressedAt = clearToastSuppressions(
      suppressedAt,
      resolved.map((item) => item.id),
      tResolved,
    )
    expect(suppressedAt).toEqual({})

    // Later, the same deterministic `thingKey|category` issue reappears.
    const tReappear = t0 + 10 * 60_000
    const reappeared = mergeInboxThings([
      makeOccurrence({ thingKey: 'mcp:linear', name: 'Linear', why: 'sign-in' }),
    ])
    expect(reappeared[0]!.id).toBe(linearId)

    // Treated as newly appeared again (not silently ignored).
    expect(findNewlyAppearedThings(reappeared, new Set(), suppressedAt, tReappear)).toHaveLength(1)

    // When inbox is closed, it can toast immediately.
    expect(
      pickBlockingToast(reappeared, {
        inboxOpen: false,
        toastedAt: {},
        suppressedAt,
        now: tReappear,
      })?.id,
    ).toBe(linearId)

    // When inbox is open on reappear, no toast fires and it can be suppressed freshly.
    expect(
      pickBlockingToast(reappeared, {
        inboxOpen: true,
        toastedAt: {},
        suppressedAt,
        now: tReappear,
      }),
    ).toBeNull()
    const freshSuppression = recordToastSuppressions(suppressedAt, [linearId], tReappear)
    expect(
      pickBlockingToast(reappeared, {
        inboxOpen: false,
        toastedAt: {},
        suppressedAt: freshSuppression,
        now: tReappear + 1_000,
      }),
    ).toBeNull()
  })

  it('prunes disappeared and expired suppression entries while preserving entries when scope is incomplete', () => {
    const t0 = 1_700_000_000_000
    const linearId = inboxIssueId('mcp:linear', 'sign-in')
    const figmaId = inboxIssueId('mcp:figma', 'not-installed')
    const staleId = inboxIssueId('mcp:sentry', 'not-installed')

    const suppressedAt: Record<string, number> = {
      [linearId]: t0 - 1_000,
      [figmaId]: t0 - 1_000,
      [staleId]: t0 - INBOX_TOAST_COOLDOWN_MS,
      'mcp:bad|sign-in': Number.NaN,
    }

    // Without activeIds (e.g. a remote host is offline or view is pinned), only expired/invalid
    // entries are evicted so active suppressions on offline hosts are not lost.
    expect(pruneToastSuppressions(suppressedAt, t0)).toEqual({
      [linearId]: t0 - 1_000,
      [figmaId]: t0 - 1_000,
    })

    // With activeIds (full online scope), entries no longer active (such as a snooze that expired
    // after the issue already disappeared) are also evicted.
    expect(pruneToastSuppressions(suppressedAt, t0, new Set([linearId]))).toEqual({
      [linearId]: t0 - 1_000,
    })

    // Recording or clearing suppressions also evicts expired entries so memory stays bounded.
    const afterRecord = recordToastSuppressions(
      { [staleId]: t0 - INBOX_TOAST_COOLDOWN_MS },
      [linearId],
      t0,
    )
    expect(afterRecord).toEqual({ [linearId]: t0 })

    const afterClear = clearToastSuppressions(
      { [linearId]: t0 - 1_000, [staleId]: t0 - INBOX_TOAST_COOLDOWN_MS },
      [linearId],
      t0,
    )
    expect(afterClear).toEqual({})
  })
})

describe('marketplace-inbox handled ledger and resolution detection', () => {
  it('retains handled records for 7 days newest first and deduplicates by issue id', () => {
    const t0 = 1_700_000_000_000
    const stale: HandledEntry = {
      id: inboxIssueId('mcp:old', 'sign-in'),
      thingKey: 'mcp:old',
      name: 'Old',
      kind: 'mcp',
      category: 'sign-in',
      hostCount: 1,
      hostName: 'Mac mini',
      handledAt: t0 - INBOX_HANDLED_RETENTION_MS - 1,
    }
    const existing: HandledEntry = {
      id: inboxIssueId('mcp:linear', 'sign-in'),
      thingKey: 'mcp:linear',
      name: 'Linear',
      kind: 'mcp',
      category: 'sign-in',
      hostCount: 1,
      hostName: 'Mac mini',
      handledAt: t0 - 60_000,
    }
    const updated: HandledEntry = {
      ...existing,
      hostCount: 3,
      handledAt: t0,
    }

    const next = recordHandled([stale, existing], updated, t0)
    expect(next).toEqual([updated])
    expect(pruneHandled([stale], t0)).toEqual([])
  })

  it('detects resolved items on online hosts while ignoring offline hosts and snoozed items', () => {
    const prev = mergeInboxThings([
      makeOccurrence({
        thingKey: 'mcp:linear',
        name: 'Linear',
        hostId: null,
        hostName: 'Mac mini',
        why: 'sign-in',
      }),
      makeOccurrence({
        thingKey: 'mcp:figma',
        name: 'Figma',
        hostId: 'build-01',
        hostName: 'build-01',
        why: 'failed',
      }),
      makeOccurrence({
        thingKey: 'plugins:ntfy',
        kind: 'plugins',
        name: 'ntfy',
        hostId: null,
        hostName: 'Mac mini',
        why: 'review',
      }),
    ])

    // All three disappeared from active:
    // - Linear disappeared while Mac mini is online -> resolved!
    // - Figma disappeared because build-01 went offline -> NOT resolved!
    // - ntfy was snoozed -> NOT resolved!
    const resolved = detectResolvedThings(
      prev,
      [],
      new Set([null]),
      new Set([inboxIssueId('plugins:ntfy', 'review')]),
    )
    expect(resolved.map((t) => t.name)).toEqual(['Linear'])
  })
})
