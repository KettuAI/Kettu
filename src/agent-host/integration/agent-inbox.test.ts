import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { ALREADY_ANSWERED, type HostEvent } from '@shared/agent-host'
import type { AgentInboxItem } from '@shared/agent-inbox'
import { PortRequestError } from '@shared/port-rpc'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'

// Valid 1x1 PNG bytes for preview image tests.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

async function callMcpTool(
  host: TestHost,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  isError?: boolean
  content: { type: string; text?: string }[]
  structuredContent?: Record<string, unknown>
}> {
  const [server] = host.host.artifactService.servers(sessionId, host.project)
  if (!server || server.type !== 'http') throw new Error('Expected Kettu HTTP MCP server')
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      ...Object.fromEntries(server.headers.map((header) => [header.name, header.value])),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const payload = (await response.json()) as {
    result?: {
      isError?: boolean
      content: { type: string; text?: string }[]
      structuredContent?: Record<string, unknown>
    }
    error?: { message: string }
  }
  if (!payload.result) throw new Error(payload.error?.message ?? 'MCP tool call failed')
  return payload.result
}

function inboxEvents(port: TestPort): Extract<HostEvent, { type: 'agentInbox.changed' }>[] {
  return port.events.filter(
    (event): event is Extract<HostEvent, { type: 'agentInbox.changed' }> =>
      event.type === 'agentInbox.changed',
  )
}

async function readySession(
  options: { userDataPath?: string; projectDir?: string } = {},
): Promise<{ host: TestHost; window: TestPort; id: string }> {
  const host = await startTestHost(options)
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  return { host, window, id }
}

it('posts non-blocking inbox items via post_inbox, stores preview blobs, never inflates permissionCount, and persists across host restarts', async () => {
  const userDataPath = await tempFolder('kettu-inbox-data-')
  const projectDir = await tempFolder('kettu-inbox-project-')
  await writeFile(path.join(projectDir, 'preview.png'), PNG_1X1)

  const { host, window, id } = await readySession({ userDataPath, projectDir })
  const mobile = host.connect({
    id: 'ios-device-1',
    name: 'iPhone',
    imageRefs: true,
    structuredDiff: true,
  })

  // Ensure the session has a persisted thread row before storing blobs.
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/status' }],
  })
  await window.untilStatus(id, 'ready')

  // Trivial /status Q&A turn should not spam an auto-report.
  expect((await window.request('agentInbox.list', { status: 'all' })).items).toEqual([])

  // Call post_inbox via the real Kettu MCP HTTP endpoint with image + HTML previews.
  const mcpRes = await callMcpTool(host, id, 'post_inbox', {
    kind: 'default_chosen',
    title: 'Picked compact card spacing',
    context: 'Proceeded with compact spacing and kept working.',
    options: [
      {
        id: 'compact',
        title: 'Compact',
        recommended: true,
        preview: { image: 'preview.png' },
      },
      {
        id: 'spacious',
        title: 'Spacious',
        preview: { html: '<div style="padding:16px">Spacious</div>' },
      },
    ],
    facts: [{ label: 'Scope', value: 'Inbox rows', mono: true }],
  })

  expect(mcpRes.isError).toBeUndefined()
  expect(mcpRes.structuredContent).toMatchObject({ ok: true, status: 'open' })
  const itemId = String(mcpRes.structuredContent?.id)

  // Non-blocking: never increments permissionCount or sessions.requests.
  expect(window.summary(id)?.permissionCount).toBe(0)
  expect(await window.request('sessions.requests', { sessionId: id })).toEqual({
    entries: [],
    askedAt: {},
    suggestions: [],
  })

  // Both local window and paired mobile device receive agentInbox.changed live.
  await window.until(() => inboxEvents(window).some((e) => e.item?.id === itemId))
  await mobile.until(() => inboxEvents(mobile).some((e) => e.item?.id === itemId))

  // Mobile client can list and read the preview blobs via sessions.blob.
  const listed = await mobile.request('agentInbox.list', { status: 'open' })
  expect(listed.items).toHaveLength(1)
  const item = listed.items[0]!
  expect(item).toMatchObject({
    id: itemId,
    sessionId: id,
    kind: 'default_chosen',
    renderKind: 'pick',
    unread: true,
    status: 'open',
  })
  const imageBlob = item.options?.[0]?.preview?.blob
  const htmlBlob = item.options?.[1]?.preview?.htmlBlob
  expect(imageBlob).toMatch(/^[0-9a-f]{64}$/)
  expect(htmlBlob).toMatch(/^[0-9a-f]{64}$/)

  const fetchedImage = await mobile.request('sessions.blob', { sessionId: id, hash: imageBlob! })
  expect(fetchedImage.mimeType).toBe('image/png')
  expect(Buffer.from(fetchedImage.bytes)).toEqual(PNG_1X1)

  const fetchedHtml = await mobile.request('sessions.blob', { sessionId: id, hash: htmlBlob! })
  expect(fetchedHtml.mimeType).toBe('text/html; charset=utf-8')
  expect(Buffer.from(fetchedHtml.bytes).toString('utf8')).toContain('Spacious')

  // Lifecycle RPCs: markRead, markAllRead, later, reopen, archive.
  const readRes = await mobile.request('agentInbox.markRead', { id: itemId, unread: false })
  expect(readRes.item.unread).toBe(false)
  await mobile.request('agentInbox.markRead', { id: itemId, unread: true })
  expect((await mobile.request('agentInbox.markAllRead', {})).count).toBe(1)

  const snoozed = await mobile.request('agentInbox.later', {
    id: itemId,
    until: Date.now() + 60_000,
  })
  expect(snoozed.item.laterAt).toBeGreaterThan(Date.now())

  // Restart host and verify item and preview blobs persist cleanly.
  await host.stop()
  hosts.pop()

  const restarted = await startTestHost({ userDataPath, projectDir })
  hosts.push(restarted)
  const nextWindow = restarted.connect()

  const afterRestart = await nextWindow.request('agentInbox.list', { status: 'open' })
  expect(afterRestart.items).toHaveLength(1)
  expect(afterRestart.items[0]?.id).toBe(itemId)
  expect(afterRestart.items[0]?.unread).toBe(false)
  expect(afterRestart.items[0]?.laterAt).toBe(snoozed.item.laterAt)

  const blobAfterRestart = await nextWindow.request('sessions.blob', {
    sessionId: id,
    hash: imageBlob!,
  })
  expect(Buffer.from(blobAfterRestart.bytes)).toEqual(PNG_1X1)
})

