// Tests for ACP hidden-session removal policies, including Devin's unprompted delete-based probe.

import { agent, methods } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import { harnessOf } from '@shared/agents'
import type { ConfigOption } from '@shared/thread'
import { AcpConnection, inProcessTransport } from './connection'
import {
  hiddenRemoval,
  promptsHidden,
  removesHiddenSessions,
  removesHiddenSessionsForVersion,
} from './hidden-sessions'
import { initModelConfig, mergeInitConfig } from './init-models'
import { AcpV2Connection } from './v2/connection'

describe('Devin unprompted hidden-session probing (#6684)', () => {
  it('enables delete-unprompted removal only when deleteSession is advertised while keeping prompted hidden sessions off', () => {
    expect(promptsHidden('delete-unprompted')).toBe(false)
    expect(removesHiddenSessions('devin')).toBe(false)
    expect(removesHiddenSessionsForVersion('devin', '3000.17.21')).toBe(false)

    expect(hiddenRemoval('devin', { closeSession: true, deleteSession: true }, '3000.17.21')).toBe(
      'delete-unprompted',
    )
    expect(hiddenRemoval('devin~work', { closeSession: false, deleteSession: true }, null)).toBe(
      'delete-unprompted',
    )

    // Devin's session/close keeps rows in sessions.db, so close-only must never enable hidden probes.
    expect(
      hiddenRemoval('devin', { closeSession: true, deleteSession: false }, '3000.17.21'),
    ).toBeNull()
    expect(hiddenRemoval('devin', { closeSession: false, deleteSession: false }, null)).toBeNull()
  })

  it('probes Devin models via session/new, rejects prompting the hidden session, and cleans up via session/delete', async () => {
    const deletedSessions: string[] = []
    const closedSessions: string[] = []
    let seq = 0

    const app = agent({ name: 'affogato' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'affogato', title: 'Devin Agent', version: '3000.17.21' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            list: {},
            delete: {},
            close: { _meta: { 'cognition.ai/force': true } },
          },
        },
        authMethods: [{ id: 'devin-browser', name: 'Log in with browser' }],
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: `devin-probe-${++seq}`,
        configOptions: [
          {
            type: 'select' as const,
            id: 'mode',
            name: 'Session Mode',
            category: 'mode' as const,
            currentValue: 'accept-edits',
            options: [{ value: 'accept-edits', name: 'Code' }],
          },
          {
            type: 'select' as const,
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            currentValue: 'swe-2-1-max',
            options: [
              { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
              { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
            ],
          },
        ],
      }))
      .onRequest(methods.agent.session.delete, (ctx) => {
        deletedSessions.push(ctx.params.sessionId)
        return {}
      })
      .onRequest(methods.agent.session.close, (ctx) => {
        closedSessions.push(ctx.params.sessionId)
        return {}
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'devin',
      name: 'Devin',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      const init = await connection.initialize('0.1.82')
      expect(init.version).toBe('3000.17.21')
      expect(init.capabilities.deleteSession).toBe(true)
      expect(connection.unpromptedSessions).toBe(true)
      expect(connection.hiddenSessions).toBe(false)

      const hidden = await connection.newSession(
        'C:\\Users\\dev\\AppData\\Roaming\\Kettu\\reports',
        {
          hidden: 'options',
        },
      )
      expect(hidden.config.find((o) => o.category === 'model')?.choices).toEqual([
        { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
        { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
      ])
      await expect(
        connection.prompt(hidden.sessionId, [{ type: 'text', text: 'must fail' }]),
      ).rejects.toThrow(/never prompted/i)

      await connection.removeHidden(hidden.sessionId, () => {})
      expect(deletedSessions).toEqual([hidden.sessionId])
      expect(closedSessions).toEqual([])
    } finally {
      connection.close()
    }
  })

  it('keeps unpromptedSessions disabled when an older Devin CLI does not advertise sessionCapabilities.delete', async () => {
    const app = agent({ name: 'affogato' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: 'affogato', title: 'Devin Agent', version: '3000.13.4' },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { list: {}, close: {} },
      },
      authMethods: [],
    }))

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'devin',
      name: 'Devin',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.82')
      expect(connection.unpromptedSessions).toBe(false)
      expect(connection.hiddenSessions).toBe(false)
    } finally {
      connection.close()
    }
  })
})

