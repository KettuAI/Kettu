import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayStatus } from '@shared/gateway'
import type { ModelProvider } from '@shared/providers'
import { migrateLegacyAgentApiKeys } from './migration'
import type { ImportProviderPayload, ProviderLibraryPort } from './port'

const temps: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-migration-test-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('legacy per-agent API key migration', () => {
  it('migrates legacy Claude Code and Codex keys into providers and leaves user-written configs untouched', async () => {
    const home = await makeTempDir()
    const claudeDir = path.join(home, '.claude')
    const codexDir = path.join(home, '.codex')
    const handWrittenDir = path.join(home, '.claude-manual')
    await mkdir(claudeDir, { recursive: true })
    await mkdir(codexDir, { recursive: true })
    await mkdir(handWrittenDir, { recursive: true })

    await writeFile(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        theme: 'light',
        env: {
          ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'sk-deepseek-legacy-1234',
          ANTHROPIC_MODEL: 'deepseek-chat',
          KEEP: 'yes',
        },
      }),
      'utf8',
    )
    await writeFile(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'sk-openai-legacy-5678' }),
      'utf8',
    )
    await writeFile(
      path.join(handWrittenDir, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://manual.example.com/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'sk-manual-9999',
        },
      }),
      'utf8',
    )

    const imported: ImportProviderPayload[] = []
    const stored: ModelProvider[] = []
    const stoppedGateway: GatewayStatus = {
      state: 'stopped',
      host: '127.0.0.1',
      port: null,
      url: null,
      version: null,
      restarts: 0,
      errorCode: null,
      error: null,
      startedAt: null,
      inFlight: 0,
    }
    const port: ProviderLibraryPort = {
      async listProviders() {
        return stored
      },
      async getProvider(id) {
        return stored.find((p) => p.id === id) ?? null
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
      async readProviderKey() {
        return null
      },
      gatewayStatus() {
        return stoppedGateway
      },
      async issueSessionToken() {
        throw new Error('unused')
      },
      async revokeSessionToken() {},
      async createTerminalGatewayKey() {
        throw new Error('unused')
      },
      async revokeGatewayKey() {},
      async importProvider(input) {
        imported.push(input)
        const view: ModelProvider = {
          id: `prov_${imported.length}`,
          name: input.name,
          icon: input.presetId ?? 'custom',
          kind: input.presetId ? 'preset' : 'custom',
          presetId: input.presetId ?? null,
          followPresetUpdates: Boolean(input.presetId),
          isLocal: Boolean(input.local),
          endpoints: input.endpoints,
          authKind: input.local ? 'none' : 'bearer',
          headers: {},
          key: { set: Boolean(input.key), last4: input.key ? input.key.slice(-4) : null },
          currency: null,
          balanceSpec: null,
          balance: null,
          budget: null,
          status: { state: 'unknown', checkedAt: null, latencyMs: null, error: null },
          models: (input.models ?? []).map((m) => ({
            id: m.id,
            name: m.name,
            contextWindow: m.contextWindow ?? null,
            reasoning: m.reasoning,
            price: null,
            enabled: true,
            source: 'custom',
          })),
          createdAt: 1,
          updatedAt: 1,
        }
        stored.push(view)
        return view
      },
      onGatewayKeyRevoked() {
        return () => {}
      },
      onGatewayPortChanged() {
        return () => {}
      },
    }

    const result = await migrateLegacyAgentApiKeys({
      agents: [
        { agentId: 'claude-code', harnessId: 'claude-code', hasLegacyApiKey: true, env: {} },
        { agentId: 'codex', harnessId: 'codex', hasLegacyApiKey: true, env: {} },
        {
          agentId: 'claude-code~manual',
          harnessId: 'claude-code',
          hasLegacyApiKey: false,
          configDir: handWrittenDir,
          env: {},
        },
      ],
      existingConfigs: {},
      port,
      platform: 'darwin',
      home,
    })

    expect(result.errors).toEqual([])
    expect(result.migrated).toHaveLength(2)
    expect(imported).toHaveLength(2)
    expect(imported[0]).toMatchObject({
      name: 'DeepSeek',
      presetId: 'deepseek',
      endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
      key: 'sk-deepseek-legacy-1234',
    })
    expect(imported[1]).toMatchObject({
      name: 'OpenAI',
      presetId: 'openai',
      endpoints: { responses: 'https://api.openai.com/v1' },
      key: 'sk-openai-legacy-5678',
    })

    // Migration reads legacy settings without mutating user config files or creating plaintext backups.
    const claudeAfter = JSON.parse(await readFile(path.join(claudeDir, 'settings.json'), 'utf8'))
    expect(claudeAfter).toEqual({
      theme: 'light',
      env: {
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_AUTH_TOKEN: 'sk-deepseek-legacy-1234',
        ANTHROPIC_MODEL: 'deepseek-chat',
        KEEP: 'yes',
      },
    })
    await expect(
      readFile(path.join(claudeDir, 'settings.json.kettu-backup'), 'utf8'),
    ).rejects.toThrow()

    // Hand-written agent config was never touched.
    const manualAfter = JSON.parse(
      await readFile(path.join(handWrittenDir, 'settings.json'), 'utf8'),
    )
    expect(manualAfter.env.ANTHROPIC_BASE_URL).toBe('https://manual.example.com/anthropic')
  })
})
