import { mkdir } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

describe('lazy archived session RPCs', () => {
  it('excludes archived sessions on request, paginates archived listings, computes stats, hydrates families, re-emits descendants on unarchive, and returns archived search summaries', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()

    const rawSecondProject = await tempFolder('kettu-arch-proj2-')
    const rawArchivedProject = await tempFolder('kettu-arch-proj3-')
    await mkdir(rawSecondProject, { recursive: true })
    await mkdir(rawArchivedProject, { recursive: true })
    const secondProject = (await window.request('projects.add', { path: rawSecondProject })).path
    const archivedProject = (await window.request('projects.add', { path: rawArchivedProject }))
      .path

    const active = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    const parent = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.request('sessions.rename', { sessionId: parent.id, title: 'Parent alpha' })
    const child = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      parentId: parent.id,
    })
    await window.request('sessions.rename', { sessionId: child.id, title: 'Child beta' })

    // Give the searchable archived session real conversation text so sessions.search finds it.
    const searchable = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: secondProject,
    })
    await window.open(searchable.id)
    await window.untilStatus(searchable.id, 'ready')
    await window.request('sessions.rename', {
      sessionId: searchable.id,
      title: 'Deploy checklist',
    })
    await window.request('sessions.prompt', {
      sessionId: searchable.id,
      content: [{ type: 'text', text: 'unique-archived-needle-5466' }],
    })
    await window.untilStatus(searchable.id, 'ready')

    const scratch = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: null,
    })
    await window.request('sessions.rename', { sessionId: scratch.id, title: 'Scratch note' })

    const activeParent = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.request('sessions.rename', {
      sessionId: activeParent.id,
      title: 'Live parent',
    })
    const soloArchivedChild = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      parentId: activeParent.id,
    })
    await window.request('sessions.rename', {
      sessionId: soloArchivedChild.id,
      title: 'Archived sub-task',
    })

    // Session inside an archived project stays unarchived on its own.
    const inArchivedProject = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: archivedProject,
    })
    await window.request('projects.archive', { path: archivedProject })

    // Archive sessions in distinct steps so archivedAt ordering is deterministic.
    await window.request('sessions.archive', { sessionId: parent.id, subSessions: true })
    await window.request('sessions.archive', { sessionId: searchable.id })
    await window.request('sessions.archive', { sessionId: scratch.id })
    await window.request('sessions.archive', { sessionId: soloArchivedChild.id })

    // 1. Legacy sessions.list({}) returns all sessions; excludeArchived omits archived ones only.
    const allListed = await window.request('sessions.list', {})
    const activeListed = await window.request('sessions.list', { excludeArchived: true })
    expect(allListed.map((s) => s.id)).toEqual(
      expect.arrayContaining([
        active.id,
        parent.id,
        child.id,
        searchable.id,
        scratch.id,
        activeParent.id,
        soloArchivedChild.id,
        inArchivedProject.id,
      ]),
    )
    expect(activeListed.map((s) => s.id).sort()).toEqual(
      [active.id, activeParent.id, inArchivedProject.id].sort(),
    )

    // 2. Cursor pagination across top-level archived items (4 top-level archived items).
    const page1 = await window.request('sessions.listArchived', { limit: 2 })
    expect(page1.totalArchived).toBe(4)
    expect(page1.total).toBe(4)
    expect(page1.items).toHaveLength(2)
    expect(page1.nextCursor).not.toBeNull()
    expect(page1.projectFacets).toEqual(
      expect.arrayContaining([
        { projectPath: host.project, count: 2 },
        { projectPath: secondProject, count: 1 },
        { projectPath: null, count: 1 },
      ]),
    )
    expect(page1.agentFacets).toEqual([{ agentId: 'fake-agent', count: 4 }])

    const page2 = await window.request('sessions.listArchived', {
      limit: 2,
      cursor: page1.nextCursor!,
    })
    expect(page2.items).toHaveLength(2)
    expect(page2.nextCursor).toBeNull()
    const pagedIds = [...page1.items, ...page2.items].map((item) => item.summary.id)
    expect(new Set(pagedIds).size).toBe(4)
    expect(pagedIds.sort()).toEqual(
      [parent.id, searchable.id, scratch.id, soloArchivedChild.id].sort(),
    )

    // Verify subSessionCount on parent and parentTitle on solo-archived child.
    const allItems = [...page1.items, ...page2.items]
    expect(allItems.find((i) => i.summary.id === parent.id)?.subSessionCount).toBe(1)
    expect(allItems.find((i) => i.summary.id === soloArchivedChild.id)?.parentTitle).toBe(
      'Live parent',
    )

    // Project, scratch (null), query, and includeDescendants filters.
    const scratchOnly = await window.request('sessions.listArchived', { projectPath: null })
    expect(scratchOnly.items.map((i) => i.summary.id)).toEqual([scratch.id])
    expect(scratchOnly.total).toBe(1)
    expect(scratchOnly.totalArchived).toBe(4)

    const byQuery = await window.request('sessions.listArchived', { query: 'checklist' })
    expect(byQuery.items.map((i) => i.summary.id)).toEqual([searchable.id])

    const withDescendants = await window.request('sessions.listArchived', {
      query: 'Child beta',
      includeDescendants: true,
    })
    expect(withDescendants.items.map((i) => i.summary.id)).toEqual([child.id])
    expect(withDescendants.items[0]?.parentTitle).toBe('Parent alpha')

    // 3. Aggregate archived stats stay accurate across projects and hierarchy.
    const stats = await window.request('sessions.archivedStats', undefined)
    expect(stats.total).toBe(5) // parent, child, searchable, scratch, soloArchivedChild
    expect(stats.topLevel).toBe(4)
    expect(stats.lastUserStartedAt).not.toBeNull()
    expect(stats.byProject[host.project]).toBe(3) // parent, child, soloArchivedChild
    expect(stats.byProject[secondProject]).toBe(1)
    expect(stats.byProjectTopLevel[host.project]).toBe(1) // parent only (child + soloArchivedChild share parent in host.project)
    expect(stats.byProjectTopLevel[secondProject]).toBe(1)

    // 4. Single and family summary hydration.
    const single = await window.request('sessions.summary', { sessionId: child.id })
    expect(single.summary?.id).toBe(child.id)
    expect(single.related?.map((s) => s.id)).toEqual([parent.id])

    const parentFamily = await window.request('sessions.summary', {
      sessionId: parent.id,
      includeFamily: true,
    })
    expect(parentFamily.summary?.id).toBe(parent.id)
    expect(parentFamily.related?.map((s) => s.id)).toEqual([child.id])

    const missing = await window.request('sessions.summary', { sessionId: 'does-not-exist' })
    expect(missing).toEqual({ summary: null })

    // 5. Search hits for archived sessions include inline summary and archived flag.
    const searchResult = await window.request('sessions.search', {
      query: 'unique-archived-needle-5466',
      includeArchived: true,
    })
    const archivedHit = searchResult.hits.find((h) => h.sessionId === searchable.id)
    expect(archivedHit).toBeDefined()
    expect(archivedHit?.archived).toBe(true)
    expect(archivedHit?.summary?.id).toBe(searchable.id)
    expect(archivedHit?.summary?.title).toBe('Deploy checklist')

    // 6. Unarchiving parent re-emits summaries for BOTH parent and implicitly-archived child.
    const eventOffset = window.events.length
    await window.request('sessions.unarchive', { sessionId: parent.id })
    const restoredSummaries = window.events
      .slice(eventOffset)
      .filter(
        (event): event is { type: 'session.summary'; summary: SessionSummary } =>
          event.type === 'session.summary',
      )
      .map((event) => event.summary.id)
    expect(restoredSummaries).toContain(parent.id)
    expect(restoredSummaries).toContain(child.id)

    const statsAfterUnarchive = await window.request('sessions.archivedStats', undefined)
    expect(statsAfterUnarchive.total).toBe(3)
    expect(statsAfterUnarchive.topLevel).toBe(3)
  })
})