it('enforces silent vs wake answering semantics and queues follow-ups during an active turn', async () => {
  const { host, window, id } = await readySession()

  // 1. default_chosen: confirming recommended default with no text marks done WITHOUT waking session.
  const res1 = await callMcpTool(host, id, 'post_inbox', {
    kind: 'default_chosen',
    title: 'Keep default timeout',
    options: [
      { id: 'rec', title: '30s (Recommended)', recommended: true },
      { id: 'alt', title: '60s' },
    ],
  })
  const keepId = String(res1.structuredContent?.id)
  const beforeEntries = window.entries(id).length

  const keepAnswer = await window.request('agentInbox.answer', {
    id: keepId,
    answer: { option: 'rec' },
  })
  expect(keepAnswer.item.status).toBe('done')
  expect(keepAnswer.item.done?.outcome).toBe('Kept the default')
  expect(window.summary(id)?.status).toBe('ready')
  expect(window.entries(id).length).toBe(beforeEntries)

  // Double-answer is rejected with ALREADY_ANSWERED.
  let err: unknown
  try {
    await window.request('agentInbox.answer', { id: keepId, answer: { option: 'alt' } })
  } catch (e) {
    err = e
  }
  expect(err).toBeInstanceOf(PortRequestError)
  expect((err as PortRequestError).data).toMatchObject({ reason: ALREADY_ANSWERED })

  // Reopen moves it back to open, then switching to non-default wakes the session with an inbox_answer event.
  const reopened = await window.request('agentInbox.reopen', { id: keepId })
  expect(reopened.item.status).toBe('open')
  expect(reopened.item.done).toBeUndefined()

  const switchAnswer = await window.request('agentInbox.answer', {
    id: keepId,
    answer: { option: 'alt', text: 'Need longer timeout on CI' },
  })
  expect(switchAnswer.item.status).toBe('done')
  expect(switchAnswer.item.done?.outcome).toBe('Sent follow-up to session')

  // Wait for the injected follow-up turn to complete and verify the Kettu inbox_answer event entry.
  await window.until(() =>
    window
      .entries(id)
      .some(
        (entry) =>
          entry.kind === 'user' &&
          entry.kettu === true &&
          entry.from?.event?.kind === 'inbox_answer' &&
          entry.from.event.inboxId === keepId,
      ),
  )
  await window.untilStatus(id, 'ready')

  // 2. archive marks done silently without waking the session.
  const res2 = await callMcpTool(host, id, 'post_inbox', {
    kind: 'hand_off',
    title: 'Optional manual check',
  })
  const archiveId = String(res2.structuredContent?.id)
  const entriesBeforeArchive = window.entries(id).length
  const archived = await window.request('agentInbox.archive', { id: archiveId })
  expect(archived.item.status).toBe('done')
  expect(archived.item.done?.answer).toBe('archive')
  expect(window.entries(id).length).toBe(entriesBeforeArchive)

  // 2b. Plain report defaults to renderKind: 'report' (follow-up text wakes session), while
  // explicit approval report keeps Decline (silent) / Approve (wakes session) (#5553).
  const plainReportRes = await callMcpTool(host, id, 'post_inbox', {
    kind: 'report',
    title: 'Completed refactor',
    context: '**Done**\n- Updated `overview.css`',
  })
  const plainReportId = String(plainReportRes.structuredContent?.id)
  const plainItem = (await window.request('agentInbox.list', { status: 'open' })).items.find(
    (i) => i.id === plainReportId,
  )
  expect(plainItem?.renderKind).toBe('report')
  await window.request('agentInbox.answer', {
    id: plainReportId,
    answer: { text: 'Also verify dark mode' },
  })
  await window.until(() =>
    window
      .entries(id)
      .some(
        (entry) =>
          entry.kind === 'user' &&
          entry.from?.event?.kind === 'inbox_answer' &&
          entry.from.event.inboxId === plainReportId,
      ),
  )
  await window.untilStatus(id, 'ready')

  const approvalRes = await callMcpTool(host, id, 'post_inbox', {
    kind: 'report',
    renderKind: 'approval',
    title: 'Proceed with release tag?',
  })
  const approvalId = String(approvalRes.structuredContent?.id)
  const entriesBeforeDecline = window.entries(id).length
  const declinedApproval = await window.request('agentInbox.answer', {
    id: approvalId,
    answer: 'decline',
  })
  expect(declinedApproval.item.status).toBe('done')
  expect(declinedApproval.item.done?.outcome).toBe('Declined')
  expect(window.entries(id).length).toBe(entriesBeforeDecline)

  await window.request('agentInbox.reopen', { id: approvalId })
  const approvedApproval = await window.request('agentInbox.answer', {
    id: approvalId,
    answer: 'approve',
  })
  expect(approvedApproval.item.done?.outcome).toBe('Sent follow-up to session')
  await window.until(() =>
    window
      .entries(id)
      .some(
        (entry) =>
          entry.kind === 'user' &&
          entry.from?.event?.kind === 'inbox_answer' &&
          entry.from.event.inboxId === approvalId,
      ),
  )
  await window.untilStatus(id, 'ready')

  // 3. Answering while a turn is running queues the follow-up cleanly until the active turn finishes.
  const res3 = await callMcpTool(host, id, 'post_inbox', {
    kind: 'hand_off',
    title: 'Confirm release tag',
    suggestions: ['Tagged v1.0'],
  })
  const queuedInboxId = String(res3.structuredContent?.id)

  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/plan --step 200' }],
  })
  await window.untilStatus(id, 'running')

  await window.request('agentInbox.answer', {
    id: queuedInboxId,
    answer: { text: 'Tagged v1.0' },
  })

  await window.until(() =>
    window
      .entries(id)
      .some(
        (entry) =>
          entry.kind === 'user' &&
          entry.from?.event?.kind === 'inbox_answer' &&
          entry.from.event.inboxId === queuedInboxId,
      ),
  )
  await window.untilStatus(id, 'ready')
})

