// Regression tests for #13484 (failed provider switch recovery) and #13482 (OMP kettu_* prefix
// normalization across runtime config sync, initial start resolution, and workflow options).

import { describe, expect, it } from 'vitest'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import type { AgentOptions } from '@shared/agent-host'
import type { ConfigOption } from '@shared/thread'
import { resolveManagedModelBinding, stripManagedProviderPrefix } from '../providers/backup'
import { pickedValues } from '../started-options'
import { workflowOptionsFromConfig } from '../workflow/host-agents'
import {
  canRecoverSessionWithProvider,
  encodedWorkflowProviderChoice,
  extractStartProviderModel,
  providerModelFromConfig,
  shouldResetStoppedSameProviderSwitch,
} from './provider-switch'

describe('failed provider switch recovery (#13484)', () => {
  const minimaxM3 = { providerId: 'minimax-custom', protocol: 'chat' as const, model: 'MiniMax-M3' }
  const minimaxM2 = { providerId: 'minimax-custom', protocol: 'chat' as const, model: 'MiniMax-M2' }

  it('allows switching models or re-applying a custom provider on a failed session', () => {
    expect(
      canRecoverSessionWithProvider({
        status: 'failed',
        prev: minimaxM3,
        next: minimaxM2,
        danglingProvider: false,
        sameProtocol: true,
        hasTurns: true,
        canRecoverCodexOfficial: false,
        isProviderHandoffWhileRunning: false,
      }),
    ).toBe(true)

    expect(
      canRecoverSessionWithProvider({
        status: 'failed',
        prev: minimaxM3,
        next: minimaxM3,
        danglingProvider: false,
        sameProtocol: false,
        hasTurns: false,
        canRecoverCodexOfficial: false,
        isProviderHandoffWhileRunning: false,
      }),
    ).toBe(true)

    expect(
      shouldResetStoppedSameProviderSwitch({
        status: 'failed',
        provider: minimaxM2,
        hasConnection: false,
        isCodexProviderFailure: false,
      }),
    ).toBe(true)
  })

  it('keeps unchanged official auth_required null -> null rejected', () => {
    expect(
      canRecoverSessionWithProvider({
        status: 'auth_required',
        prev: null,
        next: null,
        danglingProvider: false,
        sameProtocol: false,
        hasTurns: false,
        canRecoverCodexOfficial: false,
        isProviderHandoffWhileRunning: false,
      }),
    ).toBe(false)

    expect(
      shouldResetStoppedSameProviderSwitch({
        status: 'auth_required',
        provider: null,
        hasConnection: false,
        isCodexProviderFailure: false,
      }),
    ).toBe(false)
  })
})

describe('OMP custom provider prefix normalization & workflow alignment (#13482)', () => {
  const providerId = 'magpie-a1b2c3d4'
  const managedPrefix = 'kettu_magpie-a1b2c3d4'
  const bareModel = 'auto/deepseek-flash'
  const prefixedModel = `${managedPrefix}/${bareModel}`

  it('strips kettu_<slug>/ from OMP runtime config model values and rejects foreign prefixes', () => {
    const config: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: prefixedModel,
        choices: [
          { value: prefixedModel, name: prefixedModel },
          { value: `magpie/${bareModel}`, name: `magpie/${bareModel}` },
        ],
      },
    ]

    expect(
      providerModelFromConfig(
        { agentId: 'omp', provider: { providerId, model: bareModel } },
        config,
      ),
    ).toBe(bareModel)

    // Foreign provider namespace (`magpie/...`) is not confused with the bound Kettu provider.
    expect(
      providerModelFromConfig({ agentId: 'omp', provider: { providerId, model: bareModel } }, [
        { ...config[0]!, value: `magpie/${bareModel}` },
      ]),
    ).toBeNull()
  })

  it('strips redundant managed prefix and resolves synthetic kettu_<slug>/<model> bindings', () => {
    expect(stripManagedProviderPrefix(providerId, prefixedModel)).toBe(bareModel)
    expect(stripManagedProviderPrefix(providerId, bareModel)).toBe(bareModel)

    expect(
      resolveManagedModelBinding({
        harnessId: 'omp',
        rawModel: prefixedModel,
        bindings: [{ providerId }],
      }),
    ).toEqual({ providerId, model: bareModel })

    const cleanOptions: Record<string, string | boolean> = { model: prefixedModel }
    const extracted = extractStartProviderModel('omp', ['model'], cleanOptions, {
      resolveManagedModelKeySync: (_agentId, raw) =>
        resolveManagedModelBinding({
          harnessId: 'omp',
          rawModel: raw,
          bindings: [{ providerId }],
        }),
    })
    expect(extracted.decodedFromOption).toEqual({ providerId, model: bareModel })
    expect(cleanOptions.model).toBe(bareModel)
  })

  it('normalizes workflowOptions and pickedValues across kettu_magpie-* and magpie/* prefixes', () => {
    const encoded = encodeProviderModelChoice(providerId, bareModel)
    // Stale prefixed provider.model on an existing record is normalized to bare before encoding.
    expect(
      encodedWorkflowProviderChoice(
        { agentId: 'omp', provider: { providerId, model: prefixedModel }, model: prefixedModel },
        [],
      ),
    ).toBe(encoded)

    // Raw synthetic model value without record.provider recovers to the bound provider choice.
    expect(
      encodedWorkflowProviderChoice({ agentId: 'omp', model: prefixedModel }, [], {
        resolveManagedModelKeySync: () => ({ providerId, model: bareModel }),
      }),
    ).toBe(encoded)

    // pickedValues matches kettu_magpie-<id>/auto/deepseek-flash to the encoded provider choice.
    const optionsWithProvider: AgentOptions = {
      agentId: 'omp',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: encoded,
          choices: [
            { value: `magpie/${bareModel}`, name: `magpie/${bareModel}` },
            { value: encoded, name: `Magpie · ${bareModel}`, modelId: bareModel },
          ],
        },
      ],
      levels: {},
      remembered: {},
      observedAt: 1,
    }
    expect(
      pickedValues(optionsWithProvider, {}, { model: prefixedModel }, { id: 'omp', name: 'OMP' }),
    ).toEqual({ values: { model: encoded } })

    // When list_agents only exposes the native magpie/auto/deepseek-flash ID, pickedValues still aligns.
    const optionsNativeOnly: AgentOptions = {
      agentId: 'omp',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: `magpie/${bareModel}`,
          choices: [{ value: `magpie/${bareModel}`, name: `magpie/${bareModel}` }],
        },
      ],
      levels: {},
      remembered: {},
      observedAt: 1,
    }
    expect(
      pickedValues(optionsNativeOnly, {}, { model: prefixedModel }, { id: 'omp', name: 'OMP' }),
    ).toEqual({ values: { model: `magpie/${bareModel}` } })

    // Unresolved synthetic kettu_* source models never leak through workflowOptionsFromConfig.
    expect(workflowOptionsFromConfig('omp', [], prefixedModel, 'omp', optionsNativeOnly)).toEqual(
      {},
    )
  })
})
