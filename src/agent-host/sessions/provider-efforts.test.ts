import { describe, expect, it, vi } from 'vitest'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import type { AgentId } from '@shared/agents'
import type { ModelReasoningLevel, ProviderModel } from '@shared/providers'
import type { ConfigOption, SessionView } from '@shared/thread'
import { PROVIDER_LEVELS_CHANGED_REASON } from './constants'
import type { Live } from './live'
import { ProviderEfforts, type ProviderEffortsHost } from './provider-efforts'

const effort = (value: string, levels: readonly string[]): ConfigOption => ({
  id: 'effort',
  name: 'Effort',
  category: 'thought_level',
  type: 'select',
  value,
  choices: levels.map((level) => ({ value: level, name: level })),
})

const CODEX_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']

const levelsOf = (config: readonly ConfigOption[]) =>
  config.find((o) => o.category === 'thought_level')?.choices?.map((c) => c.value)

function setup(agentId: AgentId = 'claude-code', model = 'relay-model') {
  const models: Partial<ProviderModel>[] = [{ id: model }]
  const live = {
    id: 's1',
    record: { id: 's1', agentId, origin: 'user', provider: { providerId: 'p', model } },
    connection: {},
    saved: true,
    releaseAfterIdle: null,
    prepared: null,
    thread: { session: { config: [effort('high', ['low', 'medium', 'high', 'max'])] } },
  } as unknown as Live
  let hold: string | null = null
  const options = {
    providerLevelsSeen: vi.fn(),
    dropProviderLevels: vi.fn(),
    rememberedEffortOf: vi.fn(() => undefined),
    get: () => ({ levels: { 'gpt-6.3-astra': effort('medium', CODEX_LEVELS) } }),
  }
  const host = {
    deps: {
      options,
      agentProviders: {
        library: { getProviderSync: (id: string) => (id === 'p' ? { models } : null) },
        getProvider: async () => ({ models }),
      },
    },
    live: new Map([[live.id, live]]),
    isOwnRecord: () => true,
    update: (target: Live, changes: Partial<SessionView>) => {
      Object.assign(target.thread.session, changes)
    },
    persist: vi.fn(),
    canReopen: () => true,
    holdReason: () => hold,
    release: vi.fn(),
    dropPrepared: vi.fn(async () => {}),
  }
  const efforts = new ProviderEfforts(host as unknown as ProviderEffortsHost)
  const set = (levels: ModelReasoningLevel[], id = model): void => {
    const found = models.find((item) => item.id === id)
    if (found) found.reasoningLevels = levels
    else models.push({ id, reasoningLevels: levels })
    efforts.changed()
  }
  return { live, host, options, efforts, set, holds: (why: string | null) => (hold = why) }
}

