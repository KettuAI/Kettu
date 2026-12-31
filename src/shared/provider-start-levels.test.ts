// The levels New session shows for a model provider's model are the ones its session starts with.

import { describe, expect, it } from 'vitest'
import {
  encodeProviderModelChoice,
  moveProviderRefs,
  resolveProviderEffortOption,
} from './agent-providers'
import { providerLevelsUnknown, type EffortProvider } from './provider-start-levels'
import type { ProviderModel } from './providers'
import type { ConfigOption, HarnessId } from './thread'

const effort = (value: string, levels: readonly string[], id = 'effort'): ConfigOption => ({
  id,
  name: 'Effort',
  category: 'thought_level',
  type: 'select',
  value,
  choices: levels.map((level) => ({ value: level, name: level })),
})

const provider = (
  model: Partial<ProviderModel> & { id: string },
  endpoints: EffortProvider['endpoints'] = { anthropic: 'https://relay.example.com' },
): EffortProvider => ({ endpoints, models: [model as ProviderModel] })

function shown(
  harnessId: HarnessId,
  record: EffortProvider,
  {
    picked,
    known = {},
  }: { picked?: string | undefined; known?: Record<string, ConfigOption> | undefined } = {},
) {
  const option = resolveProviderEffortOption({
    harnessId,
    providerView: { providerId: 'relay', model: record.models[0]!.id },
    providerRecord: record,
    knownLevels: known,
    fallbackOption: undefined,
    pickedValue: picked,
  })
  return option && { value: option.value, levels: option.choices.map((choice) => choice.value) }
}

describe("Pi on a provider's model", () => {
  it('shows max and hides off as the launch does', () => {
    expect(shown('pi', provider({ id: 'claude-opus-5-6' }))).toEqual({
      value: 'medium',
      levels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    })
    expect(shown('pi', provider({ id: 'claude-opus-4-6' }))?.levels).toEqual([
      ...['off', 'minimal', 'low', 'medium', 'high', 'max'],
    ])
  })

  it('has no more than the plain levels on another protocol and for another model', () => {
    const plain = ['off', 'minimal', 'low', 'medium', 'high']
    const chat = { chat: 'https://relay.example.com/v1' }
    expect(shown('pi', provider({ id: 'claude-opus-5-6' }, chat))?.levels).toEqual(plain)
    expect(shown('pi', provider({ id: 'deepseek-v4.1' }))?.levels).toEqual(plain)
  })

  it('lands on a level there is when the saved one is not', () => {
    const always = provider({ id: 'claude-opus-5-6' })
    expect(shown('pi', always, { picked: 'max' })?.value).toBe('max')
    // Nothing is lower than off, so the default stands.
    expect(shown('pi', always, { picked: 'off' })?.value).toBe('medium')
    expect(shown('pi', provider({ id: 'claude-opus-4-6' }), { picked: 'xhigh' })?.value).toBe(
      'high',
    )
    expect(shown('pi', provider({ id: 'deepseek-v4.1' }), { picked: 'max' })?.value).toBe('high')
  })

  it("keeps the provider's own list, and ignores an official model of the same name", () => {
    const listed = provider({ id: 'claude-opus-5-6', reasoningLevels: ['low', 'high'] })
    expect(shown('pi', listed)?.levels).toEqual(['low', 'high'])
    const known = { 'claude-opus-5-6': effort('high', ['low', 'high']) }
    expect(shown('pi', provider({ id: 'claude-opus-5-6' }), { known })?.levels).toContain('max')
    expect(shown('pi', provider({ id: 'claude-opus-5-6', reasoning: false }))).toBeUndefined()
  })
})

describe("DeepSeek Harness on a provider's model", () => {
  const chat = { chat: 'https://relay.example.com/v1' }

  it('offers default levels when thinking support is unknown and starts at a chosen level', () => {
    const unknown = provider({ id: 'relay-model' }, chat)
    expect(shown('deepseek', unknown)).toEqual({
      value: 'low',
      levels: ['off', 'low', 'high', 'max'],
    })
    expect(shown('deepseek', unknown, { picked: 'high' })).toEqual({
      value: 'high',
      levels: ['off', 'low', 'high', 'max'],
    })
    expect(shown('deepseek', unknown, { picked: 'medium' })?.value).toBe('low')
    expect(shown('deepseek', unknown, { picked: 'xhigh' })?.value).toBe('high')
    expect(shown('deepseek', unknown, { picked: 'none' })?.value).toBe('off')
  })

  it('hides levels when marked as not thinking and ignores colliding official cached levels', () => {
    const known = {
      'deepseek-flash': effort('medium', ['low', 'medium']),
    }
    expect(
      shown('deepseek', provider({ id: 'deepseek-flash', reasoning: false }, chat), {
        known,
        picked: 'high',
      }),
    ).toBeUndefined()
    expect(
      shown(
        'deepseek',
        provider(
          { id: 'deepseek-flash', reasoning: false, reasoningLevels: ['low', 'high'] },
          chat,
        ),
        { known, picked: 'high' },
      ),
    ).toBeUndefined()
    expect(
      shown('deepseek', provider({ id: 'deepseek-flash' }, chat), { known, picked: 'high' }),
    ).toEqual({
      value: 'high',
      levels: ['off', 'low', 'high', 'max'],
    })
  })

  it("keeps the provider's explicit levels and omits off-only lists", () => {
    const listed = provider(
      { id: 'relay-model', reasoningLevels: ['low', 'medium', 'xhigh'] },
      chat,
    )
    expect(shown('deepseek', listed, { picked: 'xhigh' })).toEqual({
      value: 'xhigh',
      levels: ['low', 'medium', 'xhigh'],
    })
    expect(
      shown('deepseek', provider({ id: 'off-only', reasoningLevels: ['none'] }, chat)),
    ).toBeUndefined()
  })
})

