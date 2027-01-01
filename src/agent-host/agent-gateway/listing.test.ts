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
  more: { known?: string[]; named?: string[]; menu?: string[] } = {},
): GatewayModelList => ({
  address: 'gateway.example',
  offered,
  known: new Set([...offered.map((model) => model.id), ...(more.known ?? [])]),
  named: new Set([...(more.named ?? []), ...(more.menu ?? [])]),
  menu: more.menu ?? [],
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

  it('keeps configured Claude names only on the matching gateway rows', () => {
    const env: Record<string, string> = {
      ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'Team',
      ANTHROPIC_CUSTOM_MODEL_OPTION: 'custom-id',
      ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: 'Extra',
    }
    const models = claudeModelsOn(
      [
        own('default', 'team-id[1m]'),
        own('haiku', 'team-id[1m]'),
        { ...own('opus', 'team-id[1m]'), displayName: 'Team' },
        { ...own('sonnet', 'other-id'), displayName: 'Team' },
        { ...own('custom-id'), displayName: 'Extra' },
      ],
      gateway([served('team-id'), served('other-id'), served('custom-id')]),
      (name) => env[name] ?? null,
    )
    expect(rows(models).shown).toEqual([
      ['haiku', 'Team'],
      ['sonnet', 'other-id'],
      ['custom-id', 'Extra'],
    ])
    expect(models.find((one) => one.value === 'custom-id')).toMatchObject({
      supportsEffort: true,
      description: 'Its own',
    })
  })

  it.each([
    ['', '', 'Gateway', 'Gateway (1M context)'],
    ['Short', null, 'Short', 'Gateway (1M context)'],
    [null, 'Long', 'Gateway', 'Long'],
    ['Short', 'Long', 'Short', 'Long'],
    ['Team', 'Team', 'Team', 'Team (1M context)'],
  ] as const)('labels short %s and long %s', (short, long, shortName, longName) => {
    const env: Record<string, string | null> = {
      ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: short,
      ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: long,
    }
    const models = claudeModelsOn(
      [
        { ...own('haiku', 'shared'), displayName: short ?? 'Haiku' },
        { ...own('sonnet[1m]', 'shared[1m]'), displayName: long ?? 'Sonnet' },
      ],
      gateway([served('shared', { name: 'Gateway' })]),
      (name) => env[name] ?? null,
    )
    expect(models.slice(0, 2).map((m) => [m.value, m.displayName, m.description])).toEqual([
      ['haiku', shortName, short ? 'Its own' : ''],
      ['sonnet[1m]', longName, long ? 'Its own' : ''],
    ])
  })

  it('keeps the custom name and description of a gateway id ending in [1m]', () => {
    const env: Record<string, string> = {
      ANTHROPIC_CUSTOM_MODEL_OPTION: 'custom[1m]',
      ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: 'My Custom 1M',
    }
    const models = claudeModelsOn(
      [{ ...own('custom[1m]'), displayName: 'My Custom 1M' }],
      gateway([served('custom[1m]')]),
      (name) => env[name] ?? null,
    )
    expect(models).toMatchObject([{ displayName: 'My Custom 1M', description: 'Its own' }])
  })

  it('prefers the picker, then the selected alias, over another configured name', () => {
    const env: Record<string, string> = {
      ANTHROPIC_CUSTOM_MODEL_OPTION: 'shared',
      ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: 'Extra',
      ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'Team',
    }
    const list = (menu: string[]) =>
      claudeModelsOn(
        [
          { ...own('shared'), displayName: 'Extra' },
          { ...own('opus', 'shared'), displayName: 'Team' },
          { ...own('sonnet', 'shared'), displayName: 'Picker' },
        ],
        gateway([served('shared')], { menu }),
        (name) => env[name] ?? null,
      )
    expect(list([])[0]).toMatchObject({ value: 'opus', displayName: 'Team' })
    expect(list(['sonnet'])[0]).toMatchObject({ value: 'sonnet', displayName: 'Picker' })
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

  it('keeps the names, words and order of a menu the settings spell out, new models first', () => {
    const spelled = (value: string, displayName: string): ModelInfo => ({
      ...own(value),
      displayName,
      description: 'via relay',
    })
    const { shown, as, choices } = rows(
      claudeModelsOn(
        [
          own('default', 'auto/kimi-k3[1m]'),
          own('opus', 'auto/kimi-k3[1m]'),
          spelled('not-listed', 'Private'),
          spelled('glm-5.2', 'GLM 5.2 · Team'),
          spelled('auto/kimi-k3[1m]', 'Kimi K3 · Team'),
        ],
        gateway(
          [
            served('glm-5.3', { isNew: true }),
            served('auto/kimi-k3'),
            served('glm-5.2', { contextWindow: 200_000 }),
            served('qwen4-max'),
          ],
          { menu: ['not-listed', 'glm-5.2', 'auto/kimi-k3[1m]'] },
        ),
      ),
    )
    expect(shown).toEqual([
      ['glm-5.3', 'glm-5.3'],
      ['not-listed', 'Private'],
      ['glm-5.2', 'GLM 5.2 · Team'],
      ['auto/kimi-k3[1m]', 'Kimi K3 · Team'],
      ['qwen4-max', 'qwen4-max'],
    ])
    expect(as).toEqual({
      default: 'auto/kimi-k3[1m]',
      'auto/kimi-k3': 'auto/kimi-k3[1m]',
      opus: 'auto/kimi-k3[1m]',
    })
    expect(choices.filter((one) => one.value === 'glm-5.2')).toEqual([
      expect.objectContaining({ description: 'via relay', contextWindow: 200_000 }),
    ])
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
    expect(listed[0]!.displayName).toBe('gpt-6.1-sol')
    expect(listed[0]!.defaultReasoningEffort).toBe('high')
    expect(listed[1]!.supportedReasoningEfforts.length).toBeGreaterThan(0)
  })

  it("keeps the names and the order of the user's own catalog", () => {
    const listed = codexModelsOn(
      [
        { ...model('private'), displayName: 'Private' },
        { ...model('kimi-k3'), displayName: 'Kimi K3' },
        { ...model('gpt-6.1-sol'), displayName: 'GPT-6.1-Sol' },
      ],
      gateway([served('gpt-6.1-sol'), served('glm-5.2'), served('kimi-k3')], {
        menu: ['private', 'kimi-k3', 'gpt-6.1-sol'],
      }),
    )
    expect(listed.map((one) => one.displayName)).toEqual([
      'Private',
      'Kimi K3',
      '6.1 Sol',
      'glm-5.2',
    ])
    expect(listed.some((one) => one.hidden)).toBe(false)
  })
})
