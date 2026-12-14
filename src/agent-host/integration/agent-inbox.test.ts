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

it('auto-generates report and failed items on substantive turns and failures, deduplicates explicit post_inbox calls, and cleans up on session delete', async () => {
  const { host, window, id } = await readySession()

  // 1. Substantive turn (/basic-turn edits files) -> auto-generates a report item.
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/basic-turn' }],
  })
  await window.untilStatus(id, 'ready')

  let items = (await window.request('agentInbox.list', { status: 'open' })).items
  const autoReport = items.find((item) => item.kind === 'report' && item.autoGenerated === true)
  expect(autoReport).toBeDefined()
  expect(autoReport?.sessionId).toBe(id)
  expect(autoReport?.renderKind).toBe('report')
  expect(autoReport?.facts?.some((f) => f.label === 'Changes')).toBe(true)

  // Archiving an auto-report resolves silently without waking the session; reopening and sending
  // follow-up text wakes the session (#5553).
  const entriesBeforeAutoArchive = window.entries(id).length
  const archivedAuto = await window.request('agentInbox.archive', { id: autoReport!.id })
  expect(archivedAuto.item.status).toBe('done')
  expect(archivedAuto.item.done?.answer).toBe('archive')
  expect(window.summary(id)?.status).toBe('ready')
  expect(window.entries(id).length).toBe(entriesBeforeAutoArchive)

  await window.request('agentInbox.reopen', { id: autoReport!.id })

  // 2. Continuing directly in the session resolves prior turn's open report (#5600),
  // while deduplicating explicit post_inbox(kind: 'report') mid-turn.
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/plan --step 250' }],
  })
  await window.untilStatus(id, 'running')

  // Earlier auto-report moved out of open into done once the user continued in-session.
  const openMidTurn = (await window.request('agentInbox.list', { status: 'open' })).items
  expect(openMidTurn.some((i) => i.id === autoReport!.id)).toBe(false)
  const doneMidTurn = (await window.request('agentInbox.list', { status: 'done' })).items
  expect(doneMidTurn.some((i) => i.id === autoReport!.id)).toBe(true)

  const explicitReport = await callMcpTool(host, id, 'post_inbox', {
    kind: 'report',
    title: 'Agent explicit completion report',
  })
  const explicitId = String(explicitReport.structuredContent?.id)
  await window.untilStatus(id, 'ready')

  items = (await window.request('agentInbox.list', { status: 'open' })).items
  const explicitItem = items.find((i) => i.id === explicitId)
  expect(explicitItem?.turnId).toBeDefined()
  const sameTurnReports = items.filter(
    (i) => i.sessionId === id && i.turnId === explicitItem?.turnId && i.kind === 'report',
  )
  expect(sameTurnReports).toHaveLength(1)
  expect(sameTurnReports[0]?.autoGenerated).toBeUndefined()

  // 3. Turn failure (/error) -> resolves prior report and auto-generates a failed item.
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/error' }],
  })
  await window.until(() =>
    inboxEvents(window).some((e) => e.item?.kind === 'failed' && e.item.autoGenerated === true),
  )
  await window.untilStatus(id, 'ready')

  items = (await window.request('agentInbox.list', { status: 'open' })).items
  const autoFailed = items.find((i) => i.kind === 'failed' && i.autoGenerated === true)
  expect(autoFailed).toBeDefined()
  expect(autoFailed?.renderKind).toBe('decision')
  expect(autoFailed?.options?.[0]?.id).toBe('retry')
  expect(items.some((i) => i.id === explicitId)).toBe(false)

  // 4. Deduplication for failed turns: calling post_inbox(kind: 'failed') mid-turn suppresses auto-failed.
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/error --hold 250' }],
  })
  await window.untilStatus(id, 'running')

  const explicitFail = await callMcpTool(host, id, 'post_inbox', {
    kind: 'failed',
    title: 'Agent explicit failure notice',
  })
  const explicitFailId = String(explicitFail.structuredContent?.id)
  await window.untilStatus(id, 'ready')

  items = (await window.request('agentInbox.list', { status: 'open' })).items
  const failItem = items.find((i) => i.id === explicitFailId)
  expect(failItem?.turnId).toBeDefined()
  const sameTurnFails = items.filter(
    (i) => i.sessionId === id && i.turnId === failItem?.turnId && i.kind === 'failed',
  )
  expect(sameTurnFails).toHaveLength(1)
  expect(items.some((i) => i.id === autoFailed!.id)).toBe(false)

  // 5. Archiving the session resolves all remaining open inbox items for that session (#5600).
  const handOffRes = await callMcpTool(host, id, 'post_inbox', {
    kind: 'hand_off',
    title: 'Post-task manual check',
  })
  const handOffId = String(handOffRes.structuredContent?.id)
  expect(
    (await window.request('agentInbox.list', { status: 'open' })).items.some(
      (i) => i.id === handOffId,
    ),
  ).toBe(true)

  await window.request('sessions.archive', { sessionId: id })
  expect(
    (await window.request('agentInbox.list', { status: 'open' })).items.filter(
      (i) => i.sessionId === id,
    ),
  ).toEqual([])

  // 6. Deleting the session removes all of its inbox items (open and done) and broadcasts removedId events.
  const allBeforeDelete = (await window.request('agentInbox.list', { status: 'all' })).items
  const countBeforeDelete = allBeforeDelete.filter((i: AgentInboxItem) => i.sessionId === id).length
  expect(countBeforeDelete).toBeGreaterThanOrEqual(5)
  window.events.length = 0

  await window.request('sessions.delete', { sessionId: id })
  const remaining = (await window.request('agentInbox.list', { status: 'all' })).items
  expect(remaining.filter((i) => i.sessionId === id)).toEqual([])
  const removedEvents = inboxEvents(window).filter((e) => typeof e.removedId === 'string')
  expect(removedEvents).toHaveLength(countBeforeDelete)
})
