// A session on a model API must not run on a model its launch did not name: the prompt would go
// to the vendor of whatever model the harness fell back to.

import { agent, methods, type AnyMessage } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import type { SessionOptions } from '../connection'
import { AcpConnection, inProcessTransport, type AcpTransport } from './connection'

const WANTED = 'kettu-1a2b3c/model-v1'

function modelOption(current: string) {
  return {
    type: 'select' as const,
    id: 'model',
    name: 'Model',
    category: 'model' as const,
    currentValue: current,
    options: [
      { value: 'auto', name: 'Auto' },
      { value: WANTED, name: 'model-v1' },
    ],
  }
}

function effortOption(current = 'medium') {
  return {
    type: 'select' as const,
    id: 'thought_level',
    name: 'Effort',
    category: 'thought_level' as const,
    currentValue: current,
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
    ],
  }
}

function rawJsonRpcTransport(
  onRequest: (method: string, params: Record<string, unknown>) => unknown,
): AcpTransport {
  const toAgent = new TransformStream<AnyMessage, AnyMessage>()
  const toClient = new TransformStream<AnyMessage, AnyMessage>()
  const writer = toClient.writable.getWriter()

  void (async () => {
    const reader = toAgent.readable.getReader()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (!value || typeof value !== 'object' || !('method' in value) || !('id' in value)) {
          continue
        }
        const req = value as {
          id: string | number
          method: string
          params?: Record<string, unknown>
        }
        try {
          const result = await onRequest(req.method, req.params ?? {})
          await writer.write({ jsonrpc: '2.0', id: req.id, result } as AnyMessage)
        } catch (err) {
          const errorObj =
            err && typeof err === 'object' && 'code' in err
              ? (err as { code: number; message: string })
              : { code: -32603, message: err instanceof Error ? err.message : String(err) }
          await writer.write({ jsonrpc: '2.0', id: req.id, error: errorObj } as AnyMessage)
        }
      }
    } finally {
      reader.releaseLock()
      await writer.close().catch(() => {})
    }
  })()

  return {
    stream: { readable: toClient.readable, writable: toAgent.writable },
    close: () => {
      void toAgent.writable.close().catch(() => {})
    },
  }
}

function connect(
  switchTo: (value: string) => string | null,
  options?: {
    agentId?: AgentId
    configOptions?: ReturnType<typeof modelOption>[] | ReturnType<typeof effortOption>[]
  },
) {
  const initialConfig = options?.configOptions ?? [modelOption('auto')]
  const app = agent({ name: 'harness' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: 'harness', title: 'Harness', version: '1.0.0' },
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, fork: {} } },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, () => ({
      sessionId: 's1',
      configOptions: initialConfig,
    }))
    .onRequest(methods.agent.session.load, () => ({
      configOptions: initialConfig,
    }))
    .onRequest(methods.agent.session.resume, () => ({
      configOptions: initialConfig,
    }))
    .onRequest(methods.agent.session.fork, () => ({
      sessionId: 's1-fork',
      configOptions: initialConfig,
    }))
    .onRequest(methods.agent.session.setConfigOption, (ctx) => {
      const next = switchTo(String(ctx.params.value))
      if (next === null) throw new Error('Invalid or unavailable model')
      return { configOptions: [modelOption(next)] }
    })
  return AcpConnection.connect(inProcessTransport(app), {
    agentId: options?.agentId ?? 'qoder',
    name: 'Qoder',
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
  })
}

async function open(switchTo: (value: string) => string | null, sessionOptions?: SessionOptions) {
  const connection = connect(switchTo)
  try {
    await connection.initialize('0.1.82')
    const setup = await connection.newSession('/work', {
      providerLaunch: { env: {}, acpModel: WANTED },
      ...sessionOptions,
    })
    return setup.config.find((option) => option.id === 'model')?.value
  } finally {
    connection.close()
  }
}