it('suppresses automatic report/failed items on interactive sessions, supports archiveReports bulk cleanup, and cleans up on session archive and delete', async () => {
  const { host, window, id } = await readySession()

  // 1. Substantive turn (/basic-turn edits files) on an interactive session must NOT auto-post a report (#5509).
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/basic-turn' }],
  })
  await window.untilStatus(id, 'ready')

  expect((await window.request('agentInbox.list', { status: 'all' })).items).toEqual([])

  // 2. Turn failure (/error) on an interactive session must NOT auto-post a failed card either.
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/error' }],
  })
  await window.untilStatus(id, 'ready')

  expect((await window.request('agentInbox.list', { status: 'all' })).items).toEqual([])

  // 3. Explicit post_inbox items work and continuing in-session resolves prior-turn open report/failed items (#5600).
  const explicitReport = await callMcpTool(host, id, 'post_inbox', {
    kind: 'report',
    title: 'Agent explicit deliverable review',
  })
  const explicitId = String(explicitReport.structuredContent?.id)

  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/plan --step 200' }],
  })
  await window.untilStatus(id, 'running')

  // Earlier explicit report moved out of open into done once the user continued in-session.
  expect(
    (await window.request('agentInbox.list', { status: 'open' })).items.some(
      (i) => i.id === explicitId,
    ),
  ).toBe(false)
  expect(
    (await window.request('agentInbox.list', { status: 'done' })).items.some(
      (i) => i.id === explicitId,
    ),
  ).toBe(true)
  await window.untilStatus(id, 'ready')

  // 4. agentInbox.archiveReports archives only open `report` items silently without waking the session
  // or touching hand_off / default_chosen / failed items.
  const bulkReport = await callMcpTool(host, id, 'post_inbox', {
    kind: 'report',
    title: 'Reviewable deliverable',
  })
  const bulkReportId = String(bulkReport.structuredContent?.id)
  const handOffRes = await callMcpTool(host, id, 'post_inbox', {
    kind: 'hand_off',
    title: 'Post-task manual check',
  })
  const handOffId = String(handOffRes.structuredContent?.id)
  const explicitFail = await callMcpTool(host, id, 'post_inbox', {
    kind: 'failed',
    title: 'Agent explicit failure notice',
  })
  const explicitFailId = String(explicitFail.structuredContent?.id)

  const entriesBeforeBulkArchive = window.entries(id).length
  // autoGeneratedOnly: true leaves explicit reports untouched.
  expect(
    (await window.request('agentInbox.archiveReports', { autoGeneratedOnly: true })).count,
  ).toBe(0)
  // Default archiveReports archives open reports while keeping hand_off and failed open.
  expect((await window.request('agentInbox.archiveReports', {})).count).toBe(1)
  expect(window.entries(id).length).toBe(entriesBeforeBulkArchive)

  const openAfterBulk = (await window.request('agentInbox.list', { status: 'open' })).items
  expect(openAfterBulk.some((i) => i.id === bulkReportId)).toBe(false)
  expect(openAfterBulk.map((i) => i.id).sort()).toEqual([explicitFailId, handOffId].sort())

  // 5. Archiving the session resolves all remaining open inbox items for that session (#5600).
  await window.request('sessions.archive', { sessionId: id })
  expect(
    (await window.request('agentInbox.list', { status: 'open' })).items.filter(
      (i) => i.sessionId === id,
    ),
  ).toEqual([])

  // 6. Deleting the session removes all of its inbox items (open and done) and broadcasts removedId events.
  const allBeforeDelete = (await window.request('agentInbox.list', { status: 'all' })).items
  const countBeforeDelete = allBeforeDelete.filter((i: AgentInboxItem) => i.sessionId === id).length
  expect(countBeforeDelete).toBeGreaterThanOrEqual(4)
  window.events.length = 0

  await window.request('sessions.delete', { sessionId: id })
  const remaining = (await window.request('agentInbox.list', { status: 'all' })).items
  expect(remaining.filter((i) => i.sessionId === id)).toEqual([])
  const removedEvents = inboxEvents(window).filter((e) => typeof e.removedId === 'string')
  expect(removedEvents).toHaveLength(countBeforeDelete)
})

