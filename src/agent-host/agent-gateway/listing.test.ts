import { describe, expect, it } from 'vitest'
import type { ProviderModel } from '@shared/providers'
import { buildConfig } from '../claude/config'
import type { ModelInfo } from '../claude/sdk'
import type { Model } from '../codex/protocol'
import { claudeModelsOn, codexModelsOn, type GatewayModelList } from './listing'

const served = (id: string, more: Partial<ProviderModel> = {}): ProviderModel => ({
  id,
  contextWindow: null,
  price: null,
  enabled: true,
  source: 'synced',
  ...more,
})

const gateway = (
  offered: ProviderModel[],
  more: { known?: string[]; named?: string[] } = {},
): GatewayModelList => ({
  address: 'gateway.example',
  offered,
  known: new Set([...offered.map((model) => model.id), ...(more.known ?? [])]),
  named: new Set(more.named ?? []),
})

const own = (value: string, resolvedModel?: string): ModelInfo => ({
  value,
  displayName: value,
  description: 'Its own',
  ...(resolvedModel ? { resolvedModel } : {}),
})

/** The rows a menu shows, and the entries shown as one of them. */
function rows(models: ModelInfo[]) {
  const option = buildConfig(
    models,
    { mode: 'default', model: 'default', effort: 'default', fast: false, ultracode: 'default' },
    ['default'],
  ).find((one) => one.category === 'model')
  const choices = option?.choices ?? []
  return {
    shown: choices.filter((one) => !one.shownAs).map((one) => [one.value, one.name]),
    as: Object.fromEntries(
      choices.flatMap((one) => (one.shownAs ? [[one.value, one.shownAs]] : [])),
    ),
    choices,
  }
}

describe('claudeModelsOn', () => {
  it("lists the gateway's models with an alias of the user's as the row of its model", () => {
    const { shown, as, choices } = rows(
      claudeModelsOn(
        [
          own('default', 'claude-opus-5-6[1m]'),
          own('opus', 'claude-opus-5-6[1m]'),
          own('sonnet', 'claude-sonnet-5-6'),
          own('claude-opus-5-6'),
        ],
        gateway([
          served('kimi-k3', { isNew: true, contextWindow: 256_000 }),
          served('claude-opus-5-6'),
        ]),
      ),
    )
    expect(shown).toEqual([
      ['kimi-k3', 'kimi-k3'],
      ['opus', 'claude-opus-5-6'],
    ])
    expect(as).toEqual({ default: 'opus', 'claude-opus-5-6': 'opus' })
    expect(choices.find((one) => one.value === 'kimi-k3')).toMatchObject({
      contextWindow: 256_000,
      isNew: true,
    })
  })

  it('keeps both context sizes of a model that has them', () => {
    const { shown, as, choices } = rows(
      claudeModelsOn(
        [
          own('default', 'claude-sonnet-5-6[1m]'),
          own('sonnet', 'claude-sonnet-5-6'),
          own('sonnet[1m]', 'claude-sonnet-5-6[1m]'),
        ],
        gateway([served('claude-sonnet-5-6', { contextWindow: 1_000_000 })]),
      ),
    )
    expect(shown).toEqual([
      ['sonnet', 'claude-sonnet-5-6'],
      ['sonnet[1m]', 'claude-sonnet-5-6 (1M context)'],
    ])
    expect(as).toEqual({ default: 'sonnet[1m]', 'claude-sonnet-5-6': 'sonnet' })
    expect(choices.map((one) => one.contextWindow)).toEqual([
      undefined,
      200_000,
      undefined,
      undefined,
    ])
  })

  it('keeps what the configuration names, and drops what the gateway lacks or the user unticked', () => {
    const { shown } = rows(
      claudeModelsOn(
        [
          own('default'),
          own('opus', 'private-model'),
          own('sonnet', 'claude-sonnet-5-6'),
          own('haiku', 'glm-5.2'),
        ],
        gateway([served('kimi-k3')], { known: ['glm-5.2'], named: ['private-model'] }),
      ),
    )
    expect(shown.map(([value]) => value)).toEqual(['default', 'kimi-k3', 'opus'])
  })

  it("leaves the agent's own list without one of the gateway's", () => {
    const models = [own('default'), own('opus', 'claude-opus-5-6')]
    expect(claudeModelsOn(models, null)).toEqual(models)
  })
})

describe('codexModelsOn', () => {
  const model = (id: string): Model => ({
    id,
    model: id,
    displayName: id,
    description: 'Its own',
    supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '' }],
    defaultReasoningEffort: 'high',
    isDefault: false,
  })

  it('offers what the gateway has, and keeps the rest known but out of the menu', () => {
    const listed = codexModelsOn(
      [model('gpt-6.1-sol'), model('gpt-6-luna')],
      gateway([served('gpt-6.1-sol'), served('kimi-k3')]),
    )
    expect(listed.map((one) => [one.id, one.hidden === true])).toEqual([
      ['gpt-6.1-sol', false],
      ['kimi-k3', false],
      ['gpt-6-luna', true],
    ])
    expect(listed[0]!.defaultReasoningEffort).toBe('high')
    expect(listed[1]!.supportedReasoningEfforts.length).toBeGreaterThan(0)
  })
})
