import { describe, expect, it, vi } from 'vitest'
import {
  addAgentPartialFailureMessageKey,
  INITIAL_ADD_AGENT_FLOW_STATE,
  isSameAddAgentIdentity,
  resetAddAgentFlowState,
  rollbackAddAgentCheckpoint,
  runAddAgentFlow,
  sameAddAgentProxy,
  type AddAgentCheckpoint,
  type AddAgentFlowDeps,
  type AddAgentPlan,
} from './add-agent-flow'
import type { AgentId } from './thread'

function makePlan(overrides?: {
  identity?: Partial<AddAgentPlan['identity']>
  config?: Partial<AddAgentPlan['config']>
}): AddAgentPlan {
  return {
    identity: {
      hostId: null,
      harnessId: 'claude-code',
      useDefault: false,
      name: 'Work',
      folder: 'new',
      existingFolder: null,
      agySharedConfig: false,
      ...overrides?.identity,
    },
    config: {
      agentProxy: { mode: 'direct' },
      color: 'rose',
      supportsProviders: true,
      selectedProviderIds: ['prov-a'],
      officialEnabled: false,
      codebuddySite: null,
      apiKey: 'sk-initial',
      ...overrides?.config,
    },
  }
}

function makeDeps(overrides?: Partial<AddAgentFlowDeps>) {
  let addCount = 0
  const calls: string[] = []
  const deps: AddAgentFlowDeps = {
    addAgent: vi.fn(async ({ harnessId, name }) => {
      addCount++
      calls.push(`addAgent#${addCount}`)
      const suffix = addCount === 1 ? '' : `-${addCount}`
      return `${harnessId}~${name.toLowerCase()}${suffix}` as AgentId
    }),
    enableDefaultAgent: vi.fn(async (harnessId) => {
      calls.push(`enableDefault:${harnessId}`)
    }),
    setAgentProxy: vi.fn(async (agentId, proxy) => {
      calls.push(`setAgentProxy:${agentId}:${proxy.mode}`)
    }),
    setAgentColor: vi.fn(async (agentId, color) => {
      calls.push(`setAgentColor:${agentId}:${color}`)
    }),
    waitForListed: vi.fn(async (agentId) => {
      calls.push(`waitForListed:${agentId}`)
    }),
    bindProviders: vi.fn(async (agentId, providerIds) => {
      calls.push(`bindProviders:${agentId}:${providerIds.join(',')}`)
    }),
    setOfficialDisabled: vi.fn(async (agentId, disabled) => {
      calls.push(`setOfficialDisabled:${agentId}:${String(disabled)}`)
    }),
    setCodebuddySite: vi.fn(async (agentId, site) => {
      calls.push(`setCodebuddySite:${agentId}:${site}`)
    }),
    setApiKey: vi.fn(async (agentId, key) => {
      calls.push(`setApiKey:${agentId}:${key}`)
    }),
    ...overrides,
  }
  return { deps, calls }
}