it('reconciles persisted open auto-failed inbox cards for superseded turns and missing tasks on host restart (#6675)', async () => {
  const userDataPath = await tempFolder('kettu-inbox-reconcile-data-')
  const projectDir = await tempFolder('kettu-inbox-reconcile-project-')
  const { host, window, id } = await readySession({ userDataPath, projectDir })

  // Complete a clean turn so the persisted session has lastTurn.reason === 'end_turn'.
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/status' }],
  })
  await window.untilStatus(id, 'ready')

  const finishedAt = window.summary(id)?.lastTurn?.endedAt ?? Date.now()
  // Simulate persisted open items left behind by an older build:
  // 1) an auto-generated failure card older than the session's completed end_turn,
  // 2) an auto-generated failure card pointing at a missing/removed workflow task,
  // 3) an explicit hand_off card that must survive restart untouched.
  const inboxPath = path.join(userDataPath, 'state', 'agent-inbox.json')
  await host.stop()
  hosts.pop()

  await writeFile(
    inboxPath,
    JSON.stringify(
      {
        version: 1,
        legacyAutoReportsArchivedAt: finishedAt - 10_000,
        inboxOnlySentCleanedAt: finishedAt - 10_000,
        items: [
          {
            id: 'ibx-stale-superseded',
            sessionId: id,
            kind: 'failed',
            renderKind: 'question',
            title: 'Stale failure before recovery',
            taskTitle: 'Recovered session',
            createdAt: finishedAt - 5_000,
            updatedAt: finishedAt - 5_000,
            unread: true,
            status: 'open',
            autoGenerated: true,
            turnId: `turn-1-${finishedAt - 6_000}`,
          },
          {
            id: 'ibx-stale-missing-task',
            sessionId: id,
            taskId: 't-removed-task',
            kind: 'failed',
            renderKind: 'question',
            title: 'Orphaned task failure',
            taskTitle: 'Removed workflow task',
            createdAt: finishedAt + 5_000,
            updatedAt: finishedAt + 5_000,
            unread: true,
            status: 'open',
            autoGenerated: true,
          },
          {
            id: 'ibx-keep-handoff',
            sessionId: id,
            kind: 'hand_off',
            renderKind: 'question',
            title: 'Explicit follow-up',
            taskTitle: 'Recovered session',
            createdAt: finishedAt,
            updatedAt: finishedAt,
            unread: true,
            status: 'open',
          },
        ],
      },
      null,
      2,
    ),
  )

  const restarted = await startTestHost({ userDataPath, projectDir })
  hosts.push(restarted)
  const nextWindow = restarted.connect()

  const openAfter = (await nextWindow.request('agentInbox.list', { status: 'open' })).items
  expect(openAfter.map((item) => item.id)).toEqual(['ibx-keep-handoff'])

  const doneAfter = (
    await nextWindow.request('agentInbox.list', { status: 'done', finished: true })
  ).items
  expect(doneAfter.find((item) => item.id === 'ibx-stale-superseded')?.done?.outcome).toBe(
    'Superseded by a newer turn',
  )
  expect(doneAfter.find((item) => item.id === 'ibx-stale-missing-task')?.done?.outcome).toBe(
    'Task removed',
  )
  // Legacy clients without finished: true still see task failures, but not session auto failures.
  const legacyDoneAfter = (await nextWindow.request('agentInbox.list', { status: 'done' })).items
  expect(legacyDoneAfter.map((item) => item.id)).toEqual(['ibx-stale-missing-task'])
})

