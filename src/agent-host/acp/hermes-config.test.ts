import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  agent as v1Agent,
  methods as v1Methods,
  RequestError,
  type AnyMessage,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyPatches,
  threadFromSnapshot,
  type ConfigOption,
  type ThreadState,
} from '@shared/thread'
import { configLocations } from '../agent-details'
import type { SessionTarget } from '../connection'
import { newTurnScope } from '../session-updates'
import { AcpConnection, inProcessTransport, type AcpHooks, type AcpTransport } from './connection'
import {
  fingerprintHermesConfig,
  hermesModelsConfigOption,
  mergeHermesModelConfig,
  parseHermesConfigYaml,
  readHermesConfigOption,
  readHermesSessionModelState,
  resolveHermesConfigPaths,
  sessionModelStateConfigOption,
  withModelChoiceValue,
} from './hermes-config'

const tempDirs: string[] = []

async function createTempDir(prefix = 'kettu-hermes-config-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function makeHooks(overrides: Partial<AcpHooks> = {}): AcpHooks {
  return {
    agentId: 'hermes',
    name: 'Hermes Agent',
    account: () => {},
    traffic: () => {},
    ignored: () => {},
    log: () => {},
    ...overrides,
  }
}

function makeTarget(initialConfig: ConfigOption[] = []) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 'kettu-hermes-1',
      agentId: 'hermes',
      projectPath: '/repo',
      acpSessionId: 'hermes-s-1',
      status: 'ready',
      title: null,
      config: initialConfig,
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
      nextId: () => 'id-1',
      now: 1,
      replaying: false,
      cancelling: false,
      sessionIdFor: () => null,
    }),
    apply: (output) => {
      if (output.patches.length > 0) {
        thread = applyPatches(thread, output.patches)
      }
    },
    requestPermission: async () => ({ optionId: 'allow' }),
    startMode: () => null,
    send: () => {},
  }
  return { target, thread: () => thread }
}

/** Creates an in-memory raw JSON-RPC transport so tests can emit exact Python ACP wire payloads. */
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

describe('resolveHermesConfigPaths & configLocations(hermes)', () => {
  it('resolves default ~/.hermes/config.yaml on POSIX', () => {
    const paths = resolveHermesConfigPaths({
      env: {},
      home: '/Users/alice',
      platform: 'darwin',
    })
    expect(paths).toEqual(['/Users/alice/.hermes/config.yaml', '/Users/alice/.hermes/config.yml'])
  })

  it('resolves HERMES_HOME with Windows non-ASCII custom directory paths', () => {
    const paths = resolveHermesConfigPaths({
      env: { hermes_home: 'D:\\编程AI\\hermes-config' },
      home: 'C:\\Users\\why680',
      platform: 'win32',
    })
    expect(paths).toEqual([
      'D:\\编程AI\\hermes-config\\config.yaml',
      'D:\\编程AI\\hermes-config\\config.yml',
    ])

    const locations = configLocations(
      'hermes',
      (name) => (name === 'HERMES_HOME' ? 'D:\\编程AI\\hermes-config' : undefined),
      'C:\\Users\\why680',
      'win32',
    )
    expect(locations).toEqual([
      { id: 'folder', candidates: ['D:\\编程AI\\hermes-config'], env: 'HERMES_HOME' },
      {
        id: 'settings',
        candidates: [
          'D:\\编程AI\\hermes-config\\config.yaml',
          'D:\\编程AI\\hermes-config\\config.yml',
        ],
        env: null,
      },
    ])
  })

  it('falls back to ~/.hermes and %LOCALAPPDATA%\\hermes on Windows when HERMES_HOME is unset', () => {
    const paths = resolveHermesConfigPaths({
      env: { LOCALAPPDATA: 'C:\\Users\\why680\\AppData\\Local' },
      home: 'C:\\Users\\why680',
      platform: 'win32',
    })
    expect(paths).toEqual([
      'C:\\Users\\why680\\.hermes\\config.yaml',
      'C:\\Users\\why680\\.hermes\\config.yml',
      'C:\\Users\\why680\\AppData\\Local\\hermes\\config.yaml',
      'C:\\Users\\why680\\AppData\\Local\\hermes\\config.yml',
    ])
  })

  it('honors chosen folder, HERMES_CONFIG, HERMES_CONFIG_DIR, and tilde expansion', () => {
    expect(
      resolveHermesConfigPaths({
        env: { HERMES_HOME: '/ignored' },
        chosen: '/custom/chosen-hermes',
        home: '/home/dev',
        platform: 'linux',
      }),
    ).toEqual(['/custom/chosen-hermes/config.yaml', '/custom/chosen-hermes/config.yml'])

    expect(
      resolveHermesConfigPaths({
        env: { HERMES_CONFIG: '~/alt/my-hermes.yaml', HERMES_HOME: '/ignored' },
        home: '/home/dev',
        platform: 'linux',
      }),
    ).toEqual(['/home/dev/alt/my-hermes.yaml'])

    expect(
      resolveHermesConfigPaths({
        env: { HERMES_CONFIG_DIR: '~/.config/hermes-custom' },
        home: '/home/dev',
        platform: 'linux',
      }),
    ).toEqual([
      '/home/dev/.config/hermes-custom/config.yaml',
      '/home/dev/.config/hermes-custom/config.yml',
    ])
  })
})