describe('an agent whose removal was not checked', () => {
  it('opens a session only to read it, and only where session/delete is offered', () => {
    for (const id of ['qoder', 'kimi', 'qoder~work'] as const) {
      expect(hiddenRemoval(id, { closeSession: true, deleteSession: true })).toBe(
        'delete-unprompted',
      )
      expect(hiddenRemoval(id, { closeSession: true, deleteSession: false })).toBeNull()
      expect(removesHiddenSessionsForVersion(harnessOf(id), '1.2.3')).toBe(false)
    }
    // One that was checked on some versions alone stays with those.
    expect(hiddenRemoval('junie', { closeSession: true, deleteSession: true }, '0.0.1')).toBeNull()
  })
})

describe('Grok ACP initialize _meta.modelState discovery (#13475)', () => {
  it('reads initialConfig from Grok initialize _meta.modelState when closeSession is true and deleteSession is false', async () => {
    const app = agent({ name: 'grok' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: 'grok', title: 'Grok', version: '1.0.116' },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, fork: {} },
      },
      _meta: {
        modelState: {
          currentModelId: 'grok-4.6',
          availableModels: [
            { modelId: 'grok-4.6', name: 'Grok 4.6', description: 'Flagship model' },
            { modelId: 'grok-4.7', name: 'Grok 4.7' },
          ],
        },
      },
    }))

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'grok',
      name: 'Grok',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      const init = await connection.initialize('0.1.112')
      expect(init.capabilities.closeSession).toBe(true)
      expect(init.capabilities.deleteSession).toBe(false)
      expect(connection.unpromptedSessions).toBe(false)
      expect(init.initialConfig).toEqual([
        expect.objectContaining({ id: 'mode', category: 'mode', value: 'default' }),
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'grok-4.6',
          choices: [
            { value: 'grok-4.6', name: 'Grok 4.6', description: 'Flagship model' },
            { value: 'grok-4.7', name: 'Grok 4.7' },
          ],
        },
      ])
    } finally {
      connection.close()
    }
  })

  it('also reads _meta.modelState in ACP v2 initialize responses', async () => {
    const incoming: unknown[] = []
    let pushInbound: ((msg: unknown) => void) | null = null
    const readable = new ReadableStream({
      start(controller) {
        pushInbound = (msg) => controller.enqueue(msg)
      },
    })
    const writable = new WritableStream({
      write(chunk: unknown) {
        incoming.push(chunk)
        const req = chunk as { id?: unknown; method?: unknown }
        if (req.method === 'initialize') {
          pushInbound?.({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              protocolVersion: 2,
              info: { name: 'grok', title: 'Grok', version: '1.0.116' },
              capabilities: { session: {} },
              _meta: {
                modelState: {
                  currentModelId: 'grok-4.7',
                  availableModels: [{ modelId: 'grok-4.7', name: 'Grok 4.7' }],
                },
              },
            },
          })
        }
      },
    })
    const connection = AcpV2Connection.connect(
      { stream: { readable, writable }, close: () => {} },
      {
        agentId: 'grok',
        name: 'Grok',
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      },
    )
    try {
      const init = await connection.initialize('0.1.112')
      expect(init.capabilities.closeSession).toBe(true)
      expect(init.capabilities.deleteSession).toBe(false)
      expect(connection.unpromptedSessions).toBe(false)
      expect(init.initialConfig?.find((option) => option.category === 'model')).toEqual({
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'grok-4.7',
        choices: [{ value: 'grok-4.7', name: 'Grok 4.7' }],
      })
    } finally {
      connection.close()
    }
  })

  it('updates models via mergeInitConfig without dropping session-only options like reasoning_effort', () => {
    expect(initModelConfig(undefined, 'grok')).toBeUndefined()
    expect(initModelConfig({ modelState: { availableModels: [] } }, 'grok')).toBeUndefined()

    const existing: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'grok-4.6',
        choices: [{ value: 'grok-4.6', name: 'Grok 4.6' }],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning Effort',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'high', name: 'High' },
          { value: 'low', name: 'Low' },
        ],
      },
    ]
    const fresh = initModelConfig(
      {
        modelState: {
          currentModelId: 'grok-4.7',
          availableModels: [
            { modelId: 'grok-4.6', name: 'Grok 4.6' },
            { modelId: 'grok-4.7', name: 'Grok 4.7' },
          ],
        },
      },
      'grok',
    )!
    const merged = mergeInitConfig(existing, fresh)
    expect(merged.map((option) => option.id)).toEqual(['mode', 'model', 'reasoning_effort'])
    expect(merged.find((option) => option.id === 'model')?.choices).toEqual([
      { value: 'grok-4.6', name: 'Grok 4.6' },
      { value: 'grok-4.7', name: 'Grok 4.7' },
    ])
    expect(merged.find((option) => option.id === 'reasoning_effort')?.value).toBe('high')
  })
})