describe('runAddAgentFlow', () => {
  it('runs every configured step in order and clears checkpoint on success', async () => {
    const plan = makePlan({
      identity: { harnessId: 'codebuddy', name: 'China' },
      config: { codebuddySite: 'china' },
    })
    const { deps, calls } = makeDeps()

    const result = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)

    expect(result).toEqual({
      kind: 'completed',
      agentId: 'codebuddy~china',
      state: INITIAL_ADD_AGENT_FLOW_STATE,
    })
    expect(calls).toEqual([
      'addAgent#1',
      'setAgentProxy:codebuddy~china:direct',
      'setAgentColor:codebuddy~china:rose',
      'waitForListed:codebuddy~china',
      'bindProviders:codebuddy~china:prov-a',
      'setOfficialDisabled:codebuddy~china:true',
      'setCodebuddySite:codebuddy~china:china',
      'setApiKey:codebuddy~china:sk-initial',
    ])
    expect(deps.enableDefaultAgent).not.toHaveBeenCalled()
  })

  it('passes sharedConfig only for Antigravity added agents and skips optional steps when unset', async () => {
    const agyPlan = makePlan({
      identity: {
        harnessId: 'antigravity',
        name: 'Team',
        folder: 'existing',
        existingFolder: '/tmp/agy-team',
        agySharedConfig: true,
      },
      config: {
        agentProxy: null,
        color: null,
        supportsProviders: false,
        selectedProviderIds: [],
        officialEnabled: true,
        codebuddySite: null,
        apiKey: null,
      },
    })
    const { deps, calls } = makeDeps()

    const result = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, agyPlan, deps)

    expect(result.kind).toBe('completed')
    expect(deps.addAgent).toHaveBeenCalledWith({
      harnessId: 'antigravity',
      name: 'Team',
      folder: '/tmp/agy-team',
      sharedConfig: true,
    })
    expect(calls).toEqual(['addAgent#1', 'waitForListed:antigravity~team'])
    expect(deps.setAgentProxy).not.toHaveBeenCalled()
    expect(deps.setAgentColor).not.toHaveBeenCalled()
    expect(deps.bindProviders).not.toHaveBeenCalled()
    expect(deps.setOfficialDisabled).not.toHaveBeenCalled()
    expect(deps.setCodebuddySite).not.toHaveBeenCalled()
    expect(deps.setApiKey).not.toHaveBeenCalled()
  })

  it('calls addAgent again normally when addAgent itself fails', async () => {
    const plan = makePlan()
    const { deps } = makeDeps({
      addAgent: vi
        .fn()
        .mockRejectedValueOnce(new Error('Folder already in use'))
        .mockResolvedValueOnce('claude-code~work' as AgentId),
    })

    const first = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)
    expect(first.kind).toBe('create_failed')
    if (first.kind !== 'create_failed') throw new Error('expected create_failed')
    expect(first.phase).toBe('create')
    expect(first.state.checkpoint).toBeNull()
    expect(deps.setAgentProxy).not.toHaveBeenCalled()

    const second = await runAddAgentFlow(first.state, plan, deps)
    expect(second.kind).toBe('completed')
    if (second.kind !== 'completed') throw new Error('expected completed')
    expect(second.agentId).toBe('claude-code~work')
    expect(deps.addAgent).toHaveBeenCalledTimes(2)
  })

  it('reuses created agentId and skips completed steps when proxy setting fails then retries', async () => {
    const plan = makePlan()
    let failProxy = true
    const { deps, calls } = makeDeps({
      setAgentProxy: vi.fn(async (agentId, proxy) => {
        calls.push(`setAgentProxy:${agentId}:${proxy.mode}`)
        if (failProxy) {
          failProxy = false
          throw new Error('settings write failed')
        }
      }),
    })

    const first = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)
    expect(first.kind).toBe('partial_failure')
    if (first.kind !== 'partial_failure') throw new Error('expected partial_failure')
    expect(first.phase).toBe('proxy')
    expect(first.agentId).toBe('claude-code~work')
    expect(first.checkpoint.createdFolder).toBe(true)
    expect(first.checkpoint.completed.appliedProxy).toBeNull()

    const second = await runAddAgentFlow(first.state, plan, deps)
    expect(second.kind).toBe('completed')
    expect(deps.addAgent).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([
      'addAgent#1',
      'setAgentProxy:claude-code~work:direct',
      'setAgentProxy:claude-code~work:direct',
      'setAgentColor:claude-code~work:rose',
      'waitForListed:claude-code~work',
      'bindProviders:claude-code~work:prov-a',
      'setOfficialDisabled:claude-code~work:true',
      'setApiKey:claude-code~work:sk-initial',
    ])
  })

  it('reuses created agentId and only executes unfinished steps when bindProviders fails', async () => {
    const plan = makePlan()
    let failProviders = true
    const { deps, calls } = makeDeps({
      bindProviders: vi.fn(async (agentId, providerIds) => {
        calls.push(`bindProviders:${agentId}:${providerIds.join(',')}`)
        if (failProviders) {
          failProviders = false
          throw new Error('host disconnected')
        }
      }),
    })

    const first = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)
    expect(first.kind).toBe('partial_failure')
    if (first.kind !== 'partial_failure') throw new Error('expected partial_failure')
    expect(first.phase).toBe('providers')
    expect(first.agentId).toBe('claude-code~work')
    expect(first.checkpoint.completed.listed).toBe(true)
    expect(first.checkpoint.completed.appliedProxy).toEqual({ mode: 'direct' })
    expect(first.checkpoint.completed.appliedColor).toBe('rose')
    expect(first.checkpoint.completed.appliedProviderIds).toBeNull()

    calls.length = 0
    const second = await runAddAgentFlow(first.state, plan, deps)
    expect(second.kind).toBe('completed')
    if (second.kind !== 'completed') throw new Error('expected completed')
    expect(second.agentId).toBe('claude-code~work')
    expect(second.state).toEqual(INITIAL_ADD_AGENT_FLOW_STATE)
    expect(deps.addAgent).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([
      'bindProviders:claude-code~work:prov-a',
      'setOfficialDisabled:claude-code~work:true',
      'setApiKey:claude-code~work:sk-initial',
    ])
  })

  it('reuses created agentId and runs only setApiKey when API key write fails', async () => {
    const plan = makePlan({
      identity: { harnessId: 'codebuddy', name: 'Cb' },
      config: { codebuddySite: 'international', apiKey: 'sk-bad' },
    })
    let failKey = true
    const { deps, calls } = makeDeps({
      setApiKey: vi.fn(async (agentId, key) => {
        calls.push(`setApiKey:${agentId}:${key}`)
        if (failKey) {
          failKey = false
          throw new Error('invalid key')
        }
      }),
    })

    const first = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)
    expect(first.kind).toBe('partial_failure')
    if (first.kind !== 'partial_failure') throw new Error('expected partial_failure')
    expect(first.phase).toBe('api_key')
    expect(first.checkpoint.completed.appliedCodebuddySite).toBe('international')
    expect(first.checkpoint.completed.apiKeyApplied).toBe(false)

    // User fixes the API key before clicking retry.
    calls.length = 0
    const fixedPlan = makePlan({
      identity: { harnessId: 'codebuddy', name: 'Cb' },
      config: { codebuddySite: 'international', apiKey: '  sk-good  ' },
    })
    const second = await runAddAgentFlow(first.state, fixedPlan, deps)
    expect(second.kind).toBe('completed')
    expect(deps.addAgent).toHaveBeenCalledTimes(1)
    expect(calls).toEqual(['setApiKey:codebuddy~cb:sk-good'])
  })

  it('never duplicates agent across multiple cascading failures and clears checkpoint once all steps succeed', async () => {
    const plan = makePlan({
      identity: { harnessId: 'codebuddy', name: 'Multi' },
      config: { codebuddySite: 'china', apiKey: 'sk-multi' },
    })
    let failListed = true
    let failProviders = true
    let failOfficial = true
    let failSite = true
    let failKey = true

    const { deps, calls } = makeDeps({
      waitForListed: vi.fn(async (agentId) => {
        calls.push(`waitForListed:${agentId}`)
        if (failListed) {
          failListed = false
          throw new Error('listed timeout')
        }
      }),
      bindProviders: vi.fn(async (agentId, providerIds) => {
        calls.push(`bindProviders:${agentId}:${providerIds.join(',')}`)
        if (failProviders) {
          failProviders = false
          throw new Error('bind failed')
        }
      }),
      setOfficialDisabled: vi.fn(async (agentId, disabled) => {
        calls.push(`setOfficialDisabled:${agentId}:${String(disabled)}`)
        if (failOfficial) {
          failOfficial = false
          throw new Error('official toggle failed')
        }
      }),
      setCodebuddySite: vi.fn(async (agentId, site) => {
        calls.push(`setCodebuddySite:${agentId}:${site}`)
        if (failSite) {
          failSite = false
          throw new Error('site failed')
        }
      }),
      setApiKey: vi.fn(async (agentId, key) => {
        calls.push(`setApiKey:${agentId}:${key}`)
        if (failKey) {
          failKey = false
          throw new Error('key failed')
        }
      }),
    })

    const r1 = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)
    expect(r1.kind).toBe('partial_failure')
    if (r1.kind !== 'partial_failure') throw new Error('expected partial_failure')
    expect(r1.phase).toBe('listed')

    const r2 = await runAddAgentFlow(r1.state, plan, deps)
    expect(r2.kind).toBe('partial_failure')
    if (r2.kind !== 'partial_failure') throw new Error('expected partial_failure')
    expect(r2.phase).toBe('providers')

    const r3 = await runAddAgentFlow(r2.state, plan, deps)
    expect(r3.kind).toBe('partial_failure')
    if (r3.kind !== 'partial_failure') throw new Error('expected partial_failure')
    expect(r3.phase).toBe('official_disabled')

    const r4 = await runAddAgentFlow(r3.state, plan, deps)
    expect(r4.kind).toBe('partial_failure')
    if (r4.kind !== 'partial_failure') throw new Error('expected partial_failure')
    expect(r4.phase).toBe('codebuddy_site')

    const r5 = await runAddAgentFlow(r4.state, plan, deps)
    expect(r5.kind).toBe('partial_failure')
    if (r5.kind !== 'partial_failure') throw new Error('expected partial_failure')
    expect(r5.phase).toBe('api_key')

    const r6 = await runAddAgentFlow(r5.state, plan, deps)
    expect(r6).toEqual({
      kind: 'completed',
      agentId: 'codebuddy~multi',
      state: INITIAL_ADD_AGENT_FLOW_STATE,
    })

    expect(deps.addAgent).toHaveBeenCalledTimes(1)
    expect(deps.setAgentProxy).toHaveBeenCalledTimes(1)
    expect(deps.setAgentColor).toHaveBeenCalledTimes(1)
    expect(deps.waitForListed).toHaveBeenCalledTimes(2)
    expect(deps.bindProviders).toHaveBeenCalledTimes(2)
    expect(deps.setOfficialDisabled).toHaveBeenCalledTimes(2)
    expect(deps.setCodebuddySite).toHaveBeenCalledTimes(2)
    expect(deps.setApiKey).toHaveBeenCalledTimes(2)
  })

  it('reapplies post-create settings edited by the user before retry without duplicating the agent', async () => {
    const initialPlan = makePlan({
      config: {
        agentProxy: { mode: 'direct' },
        selectedProviderIds: ['prov-a', 'prov-a'],
        officialEnabled: false,
        apiKey: 'sk-first',
      },
    })
    let failKey = true
    const { deps, calls } = makeDeps({
      setApiKey: vi.fn(async (agentId, key) => {
        calls.push(`setApiKey:${agentId}:${key}`)
        if (failKey) {
          failKey = false
          throw new Error('bad key')
        }
      }),
    })

    const first = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, initialPlan, deps)
    expect(first.kind).toBe('partial_failure')
    if (first.kind !== 'partial_failure') throw new Error('expected partial_failure')
    expect(deps.bindProviders).toHaveBeenCalledWith('claude-code~work', ['prov-a'])

    // Before retrying, user switches proxy back to follow, adds prov-b, re-enables official source,
    // and switches to terminal login (no API key).
    calls.length = 0
    const updatedPlan = makePlan({
      config: {
        agentProxy: null,
        selectedProviderIds: ['prov-a', 'prov-b'],
        officialEnabled: true,
        apiKey: null,
      },
    })
    const second = await runAddAgentFlow(first.state, updatedPlan, deps)
    expect(second.kind).toBe('completed')
    expect(deps.addAgent).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([
      'setAgentProxy:claude-code~work:follow',
      'bindProviders:claude-code~work:prov-a,prov-b',
      'setOfficialDisabled:claude-code~work:false',
    ])
  })

  it('treats setAgentColor as best-effort and retries it if a subsequent step fails', async () => {
    const plan = makePlan()
    let failColor = true
    let failProviders = true
    const { deps } = makeDeps({
      setAgentColor: vi.fn(async () => {
        if (failColor) {
          failColor = false
          throw new Error('color failed')
        }
      }),
      bindProviders: vi.fn(async () => {
        if (failProviders) {
          failProviders = false
          throw new Error('bind failed')
        }
      }),
    })

    const first = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)
    expect(first.kind).toBe('partial_failure')
    if (first.kind !== 'partial_failure') throw new Error('expected partial_failure')
    expect(first.phase).toBe('providers')
    expect(first.checkpoint.completed.appliedColor).toBeNull()

    const second = await runAddAgentFlow(first.state, plan, deps)
    expect(second.kind).toBe('completed')
    expect(deps.addAgent).toHaveBeenCalledTimes(1)
    expect(deps.setAgentColor).toHaveBeenCalledTimes(2)
  })

  it('handles default-harness registration partial failure and retry without re-enabling or calling addAgent', async () => {
    const defaultPlan = makePlan({
      identity: {
        harnessId: 'claude-code',
        useDefault: true,
        name: 'Claude Code',
        folder: 'default',
        existingFolder: null,
      },
      config: {
        agentProxy: { mode: 'direct' },
        color: null,
        selectedProviderIds: ['prov-a'],
        officialEnabled: false,
        apiKey: null,
      },
    })
    let failEnable = true
    let failProviders = true
    const { deps, calls } = makeDeps({
      enableDefaultAgent: vi.fn(async (harnessId) => {
        calls.push(`enableDefault:${harnessId}`)
        if (failEnable) {
          failEnable = false
          throw new Error('settings update failed')
        }
      }),
      bindProviders: vi.fn(async (agentId, providerIds) => {
        calls.push(`bindProviders:${agentId}:${providerIds.join(',')}`)
        if (failProviders) {
          failProviders = false
          throw new Error('provider bind failed')
        }
      }),
    })

    // First attempt: enableDefaultAgent itself fails -> no checkpoint.
    const r1 = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, defaultPlan, deps)
    expect(r1.kind).toBe('create_failed')
    if (r1.kind !== 'create_failed') throw new Error('expected create_failed')
    expect(r1.phase).toBe('enable_default')
    expect(r1.state.checkpoint).toBeNull()

    // Second attempt: enableDefaultAgent succeeds, bindProviders fails -> checkpoint saved.
    const r2 = await runAddAgentFlow(r1.state, defaultPlan, deps)
    expect(r2.kind).toBe('partial_failure')
    if (r2.kind !== 'partial_failure') throw new Error('expected partial_failure')
    expect(r2.phase).toBe('providers')
    expect(r2.agentId).toBe('claude-code')
    expect(r2.checkpoint.createdFolder).toBe(false)
    expect(r2.checkpoint.completed.defaultEnabled).toBe(true)
    expect(r2.checkpoint.completed.appliedProxy).toEqual({ mode: 'direct' })

    // Third attempt: retries only bindProviders + setOfficialDisabled.
    calls.length = 0
    const r3 = await runAddAgentFlow(r2.state, defaultPlan, deps)
    expect(r3.kind).toBe('completed')
    expect(deps.addAgent).not.toHaveBeenCalled()
    expect(deps.enableDefaultAgent).toHaveBeenCalledTimes(2)
    expect(deps.setAgentProxy).not.toHaveBeenCalled()
    expect(calls).toEqual([
      'bindProviders:claude-code:prov-a',
      'setOfficialDisabled:claude-code:true',
    ])
  })

  it('refuses to duplicate or misapply config when creation identity changes while a checkpoint is active', async () => {
    const plan = makePlan()
    const { deps } = makeDeps({
      bindProviders: vi.fn().mockRejectedValueOnce(new Error('offline')),
    })

    const first = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)
    expect(first.kind).toBe('partial_failure')
    if (first.kind !== 'partial_failure') throw new Error('expected partial_failure')

    const changedHarness = makePlan({ identity: { harnessId: 'codex' } })
    const changedFolder = makePlan({
      identity: { folder: 'existing', existingFolder: '/tmp/other' },
    })
    const changedHost = makePlan({ identity: { hostId: 'remote-1' } })

    for (const mismatched of [changedHarness, changedFolder, changedHost]) {
      const outcome = await runAddAgentFlow(first.state, mismatched, deps)
      expect(outcome.kind).toBe('identity_mismatch')
      if (outcome.kind !== 'identity_mismatch') throw new Error('expected identity_mismatch')
      expect(outcome.checkpoint.agentId).toBe('claude-code~work')
      expect(outcome.state).toBe(first.state)
    }

    expect(deps.addAgent).toHaveBeenCalledTimes(1)
    expect(deps.bindProviders).toHaveBeenCalledTimes(1)
  })

  it('emits immutable checkpoint snapshots immediately after addAgent and after each completed step', async () => {
    const plan = makePlan()
    const snapshots: AddAgentCheckpoint[] = []
    const { deps } = makeDeps({
      bindProviders: vi.fn().mockRejectedValueOnce(new Error('offline')),
      onCheckpoint: (cp) => snapshots.push(cp),
    })

    const result = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)
    expect(result.kind).toBe('partial_failure')
    expect(snapshots.map((s) => ({ id: s.agentId, listed: s.completed.listed }))).toEqual([
      { id: 'claude-code~work', listed: false }, // after addAgent
      { id: 'claude-code~work', listed: false }, // after setAgentProxy
      { id: 'claude-code~work', listed: false }, // after setAgentColor
      { id: 'claude-code~work', listed: true }, // after waitForListed
    ])
  })

  it('resets flow state cleanly when the dialog closes or resets', async () => {
    const plan = makePlan()
    const { deps } = makeDeps({
      bindProviders: vi.fn().mockRejectedValueOnce(new Error('offline')),
    })

    const failed = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)
    expect(failed.kind).toBe('partial_failure')

    const resetState = resetAddAgentFlowState()
    expect(resetState).toEqual(INITIAL_ADD_AGENT_FLOW_STATE)

    const fresh = await runAddAgentFlow(resetState, plan, deps)
    expect(fresh.kind).toBe('completed')
    expect(deps.addAgent).toHaveBeenCalledTimes(2)
  })
})

