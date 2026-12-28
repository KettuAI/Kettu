// Regression tests for #13488: ZCode imported sessions inherit a configured Kettu Model Provider
// or fall back to an available native model (and honor an explicitly selected model) instead of
// failing with `Select a model before sending a message`.

import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { ZCODE } from '../agents/zcode'
import type { ConnectionHooks } from '../connection'
import type { HostedSpawn, HostedSpawnOptions } from '../driver'
import type { AgentProviderManager } from '../providers/manager'
import type { SessionRecord } from '../storage'
import {
  applyImportedZCodeProviderFallback,
  resolveImportedZCodeProvider,
  zcodeAttachInitialModel,
} from '../sessions/zcode-import'
import { buildZCodeConfigOptions, ZCodeConnection } from './connection'
import {
  ZCODE_BUILTIN_PROVIDER_CONFIG_VAR,
  ZCODE_PERSONAL_PROVIDER_CONFIG_VAR,
} from './credentials'
import {
  inspectZCodeNativeModels,
  renderZCodeNativeOverlayConfig,
  resolveZCodeNativeModelChoice,
} from './model-selection'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-zcode-model-sel-'))
  tempDirs.push(dir)
  return dir
}

function fakeChild(sessionId: string): ChildProcess {
  const proc = new EventEmitter() as ChildProcess
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  Object.assign(proc, { stdin: new PassThrough(), stdout, stderr })
  queueMicrotask(() => {
    stdout.write(`${JSON.stringify({ type: 'result', sessionId, subtype: 'success' })}\n`)
    stdout.end()
    stderr.end()
    proc.emit('close', 0, null)
  })
  return proc
}