it('keeps a thousand open items over a restart, in pages and for a client that reads none', async () => {
  const userDataPath = await tempFolder('kettu-inbox-pages-data-')
  const projectDir = await tempFolder('kettu-inbox-pages-project-')
  const { host, id } = await readySession({ userDataPath, projectDir })
  await host.stop()
  hosts.pop()

  const baseAt = Date.now() - 100_000
  const item = (index: number, changes: Partial<AgentInboxItem> = {}): AgentInboxItem => ({
    id: `ibx-${String(index).padStart(4, '0')}`,
    sessionId: id,
    kind: 'hand_off',
    renderKind: 'question',
    title: `Item ${index}`,
    taskTitle: 'Queue fill',
    // Three at a time share an instant.
    createdAt: baseAt + Math.floor(index / 3),
    updatedAt: baseAt + Math.floor(index / 3),
    unread: true,
    status: 'open',
    ...changes,
  })
  const open = Array.from({ length: 1_000 }, (_, index) => item(index))
  const done = Array.from({ length: 200 }, (_, index) =>
    item(1_000 + index, {
      status: 'done',
      unread: false,
      done: { answer: { text: 'Rolled out' }, at: baseAt + index, label: 'Rolled out' },
    }),
  )
  await writeFile(
    path.join(userDataPath, 'state', 'agent-inbox.json'),
    JSON.stringify({ version: 1, legacyAutoReportsArchivedAt: baseAt, items: [...done, ...open] }),
  )

  const restarted = await startTestHost({ userDataPath, projectDir })
  hosts.push(restarted)
  const client = restarted.connect()
  const all = [...open.reverse(), ...done.reverse()].map((entry) => entry.id)
  // As the mobile apps and earlier versions ask.
  const whole = await client.request('agentInbox.list', { status: 'all' })
  expect(whole.items.map((entry) => entry.id)).toEqual(all)
  expect(whole.nextCursor).toBeUndefined()

  const read: string[] = []
  let cursor: string | undefined
  do {
    const page = await client.request('agentInbox.list', {
      status: 'all',
      page: 150,
      ...(cursor !== undefined ? { cursor } : {}),
    })
    expect(page.items.length).toBeLessThanOrEqual(150)
    read.push(...page.items.map((entry) => entry.id))
    cursor = page.nextCursor
  } while (cursor !== undefined)
  expect(read).toEqual(all)

  const reopened = await client.request('agentInbox.reopen', { id: done[0]!.id })
  expect(reopened.item.status).toBe('open')
})

it('keeps ordinary user sessions out of Inbox while preserving turn-ended notices, sidebar unread, finished: true compatibility, and bidirectional read sync', async () => {
  const { host, window, id } = await readySession()
  const modernPhone = host.connect({
    id: 'ios-inbox-1',
    name: 'iPhone',
    imageRefs: true,
    structuredDiff: true,
  })
  const legacyPhone = host.connect({
    id: 'ios-legacy-1',
    name: 'Old iPhone',
    imageRefs: true,
    structuredDiff: true,
  })
  const pairedComputer = host.connect({
    id: 'mac-peer-1',
    name: 'Paired Mac',
    browser: true,
    imageRefs: true,
    structuredDiff: true,
  })

  // Modern clients still send finished: true; legacy clients omit it.
  expect(await modernPhone.request('agentInbox.list', { status: 'all', finished: true })).toEqual({
    items: [],
    muted: [],
    now: expect.any(Number),
  })
  expect(
    await pairedComputer.request('agentInbox.list', { status: 'all', finished: true }),
  ).toEqual({
    items: [],
    muted: [],
    now: expect.any(Number),
  })
  expect(await legacyPhone.request('agentInbox.list', { status: 'all' })).toEqual({
    items: [],
    muted: [],
    now: expect.any(Number),
  })

  // 1. Hide the ordinary user session -> finished turn adds NOTHING to Inbox, yet still sets
  // sidebar unread and emits host:attention('turn-ended').
  await window.request('sessions.show', { sessionIds: [] })
  host.sent.length = 0
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/basic-turn' }],
  })
  await window.untilStatus(id, 'ready')

  expect(
    (await modernPhone.request('agentInbox.list', { status: 'all', finished: true })).items,
  ).toEqual([])
  expect((await legacyPhone.request('agentInbox.list', { status: 'all' })).items).toEqual([])
  expect(window.summary(id)?.attention).toBe('unread')
  expect(
    host.sent.some(
      (msg) => msg.type === 'host:attention' && msg.kind === 'turn-ended' && msg.sessionId === id,
    ),
  ).toBe(true)

  // 2. Hidden ordinary user session failure also adds NOTHING to Inbox.
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/error' }],
  })
  await window.untilStatus(id, 'ready')
  expect(
    (await modernPhone.request('agentInbox.list', { status: 'all', finished: true })).items,
  ).toEqual([])

  // 3. Agent-posted messages via post_inbox appear for both modern and legacy clients and sync
  // read state bidirectionally without loops.
  const postedA = await callMcpTool(host, id, 'post_inbox', {
    kind: 'report',
    title: 'First deliverable ready',
  })
  const firstId = String(postedA.structuredContent?.id)
  const postedB = await callMcpTool(host, id, 'post_inbox', {
    kind: 'hand_off',
    title: 'Submit build to store',
  })
  const secondId = String(postedB.structuredContent?.id)

  expect(
    (await modernPhone.request('agentInbox.list', { status: 'open', finished: true })).items.map(
      (i) => i.id,
    ),
  ).toEqual([secondId, firstId])
  expect(
    (await legacyPhone.request('agentInbox.list', { status: 'open' })).items.map((i) => i.id),
  ).toEqual([secondId, firstId])

  // Opening the session marks all of its inbox messages read.
  modernPhone.events.length = 0
  await window.request('sessions.show', { sessionIds: [id], opened: [id] })
  const afterOpen = (
    await modernPhone.request('agentInbox.list', { status: 'open', finished: true })
  ).items
  expect(afterOpen.every((i) => i.unread === false)).toBe(true)
  expect(window.summary(id)?.attention).not.toBe('unread')

  // Marking the session unread marks its newest inbox message unread, once.
  modernPhone.events.length = 0
  await window.request('sessions.markUnread', { sessionId: id, unread: true })
  expect(window.summary(id)?.attention).toBe('unread')
  const afterMarkSessionUnread = (
    await modernPhone.request('agentInbox.list', { status: 'open', finished: true })
  ).items
  const markedItem = afterMarkSessionUnread.find((i) => i.unread === true)
  expect(markedItem).toBeDefined()
  const unreadInboxEvents = inboxEvents(modernPhone).filter((e) => e.item?.id === markedItem!.id)
  expect(unreadInboxEvents).toHaveLength(1)

  // Reading the inbox message clears the session's unread mark without looping back.
  modernPhone.events.length = 0
  await modernPhone.request('agentInbox.markRead', { id: markedItem!.id, unread: false })
  expect(window.summary(id)?.attention).toBe('none')
  expect(inboxEvents(modernPhone).filter((e) => e.item?.id === markedItem!.id)).toHaveLength(1)

  // Marking the inbox message unread marks the session unread too.
  await modernPhone.request('agentInbox.markRead', { id: secondId, unread: true })
  expect(window.summary(id)?.attention).toBe('unread')

  // markAllRead clears both inbox and session unread marks.
  const allRead = await pairedComputer.request('agentInbox.markAllRead', {})
  expect(allRead.count).toBeGreaterThanOrEqual(1)
  expect(window.summary(id)?.attention).toBe('none')
  expect(
    (await modernPhone.request('agentInbox.list', { status: 'open', finished: true })).items.every(
      (i) => i.unread === false,
    ),
  ).toBe(true)
})