describe('a launch that names its ACP model', () => {
  it('starts the session on that model', async () => {
    await expect(open((value) => value)).resolves.toBe(WANTED)
  })

  it('fails the session when the harness refuses the model, rather than keep its own', async () => {
    await expect(open(() => null)).rejects.toThrow(/did not take the model kettu-1a2b3c\/model-v1/)
  })

  it('fails the session when the harness says yes and stays on another model', async () => {
    await expect(open(() => 'auto')).rejects.toThrow(/did not take the model/)
  })

  it('registers SessionModelState before openedProviderModel so session/set_model succeeds across new, load, resume, and fork (#7540)', async () => {
    const calls: { method: string; sessionId: string; modelId?: string }[] = []
    const sessionModels = {
      currentModelId: 'auto',
      availableModels: [
        { modelId: 'auto', name: 'Auto' },
        { modelId: WANTED, name: 'model-v1' },
      ],
    }
    const transport = rawJsonRpcTransport((method, params) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentInfo: { name: 'legacy-harness', version: '1.0.0' },
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, fork: {} } },
        }
      }
      if (method === 'session/new') {
        return { sessionId: 's-new', configOptions: [effortOption()], models: sessionModels }
      }
      if (method === 'session/load') {
        return { configOptions: [effortOption()], models: sessionModels }
      }
      if (method === 'session/resume') {
        return { configOptions: [effortOption()], models: sessionModels }
      }
      if (method === 'session/fork') {
        return { sessionId: 's-fork', configOptions: [effortOption()], models: sessionModels }
      }
      if (method === 'session/set_config_option') {
        calls.push({ method, sessionId: String(params.sessionId) })
        // Harness supports set_config_option for other options, so model fails with -32602 if called.
        throw { code: -32602, message: 'Unknown configId: model' }
      }
      if (method === 'session/set_model') {
        calls.push({
          method,
          sessionId: String(params.sessionId),
          modelId: String(params.modelId),
        })
        return {}
      }
      throw { code: -32601, message: `Method not found: ${method}` }
    })

    const connection = AcpConnection.connect(transport, {
      agentId: 'qoder',
      name: 'Qoder',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.85')
      const launch: SessionOptions = { providerLaunch: { env: {}, acpModel: WANTED } }

      const opened = await connection.newSession('/work', launch)
      expect(opened.config.find((option) => option.id === 'model')).toMatchObject({
        value: WANTED,
        choices: [
          { value: 'auto', name: 'Auto' },
          { value: WANTED, name: 'model-v1' },
        ],
      })
      expect(opened.config.find((option) => option.id === 'thought_level')?.value).toBe('medium')

      const loaded = await connection.loadSession('s-load', '/work', launch)
      expect(loaded.config.find((option) => option.id === 'model')?.value).toBe(WANTED)

      const resumed = await connection.resumeSession('s-resume', '/work', launch)
      expect(resumed.config.find((option) => option.id === 'model')?.value).toBe(WANTED)

      const forked = await connection.forkSession('s-new', '/work', launch)
      expect(forked.config.find((option) => option.id === 'model')?.value).toBe(WANTED)

      expect(calls).toEqual([
        { method: 'session/set_model', sessionId: 's-new', modelId: WANTED },
        { method: 'session/set_model', sessionId: 's-load', modelId: WANTED },
        { method: 'session/set_model', sessionId: 's-resume', modelId: WANTED },
        { method: 'session/set_model', sessionId: 's-fork', modelId: WANTED },
      ])
    } finally {
      connection.close()
    }
  })

  it('rejects SessionModelState launches when session/set_model fails or reports another model (#7540)', async () => {
    const makeConnection = (setModelHandler: () => unknown) =>
      AcpConnection.connect(
        rawJsonRpcTransport((method) => {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentInfo: { name: 'legacy-harness', version: '1.0.0' },
              agentCapabilities: {},
            }
          }
          if (method === 'session/new') {
            return {
              sessionId: 's-legacy',
              models: {
                currentModelId: 'auto',
                availableModels: [
                  { modelId: 'auto', name: 'Auto' },
                  { modelId: WANTED, name: 'model-v1' },
                ],
              },
            }
          }
          if (method === 'session/set_model') return setModelHandler()
          throw { code: -32601, message: `Method not found: ${method}` }
        }),
        {
          agentId: 'qoder',
          name: 'Qoder',
          traffic: () => {},
          account: () => {},
          ignored: () => {},
          log: () => {},
        },
      )

    const rejecting = makeConnection(() => {
      throw { code: -32602, message: 'Unsupported model' }
    })
    try {
      await rejecting.initialize('0.1.85')
      await expect(
        rejecting.newSession('/work', { providerLaunch: { env: {}, acpModel: WANTED } }),
      ).rejects.toThrow(/did not take the model kettu-1a2b3c\/model-v1/)
    } finally {
      rejecting.close()
    }

    const ignoring = makeConnection(() => ({
      models: {
        currentModelId: 'auto',
        availableModels: [
          { modelId: 'auto', name: 'Auto' },
          { modelId: WANTED, name: 'model-v1' },
        ],
      },
    }))
    try {
      await ignoring.initialize('0.1.85')
      await expect(
        ignoring.newSession('/work', { providerLaunch: { env: {}, acpModel: WANTED } }),
      ).rejects.toThrow(/did not take the model kettu-1a2b3c\/model-v1/)
    } finally {
      ignoring.close()
    }

    const partialIgnoring = makeConnection(() => ({
      models: { currentModelId: 'auto' },
    }))
    try {
      await partialIgnoring.initialize('0.1.85')
      await expect(
        partialIgnoring.newSession('/work', { providerLaunch: { env: {}, acpModel: WANTED } }),
      ).rejects.toThrow(/did not take the model kettu-1a2b3c\/model-v1/)
    } finally {
      partialIgnoring.close()
    }

    const partialAccepted = makeConnection(() => ({
      models: { currentModelId: WANTED },
    }))
    try {
      await partialAccepted.initialize('0.1.85')
      const opened = await partialAccepted.newSession('/work', {
        providerLaunch: { env: {}, acpModel: WANTED },
      })
      expect(opened.config.find((option) => option.id === 'model')).toMatchObject({
        value: WANTED,
        choices: [
          { value: 'auto', name: 'Auto' },
          { value: WANTED, name: 'model-v1' },
        ],
      })
    } finally {
      partialAccepted.close()
    }
  })

  it('preserves config options when native configOptions falls back to session/set_model on -32601 (#7540)', async () => {
    const transport = rawJsonRpcTransport((method) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentInfo: { name: 'hybrid-harness', version: '1.0.0' },
          agentCapabilities: {},
        }
      }
      if (method === 'session/new') {
        return {
          sessionId: 's-hybrid',
          configOptions: [effortOption('low'), modelOption('auto')],
        }
      }
      if (method === 'session/set_config_option') {
        throw { code: -32601, message: 'Method not found' }
      }
      if (method === 'session/set_model') {
        return {}
      }
      throw { code: -32601, message: `Method not found: ${method}` }
    })

    const connection = AcpConnection.connect(transport, {
      agentId: 'qoder',
      name: 'Qoder',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.85')
      const opened = await connection.newSession('/work', {
        providerLaunch: { env: {}, acpModel: WANTED },
      })
      expect(opened.config.find((option) => option.id === 'model')).toMatchObject({
        value: WANTED,
        choices: [
          { value: 'auto', name: 'Auto' },
          { value: WANTED, name: 'model-v1' },
        ],
      })
      expect(opened.config.find((option) => option.id === 'thought_level')?.value).toBe('low')
    } finally {
      connection.close()
    }
  })

  it('enforces providerLaunch models on hidden tasks instead of skipping them (#7540)', async () => {
    await expect(open((value) => value, { hidden: 'titles' })).resolves.toBe(WANTED)
    await expect(open(() => null, { hidden: 'titles' })).rejects.toThrow(/did not take the model/)
    await expect(open(() => 'auto', { hidden: 'side' })).rejects.toThrow(/did not take the model/)

    const connection = connect((value) => value)
    try {
      await connection.initialize('0.1.85')
      const forked = await connection.forkSession('s1', '/work', {
        hidden: 'side',
        providerLaunch: { env: {}, acpModel: WANTED },
      })
      expect(forked.config.find((option) => option.id === 'model')?.value).toBe(WANTED)
    } finally {
      connection.close()
    }

    const geminiSetCalls: string[] = []
    const geminiConn = connect(
      (value) => {
        geminiSetCalls.push(value)
        return value
      },
      { agentId: 'gemini' },
    )
    try {
      await geminiConn.initialize('0.1.85')
      const opened = await geminiConn.newSession('/work', {
        hidden: 'titles',
        providerLaunch: { env: { GEMINI_MODEL: 'gemini-3.5-flash' } },
      })
      expect(geminiSetCalls).toEqual(['gemini-3.5-flash'])
      expect(opened.config.find((option) => option.id === 'model')?.value).toBe('gemini-3.5-flash')
    } finally {
      geminiConn.close()
    }
  })

  it('fails closed when acpModel is required but the harness omits a selectable model option (#7540)', async () => {
    const connection = connect((value) => value, {
      agentId: 'qoder',
      configOptions: [effortOption()],
    })
    try {
      await connection.initialize('0.1.85')
      const launch: SessionOptions = { providerLaunch: { env: {}, acpModel: WANTED } }
      await expect(connection.newSession('/work', launch)).rejects.toThrow(/did not take the model/)
      await expect(connection.newSession('/work', { ...launch, hidden: 'titles' })).rejects.toThrow(
        /did not take the model/,
      )
      await expect(connection.loadSession('s1', '/work', launch)).rejects.toThrow(
        /did not take the model/,
      )
      await expect(connection.resumeSession('s1', '/work', launch)).rejects.toThrow(
        /did not take the model/,
      )
      await expect(connection.forkSession('s1', '/work', launch)).rejects.toThrow(
        /did not take the model/,
      )

      // Hidden probes without providerLaunch still succeed when no model option is reported.
      const probe = await connection.newSession('/work', { hidden: 'options' })
      expect(probe.config.find((option) => option.id === 'thought_level')?.value).toBe('medium')
    } finally {
      connection.close()
    }

    // Soft GEMINI_MODEL alignment (without required acpModel) still tolerates a missing model option.
    const geminiConn = connect((value) => value, {
      agentId: 'gemini',
      configOptions: [effortOption()],
    })
    try {
      await geminiConn.initialize('0.1.85')
      const opened = await geminiConn.newSession('/work', {
        providerLaunch: { env: { GEMINI_MODEL: 'gemini-3.5-flash' } },
      })
      expect(opened.config.find((option) => option.id === 'thought_level')?.value).toBe('medium')
    } finally {
      geminiConn.close()
    }
  })

  it('preserves Grok managed mode when openedProviderModel switches the model (#7540)', async () => {
    const connection = connect((value) => value, {
      agentId: 'grok',
      configOptions: [modelOption('auto')],
    })
    try {
      await connection.initialize('0.1.85')
      const opened = await connection.newSession('/work', {
        fullAccess: true,
        providerLaunch: { env: {}, acpModel: WANTED },
      })
      expect(opened.config.find((option) => option.id === 'model')?.value).toBe(WANTED)
      expect(opened.config.find((option) => option.category === 'mode')?.value).toBe(
        'bypassPermissions',
      )
    } finally {
      connection.close()
    }
  })

  it('maps agy acp effort-suffixed provider model IDs to confirmed base model + thought_level and stays fail-closed (#12234)', async () => {
    const families: Record<string, readonly string[]> = {
      'omnigravity/gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
      'omnigravity/gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
      'omnigravity/gemini-4-helium': ['low', 'medium', 'high', 'xhigh'],
      'omnigravity/gemini-4-carbon': ['low', 'medium', 'high'],
    }
    const calls: { configId: string; value: string }[] = []
    let activeModel = 'omnigravity/gemini-4-carbon'
    let activeEffort = 'medium'

    const agyConfig = () => [
      {
        type: 'select' as const,
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        currentValue: activeModel,
        options: Object.keys(families).map((id) => ({ value: id, name: id })),
      },
      {
        type: 'select' as const,
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level' as const,
        currentValue: activeEffort,
        options: (families[activeModel] ?? []).map((level) => ({
          value: level,
          name: level,
        })),
      },
    ]

    const app = agent({ name: 'agy' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'agy', title: 'Antigravity', version: '1.6.4' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, fork: {} } },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 's-agy',
        configOptions: agyConfig(),
      }))
      .onRequest(methods.agent.session.setConfigOption, (ctx) => {
        const configId = String(ctx.params.configId)
        const value = String(ctx.params.value)
        calls.push({ configId, value })
        if (configId === 'model') {
          if (!(value in families)) throw new Error(`Unknown model ${value}`)
          activeModel = value
          if (!families[activeModel]!.includes(activeEffort)) activeEffort = 'medium'
        } else if (configId === 'thought_level') {
          if (!families[activeModel]?.includes(value)) throw new Error(`Unknown effort ${value}`)
          activeEffort = value
        }
        return { configOptions: agyConfig() }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'antigravity',
      name: 'Google Antigravity',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await connection.initialize('0.1.110')
      // Switches from Carbon (3 levels) to Neon (4 levels), re-reads Neon's thought_level, then sets xhigh.
      const opened = await connection.newSession('/work', {
        providerLaunch: {
          env: {
            AGY_LLM_GATEWAY_MODELS:
              'omnigravity/gemini-4-neon-xhigh,omnigravity/gemini-4-neon-high,omnigravity/gemini-4-neon-medium,omnigravity/gemini-4-neon-low',
          },
          acpModel: 'omnigravity/gemini-4-neon-xhigh',
        },
      })
      expect(opened.config.find((o) => o.id === 'model')?.value).toBe('omnigravity/gemini-4-neon')
      expect(opened.config.find((o) => o.id === 'thought_level')?.value).toBe('xhigh')
      expect(calls).toEqual([
        { configId: 'model', value: 'omnigravity/gemini-4-neon' },
        { configId: 'thought_level', value: 'xhigh' },
      ])

      // Opening directly on already-confirmed base model + effort avoids redundant RPCs.
      calls.length = 0
      const same = await connection.newSession('/work', {
        providerLaunch: {
          env: { AGY_LLM_GATEWAY_MODELS: 'omnigravity/gemini-4-neon-xhigh' },
          acpModel: 'omnigravity/gemini-4-neon-xhigh',
        },
      })
      expect(same.config.find((o) => o.id === 'model')?.value).toBe('omnigravity/gemini-4-neon')
      expect(same.config.find((o) => o.id === 'thought_level')?.value).toBe('xhigh')
      expect(calls).toEqual([])

      // Unsupported effort on the confirmed base model fails closed (Carbon has no xhigh).
      await expect(
        connection.newSession('/work', {
          providerLaunch: {
            env: { AGY_LLM_GATEWAY_MODELS: 'omnigravity/gemini-4-carbon-xhigh' },
            acpModel: 'omnigravity/gemini-4-carbon-xhigh',
          },
        }),
      ).rejects.toThrow(/did not take the model omnigravity\/gemini-4-carbon-xhigh/)

      // Mismatched vendor prefix never strips prefix or falls back to another prefix's model.
      await expect(
        connection.newSession('/work', {
          providerLaunch: {
            env: { AGY_LLM_GATEWAY_MODELS: 'othervendor/gemini-4-neon-high' },
            acpModel: 'othervendor/gemini-4-neon-high',
          },
        }),
      ).rejects.toThrow(/did not take the model othervendor\/gemini-4-neon-high/)
    } finally {
      connection.close()
    }

    // Non-agy harnesses never strip effort suffixes onto a base model + thought_level.
    const nonAgy = connect((value) => (value === WANTED ? value : null), {
      agentId: 'qoder',
      configOptions: [modelOption('auto'), effortOption('medium')] as ReturnType<
        typeof modelOption
      >[],
    })
    try {
      await nonAgy.initialize('0.1.110')
      await expect(
        nonAgy.newSession('/work', {
          providerLaunch: { env: {}, acpModel: `${WANTED}-medium` },
        }),
      ).rejects.toThrow(/did not take the model/)
    } finally {
      nonAgy.close()
    }
  })

  it('fails closed on agy when thought_level is missing or refuses the mapped effort (#12234)', async () => {
    const base = 'omnigravity/gemini-4-neon'
    const makeAgy = (withThought: boolean, acceptEffort: boolean) => {
      const app = agent({ name: 'agy' })
        .onRequest(methods.agent.initialize, () => ({
          protocolVersion: 1,
          agentInfo: { name: 'agy', title: 'Antigravity', version: '1.6.4' },
          agentCapabilities: {},
          authMethods: [],
        }))
        .onRequest(methods.agent.session.new, () => ({
          sessionId: 's-fail',
          configOptions: [
            {
              type: 'select' as const,
              id: 'model',
              name: 'Model',
              category: 'model' as const,
              currentValue: base,
              options: [{ value: base, name: 'Gemini Neon' }],
            },
            ...(withThought
              ? [
                  {
                    type: 'select' as const,
                    id: 'thought_level',
                    name: 'Thought Level',
                    category: 'thought_level' as const,
                    currentValue: 'medium',
                    options: [
                      { value: 'medium', name: 'Medium' },
                      { value: 'high', name: 'High' },
                    ],
                  },
                ]
              : []),
          ],
        }))
        .onRequest(methods.agent.session.setConfigOption, () => ({
          configOptions: [
            {
              type: 'select' as const,
              id: 'model',
              name: 'Model',
              category: 'model' as const,
              currentValue: base,
              options: [{ value: base, name: 'Gemini Neon' }],
            },
            ...(withThought
              ? [
                  {
                    type: 'select' as const,
                    id: 'thought_level',
                    name: 'Thought Level',
                    category: 'thought_level' as const,
                    currentValue: acceptEffort ? 'high' : 'medium',
                    options: [
                      { value: 'medium', name: 'Medium' },
                      { value: 'high', name: 'High' },
                    ],
                  },
                ]
              : []),
          ],
        }))
      return AcpConnection.connect(inProcessTransport(app), {
        agentId: 'antigravity',
        name: 'Google Antigravity',
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      })
    }

    const noThought = makeAgy(false, false)
    try {
      await noThought.initialize('0.1.110')
      await expect(
        noThought.newSession('/work', {
          providerLaunch: { env: {}, acpModel: `${base}-high` },
        }),
      ).rejects.toThrow(/did not take the model omnigravity\/gemini-4-neon-high/)
    } finally {
      noThought.close()
    }

    const ignoredEffort = makeAgy(true, false)
    try {
      await ignoredEffort.initialize('0.1.110')
      await expect(
        ignoredEffort.newSession('/work', {
          providerLaunch: { env: {}, acpModel: `${base}-high` },
        }),
      ).rejects.toThrow(/did not take the model omnigravity\/gemini-4-neon-high/)
    } finally {
      ignoredEffort.close()
    }
  })
})
