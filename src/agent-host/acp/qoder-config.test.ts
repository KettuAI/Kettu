import { agent as v1Agent, methods as v1Methods } from '@agentclientprotocol/sdk/unstable'
import {
  agent as v2Agent,
  methods as v2Methods,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { describe, expect, it } from 'vitest'
import { isAgentId, type AgentId } from '@shared/agents'
import { applyPatches, threadFromSnapshot, type ConfigOption } from '@shared/thread'
import type { SessionTarget } from '../connection'
import { newTurnScope } from '../session-updates'
import { AcpConnection, inProcessTransport, type AcpHooks } from './connection'
import { normalizeQoderConfig } from './qoder-config'
import { AcpV2Connection } from './v2/connection'

const IDS = ['qoder', 'qoder-cn', 'qoder~work', 'qoder-cn~work'] as const
const EFFORT: ConfigOption = {
  id: 'reasoning_effort',
  name: 'Reasoning',
  type: 'select',
  category: 'model',
  value: 'high',
  choices: [
    { value: 'low', name: 'Low' },
    { value: 'high', name: 'High' },
  ],
}

describe('normalizeQoderConfig', () => {
  it.each(IDS)('normalizes %s without mutating wire values or unrelated options', (agentId) => {
    const model = { ...EFFORT, id: 'model' }
    const corrected = { ...EFFORT, category: 'thought_level' as const }
    const boolean = { ...EFFORT, type: 'boolean' as const, value: true }
    const config = [model, EFFORT, corrected, boolean]
    const normalized = normalizeQoderConfig(config, agentId)
    expect(normalized).toEqual([model, corrected, corrected, boolean])
    expect(normalized[0]).toBe(model)
    expect(normalized[2]).toBe(corrected)
    expect(normalized[3]).toBe(boolean)
    expect(normalized[1]?.choices).toBe(EFFORT.choices)
    expect(config[1]?.category).toBe('model')
    expect(normalizeQoderConfig(normalized, agentId)).toEqual(normalized)
    expect(normalizeQoderConfig([], agentId)).toEqual([])
  })

  it.each([undefined, 'grok', 'qwen', 'codex~work'] as const)(
    'leaves %s configuration untouched',
    (agentId) => {
      const config = [EFFORT]
      expect(normalizeQoderConfig(config, agentId)).toBe(config)
    },
  )

  it('keeps suffixed coverage at the helper and protocol boundaries', () => {
    // These harnesses currently disable added accounts in the cache codec registry.
    expect(isAgentId('qoder~work')).toBe(false)
    expect(isAgentId('qoder-cn~work')).toBe(false)
  })
})

function targetFor(agentId: AgentId, config: ConfigOption[]) {
  let thread = threadFromSnapshot({
    session: {
      id: 'qoder-test',
      agentId,
      projectPath: '/repo',
      acpSessionId: 's1',
      status: 'ready',
      title: null,
      config,
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 1,
      updatedAt: 1,
      parentId: null,
      origin: 'user',
      routine: null,
      subagent: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  const scope = newTurnScope()
  const target: SessionTarget = {
    context: () => ({
      thread,
      scope,
      nextId: () => 'e1',
      now: 1,
      replaying: false,
      cancelling: false,
      sessionIdFor: () => null,
    }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
    },
    requestPermission: async () => ({ optionId: 'allow' }),
    startMode: () => null,
    send: () => {},
  }
  return { target, config: () => thread.session.config }
}

describe.each(IDS)('Qoder ACP mapping for %s', (agentId) => {
  it.each([
    ['v1', false],
    ['v2', false],
    ['v1', true],
    ['v2', true],
  ] as const)(
    'normalizes %s responses and live config_option_update notifications (live only: %s)',
    async (version, liveOnly) => {
      const hooks: AcpHooks = {
        agentId,
        name: 'Qoder test',
        account: () => {},
        traffic: () => {},
        ignored: () => {},
        log: () => {},
      }
      let value = 'high'
      const option = {
        name: EFFORT.name,
        type: 'select' as const,
        category: 'model' as const,
        currentValue: value,
        options: EFFORT.choices!,
      }
      const optionsV1 = () => [{ ...option, id: EFFORT.id, currentValue: value }]
      const optionsV2 = () => [{ ...option, configId: EFFORT.id, currentValue: value }]
      let emit: (() => Promise<void>) | undefined
      const appV1 = v1Agent({ name: 'qoder-test' })
        .onRequest(v1Methods.agent.initialize, () => ({
          protocolVersion: 1,
          agentInfo: { name: 'qoder-test', version: '1' },
          agentCapabilities: {},
        }))
        .onRequest(v1Methods.agent.session.new, (ctx) => {
          emit = () =>
            ctx.client.notify(v1Methods.client.session.update, {
              sessionId: 's1',
              update: { sessionUpdate: 'config_option_update', configOptions: optionsV1() },
            })
          return { sessionId: 's1', configOptions: liveOnly ? [] : optionsV1() }
        })
        .onRequest(v1Methods.agent.session.setConfigOption, (ctx) => {
          value = String(ctx.params.value)
          return { configOptions: optionsV1() }
        })
      const appV2 = v2Agent({ name: 'qoder-test' })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: PROTOCOL_VERSION,
          info: { name: 'qoder-test', version: '1' },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, (ctx) => {
          emit = () =>
            ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's1',
              update: { sessionUpdate: 'config_option_update', configOptions: optionsV2() },
            })
          return { sessionId: 's1', configOptions: liveOnly ? [] : optionsV2() }
        })
        .onRequest(v2Methods.agent.session.setConfigOption, (ctx) => {
          value = String(ctx.params.value)
          return { configOptions: optionsV2() }
        })
      const conn =
        version === 'v1'
          ? AcpConnection.connect(inProcessTransport(appV1), hooks)
          : AcpV2Connection.connect(inProcessTransport(appV2), hooks)
      try {
        await conn.initialize('0.1.60')
        const opened = await conn.newSession('/repo')
        let updated = opened.config
        if (!liveOnly) {
          expect(opened.config).toEqual([{ ...EFFORT, category: 'thought_level' }])
          updated = await conn.setConfigOption('s1', EFFORT.id, 'low')
          expect(updated).toEqual([{ ...EFFORT, category: 'thought_level', value: 'low' }])
        }
        const state = targetFor(agentId, updated)
        conn.register('s1', state.target)
        value = 'high'
        expect(emit).toBeDefined()
        await emit!()
        await expect.poll(state.config).toEqual([{ ...EFFORT, category: 'thought_level' }])
      } finally {
        conn.close()
      }
    },
  )
})
