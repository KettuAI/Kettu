// The session list of a window that hears of a session discarded before its first message.
import { beforeEach, expect, it } from 'vitest'
import type { HostEvent, SessionSummary } from '@shared/agent-host'
import { onHostEvent } from '@renderer/app/bootstrap'
import { useSessionsStore } from '@renderer/stores/sessions'
import { seedStores } from './fixtures'

const ID = 'discarded'

const created = (): HostEvent => ({
  type: 'session.summary',
  summary: {
    ...Object.values(useSessionsStore.getState().byId)[0]!,
    id: ID,
    title: 'New session',
  } as SessionSummary,
})

const listed = (id: string): boolean => id in useSessionsStore.getState().byId
const frame = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50))

beforeEach(() => seedStores())

it('leaves nothing listed, whichever of its two messages comes first', async () => {
  onHostEvent(created())
  await frame()
  expect(listed(ID)).toBe(true)
  onHostEvent({ type: 'session.removed', sessionId: ID, prepared: true })
  expect(listed(ID)).toBe(false)
  onHostEvent(created())
  await frame()
  expect(listed(ID)).toBe(false)
})

it('still lists a session that comes back after its removal', async () => {
  const [back] = Object.values(useSessionsStore.getState().byId)
  onHostEvent({ type: 'session.removed', sessionId: back!.id })
  expect(listed(back!.id)).toBe(false)
  onHostEvent({ type: 'session.summary', summary: back! })
  await frame()
  expect(listed(back!.id)).toBe(true)
})