it('supports mute, removeSender, restoreSender, and merges/closes routine failures across runs', async () => {
  const { host, window, id } = await readySession()
  const phone = host.connect({
    id: 'ios-mute-1',
    name: 'iPhone',
    imageRefs: true,
    structuredDiff: true,
  })
  const peer = host.connect({
    id: 'mac-mute-1',
    name: 'Paired Mac',
    browser: true,
    imageRefs: true,
    structuredDiff: true,
  })

  await phone.request('agentInbox.list', { status: 'all', finished: true })
  await peer.request('agentInbox.list', { status: 'all', finished: true })
  await window.request('sessions.show', { sessionIds: [] })

  const sender = { kind: 'session' as const, id }

  // Mute over the phone channel.
  const mutedRes = await phone.request('agentInbox.mute', { sender, muted: true })
  expect(mutedRes.muted).toEqual([sender])
  await peer.until(() =>
    inboxEvents(peer).some((e) => Array.isArray(e.muted) && e.muted.length === 1),
  )

  // Hidden turn finishes while muted: no unread dot, no turn-ended host:attention, no auto inbox item.
  host.sent.length = 0
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/status' }],
  })
  await window.untilStatus(id, 'ready')

  expect(window.summary(id)?.attention).toBe('none')
  expect(
    host.sent.some(
      (msg) =>
        msg.type === 'host:attention' &&
        (msg.kind === 'turn-ended' || msg.kind === 'error') &&
        msg.sessionId === id,
    ),
  ).toBe(false)

  // Explicit post_inbox while muted is stored as read.
  await callMcpTool(host, id, 'post_inbox', {
    kind: 'hand_off',
    title: 'Muted explicit hand-off',
  })
  const afterMutedPost = await phone.request('agentInbox.list', { status: 'open', finished: true })
  expect(afterMutedPost.items).toHaveLength(1)
  expect(afterMutedPost.items[0]?.unread).toBe(false)

  // Permission requests are NOT affected by mute.
  host.sent.length = 0
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/permission' }],
  })
  await window.untilStatus(id, 'awaiting_permission')
  expect(window.summary(id)?.attention).toBe('permission')
  expect(
    host.sent.some(
      (msg) => msg.type === 'host:attention' && msg.kind === 'permission' && msg.sessionId === id,
    ),
  ).toBe(true)
  await window.request('sessions.cancel', { sessionId: id })
  await window.untilStatus(id, 'ready')

  // Remove and restore sender over the paired computer channel; mute stays intact.
  const removed = await peer.request('agentInbox.removeSender', { sender })
  expect(removed.removedIds).toHaveLength(1)
  expect(removed.undoUntil).toBeGreaterThan(Date.now())
  expect((await phone.request('agentInbox.list', { status: 'all', finished: true })).items).toEqual(
    [],
  )
  expect((await phone.request('agentInbox.list', { status: 'all', finished: true })).muted).toEqual(
    [sender],
  )

  const restored = await peer.request('agentInbox.restoreSender', { sender })
  expect(restored.items).toHaveLength(1)
  expect(restored.items[0]?.id).toBe(removed.removedIds[0])

  // Side chat never posts to Inbox even when hidden.
  const { id: sideId } = await window.request('sessions.sideOpen', { sessionId: id })
  window.events.length = 0
  await window.request('sessions.prompt', {
    sessionId: sideId,
    content: [{ type: 'text', text: '/status' }],
  })
  await window.until(() =>
    window.events.some(
      (e) => e.type === 'session.side' && e.summary.id === sideId && e.summary.status === 'ready',
    ),
  )
  const itemsAfterSide = (await phone.request('agentInbox.list', { status: 'all', finished: true }))
    .items
  expect(itemsAfterSide.some((i) => i.sessionId === sideId)).toBe(false)

  // Clean routine run posts nothing to Inbox.
  const createdRoutine = await window.request('routines.create', {
    name: 'Nightly Inbox Check',
    agentId: 'fake-agent',
    projectPath: host.project,
    prompt: '/status',
    options: [],
    trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: Date.now() } },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 15,
    keptRunSessions: 10,
  })
  const okRun = await window.request('routines.runNow', { routineId: createdRoutine.id })
  await window.until(() =>
    window.events.some(
      (e) => e.type === 'routine.run' && e.run.id === okRun.id && e.run.status === 'succeeded',
    ),
  )
  expect(
    (await phone.request('agentInbox.list', { status: 'all', finished: true })).items.filter(
      (i) => i.sender?.kind === 'routine' && i.sender.id === createdRoutine.id,
    ),
  ).toEqual([])

  // Three failed runs of the routine merge into one open failure with times: 3; reading clears unread.
  await window.request('routines.update', {
    routineId: createdRoutine.id,
    changes: { prompt: '/error' },
  })
  let lastFailRunId = ''
  for (let attempt = 1; attempt <= 3; attempt++) {
    const failRun = await window.request('routines.runNow', { routineId: createdRoutine.id })
    lastFailRunId = failRun.id
    await window.until(() =>
      window.events.some(
        (e) => e.type === 'routine.run' && e.run.id === failRun.id && e.run.status === 'failed',
      ),
    )
  }
  const routineItems = (
    await phone.request('agentInbox.list', { status: 'open', finished: true })
  ).items.filter((i) => i.sender?.kind === 'routine' && i.sender.id === createdRoutine.id)
  expect(routineItems).toHaveLength(1)
  const routineItem = routineItems[0]!
  expect(routineItem).toMatchObject({
    kind: 'failed',
    times: 3,
    unread: true,
    status: 'open',
  })
  expect(window.summary(routineItem.sessionId)?.attention).toBe('error')

  const markedRead = await phone.request('agentInbox.markRead', {
    id: routineItem.id,
    unread: false,
  })
  expect(markedRead.item.unread).toBe(false)
  const runsAfterRead = await window.request('routines.runs', { routineId: createdRoutine.id })
  expect(runsAfterRead.runs.find((r) => r.id === lastFailRunId)?.status).toBe('failed')

  // Next good run closes the open failure as Resolved and adds no report.
  await window.request('routines.update', {
    routineId: createdRoutine.id,
    changes: { prompt: '/status' },
  })
  const recoverRun = await window.request('routines.runNow', { routineId: createdRoutine.id })
  await window.until(() =>
    window.events.some(
      (e) => e.type === 'routine.run' && e.run.id === recoverRun.id && e.run.status === 'succeeded',
    ),
  )
  expect(
    (await phone.request('agentInbox.list', { status: 'open', finished: true })).items.filter(
      (i) => i.sender?.kind === 'routine' && i.sender.id === createdRoutine.id,
    ),
  ).toEqual([])
  const closedFailure = (
    await phone.request('agentInbox.list', { status: 'done', finished: true })
  ).items.find((i) => i.id === routineItem.id)
  expect(closedFailure).toMatchObject({
    status: 'done',
    times: 3,
    done: { answer: 'archive', label: 'Resolved', outcome: 'Resolved by a later run' },
  })
})

