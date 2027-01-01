// Tests for ACP hidden-session removal policies, including Devin's unprompted delete-based probe.

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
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
import { initModelConfig, initModelOptions, mergeInitConfig } from './init-models'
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

    const withMetaEfforts = initModelOptions(
      {
        model_state: {
          current_model_id: 'grok-4.7',
          available_models: [
            {
              model_id: 'grok-4.7',
              name: 'Grok 4.7',
              _meta: {
                supports_reasoning_effort: true,
                reasoning_effort: 'medium',
                reasoning_efforts: [
                  { id: 'xhigh', label: 'Extra High' },
                  { id: 'medium', label: 'Medium', default: true },
                ],
              },
            },
            {
              model_id: 'grok-plain',
              name: 'Grok Plain',
              _meta: { supports_reasoning_effort: false },
            },
          ],
        },
      },
      'grok',
    )!
    const refreshedWithEfforts = mergeInitConfig(
      existing,
      withMetaEfforts.initialConfig,
      withMetaEfforts.initialModelLevels,
    )
    expect(
      refreshedWithEfforts
        .find((option) => option.category === 'thought_level')
        ?.choices?.map((c) => c.value),
    ).toEqual(['xhigh', 'medium'])
    expect(withMetaEfforts.initialModelLevels?.['grok-plain']).toBeNull()

    const plainDefault = initModelOptions(
      {
        modelState: {
          currentModelId: 'grok-plain',
          availableModels: [
            {
              modelId: 'grok-plain',
              name: 'Grok Plain',
              _meta: { supportsReasoningEffort: false },
            },
          ],
        },
      },
      'grok',
    )!
    const mergedPlain = mergeInitConfig(
      existing,
      plainDefault.initialConfig,
      plainDefault.initialModelLevels,
    )
    expect(mergedPlain.some((option) => option.category === 'thought_level')).toBe(false)
  })
})

describe('OMP unprompted hidden-session probing (#14750)', () => {
  it('reads the options without delete support and keeps none of the session on disk', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-omp-hidden-'))
    const folder = path.join(home, '.omp', 'agent', 'sessions', '-reports')
    await mkdir(folder, { recursive: true })
    const files: string[] = []
    // OMP writes the session as it opens and keeps it through `session/close`.
    const write = async (sessionId: string, more: object[]): Promise<void> => {
      const name = `2026-12-31T16-27-33-897Z_${sessionId}.jsonl`
      const entries = [
        { type: 'title', v: 1, title: '' },
        { type: 'session', version: 3, id: sessionId, cwd: '/reports' },
        { type: 'thinking_level_change', thinkingLevel: 'high' },
        ...more,
      ]
      const text = entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
      await writeFile(path.join(folder, name), text)
      await writeFile(path.join(folder, `.${name}.lock.os`), '')
      files.push(path.join(folder, name))
    }
    let more: object[] = []
    let seq = 0
    const closed: string[] = []
    const app = agent({ name: 'omp' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'omp', version: '18.22.2' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, fork: {}, resume: {}, close: {} },
        },
      }))
      .onRequest(methods.agent.session.new, async () => {
        const sessionId = `01a2cced-9c89-73f8-bf37-00000000000${++seq}`
        await write(sessionId, more)
        return {
          sessionId,
          configOptions: [
            {
              type: 'select' as const,
              id: 'model',
              name: 'Model',
              category: 'model' as const,
              currentValue: 'freemodel/kimi-k3.2-flash',
              options: [{ value: 'freemodel/kimi-k3.2-flash', name: 'Kimi K3.2 Flash' }],
            },
          ],
        }
      })
      .onRequest(methods.agent.session.close, (ctx) => {
        closed.push(ctx.params.sessionId)
        return {}
      })
    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'omp',
      name: 'OMP',
      env: {},
      home,
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.123')
      expect(connection.unpromptedSessions).toBe(true)
      expect(connection.hiddenSessions).toBe(false)

      await write('01a2cced-9c89-73f8-bf37-100000000000', [])
      const users = files.pop()!
      const hidden = await connection.newSession('/reports', { hidden: 'options' })
      expect(hidden.config.find((o) => o.category === 'model')?.choices).toHaveLength(1)
      await expect(
        connection.prompt(hidden.sessionId, [{ type: 'text', text: 'must fail' }]),
      ).rejects.toThrow(/never prompted/i)

      const logged: string[] = []
      await connection.removeHidden(hidden.sessionId, (message) => logged.push(message))
      expect(closed).toEqual([hidden.sessionId])
      expect(logged).toEqual([])
      // The other session in the folder keeps its file and its lock.
      expect((await readdir(folder)).filter((name) => !name.startsWith('.'))).toEqual([
        path.basename(users),
      ])
      expect(await readdir(folder)).toHaveLength(2)

      // A file that holds a message is never deleted, whatever the session was opened for.
      more = [{ type: 'message', id: 'm1', message: { role: 'user', content: 'hi' } }]
      const other = await connection.newSession('/reports', { hidden: 'options' })
      await connection.removeHidden(other.sessionId, (message) => logged.push(message))
      expect(existsSync(files.at(-1)!)).toBe(true)
      expect(logged).toHaveLength(1)
    } finally {
      connection.close()
      await rm(home, { recursive: true, force: true })
    }
  })
})