describe('rollbackAddAgentCheckpoint', () => {
  it('removes a newly created agent and trashes its Kettu-created folder', async () => {
    const plan = makePlan({ identity: { folder: 'new' } })
    const { deps } = makeDeps({
      bindProviders: vi.fn().mockRejectedValueOnce(new Error('offline')),
    })

    const failed = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)
    expect(failed.kind).toBe('partial_failure')

    const removeAgent = vi.fn().mockResolvedValue(undefined)
    const rolled = await rollbackAddAgentCheckpoint(failed.state, { removeAgent })

    expect(rolled).toEqual({
      kind: 'rolled_back',
      agentId: 'claude-code~work',
      trashedFolder: true,
      state: INITIAL_ADD_AGENT_FLOW_STATE,
    })
    expect(removeAgent).toHaveBeenCalledWith('claude-code~work', true)
  })

  it('never trashes a user-picked existing folder when rolling back', async () => {
    const plan = makePlan({
      identity: { folder: 'existing', existingFolder: '/Users/demo/my-claude' },
    })
    const { deps } = makeDeps({
      bindProviders: vi.fn().mockRejectedValueOnce(new Error('offline')),
    })

    const failed = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)
    expect(failed.kind).toBe('partial_failure')

    const removeAgent = vi.fn().mockResolvedValue(undefined)
    const rolled = await rollbackAddAgentCheckpoint(failed.state, { removeAgent })

    expect(rolled.kind).toBe('rolled_back')
    if (rolled.kind !== 'rolled_back') throw new Error('expected rolled_back')
    expect(rolled.trashedFolder).toBe(false)
    expect(removeAgent).toHaveBeenCalledWith('claude-code~work', false)
  })

  it('preserves checkpoint when rollback fails so the caller never loses track of the created agent', async () => {
    const plan = makePlan()
    const { deps } = makeDeps({
      bindProviders: vi.fn().mockRejectedValueOnce(new Error('offline')),
    })

    const failed = await runAddAgentFlow(INITIAL_ADD_AGENT_FLOW_STATE, plan, deps)
    expect(failed.kind).toBe('partial_failure')

    const err = new Error('host unreachable')
    const removeAgent = vi.fn().mockRejectedValue(err)
    const rolled = await rollbackAddAgentCheckpoint(failed.state, { removeAgent })

    expect(rolled.kind).toBe('rollback_failed')
    if (rolled.kind !== 'rollback_failed') throw new Error('expected rollback_failed')
    expect(rolled.error).toBe(err)
    expect(rolled.state).toBe(failed.state)
    expect(rolled.state.checkpoint?.agentId).toBe('claude-code~work')
  })

  it('returns noop when there is no active checkpoint', async () => {
    const removeAgent = vi.fn()
    const outcome = await rollbackAddAgentCheckpoint(INITIAL_ADD_AGENT_FLOW_STATE, { removeAgent })
    expect(outcome).toEqual({ kind: 'noop', state: INITIAL_ADD_AGENT_FLOW_STATE })
    expect(removeAgent).not.toHaveBeenCalled()
  })
})