describe('ZCode native model fallback & picker selection (#13488)', () => {
  it('resolves an available fallback model when provider_config.json omits defaultModelSelection', async () => {
    const home = await makeTempDir()
    const v2Dir = path.join(home, '.zcode', 'v2')
    await mkdir(v2Dir, { recursive: true })
    const personalPath = path.join(v2Dir, 'provider_config.json')
    await writeFile(
      personalPath,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: 'personal-glm',
                providerName: 'My GLM',
                config: {
                  access: { type: 'api-key', apiKey: 'sk-personal-secret' },
                  personalModelIds: ['GLM-5.4', 'GLM-5.3'],
                },
              },
            ],
          },
        },
      }),
    )

    const info = await inspectZCodeNativeModels({ env: {}, home, platform: 'darwin' })
    expect(info.explicitDefault).toBeNull()
    expect(info.defaultSelection).toEqual({ providerId: 'personal-glm', modelId: 'GLM-5.4' })
    expect(resolveZCodeNativeModelChoice(info, 'GLM-5.3')).toEqual({
      providerId: 'personal-glm',
      modelId: 'GLM-5.3',
    })

    const overlay = JSON.parse(
      renderZCodeNativeOverlayConfig(info.personalRaw, {
        providerId: 'personal-glm',
        modelId: 'GLM-5.3',
      }),
    )
    expect(overlay.config.defaultModelSelection).toEqual({
      providerId: 'personal-glm',
      modelId: 'GLM-5.3',
    })
    // User provider rules and keys remain intact inside the overlay.
    expect(overlay.config.providerConfigRules.providerRules[0].config.access.apiKey).toBe(
      'sk-personal-secret',
    )

    const configOptions = await buildZCodeConfigOptions({
      env: {},
      home,
      platform: 'darwin',
      allowFallback: true,
    })
    const modelOpt = configOptions.find((option) => option.id === 'model')
    expect(modelOpt?.value).toBe('GLM-5.4')
    expect(modelOpt?.choices?.map((choice) => choice.value)).toEqual(['GLM-5.4', 'GLM-5.3'])
    // Agent-level probe without explicit defaultModelSelection still stays mode-only (#5832).
    const probeOptions = await buildZCodeConfigOptions({ env: {}, home, platform: 'darwin' })
    expect(probeOptions.find((option) => option.id === 'model')).toBeUndefined()
  })

  it('reads an imported session model from db.sqlite and falls back cleanly on resume + setConfigOption', async () => {
    const home = await makeTempDir()
    const runs = await makeTempDir()
    const v2Dir = path.join(home, '.zcode', 'v2')
    const dbDir = path.join(home, '.zcode', 'cli', 'db')
    await mkdir(v2Dir, { recursive: true })
    await mkdir(dbDir, { recursive: true })

    // Built-in config provides available models; personal config has no defaultModelSelection.
    const builtinPath = path.join(v2Dir, 'zcode-builtin.json')
    await writeFile(
      builtinPath,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: 'zai',
                config: {
                  defaultModel: 'GLM-5.4',
                  models: [
                    { id: 'GLM-5.4', name: 'GLM-5.4' },
                    { id: 'GLM-5.3', name: 'GLM-5.3' },
                  ],
                },
              },
            ],
          },
        },
      }),
    )
    await writeFile(
      path.join(v2Dir, 'provider_config.json'),
      JSON.stringify({ schemaVersion: 1, config: {} }),
    )

    const db = new DatabaseSync(path.join(dbDir, 'db.sqlite'))
    db.exec(`
      CREATE TABLE model_usage (
        session_id TEXT,
        provider_id TEXT,
        model_id TEXT,
        completed_at INTEGER
      );
      INSERT INTO model_usage (session_id, provider_id, model_id, completed_at)
      VALUES ('zcode-imported-42', 'zai', 'GLM-5.3', 1700000000000);
    `)
    db.close()

    const calls: HostedSpawnOptions[] = []
    const observedFiles: string[] = []
    const spawn: HostedSpawn = (options) => {
      calls.push(options)
      const file = options.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]
      if (file) {
        void readFile(file, 'utf8')
          .then((text) => observedFiles.push(text))
          .catch(() => {})
      }
      return fakeChild('zcode-imported-42')
    }

    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    }
    const connection = new ZCodeConnection({
      def: ZCODE,
      hooks,
      spec: {
        command: 'zcode',
        args: [],
        env: { [ZCODE_BUILTIN_PROVIDER_CONFIG_VAR]: builtinPath },
        shell: false,
        display: { command: 'zcode', args: [], env: {} },
      },
      env: {},
      home,
      platform: 'darwin',
      kettuDir: await makeTempDir(),
      providerRuns: runs,
      spawn,
    })
    await connection.initialize()

    // Resuming an imported session picks up GLM-5.3 from db.sqlite and writes an overlay file.
    const resumed = await connection.resumeSession('zcode-imported-42', '/repo', {
      importedRemoteSessionId: 'zcode-imported-42',
    })
    expect(resumed.config.find((option) => option.id === 'model')?.value).toBe('GLM-5.3')
    await connection.prompt('zcode-imported-42', [{ type: 'text', text: 'hello' }])
    expect(calls[0]?.args).toContain('--resume')
    expect(calls[0]?.args).toContain('zcode-imported-42')
    const firstOverlayPath = calls[0]?.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]
    expect(firstOverlayPath).toBeTruthy()
    expect(firstOverlayPath).not.toBe(path.join(v2Dir, 'provider_config.json'))
    expect(
      JSON.parse(await readFile(firstOverlayPath!, 'utf8')).config.defaultModelSelection,
    ).toEqual({
      providerId: 'zai',
      modelId: 'GLM-5.3',
    })

    // Explicitly switching the model via Kettu's model picker updates the overlay before sending.
    const updated = await connection.setConfigOption('zcode-imported-42', 'model', 'GLM-5.4')
    expect(updated.find((option) => option.id === 'model')?.value).toBe('GLM-5.4')
    await connection.prompt('zcode-imported-42', [{ type: 'text', text: 'follow up' }])
    const secondOverlayPath = calls[1]?.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]
    expect(
      JSON.parse(await readFile(secondOverlayPath!, 'utf8')).config.defaultModelSelection,
    ).toEqual({
      providerId: 'zai',
      modelId: 'GLM-5.4',
    })

    await connection.closeSession('zcode-imported-42')
    expect(await readdir(runs)).toHaveLength(0)
    connection.close()
  })

  it('inherits a configured Kettu Model Provider for imported ZCode sessions and exposes initialModel for native ones', () => {
    const mockAgents = (signIn: AgentStatus['signIn']) => ({
      status: () =>
        ({
          id: 'zcode',
          harnessId: 'zcode',
          isDefault: true,
          signIn,
          account: signIn === 'required' ? { kind: 'none', label: '', email: null } : null,
        }) as unknown as AgentStatus,
    })
    const mockProviders = (cfg: ReturnType<AgentProviderManager['getConfig']>) =>
      ({
        getConfig: () => cfg,
        isProviderClearedSync: () => false,
        pickUsableBindingSync: () =>
          cfg.bindings[0]
            ? {
                providerId: cfg.bindings[0].providerId,
                model: cfg.bindings[0].mainModel ?? 'glm-5',
              }
            : null,
        resolveBoundProviderForModelSync: (_agentId: AgentId, model: string, preferred?: string) =>
          model === 'GLM-5.4' && preferred ? { providerId: preferred, model } : null,
        canPassThroughBareModelSync: () => false,
      }) as unknown as AgentProviderManager

    // Explicit provider defaultSelection is inherited on import and keeps matching model.
    expect(
      resolveImportedZCodeProvider(
        {
          agents: mockAgents('signed-in') as never,
          agentProviders: mockProviders({
            bindings: [{ providerId: 'prov-z', mainModel: 'glm-5' }],
            defaultSelection: { kind: 'provider', providerId: 'prov-z', model: 'glm-5' },
          }),
        },
        'zcode',
        'GLM-5.4',
      ),
    ).toEqual({ providerId: 'prov-z', model: 'GLM-5.4' })

    // Missing native sign-in falls back to the bound provider on already-imported records.
    const record = {
      id: 's1',
      agentId: 'zcode' as AgentId,
      acpSessionId: 'remote-1',
      imported: true,
      model: 'GLM-5.3',
    } as SessionRecord
    expect(
      applyImportedZCodeProviderFallback(
        {
          agents: mockAgents('required') as never,
          agentProviders: mockProviders({
            bindings: [{ providerId: 'prov-z', mainModel: 'glm-5' }],
          }),
        },
        record,
      ),
    ).toBe(true)
    expect(record.provider).toEqual({ providerId: 'prov-z', model: 'glm-5' })

    // Native ZCode sessions expose recorded config/model as initialModel; provider sessions do not.
    expect(zcodeAttachInitialModel(record)).toBeUndefined()
    expect(
      zcodeAttachInitialModel({
        agentId: 'zcode',
        config: { model: 'GLM-5.4' },
        model: 'GLM-5.3',
      }),
    ).toBe('GLM-5.4')
  })
})