describe('ProviderEfforts', () => {
  it('starts an idle session again when the levels of its model changed, and no other', () => {
    const { live, host, efforts, set } = setup()
    efforts.starting(live)
    set(['low', 'high'], 'another-model')
    expect(host.release).not.toHaveBeenCalled()
    set(['low', 'high', 'xhigh'])
    expect(host.release).toHaveBeenCalledWith(live, PROVIDER_LEVELS_CHANGED_REASON)
  })

  it('waits for a session at work, and leaves it alone when the change is taken back', () => {
    const { live, host, efforts, set, holds } = setup()
    efforts.starting(live)
    holds('turn')
    set(['low', 'high', 'xhigh'])
    expect(host.release).not.toHaveBeenCalled()
    expect(live.releaseAfterIdle).toBe(PROVIDER_LEVELS_CHANGED_REASON)
    set([])
    expect(live.releaseAfterIdle).toBeNull()
  })

  it('gives a session without its agent the new levels at once, and carries its own', () => {
    const { live, host, set } = setup()
    live.connection = null
    live.thread.session.config = [effort('max', ['low', 'medium', 'high', 'max'])]
    set(['low', 'xhigh'])
    expect(live.thread.session.config).toMatchObject([{ value: 'xhigh' }])
    expect(levelsOf(live.thread.session.config)).toEqual(['low', 'xhigh'])
    expect(host.persist).toHaveBeenCalledWith(live)
  })

  it('reads a stored Claude session with the levels its model has by name', () => {
    const { live, efforts } = setup('claude-code', 'claude-opus-5-6')
    const stored = [effort('high', ['low', 'medium', 'high', 'max'])]
    expect(levelsOf(efforts.kept(live.record, stored))).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
  })

  it('keeps what an agent listed itself for a model without levels of its own', () => {
    const { live, efforts, set } = setup('opencode')
    const stored = [effort('default', ['default', 'low', 'medium', 'high'])]
    expect(efforts.kept(live.record, stored)).toBe(stored)
    set(['low', 'max'])
    const kept = efforts.kept(live.record, stored)
    expect(levelsOf(kept)).toEqual(['default', 'low', 'max'])
    expect(kept).toMatchObject([{ value: 'default' }])
    expect(efforts.kept(live.record, [effort('high', ['default', 'high'])])).toMatchObject([
      { value: 'low' },
    ])
  })

  it("keeps Codex's own modes beside the levels the provider lists (#11973)", () => {
    const { live, efforts, set } = setup('codex', 'gpt-6.3-astra')
    set(['low', 'medium', 'high', 'xhigh', 'max'])
    const stored = [effort('persistent', CODEX_LEVELS)]
    expect(efforts.kept(live.record, stored)).toBe(stored)
    expect(levelsOf(efforts.kept(live.record, [effort('max', ['low', 'max'])]))).toEqual(
      CODEX_LEVELS,
    )
    set(['low', 'high'])
    expect(efforts.kept(live.record, stored)).toMatchObject([{ value: 'high' }])
  })

  it("keeps the levels OpenCode worked out for a provider's model, without the choice made", () => {
    const { live, options, efforts, set } = setup('opencode')
    const running = (model: string): ConfigOption => ({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: model,
    })
    const config = [running('kettu_p/relay-model'), effort('high', ['default', 'low', 'high'])]
    const choice = encodeProviderModelChoice('p', 'relay-model')
    efforts.reported(live, config)
    expect(options.providerLevelsSeen).toHaveBeenCalledWith(
      'opencode',
      choice,
      effort('default', ['default', 'low', 'high']),
    )
    efforts.reported(live, [config[0]!])
    expect(options.providerLevelsSeen).toHaveBeenLastCalledWith('opencode', choice, null)

    options.providerLevelsSeen.mockClear()
    // Still on the model before, then without its agent, then with levels the provider lists.
    efforts.reported(live, [running('kettu_p/another'), config[1]!])
    live.connection = null
    efforts.reported(live, config)
    live.connection = {} as Live['connection']
    set(['low'])
    efforts.reported(live, config)
    expect(options.providerLevelsSeen).not.toHaveBeenCalled()

    const gone = options.dropProviderLevels.mock.lastCall![0]
    expect(gone({ providerId: 'p', modelId: 'relay-model' })).toBe(true)
    expect(gone({ providerId: 'p', modelId: 'unlisted' })).toBe(false)
    expect(gone({ providerId: 'removed', modelId: 'relay-model' })).toBe(true)
  })

  it('takes a running session to another model only when it has the same levels', () => {
    const { live, efforts, set } = setup()
    efforts.starting(live)
    set(['low'], 'other')
    expect(efforts.covers(live, { providerId: 'p', model: 'same' })).toBe(true)
    expect(efforts.covers(live, { providerId: 'p', model: 'other' })).toBe(false)
  })

  it('notifies and restores original effort after a temporary provider refresh drops it', () => {
    const { live, host, efforts, set } = setup('claude-code', 'custom/gemini-4-neon')
    const notices: unknown[] = []
    ;(host as Record<string, unknown>).notice = (_target: Live, entry: unknown) =>
      notices.push(entry)
    live.connection = null
    live.thread.session.config = [effort('xhigh', ['high', 'xhigh', 'max'])]
    set(['high', 'max'])

    expect(live.thread.session.config).toMatchObject([{ value: 'high' }])
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      kind: 'notice',
      severity: 'warning',
    })
    expect((notices[0] as { title: string }).title).toBe('Effort lowered from xhigh to high')
    expect((notices[0] as { description?: string }).description).toContain('xhigh')
    expect((notices[0] as { description?: string }).description).not.toContain('{{')

    // Once the provider restores xhigh, the session recovers xhigh automatically.
    set(['high', 'xhigh', 'max'])
    expect(live.thread.session.config).toMatchObject([{ value: 'xhigh' }])
    expect(efforts.kept(live.record, live.thread.session.config)).toMatchObject([
      { value: 'xhigh' },
    ])
  })

  it('uses a neutral changed notice instead of "lowered" when fallback effort is higher or unranked (#12960)', () => {
    const { live, host, set } = setup('claude-code', 'custom/gemini-4-neon')
    const notices: { title: string; description?: string }[] = []
    ;(host as Record<string, unknown>).notice = (
      _target: Live,
      entry: { title: string; description?: string },
    ) => notices.push(entry)
    live.connection = null
    live.thread.session.config = [effort('high', ['low', 'medium', 'high', 'max'])]
    // Only `max` remains, so fallback moves upward from `high` to `max`.
    set(['max'])

    expect(live.thread.session.config).toMatchObject([{ value: 'max' }])
    expect(notices).toHaveLength(1)
    expect(notices[0]!.title).toBe('Effort changed from high to max')
    expect(notices[0]!.title).not.toContain('lowered')
    expect(notices[0]!.description).toContain('high')

    // Restores `high` once the model offers it again.
    set(['low', 'medium', 'high', 'max'])
    expect(live.thread.session.config).toMatchObject([{ value: 'high' }])

    // Unranked custom effort falling back to `low` also uses the neutral wording.
    live.thread.session.config = [effort('turbo', ['turbo', 'low'])]
    set(['low'])
    expect(notices).toHaveLength(2)
    expect(notices[1]!.title).toBe('Effort changed from turbo to low')
  })

  it('keeps kept() read-only without mutating record and emits no duplicate notices on repeated keep()', () => {
    const { live, host, efforts, set } = setup('claude-code', 'custom/gemini-4-neon')
    const notices: unknown[] = []
    const saves = vi.fn()
    ;(host as Record<string, unknown>).notice = (_target: Live, entry: unknown) =>
      notices.push(entry)
    ;(host as Record<string, unknown>).save = saves
    live.connection = null
    live.thread.session.config = [effort('xhigh', ['high', 'xhigh', 'max'])]
    // Simulate a session not currently in `live` when provider drops xhigh.
    host.live.clear()
    set(['high', 'max'])

    // Pure read-only kept() returns the lowered display config without mutating record or saving.
    const viewed = efforts.kept(live.record, live.thread.session.config)
    expect(viewed).toMatchObject([{ value: 'high' }])
    expect(live.record.providerWantedEffort).toBeUndefined()
    expect(notices).toHaveLength(0)
    expect(saves).not.toHaveBeenCalled()

    // Reopening (keep) lowers config, saves providerWantedEffort, and notifies once.
    expect(efforts.keep(live)).toBe(true)
    expect(live.thread.session.config).toMatchObject([{ value: 'high' }])
    expect(live.record.providerWantedEffort).toBe('xhigh')
    expect(notices).toHaveLength(1)
    expect(saves).toHaveBeenCalledTimes(1)

    // Subsequent keep() while still missing xhigh is a no-op with no duplicate notice or write.
    expect(efforts.keep(live)).toBe(false)
    expect(notices).toHaveLength(1)
    expect(saves).toHaveBeenCalledTimes(1)
  })

  it('preserves a chosen thinking level across provider model switches for DeepSeek Harness and Pi (#14811)', async () => {
    const dsh = setup('deepseek', 'unknown-a')
    dsh.live.thread.session.config = [effort('high', ['off', 'low', 'high', 'max'])]
    const dshSwitched = await dsh.efforts.switched(dsh.live, {
      providerId: 'p',
      protocol: 'chat',
      model: 'unknown-b',
    })
    expect(dshSwitched.effort.noEffort).toBe(false)
    expect(dshSwitched.effort.targetOption?.value).toBe('high')
    expect(dshSwitched.effort.targetOption?.choices?.map((c) => c.value)).toEqual([
      'off',
      'low',
      'high',
      'max',
    ])
    expect(dshSwitched.config?.find((o) => o.category === 'thought_level')?.value).toBe('high')

    // Switching to a model marked as not thinking removes the effort option.
    const dshNoThink = await dsh.host.deps.agentProviders.getProvider()
    dshNoThink.models.push({ id: 'plain-model', reasoning: false })
    const dshDisabled = await dsh.efforts.switched(dsh.live, {
      providerId: 'p',
      protocol: 'chat',
      model: 'plain-model',
    })
    expect(dshDisabled.effort.noEffort).toBe(true)
    expect(dshDisabled.effort.targetOption).toBeNull()
    expect(dshDisabled.config?.some((o) => o.category === 'thought_level')).toBe(false)

    // Pi keeps chosen high when switching to another model with default off..high levels.
    const pi = setup('pi', 'unknown-a')
    pi.live.thread.session.config = [
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: ['off', 'minimal', 'low', 'medium', 'high'].map((level) => ({
          value: level,
          name: level,
        })),
      },
    ]
    const piSwitched = await pi.efforts.switched(pi.live, {
      providerId: 'p',
      protocol: 'chat',
      model: 'unknown-b',
    })
    expect(piSwitched.effort.noEffort).toBe(false)
    expect(piSwitched.effort.targetOption?.value).toBe('high')
    expect(piSwitched.effort.targetOption?.choices?.map((c) => c.value)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
    ])
    expect(piSwitched.config?.find((o) => o.category === 'thought_level')?.value).toBe('high')
  })
})