describe('parseHermesConfigYaml & hermesModelsConfigOption', () => {
  it('parses custom_providers list shape with multiple providers, deduplicates, and never leaks API keys', () => {
    const yaml = [
      '\uFEFFmodel:',
      '  default: SenseNova-V6-Pro',
      '  provider: custom:商汤',
      '  base_url: https://api.sensenova.cn/v1',
      '  api_key: sk-top-secret-model-key',
      'custom_providers:',
      '  - name: 商汤',
      '    base_url: https://api.sensenova.cn/v1',
      '    api_key: sk-sensenova-secret-12345',
      '    extra_headers:',
      '      Authorization: Bearer super-secret-header',
      '    models:',
      '      - id: SenseNova-V6-Pro',
      '        name: SenseNova V6 Pro',
      '        description: SenseTime flagship model',
      '      - SenseChat-5',
      '  - name: AGNES',
      '    api_key: sk-agnes-secret',
      '    model: agnes-coder-v2',
      '    models:',
      '      agnes-coder-v2:',
      '        name: AGNES Coder v2',
      '        context_length: 131072',
      '      agnes-fast: {}',
      '  - name: api.hcnsec.cn',
      '    api_key: sk-hcnsec-secret',
      '    models:',
      '      - deepseek-r1',
      '      - deepseek-v3',
      '  - name: OpenRouter',
      '    api_key: sk-or-v1-secret',
      '    models:',
      '      - anthropic/claude-sonnet-4',
      '      - openai/gpt-4.1',
      '      - SenseChat-5',
      '  - name: DisabledProvider',
      '    enabled: false',
      '    models:',
      '      - should-not-appear',
    ].join('\n')

    const parsed = parseHermesConfigYaml(yaml)
    const option = hermesModelsConfigOption(parsed)
    expect(option).not.toBeNull()
    expect(option).toEqual({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'SenseNova-V6-Pro',
      choices: [
        {
          value: 'SenseNova-V6-Pro',
          name: 'SenseNova V6 Pro',
          description: 'SenseTime flagship model',
          group: '商汤',
        },
        { value: 'SenseChat-5', name: 'SenseChat-5', group: '商汤' },
        { value: 'agnes-coder-v2', name: 'AGNES Coder v2', group: 'AGNES' },
        { value: 'agnes-fast', name: 'agnes-fast', group: 'AGNES' },
        { value: 'deepseek-r1', name: 'deepseek-r1', group: 'api.hcnsec.cn' },
        { value: 'deepseek-v3', name: 'deepseek-v3', group: 'api.hcnsec.cn' },
        {
          value: 'anthropic/claude-sonnet-4',
          name: 'anthropic/claude-sonnet-4',
          group: 'OpenRouter',
        },
        { value: 'openai/gpt-4.1', name: 'openai/gpt-4.1', group: 'OpenRouter' },
      ],
    })

    // Strict API-key / secret / header / endpoint non-leakage check.
    const serialized = JSON.stringify(option)
    expect(serialized).not.toContain('sk-')
    expect(serialized).not.toContain('secret')
    expect(serialized).not.toContain('Bearer')
    expect(serialized).not.toContain('https://')
    expect(serialized).not.toContain('should-not-appear')
  })

  it('parses custom_providers & providers record/map shapes and top-level models', () => {
    const yaml = [
      'model: "claude-opus-4-6"',
      'custom_providers:',
      '  my-gateway:',
      '    api: https://gateway.example.com/v1',
      '    api_key: sk-gw-secret',
      '    default_model: gw-default',
      '    models:',
      '      - id: claude-opus-4-6',
      '        display_name: Claude Opus 4.6',
      '      - gw-mini',
      'providers:',
      '  local-vllm:',
      '    name: Local vLLM',
      '    models:',
      '      qwen3-coder: "Qwen 3 Coder"',
      'models:',
      '  - standalone-model',
    ].join('\n')

    const option = hermesModelsConfigOption(parseHermesConfigYaml(yaml))
    expect(option).toEqual({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'claude-opus-4-6',
      choices: [
        { value: 'claude-opus-4-6', name: 'Claude Opus 4.6', group: 'my-gateway' },
        { value: 'gw-mini', name: 'gw-mini', group: 'my-gateway' },
        { value: 'gw-default', name: 'gw-default', group: 'my-gateway' },
        { value: 'qwen3-coder', name: 'Qwen 3 Coder', group: 'Local vLLM' },
        { value: 'standalone-model', name: 'standalone-model' },
      ],
    })
  })

  it('prepends active string model when not listed under custom_providers', () => {
    const yaml = [
      'model: "nousresearch/hermes-4-70b"',
      'custom_providers:',
      '  - name: OpenRouter',
      '    models:',
      '      - openai/gpt-4.1',
    ].join('\n')

    const option = hermesModelsConfigOption(parseHermesConfigYaml(yaml))
    expect(option?.value).toBe('nousresearch/hermes-4-70b')
    expect(option?.choices?.map((c) => c.value)).toEqual([
      'nousresearch/hermes-4-70b',
      'openai/gpt-4.1',
    ])
  })

  it('handles malformed, empty, or non-object YAML gracefully without throwing', () => {
    expect(hermesModelsConfigOption(parseHermesConfigYaml(''))).toBeNull()
    expect(hermesModelsConfigOption(parseHermesConfigYaml(':\n  - [unterminated'))).toBeNull()
    expect(hermesModelsConfigOption(parseHermesConfigYaml('- just\n- a\n- list'))).toBeNull()
    expect(
      hermesModelsConfigOption(parseHermesConfigYaml('compression:\n  threshold: 0.8')),
    ).toBeNull()
  })

  it('reads config.yaml from disk including non-ASCII HERMES_HOME directories and handles missing files', async () => {
    const root = await createTempDir()
    const nonAsciiDir = path.join(root, '编程AI', 'hermes-config')
    await mkdir(nonAsciiDir, { recursive: true })
    await writeFile(
      path.join(nonAsciiDir, 'config.yaml'),
      [
        'model:',
        '  default: deepseek-v3',
        'custom_providers:',
        '  - name: CustomGW',
        '    api_key: sk-never-leak',
        '    models:',
        '      - deepseek-v3',
        '      - deepseek-r1',
      ].join('\n'),
      'utf8',
    )

    const result = await readHermesConfigOption({
      env: { HERMES_HOME: nonAsciiDir },
      home: root,
    })
    expect(result.path).toBe(path.join(nonAsciiDir, 'config.yaml'))
    expect(result.option?.value).toBe('deepseek-v3')
    expect(result.option?.choices).toEqual([
      { value: 'deepseek-v3', name: 'deepseek-v3', group: 'CustomGW' },
      { value: 'deepseek-r1', name: 'deepseek-r1', group: 'CustomGW' },
    ])
    expect(await fingerprintHermesConfig({ env: { HERMES_HOME: nonAsciiDir }, home: root })).toBe(
      result.fingerprint,
    )

    // Missing file degrades cleanly without throwing.
    const missing = await readHermesConfigOption({
      env: { HERMES_HOME: path.join(root, 'does-not-exist') },
      home: root,
    })
    expect(missing.option).toBeNull()
    expect(missing.path).toBeNull()
  })
})

