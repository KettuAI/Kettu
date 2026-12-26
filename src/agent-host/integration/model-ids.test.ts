// A whole host on a gateway that lists models under made-up ids: once the provider has their real
// ones, so has what refers to them.

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import { FakeAppServer } from '../testing/fake-app-server'
import { startTestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const DISGUISED = 'claude-fable-5-dd-o4-tpg'
const REAL = 'gpt-4o'

const stops: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop()
})

/** Lists `gpt-4o` under its own id only to clients that do not say they are Anthropic's. */
async function gateway(): Promise<string> {
  const server = createServer((request, response) => {
    const id = 'anthropic-version' in request.headers ? DISGUISED : REAL
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ data: [{ id }, { id: 'claude-opus-5-6' }], has_more: false }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  stops.push(() => new Promise((resolve) => server.close(resolve)))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

it('moves the defaults of an agent and a Routine to the real id of their model', async () => {
  const host = await startTestHost({ fakeAppServer: new FakeAppServer() })
  stops.push(() => host.stop())
  const window = host.connect()
  await window.request('projects.add', { path: host.project })
  const { id: providerId } = await window.request('providers.create', {
    name: 'Made-up gateway',
    endpoints: { anthropic: await gateway() },
    authKind: 'none',
    models: [
      { id: DISGUISED, contextWindow: null, price: null, enabled: true, source: 'synced' as const },
    ],
  })
  const agentId = 'codex' as const
  await window.request('agentProviders.setSelected', {
    agentId,
    selections: [{ providerId, mainModel: DISGUISED }],
  })
  await window.request('agentProviders.setDefault', {
    agentId,
    choice: { kind: 'provider', providerId, model: DISGUISED },
  })
  const model = (id: string) => ({
    id: 'model',
    value: encodeProviderModelChoice(providerId, id),
  })
  await window.request('routines.create', {
    name: 'Morning check',
    prompt: 'What is due?',
    agentId,
    projectPath: host.project,
    options: [model(DISGUISED)],
    trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 60,
    keptRunSessions: 10,
  })

  await window.request('providers.refreshModels', { providerIds: [providerId], force: true })
  await vi.waitFor(async () => {
    const config = await window.request('agentProviders.get', { agentId })
    expect(config.bindings).toMatchObject([{ providerId, mainModel: REAL }])
    expect(config.defaultSelection).toMatchObject({ providerId, model: REAL })
    const { routines } = await window.request('routines.list', undefined)
    expect(routines[0]?.options).toMatchObject([model(REAL)])
    expect(window.events).toContainEqual({
      type: 'providers.changed',
      moved: { fromId: providerId, toId: providerId, models: { [DISGUISED]: REAL } },
    })
  })
  const provider = await window.request('providers.get', { providerId })
  expect(provider?.models.map((model) => [model.id, model.enabled])).toEqual([
    [REAL, true],
    ['claude-opus-5-6', true],
  ])
})
