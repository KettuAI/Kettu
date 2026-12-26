import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { publicContextWindow } from '../providers/model-facts'
import type { ConfiguredGateway } from './config'
import { AgentGateways, agentGatewaysFile, type AgentGatewaysDeps } from './gateways'

const AGENT = 'claude-code'
let folder: string
/** What the gateway answers: its models, an HTTP status, or nothing at all. */
let models: string[] | number | null
let asked: (string | null)[]
let told: string[]
let configured: ConfiguredGateway | null
const NOW = 1_000_000

const at = (baseUrl: string): ConfiguredGateway => ({
  baseUrl,
  protocol: 'anthropic',
  authKind: 'bearer',
  key: 'secret-key',
  headers: {},
  file: '/home/me/.claude/settings.json',
  named: new Set(),
  menu: [],
})

const fetch = (async (_input: unknown, init?: RequestInit) => {
  asked.push(new Headers(init?.headers).get('authorization'))
  if (models === null) throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
  if (typeof models === 'number') return new Response('{}', { status: models })
  return Response.json({ data: models.map((id) => ({ id })) })
}) as AgentGatewaysDeps['fetch']

async function start(): Promise<AgentGateways> {
  const gateways = new AgentGateways({
    file: agentGatewaysFile(folder, () => {}),
    fetch,
    configured: async () => configured,
    agents: () => [AGENT],
    inUse: () => true,
    changed: () => {},
    menuChanged: (agentId) => told.push(agentId),
    now: () => NOW,
    tellMs: 0,
  })
  await gateways.load()
  return gateways
}

const offered = async (gateways: AgentGateways) =>
  (await gateways.offered(AGENT))?.offered.map((model) => model.id)

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'kettu-gateways-'))
  models = ['claude-opus-5-6', 'kimi-k3']
  asked = []
  told = []
  configured = at('http://127.0.0.1:8080')
})
afterEach(() => rm(folder, { recursive: true, force: true }))

describe('AgentGateways', () => {
  it('asks the gateway with its key once, and keeps the list without the key', async () => {
    const gateways = await start()
    expect(await offered(gateways)).toEqual(['claude-opus-5-6', 'kimi-k3'])
    expect(await offered(gateways)).toHaveLength(2)
    expect(asked).toEqual(['Bearer secret-key'])
    await gateways.flush()
    const text = await readFile(path.join(folder, 'state', 'agent-gateways.json'), 'utf8')
    expect(text).toContain('kimi-k3')
    expect(text).not.toContain('secret-key')

    models = null
    expect(await offered(await start())).toEqual(['claude-opus-5-6', 'kimi-k3'])
  })

  it('tells no context length the gateway did not list (#12504)', async () => {
    expect(publicContextWindow('claude-opus-5-6')).not.toBeNull()
    const gateways = await start()
    const sizes = [
      ...(await gateways.offered(AGENT))!.offered,
      ...gateways.models(AGENT).models,
    ].map((model) => model.contextWindow)
    expect(sizes).toEqual([null, null, null, null])
  })

  it('leads with a new model and tells of it once', async () => {
    const gateways = await start()
    await gateways.offered(AGENT)
    models = ['claude-opus-5-6', 'kimi-k3', 'glm-5.3']
    await gateways.refresh(AGENT, true)
    await gateways.refresh(AGENT, true)
    await expect.poll(() => told).toEqual([AGENT])
    expect(await offered(gateways)).toEqual(['glm-5.3', 'claude-opus-5-6', 'kimi-k3'])
  })

  it('keeps the models and says why while the gateway cannot be read', async () => {
    const gateways = await start()
    await gateways.offered(AGENT)
    models = null
    await gateways.refresh(AGENT, true)
    expect(gateways.view(AGENT)).toMatchObject({ trouble: 'not-running', checkedAt: NOW })
    expect(await offered(gateways)).toHaveLength(2)
    models = 401
    await gateways.refresh(AGENT, true)
    expect(gateways.view(AGENT)?.trouble).toBe('key-refused')
    models = ['kimi-k3']
    // A fresh answer would do for one that works; one in trouble is asked again.
    await gateways.refresh(AGENT)
    expect(gateways.view(AGENT)?.trouble).toBeNull()
    const before = asked.length
    await gateways.refresh(AGENT)
    expect(asked).toHaveLength(before)
  })

  it("leaves the agent's own list for a gateway that lists none", async () => {
    models = 404
    const gateways = await start()
    expect(await gateways.offered(AGENT)).toBeNull()
    expect(gateways.view(AGENT)?.trouble).toBeNull()
  })

  it('starts from the menu the configuration spells out, and follows it but for what the user unticked', async () => {
    models = ['claude-opus-5-6', 'kimi-k3', 'glm-5.2', 'qwen4-max']
    const spell = (...menu: string[]) => {
      configured = { ...at('http://127.0.0.1:8080'), menu, named: new Set(menu) }
    }
    spell('kimi-k3[1m]', 'glm-5.2', 'not-listed')
    const gateways = await start()
    expect(await offered(gateways)).toEqual(['kimi-k3', 'glm-5.2'])
    expect(gateways.models(AGENT).models.filter((model) => model.enabled)).toHaveLength(2)
    gateways.update({ agentId: AGENT, ticks: { ids: ['glm-5.2'], enabled: false } })
    spell('kimi-k3[1m]', 'glm-5.2', 'qwen4-max')
    await gateways.refresh(AGENT, true)
    expect(await offered(gateways)).toEqual(['kimi-k3', 'qwen4-max'])
    await gateways.flush()
    expect(await offered(await start())).toEqual(['kimi-k3', 'qwen4-max'])
    gateways.update({ agentId: AGENT, ticks: { ids: ['glm-5.2'], enabled: true } })
    expect(await offered(gateways)).toEqual(['kimi-k3', 'glm-5.2', 'qwen4-max'])
  })

  it('keeps a model the configuration names in the menu of a large catalog', async () => {
    models = [...Array.from({ length: 60 }, (_, i) => `claude-opus-${i}`), 'odd-one']
    configured = { ...at('http://127.0.0.1:8080'), named: new Set(['odd-one[1m]']) }
    expect(await offered(await start())).toContain('odd-one')
  })

  it("remembers the user's ticks for this address and for no other", async () => {
    const gateways = await start()
    await gateways.offered(AGENT)
    gateways.update({ agentId: AGENT, ticks: { ids: ['kimi-k3'], enabled: false } })
    await gateways.refresh(AGENT, true)
    expect(await offered(gateways)).toEqual(['claude-opus-5-6'])
    configured = at('https://other.example')
    expect(await offered(gateways)).toEqual(['claude-opus-5-6', 'kimi-k3'])
    configured = null
    expect(await gateways.offered(AGENT)).toBeNull()
    expect(gateways.view(AGENT)).toBeNull()
  })
})
