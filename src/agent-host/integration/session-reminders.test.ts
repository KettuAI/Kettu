import { afterEach, expect, it } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

type Changed = Extract<HostEvent, { type: 'reminder.changed' }>

const changes = (port: TestPort): Changed[] =>
  port.events.filter((event): event is Changed => event.type === 'reminder.changed')

it('keeps a reminder beside its session over a restart, an archive and until its delete', async () => {
  const userDataPath = await tempFolder('kettu-reminders-data-')
  const projectDir = await tempFolder('kettu-reminders-project-')
  const first = await startTestHost({ userDataPath, projectDir })
  hosts.push(first)
  const window = first.connect()
  const { id: sessionId } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: first.project,
  })
  await window.open(sessionId)
  await window.untilStatus(sessionId, 'ready')
  await window.request('sessions.prompt', { sessionId, content: [{ type: 'text', text: 'hello' }] })
  await window.untilStatus(sessionId, 'ready')
  const at = Date.now() + 60 * 60_000
  const { reminder } = await window.request('reminders.set', { sessionId, at, note: 'Read it' })
  const before = window.summary(sessionId)
  await first.stop()
  hosts.splice(0)

  const second = await startTestHost({ userDataPath, projectDir })
  hosts.push(second)
  const page = second.connect()
  const other = second.connect({ id: 'device-1', name: 'Laptop' })
  expect(await page.request('reminders.list', {})).toEqual({ reminders: [reminder] })
  expect(before?.status).toBe('ready')

  await page.request('sessions.archive', { sessionId })
  await other.until(() => changes(other).some((event) => event.removedId === reminder.id))
  expect(await page.request('reminders.list', {})).toEqual({ reminders: [] })
  await page.request('sessions.unarchive', { sessionId })
  await other.until(() => changes(other).some((event) => event.reminder?.id === reminder.id))
  expect(await page.request('reminders.list', {})).toEqual({ reminders: [reminder] })

  await page.request('sessions.delete', { sessionId })
  expect(await page.request('reminders.list', {})).toEqual({ reminders: [] })
})

it('keeps a due reminder while its session is read, until a device opens the session', async () => {
  const host = await startTestHost({
    userDataPath: await tempFolder('kettu-reminders-data-'),
    projectDir: await tempFolder('kettu-reminders-project-'),
  })
  hosts.push(host)
  const window = host.connect()
  const { id: sessionId } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(sessionId)
  await window.untilStatus(sessionId, 'ready')
  await window.request('reminders.set', { sessionId, at: Date.now() + 200 })
  const status = async () => (await window.request('reminders.list', {})).reminders[0]?.status
  await window.until(() => changes(window).some((event) => event.reminder?.status === 'due'))

  // Another client reads it, and one shows it again as it was, without having opened it.
  const reader = host.connect({ id: 'device-1', name: 'Reader' })
  await reader.request('sessions.watch', { sessionId })
  await reader.request('sessions.open', { sessionId })
  await reader.request('sessions.outline', { sessionId })
  await reader.request('sessions.show', { sessionIds: [sessionId], opened: [] })
  expect(await status()).toBe('due')

  await reader.request('sessions.show', { sessionIds: [sessionId], opened: [sessionId] })
  expect(await status()).toBe('done')
}, 20_000)

it('leaves a due reminder to a client that says it shows them, whatever it has read', async () => {
  const host = await startTestHost({
    userDataPath: await tempFolder('kettu-reminders-data-'),
    projectDir: await tempFolder('kettu-reminders-project-'),
  })
  hosts.push(host)
  const window = host.connect()
  const { id: sessionId } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(sessionId)
  await window.untilStatus(sessionId, 'ready')
  await window.request('reminders.set', { sessionId, at: Date.now() + 200 })
  const status = async () => (await window.request('reminders.list', {})).reminders[0]?.status
  await window.until(() => changes(window).some((event) => event.reminder?.status === 'due'))
  const shown = { sessionIds: [sessionId], opened: [sessionId] }

  // Its read of the reminders failed.
  const laptop = host.connect({ id: 'device-1', name: 'Laptop' })
  await laptop.request('sessions.show', { ...shown, reminders: true })
  expect(await status()).toBe('due')

  // An older computer says nothing, and shows them once it has read them.
  const older = host.connect({ id: 'device-2', name: 'Older laptop' })
  await older.request('reminders.list', {})
  await older.request('sessions.show', shown)
  expect(await status()).toBe('due')

  // A phone shows none: opening the session there handles it.
  const phone = host.connect({ id: 'device-3', name: 'Phone' })
  await phone.request('sessions.show', { sessionIds: [sessionId] })
  expect(await status()).toBe('done')
}, 20_000)
