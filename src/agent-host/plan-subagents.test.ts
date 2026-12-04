import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PlanEntry } from '@shared/thread'
import { startTestHost, type TestHost } from './testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

describe('plan step to child session linking in SessionManager', () => {
  it('links delegated child sessions to active plan steps and preserves them across plan updates', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()

    const { id: parentId } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(parentId)
    await window.untilStatus(parentId, 'ready')

    // Step 1 starts in progress.
    expect(
      host.host.sessions.planSet(parentId, [
        { content: '1. Investigate worktree cleanup', priority: 'medium', status: 'in_progress' },
        { content: '2. Implement parallel fixes', priority: 'medium', status: 'pending' },
        { content: '3. Verify in main session', priority: 'medium', status: 'pending' },
      ]),
    ).toBe(true)

    await window.untilEntry(parentId, (entry) => entry.kind === 'plan')

    // Delegating a child session while step 1 is in progress links it to step 1.
    const child1 = await window.request('sessions.delegate', {
      sessionId: parentId,
      agentId: 'fake-agent',
      title: 'Research sub-session',
      content: [{ type: 'text', text: 'Inspect worktree lifecycle.' }],
    })

    await window.until(() => {
      const plan = window
        .entries(parentId)
        .findLast((entry): entry is PlanEntry => entry.kind === 'plan')
      return plan?.items[0]?.sessionIds?.includes(child1.id) === true
    })

    // Advance plan to step 2 (in_progress): step 1 keeps child1's link.
    expect(
      host.host.sessions.planSet(parentId, [
        { content: '1. Investigate worktree cleanup', priority: 'medium', status: 'completed' },
        { content: '2. Implement parallel fixes', priority: 'medium', status: 'in_progress' },
        { content: '3. Verify in main session', priority: 'medium', status: 'pending' },
      ]),
    ).toBe(true)

    // Spawn two parallel child sessions during step 2.
    const child2 = await window.request('sessions.delegate', {
      sessionId: parentId,
      agentId: 'fake-agent',
      title: 'Scheduler worker',
      content: [{ type: 'text', text: 'Update scheduler.' }],
    })
    const child3 = await window.request('sessions.delegate', {
      sessionId: parentId,
      agentId: 'fake-agent',
      title: 'Tests worker',
      content: [{ type: 'text', text: 'Add edge case tests.' }],
    })

    await window.until(() => {
      const plan = window
        .entries(parentId)
        .findLast((entry): entry is PlanEntry => entry.kind === 'plan')
      return (
        plan?.items[0]?.sessionIds?.includes(child1.id) === true &&
        plan?.items[1]?.sessionIds?.includes(child2.id) === true &&
        plan?.items[1]?.sessionIds?.includes(child3.id) === true
      )
    })

    // Advance to step 3 (main session, no child spawned): step 1 & step 2 links remain intact.
    expect(
      host.host.sessions.planSet(parentId, [
        { content: '1. Investigate worktree cleanup', priority: 'medium', status: 'completed' },
        { content: '2. Implement parallel fixes', priority: 'medium', status: 'completed' },
        { content: '3. Verify in main session', priority: 'medium', status: 'in_progress' },
      ]),
    ).toBe(true)

    await window.until(() => {
      const plan = window
        .entries(parentId)
        .findLast((entry): entry is PlanEntry => entry.kind === 'plan')
      return plan?.items[2]?.status === 'in_progress'
    })

    const latestPlan = window
      .entries(parentId)
      .findLast((entry): entry is PlanEntry => entry.kind === 'plan')
    expect(latestPlan?.items[0]?.sessionIds).toEqual([child1.id])
    expect(latestPlan?.items[1]?.sessionIds).toEqual([child2.id, child3.id])
    expect(latestPlan?.items[2]?.sessionIds).toBeUndefined()

    // Snapshot RPC also returns the persisted step-to-child links.
    const snapshot = await window.request('sessions.snapshot', { sessionId: parentId })
    const snapshotPlan = snapshot.entries.findLast(
      (entry): entry is PlanEntry => entry.kind === 'plan',
    )
    expect(snapshotPlan?.items[0]?.sessionIds).toEqual([child1.id])
    expect(snapshotPlan?.items[1]?.sessionIds).toEqual([child2.id, child3.id])
    expect(snapshotPlan?.items[2]?.sessionIds).toBeUndefined()
  })

  it('carries linked child sessions forward when a new turn creates a continuation plan entry', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()

    const { id: parentId } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(parentId)
    await window.untilStatus(parentId, 'ready')

    // Turn 1 sets a plan and delegates step 1 to a child session.
    expect(
      host.host.sessions.planSet(parentId, [
        { content: '1. Audit worktree lifecycle', priority: 'medium', status: 'in_progress' },
        { content: '2. Update scheduler', priority: 'medium', status: 'pending' },
      ]),
    ).toBe(true)

    const child1 = await window.request('sessions.delegate', {
      sessionId: parentId,
      agentId: 'fake-agent',
      title: 'Audit worker',
      content: [{ type: 'text', text: 'Audit worktree.' }],
    })

    // Wait for child1 to finish and report back, which starts a fresh turn on the parent.
    await window.until(() =>
      window
        .entries(parentId)
        .some((entry) => entry.kind === 'user' && entry.from?.sessionId === child1.id),
    )
    await window.untilStatus(parentId, 'ready')

    // Turn 2 adds a new plan entry (because the turn scope reset): step 1 keeps child1's link.
    expect(
      host.host.sessions.planSet(parentId, [
        { content: '1. Audit worktree lifecycle', priority: 'medium', status: 'completed' },
        { content: '2. Update scheduler', priority: 'medium', status: 'in_progress' },
      ]),
    ).toBe(true)

    await window.until(() => {
      const plan = window
        .entries(parentId)
        .findLast((entry): entry is PlanEntry => entry.kind === 'plan')
      return plan?.items[0]?.status === 'completed'
    })

    const plans = window
      .entries(parentId)
      .filter((entry): entry is PlanEntry => entry.kind === 'plan')
    expect(plans.length).toBeGreaterThanOrEqual(2)
    expect(plans.at(-1)?.items[0]?.sessionIds).toEqual([child1.id])
    expect(plans.at(-1)?.items[1]?.sessionIds).toBeUndefined()
  })
})
