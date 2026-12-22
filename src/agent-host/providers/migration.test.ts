import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ModelProvider } from '@shared/providers'
import { migrateLegacyAgentApiKeys } from './migration'
import type { ImportProviderPayload, ProviderLibraryPort } from './port'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-migration-'))
  tempDirs.push(dir)
  return dir
}

function makeFakePort(): { port: ProviderLibraryPort; imported: ImportProviderPayload[] } {
  const imported: ImportProviderPayload[] = []
  const store: ModelProvider[] = []
  const keys = new Map<string, string>()
  let seq = 0
  const port: ProviderLibraryPort = {
    async listProviders() {
      return [...store]
    },
    async getProvider(id) {
      return store.find((p) => p.id === id) ?? null
    },
    async listPresets() {
      return [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
        },
      ]
    },
    async readProviderKey(id) {
      return keys.get(id) ?? null
    },
    async importProvider(input) {
      imported.push(input)
      const created: ModelProvider = {
        id: `p-${++seq}`,
        name: input.name,
        icon: input.presetId ?? 'custom',
        kind: input.presetId ? 'preset' : 'custom',
        presetId: input.presetId ?? null,
        followPresetUpdates: Boolean(input.presetId),
        endpoints: input.endpoints,
        authKind: input.authKind ?? 'bearer',
        headers: input.headers ?? {},
        isLocal: false,
        key: { set: Boolean(input.key), last4: null },
        currency: null,
        balanceSpec: null,
        balance: null,
        budget: null,
        models: (input.models ?? []).map((m) => ({
          id: m.id,
          name: m.name ?? m.id,
          contextWindow: m.contextWindow ?? null,
          price: null,
          enabled: true,
          source: 'custom',
        })),
        status: { state: 'unknown', checkedAt: null, latencyMs: null, error: null },
        createdAt: 1,
        updatedAt: 1,
      }
      store.push(created)
      if (input.key) keys.set(created.id, input.key)
      return created
    },
  }
  return { port, imported }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('旧版按智能体 API Key 平滑迁移', () => {
  it('Claude Code 迁移准确保留 authKind（bearer vs x-api-key）与自定义请求头，且只读原文件', async () => {
    const root = await makeTempDir()
    const dirA = path.join(root, 'claude-bearer')
    const dirB = path.join(root, 'claude-xkey')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })

    const rawA = JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_AUTH_TOKEN: 'sk-ds-token',
        ANTHROPIC_CUSTOM_HEADERS: 'X-Workspace: dev',
        ANTHROPIC_MODEL: 'deepseek-chat',
      },
    })
    const rawB = JSON.stringify({
      env: {
        ANTHROPIC_API_KEY: 'sk-ant-official-key',
        ANTHROPIC_MODEL: 'claude-sonnet-4-5',
      },
    })
    await writeFile(path.join(dirA, 'settings.json'), rawA)
    await writeFile(path.join(dirB, 'settings.json'), rawB)

    const { port, imported } = makeFakePort()
    const result = await migrateLegacyAgentApiKeys({
      agents: [
        {
          agentId: 'claude-code',
          harnessId: 'claude-code',
          hasLegacyApiKey: true,
          configDir: dirA,
          env: {},
        },
        {
          agentId: 'claude-code~work',
          harnessId: 'claude-code',
          hasLegacyApiKey: true,
          configDir: dirB,
          env: {},
        },
      ],
      existingConfigs: {},
      port,
      platform: 'darwin',
      home: root,
    })

    expect(result.errors).toEqual([])
    expect(result.migrated).toHaveLength(2)
    expect(imported[0]).toMatchObject({
      name: 'DeepSeek',
      presetId: 'deepseek',
      endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
      key: 'sk-ds-token',
      authKind: 'bearer',
      headers: { 'X-Workspace': 'dev' },
    })
    expect(imported[1]).toMatchObject({
      name: 'Anthropic',
      presetId: 'anthropic',
      endpoints: { anthropic: 'https://api.anthropic.com' },
      key: 'sk-ant-official-key',
      authKind: 'x-api-key',
    })
    // 绝不改写原配置文件。
    expect(await readFile(path.join(dirA, 'settings.json'), 'utf8')).toBe(rawA)
  })

  it('Codex 迁移优先解析 config.toml 的自定义 model_provider / base_url / model，而非硬编码官方地址', async () => {
    const root = await makeTempDir()
    const codexDir = path.join(root, '.codex')
    await mkdir(codexDir, { recursive: true })
    await writeFile(
      path.join(codexDir, 'config.toml'),
      [
        'model_provider = "cliproxy"',
        'model = "gpt-5.2-codex"',
        'model_context_window = 256000',
        '',
        '[model_providers.cliproxy]',
        'name = "CLIProxy"',
        'base_url = "http://127.0.0.1:8317/v1"',
        'wire_api = "responses"',
        'experimental_bearer_token = "cliproxy-local-token"',
        'http_headers = { "X-Env" = "local" }',
      ].join('\n'),
    )

    const { port, imported } = makeFakePort()
    const result = await migrateLegacyAgentApiKeys({
      agents: [
        {
          agentId: 'codex',
          harnessId: 'codex',
          hasLegacyApiKey: true,
          configDir: codexDir,
          env: {},
        },
      ],
      existingConfigs: {},
      port,
      platform: 'darwin',
      home: root,
    })

    expect(result.errors).toEqual([])
    expect(result.migrated).toHaveLength(1)
    expect(imported[0]).toMatchObject({
      endpoints: { responses: 'http://127.0.0.1:8317/v1' },
      key: 'cliproxy-local-token',
      authKind: 'bearer',
      headers: { 'X-Env': 'local' },
      models: [{ id: 'gpt-5.2-codex', name: 'gpt-5.2-codex', contextWindow: 256_000 }],
    })
    expect(result.migrated[0].defaultModel).toBe('gpt-5.2-codex')
  })

  it('Codex 无自定义 config.toml 时正确回退读取 auth.json 官方密钥', async () => {
    const root = await makeTempDir()
    const codexDir = path.join(root, '.codex')
    await mkdir(codexDir, { recursive: true })
    await writeFile(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'sk-openai-123' }),
    )

    const { port, imported } = makeFakePort()
    const result = await migrateLegacyAgentApiKeys({
      agents: [
        {
          agentId: 'codex',
          harnessId: 'codex',
          hasLegacyApiKey: true,
          configDir: codexDir,
          env: {},
        },
      ],
      existingConfigs: {},
      port,
      platform: 'darwin',
      home: root,
    })

    expect(result.migrated).toHaveLength(1)
    expect(imported[0]).toMatchObject({
      name: 'OpenAI',
      endpoints: { responses: 'https://api.openai.com/v1' },
      key: 'sk-openai-123',
      authKind: 'bearer',
    })
  })

  it('gives each key at one address its own provider (#9139)', async () => {
    const root = await makeTempDir()
    const keys = ['fake-key-a', 'fake-key-b', 'fake-key-a']
    const agents = await Promise.all(
      keys.map(async (key, i) => {
        const configDir = path.join(root, `claude-${i}`)
        await mkdir(configDir, { recursive: true })
        await writeFile(
          path.join(configDir, 'settings.json'),
          JSON.stringify({
            env: {
              ANTHROPIC_BASE_URL: 'https://relay.example.com',
              ANTHROPIC_AUTH_TOKEN: key,
            },
          }),
        )
        return {
          agentId: `claude-code~${i}` as const,
          harnessId: 'claude-code' as const,
          hasLegacyApiKey: true,
          configDir,
          env: {},
        }
      }),
    )
    const { port, imported } = makeFakePort()
    const result = await migrateLegacyAgentApiKeys({
      agents,
      existingConfigs: {},
      port,
      platform: 'darwin',
      home: root,
    })

    expect(result.errors).toEqual([])
    expect(imported.map((p) => p.key)).toEqual(['fake-key-a', 'fake-key-b'])
    expect(result.migrated.map((m) => m.providerId)).toEqual(['p-1', 'p-2', 'p-1'])
  })
})