describe("OpenCode on a provider's model", () => {
  const model = { id: 'glm-5.3' }
  const choice = encodeProviderModelChoice('relay', model.id)
  const known = { [choice]: effort('default', ['default', 'low', 'high']) }
  const unknown = (record: EffortProvider, levels = {}, noLevels: string[] = []) =>
    providerLevelsUnknown(
      'opencode',
      { providerId: 'relay', model: record.models[0]!.id },
      record,
      {
        levels,
        noLevels,
      },
    )

  it('shows no levels, and says they are unknown, until a session listed them', () => {
    expect(shown('opencode', provider(model))).toBeUndefined()
    expect(unknown(provider(model))).toBe(true)
    // An official model of the same name says nothing of this one.
    const official = { [model.id]: effort('high', ['high', 'max']) }
    expect(shown('opencode', provider(model), { known: official })).toBeUndefined()
    expect(unknown(provider(model), official)).toBe(true)
  })

  it('shows what a session listed, and lands on one of those', () => {
    expect(shown('opencode', provider(model), { known })).toEqual({
      value: 'default',
      levels: ['default', 'low', 'high'],
    })
    expect(shown('opencode', provider(model), { known, picked: 'medium' })?.value).toBe('low')
    expect(shown('opencode', provider(model), { known, picked: 'max' })?.value).toBe('high')
    expect(unknown(provider(model), known)).toBe(false)
  })

  it('is not unknown once a session had none, or when the provider says', () => {
    expect(unknown(provider(model), {}, [choice])).toBe(false)
    expect(unknown(provider({ ...model, reasoning: false }))).toBe(false)
    const listed = provider({ ...model, reasoningLevels: ['low', 'max'] })
    expect(unknown(listed)).toBe(false)
    expect(shown('opencode', listed, { known })?.levels).toEqual(['default', 'low', 'max'])
  })

  it("starts at the agent's default until a level is picked, whoever lists them", () => {
    const levels = provider({ ...model, reasoningLevels: ['low', 'medium', 'high'] })
    const reasons = provider({ ...model, reasoning: true })
    for (const record of [levels, reasons]) {
      expect(shown('opencode', record)?.value).toBe('default')
      expect(shown('opencode', record, { picked: 'default' })?.value).toBe('default')
      expect(shown('opencode', record, { picked: 'medium' })?.value).toBe('medium')
      expect(shown('opencode', record, { picked: 'max' })?.value).toMatch(/^(high|max)$/)
    }
    // Nothing is lower than the picked level, so none is sent.
    const high = provider({ ...model, reasoningLevels: ['high'] })
    expect(shown('opencode', high, { picked: 'low' })?.value).toBe('default')
  })

  it('keeps what is known when the provider gets a new id', () => {
    const moved = moveProviderRefs({ levels: known }, 'relay', 'relay-2')
    expect(Object.keys(moved.levels)).toEqual([encodeProviderModelChoice('relay-2', model.id)])
  })

  it('follows the models of one provider to their new ids', () => {
    const choice = encodeProviderModelChoice
    const value = {
      provider: { providerId: 'relay', model: 'old', protocol: 'chat' },
      binding: { providerId: 'relay', mainModel: 'old', fastModel: 'other', subagentModel: null },
      other: { providerId: 'relay-2', model: 'old' },
      official: { model: 'old' },
      levels: { [choice('relay', 'old')]: 'low', [choice('relay', 'new')]: 'high' },
      recent: [choice('relay', 'old'), choice('relay-2', 'old')],
    }
    expect(moveProviderRefs(value, 'relay', 'relay', { old: 'new' })).toEqual({
      ...value,
      provider: { providerId: 'relay', model: 'new', protocol: 'chat' },
      binding: { providerId: 'relay', mainModel: 'new', fastModel: 'other', subagentModel: null },
      levels: { [choice('relay', 'new')]: 'high' },
      recent: [choice('relay', 'new'), choice('relay-2', 'old')],
    })
    expect(moveProviderRefs(value, 'relay', 'relay', { gone: 'new' })).toBe(value)
  })
})