describe('Hermes ACP SessionModelState parsing, merging & in-session switching', () => {
  it('parses SessionModelState and reconciles cleanly with config.yaml models', () => {
    const state = readHermesSessionModelState({
      currentModelId: 'SenseNova-V6-Pro',
      availableModels: [
        { modelId: 'SenseNova-V6-Pro', name: 'SenseNova-V6-Pro' },
        { modelId: 'live-only-model', name: 'Live Only' },
      ],
    })
    const liveOption = sessionModelStateConfigOption(state)
    expect(liveOption).toEqual({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'SenseNova-V6-Pro',
      choices: [
        { value: 'SenseNova-V6-Pro', name: 'SenseNova-V6-Pro' },
        { value: 'live-only-model', name: 'Live Only' },
      ],
    })

    const configOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'deepseek-v3',
      choices: [
        { value: 'SenseNova-V6-Pro', name: 'SenseNova V6 Pro', group: '商汤' },
        { value: 'deepseek-v3', name: 'DeepSeek V3', group: 'api.hcnsec.cn' },
      ],
    }

    const merged = mergeHermesModelConfig([liveOption!], configOption)
    expect(merged).toEqual([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'SenseNova-V6-Pro',
        choices: [
          { value: 'SenseNova-V6-Pro', name: 'SenseNova V6 Pro', group: '商汤' },
          { value: 'live-only-model', name: 'Live Only' },
          { value: 'deepseek-v3', name: 'DeepSeek V3', group: 'api.hcnsec.cn' },
        ],
      },
    ])

    const afterSwitch = withModelChoiceValue(merged, 'model', 'deepseek-v3')
    expect(afterSwitch[0]?.value).toBe('deepseek-v3')
  })

  it('lists a model once when Hermes names its provider by the key (#9980)', () => {
    const parsed = parseHermesConfigYaml(
      [
        'model:',
        '  default: gpt-5.6',
        'providers:',
        '  openai-api:',
        '    name: OpenAI API',
        '    models: [gpt-5.6, gpt-5.6-mini]',
        'custom_providers:',
        '  - name: My Gateway',
        '    models: [glm-5.2]',
      ].join('\n'),
    )
    const live = sessionModelStateConfigOption({
      currentModelId: 'custom:openai-api:gpt-5.6',
      availableModels: [
        { modelId: 'custom:openai-api:gpt-5.6', name: 'gpt-5.6' },
        { modelId: 'custom:my-gateway:glm-5.2', name: 'glm-5.2' },
      ],
    })
    const merged = mergeHermesModelConfig(
      live ? [live] : [],
      hermesModelsConfigOption(parsed),
      parsed.providerKeys,
    ).find((option) => option.category === 'model')
    const names = merged?.choices?.map((choice) => choice.value.split(':').at(-1))
    expect(names?.filter((name) => name === 'gpt-5.6')).toHaveLength(1)
    expect(names?.filter((name) => name === 'glm-5.2')).toHaveLength(1)
    expect(names).toContain('gpt-5.6-mini')
  })

  it('reconciles ACP session/new models (SessionModelState) with config.yaml and switches via session/set_model', async () => {
    const root = await createTempDir()
    await mkdir(path.join(root, '.hermes'), { recursive: true })
    await writeFile(
      path.join(root, '.hermes', 'config.yaml'),
      [
        'model:',
        '  default: SenseNova-V6-Pro',
        'custom_providers:',
        '  - name: 商汤',
        '    api_key: sk-secret',
        '    models:',
        '      - id: SenseNova-V6-Pro',
        '        name: SenseNova V6 Pro',
        '  - name: OpenRouter',
        '    models:',
        '      - anthropic/claude-sonnet-4',
      ].join('\n'),
      'utf8',
    )

    const setModelCalls: { sessionId: string; modelId: string }[] = []
    const transport = rawJsonRpcTransport((method, params) => {
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentInfo: { name: 'hermes-acp', version: '0.2.0' },
          agentCapabilities: {},
        }
      }
      if (method === 'session/new') {
        return {
          sessionId: 'hermes-s-1',
          models: {
            currentModelId: 'SenseNova-V6-Pro',
            availableModels: [
              { modelId: 'SenseNova-V6-Pro', name: 'SenseNova-V6-Pro' },
              { modelId: 'openai/gpt-4.1', name: 'GPT-4.1' },
            ],
          },
        }
      }
      if (method === 'session/set_model') {
        setModelCalls.push({
          sessionId: String(params.sessionId),
          modelId: String(params.modelId),
        })
        return {}
      }
      throw { code: -32601, message: `Method not found: ${method}` }
    })

    const conn = AcpConnection.connect(
      transport,
      makeHooks({
        home: root,
        env: { HOME: root },
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
      }),
    )
    try {
      await conn.initialize('0.1.0')
      const opened = await conn.newSession('/repo')
      expect(opened.sessionId).toBe('hermes-s-1')
      expect(opened.config).toEqual([
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'SenseNova-V6-Pro',
          choices: [
            { value: 'SenseNova-V6-Pro', name: 'SenseNova V6 Pro', group: '商汤' },
            { value: 'openai/gpt-4.1', name: 'GPT-4.1' },
            {
              value: 'anthropic/claude-sonnet-4',
              name: 'anthropic/claude-sonnet-4',
              group: 'OpenRouter',
            },
          ],
        },
      ])

      const { target } = makeTarget(opened.config)
      conn.register(opened.sessionId, target)

      const updated = await conn.setConfigOption(
        opened.sessionId,
        'model',
        'anthropic/claude-sonnet-4',
      )
      expect(setModelCalls).toEqual([
        { sessionId: 'hermes-s-1', modelId: 'anthropic/claude-sonnet-4' },
      ])
      expect(updated[0]?.value).toBe('anthropic/claude-sonnet-4')
      expect(updated[0]?.choices?.map((c) => c.value)).toEqual([
        'SenseNova-V6-Pro',
        'openai/gpt-4.1',
        'anthropic/claude-sonnet-4',
      ])
    } finally {
      conn.close()
    }
  })

  it('reconciles native ACP configOptions with config.yaml and falls back to session/set_model on -32601', async () => {
    const root = await createTempDir()
    await mkdir(path.join(root, '.hermes'), { recursive: true })
    await writeFile(
      path.join(root, '.hermes', 'config.yaml'),
      ['custom_providers:', '  - name: AGNES', '    models:', '      - agnes-coder-v2'].join('\n'),
      'utf8',
    )

    let currentModel = 'default-live-model'
    const app = v1Agent({ name: 'hermes-acp' })
      .onRequest(v1Methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'hermes-acp', version: '0.3.0' },
        agentCapabilities: {},
      }))
      .onRequest(v1Methods.agent.session.new, () => ({
        sessionId: 'hermes-s-2',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select' as const,
            currentValue: currentModel,
            options: [{ value: 'default-live-model', name: 'Default Live' }],
          },
        ],
      }))
      .onRequest(v1Methods.agent.session.setConfigOption, (ctx) => {
        if (ctx.params.configId === 'model' && typeof ctx.params.value === 'string') {
          currentModel = ctx.params.value
        }
        return {
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select' as const,
              currentValue: currentModel,
              options: [
                { value: 'default-live-model', name: 'Default Live' },
                { value: 'agnes-coder-v2', name: 'agnes-coder-v2' },
              ],
            },
          ],
        }
      })

    const conn = AcpConnection.connect(
      inProcessTransport(app),
      makeHooks({
        home: root,
        env: { HOME: root },
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
      }),
    )
    try {
      await conn.initialize('0.1.0')
      const opened = await conn.newSession('/repo')
      expect(opened.config).toEqual([
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'default-live-model',
          choices: [
            { value: 'default-live-model', name: 'Default Live' },
            { value: 'agnes-coder-v2', name: 'agnes-coder-v2', group: 'AGNES' },
          ],
        },
      ])

      const switched = await conn.setConfigOption(opened.sessionId, 'model', 'agnes-coder-v2')
      expect(switched[0]?.value).toBe('agnes-coder-v2')
      expect(switched[0]?.choices?.find((c) => c.value === 'agnes-coder-v2')?.group).toBe('AGNES')
    } finally {
      conn.close()
    }
  })

  it('falls back to config.yaml models when Hermes session/new omits both models and configOptions', async () => {
    const root = await createTempDir()
    const customDir = path.join(root, '编程AI', 'hermes-config')
    await mkdir(customDir, { recursive: true })
    await writeFile(
      path.join(customDir, 'config.yaml'),
      [
        'model: deepseek-r1',
        'custom_providers:',
        '  - name: api.hcnsec.cn',
        '    models:',
        '      - deepseek-r1',
        '      - deepseek-v3',
      ].join('\n'),
      'utf8',
    )

    const switchedTo: string[] = []
    const transport = rawJsonRpcTransport((method, params) => {
      if (method === 'initialize') {
        return { protocolVersion: 1, agentInfo: { name: 'hermes-acp', version: '0.1.0' } }
      }
      if (method === 'session/new') {
        return { sessionId: 'hermes-s-3' }
      }
      if (method === 'session/set_model') {
        switchedTo.push(String(params.modelId))
        return {}
      }
      throw RequestError.methodNotFound(method)
    })

    const conn = AcpConnection.connect(
      transport,
      makeHooks({
        home: root,
        env: { HOME: root, HERMES_HOME: customDir },
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
      }),
    )
    try {
      await conn.initialize('0.1.0')
      const opened = await conn.newSession('/repo')
      expect(opened.config).toEqual([
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'deepseek-r1',
          choices: [
            { value: 'deepseek-r1', name: 'deepseek-r1', group: 'api.hcnsec.cn' },
            { value: 'deepseek-v3', name: 'deepseek-v3', group: 'api.hcnsec.cn' },
          ],
        },
      ])

      const updated = await conn.setConfigOption(opened.sessionId, 'model', 'deepseek-v3')
      expect(switchedTo).toEqual(['deepseek-v3'])
      expect(updated[0]?.value).toBe('deepseek-v3')
    } finally {
      conn.close()
    }
  })

  it('ignores temporary mirrored providers.kettu entries in parseHermesConfigYaml, mergeHermesModelConfig, and openedHermes (#8383)', async () => {
    const mirroredYaml = [
      'model:',
      '  default: gemini-4-hydrogen',
      '  provider: custom:kettu',
      'providers:',
      '  kettu:',
      '    base_url: https://generativelanguage.googleapis.com/v1beta/openai',
      '    key_env: KETTU_KEY_ABCDEF123456',
      '    transport: chat_completions',
      '    default_model: gemini-4-hydrogen',
      '    discover_models: false',
      '    models:',
      '      gemini-4-hydrogen:',
      '        reasoning_efforts: [low, medium, high]',
      '      gemini-helium:',
      '        reasoning_efforts: [low, medium, high]',
    ].join('\n')

    expect(parseHermesConfigYaml(mirroredYaml)).toEqual({ defaultModel: null, models: [] })
    expect(hermesModelsConfigOption(parseHermesConfigYaml(mirroredYaml))).toBeNull()

    // Even if a pre-parsed option contains group: "kettu" or custom:<group>:<id> duplicates,
    // mergeHermesModelConfig strips synthetic kettu entries and avoids duplicate bare IDs.
    const liveOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'custom:kettu:gemini-4-hydrogen',
      choices: [
        { value: 'custom:kettu:gemini-4-hydrogen', name: 'kettu · gemini-4-hydrogen' },
        { value: 'custom:kettu:gemini-helium', name: 'kettu · gemini-helium' },
        { value: 'custom:my-gateway:claude-opus-4-6', name: 'custom:my-gateway:claude-opus-4-6' },
      ],
    }
    const configOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-hydrogen',
      choices: [
        { value: 'gemini-4-hydrogen', name: 'gemini-4-hydrogen', group: 'kettu' },
        { value: 'gemini-helium', name: 'gemini-helium', group: 'kettu' },
        {
          value: 'claude-opus-4-6',
          name: 'Claude Opus 4.6',
          group: 'my-gateway',
          description: 'Flagship',
        },
        { value: 'native-extra', name: 'Native Extra', group: 'my-gateway' },
      ],
    }

    const merged = mergeHermesModelConfig([liveOption], configOption)
    expect(merged[0]?.choices).toEqual([
      { value: 'custom:kettu:gemini-4-hydrogen', name: 'kettu · gemini-4-hydrogen' },
      { value: 'custom:kettu:gemini-helium', name: 'kettu · gemini-helium' },
      {
        value: 'custom:my-gateway:claude-opus-4-6',
        name: 'Claude Opus 4.6',
        group: 'my-gateway',
        description: 'Flagship',
      },
      { value: 'native-extra', name: 'Native Extra', group: 'my-gateway' },
    ])

    // Provider-run sessions skip reading HERMES_HOME/config.yaml entirely in openedHermes().
    const root = await createTempDir()
    const mirroredHome = path.join(root, 'provider-runs', 'run-1', 'home')
    await mkdir(mirroredHome, { recursive: true })
    await writeFile(
      path.join(mirroredHome, 'config.yaml'),
      [
        mirroredYaml,
        'custom_providers:',
        '  - name: leaked-if-read',
        '    models:',
        '      - should-not-merge-on-provider-launch',
      ].join('\n'),
      'utf8',
    )

    const transport = rawJsonRpcTransport((method) => {
      if (method === 'initialize') {
        return { protocolVersion: 1, agentInfo: { name: 'hermes-acp', version: '1.0.8' } }
      }
      if (method === 'session/new') {
        return {
          sessionId: 'hermes-provider-s-1',
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'custom:kettu:gemini-4-hydrogen',
              options: [
                { value: 'custom:kettu:gemini-4-hydrogen', name: 'kettu · gemini-4-hydrogen' },
                { value: 'custom:kettu:gemini-helium', name: 'kettu · gemini-helium' },
              ],
            },
          ],
        }
      }
      throw RequestError.methodNotFound(method)
    })

    const conn = AcpConnection.connect(
      transport,
      makeHooks({
        home: root,
        env: { HOME: root, HERMES_HOME: mirroredHome },
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
      }),
    )
    try {
      await conn.initialize('0.1.0')
      const opened = await conn.newSession('/repo', {
        providerLaunch: { env: { HERMES_HOME: mirroredHome } },
      })
      expect(opened.config[0]?.choices).toEqual([
        { value: 'custom:kettu:gemini-4-hydrogen', name: 'kettu · gemini-4-hydrogen' },
        { value: 'custom:kettu:gemini-helium', name: 'kettu · gemini-helium' },
      ])
    } finally {
      conn.close()
    }
  })
})