describe('add-agent-flow helpers', () => {
  it('maps post-create failure phases to localized settings message keys', () => {
    expect(addAgentPartialFailureMessageKey('proxy', false)).toBe('agents.add.partialFailedProxy')
    expect(addAgentPartialFailureMessageKey('listed', false)).toBe('agents.add.partialFailedListed')
    expect(addAgentPartialFailureMessageKey('providers', false)).toBe(
      'agents.add.partialFailedProviders',
    )
    expect(addAgentPartialFailureMessageKey('official_disabled', false)).toBe(
      'agents.add.partialFailedOfficialDisabled',
    )
    expect(addAgentPartialFailureMessageKey('official_disabled', true)).toBe(
      'agents.add.partialFailedNativeDisabled',
    )
    expect(addAgentPartialFailureMessageKey('codebuddy_site', false)).toBe(
      'agents.add.partialFailedCodebuddySite',
    )
    expect(addAgentPartialFailureMessageKey('api_key', false)).toBe(
      'agents.add.partialFailedApiKey',
    )
  })

  it('compares agent proxy settings with follow normalization and trimming', () => {
    expect(sameAddAgentProxy(null, { mode: 'follow' })).toBe(true)
    expect(sameAddAgentProxy({ mode: 'direct' }, { mode: 'direct' })).toBe(true)
    expect(sameAddAgentProxy({ mode: 'direct' }, null)).toBe(false)
    expect(
      sameAddAgentProxy(
        { mode: 'custom', url: ' http://127.0.0.1:7890 ', noProxy: ' localhost ' },
        { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: 'localhost' },
      ),
    ).toBe(true)
    expect(
      sameAddAgentProxy(
        { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '' },
        { mode: 'custom', url: 'http://127.0.0.1:7891', noProxy: '' },
      ),
    ).toBe(false)
  })

  it('checks identity equality across host, harness, name, folder, and shared config', () => {
    const base = makePlan().identity
    expect(isSameAddAgentIdentity(base, { ...base })).toBe(true)
    expect(isSameAddAgentIdentity(base, { ...base, hostId: 'h2' })).toBe(false)
    expect(isSameAddAgentIdentity(base, { ...base, harnessId: 'codex' })).toBe(false)
    expect(isSameAddAgentIdentity(base, { ...base, name: 'Personal' })).toBe(false)
    expect(isSameAddAgentIdentity(base, { ...base, folder: 'existing' })).toBe(false)
    expect(isSameAddAgentIdentity(base, { ...base, agySharedConfig: true })).toBe(false)
  })
})