it('handles multi-item post_inbox with partial answers, combined session prompt, duplicate guard, and legacy text reply', async () => {
  const { host, window, id } = await readySession()

  const posted = await callMcpTool(host, id, 'post_inbox', {
    kind: 'hand_off',
    title: '3 feedback items for you',
    context: 'Reviewed 41 items; 3 need your call.',
    items: [
      {
        id: 'dst',
        title: 'Reminder fires early after DST',
        tag: 'Impact',
        context: 'In `src/reminders/schedule.ts`.',
        choices: [
          { id: 'now', title: 'Fix now', recommended: true },
          { id: 'later', title: 'Move to 1.5' },
        ],
      },
      {
        id: 'crash',
        title: 'Crash importing 5,000 rows',
        choices: [
          { id: 'merge', title: 'Merge into #212', recommended: true },
          { id: 'new', title: 'Open separate issue' },
        ],
      },
      {
        id: 'weekly',
        title: 'Weekly view on home',
        choices: [
          { id: 'opt', title: 'Make it an option', recommended: true },
          { id: 'skip', title: 'Skip' },
        ],
      },
    ],
  })
  expect(posted.isError).toBeUndefined()
  const itemId = String(posted.structuredContent?.id)

  const listed = await window.request('agentInbox.list', { status: 'open' })
  const created = listed.items.find((i) => i.id === itemId)!
  expect(created.intro).toBe('Reviewed 41 items; 3 need your call.')
  expect(created.context).toContain('1. **Reminder fires early after DST** (Impact)')
  expect(created.items).toHaveLength(3)

  // Partial answer of 2 items sends one combined follow-up prompt and keeps the message open.
  const partialRes = await window.request('agentInbox.answer', {
    id: itemId,
    answer: {
      items: [
        { itemId: 'dst', choiceId: 'now' },
        { itemId: 'crash', text: 'Repro with 10k rows first' },
      ],
      text: 'Start with DST',
    },
  })
  expect(partialRes.item.status).toBe('open')
  expect(partialRes.item.items?.[0]?.answered?.label).toBe('Fix now')
  expect(partialRes.item.items?.[1]?.answered?.label).toBe('Repro with 10k rows first')
  expect(partialRes.item.items?.[2]?.answered).toBeUndefined()

  await window.until(() =>
    window.entries(id).some((entry) => {
      if (entry.kind !== 'user' || entry.from?.event?.kind !== 'inbox_answer') return false
      const text = entry.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
      return (
        text.includes('Reminder fires early after DST: Fix now') &&
        text.includes('Crash importing 5,000 rows: Repro with 10k rows first') &&
        text.includes('User note: Start with DST')
      )
    }),
  )
  await window.untilStatus(id, 'ready')

  // Re-answering an already answered sub-item fails with ALREADY_ANSWERED.
  let dupErr: unknown
  try {
    await window.request('agentInbox.answer', {
      id: itemId,
      answer: { items: [{ itemId: 'dst', choiceId: 'later' }] },
    })
  } catch (caught) {
    dupErr = caught
  }
  expect(dupErr).toBeInstanceOf(PortRequestError)
  expect((dupErr as PortRequestError).data).toMatchObject({ reason: ALREADY_ANSWERED })

  // Answering the remaining sub-item settles the whole item as done.
  const finalRes = await window.request('agentInbox.answer', {
    id: itemId,
    answer: { items: [{ itemId: 'weekly', choiceId: 'opt' }] },
  })
  expect(finalRes.item.status).toBe('done')
  await window.untilStatus(id, 'ready')

  // Legacy client single-sentence reply settles a multi-item message in one shot.
  const legacyPosted = await callMcpTool(host, id, 'post_inbox', {
    kind: 'hand_off',
    title: '2 quick questions',
    items: [
      { id: 'q1', title: 'Q1', choices: [{ id: 'a', title: 'A' }] },
      { id: 'q2', title: 'Q2', choices: [{ id: 'b', title: 'B' }] },
    ],
  })
  const legacyId = String(legacyPosted.structuredContent?.id)
  const legacyDone = await window.request('agentInbox.answer', {
    id: legacyId,
    answer: { text: 'Go with A and B' },
  })
  expect(legacyDone.item.status).toBe('done')
  await window.untilStatus(id, 'ready')

  // A `report` (or `failed`) with 3 items stays open after answering 1 item and letting the
  // continuation turn finish, leaving the remaining 2 items answerable.
  const reportPosted = await callMcpTool(host, id, 'post_inbox', {
    kind: 'report',
    title: 'Three follow-ups to decide',
    context: 'Finished the audit; three choices remain.',
    items: [
      {
        id: 'r1',
        title: 'First report item',
        choices: [
          { id: 'fix', title: 'Fix now', recommended: true },
          { id: 'later', title: 'Later' },
        ],
      },
      {
        id: 'r2',
        title: 'Second report item',
        choices: [
          { id: 'keep', title: 'Keep' },
          { id: 'drop', title: 'Drop' },
        ],
      },
      {
        id: 'r3',
        title: 'Third report item',
        choices: [
          { id: 'ship', title: 'Ship' },
          { id: 'hold', title: 'Hold' },
        ],
      },
    ],
  })
  expect(reportPosted.isError).toBeUndefined()
  const reportItemId = String(reportPosted.structuredContent?.id)

  const reportPartial = await window.request('agentInbox.answer', {
    id: reportItemId,
    answer: { items: [{ itemId: 'r1', choiceId: 'fix' }] },
  })
  expect(reportPartial.item.status).toBe('open')

  // Wait for the continuation turn triggered by the partial answer to run and finish cleanly.
  await window.until(() =>
    window.entries(id).some((entry) => {
      if (entry.kind !== 'user' || entry.from?.event?.kind !== 'inbox_answer') return false
      return entry.content.some(
        (part) => part.type === 'text' && part.text.includes('First report item: Fix now'),
      )
    }),
  )
  await window.untilStatus(id, 'ready')

  // The report must STILL be open with r1 answered and r2/r3 still unanswered and answerable.
  const openAfterTurn = await window.request('agentInbox.list', { status: 'open' })
  const stillOpen = openAfterTurn.items.find((entry) => entry.id === reportItemId)
  expect(stillOpen).toBeDefined()
  expect(stillOpen?.status).toBe('open')
  expect(stillOpen?.items?.[0]?.answered?.label).toBe('Fix now')
  expect(stillOpen?.items?.[1]?.answered).toBeUndefined()
  expect(stillOpen?.items?.[2]?.answered).toBeUndefined()

  const reportFinal = await window.request('agentInbox.answer', {
    id: reportItemId,
    answer: {
      items: [
        { itemId: 'r2', choiceId: 'keep' },
        { itemId: 'r3', choiceId: 'ship' },
      ],
    },
  })
  expect(reportFinal.item.status).toBe('done')
  await window.untilStatus(id, 'ready')
})
