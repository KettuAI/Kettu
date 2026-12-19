import { describe, expect, it } from 'vitest'
import {
  clampModelMentionMode,
  countModelMentionTokens,
  findModelMentionTokens,
  isModelMentionRef,
  matchModelMentionCandidates,
  MODEL_MENTION_LIMIT,
  modelMentionToken,
  referencedModelMentions,
  resolveTargetAgentModes,
  serializeModelMentionsPrompt,
  splitModelMentionsPrompt,
  type ModelMentionCandidate,
  type ModelMentionRef,
} from './model-mentions'
import type { ConfigOption } from './thread'

const CLAUDE_REF: ModelMentionRef = {
  kind: 'model',
  id: 'm1',
  agentId: 'claude-code',
  agentName: 'Claude Code',
  harnessId: 'claude-code',
  modelId: 'claude-opus-5-5',
  modelName: 'Claude Opus 5.5',
  effort: 'high',
  effortLabel: 'High',
  mode: 'acceptEdits',
  modeLabel: 'Auto edits',
}

const CODEX_REF: ModelMentionRef = {
  kind: 'model',
  id: 'm2',
  agentId: 'codex',
  agentName: 'Codex',
  harnessId: 'codex',
  modelId: 'gpt-5.4',
  modelName: 'GPT-5.4',
  effort: 'xhigh',
  effortLabel: 'XHigh',
  mode: 'full-access',
  modeLabel: 'Full access',
}

const PROVIDER_REF: ModelMentionRef = {
  kind: 'model',
  id: 'm3',
  agentId: 'antigravity~skauto',
  agentName: 'SkAuto',
  harnessId: 'antigravity',
  modelId: 'provider:prov-oneapi:claude-opus-5-5',
  modelName: 'Claude Opus 5.5',
  effort: 'medium',
  effortLabel: 'Medium',
  providerId: 'prov-oneapi',
  providerName: 'OneAPI',
}

describe('model-mentions', () => {
  it('validates ModelMentionRef guards strictly', () => {
    expect(isModelMentionRef(CLAUDE_REF)).toBe(true)
    expect(isModelMentionRef(PROVIDER_REF)).toBe(true)
    expect(isModelMentionRef({ ...CLAUDE_REF, id: 'bad id' })).toBe(false)
    expect(isModelMentionRef({ ...CLAUDE_REF, agentId: '' })).toBe(false)
    expect(isModelMentionRef({ ...CLAUDE_REF, modelId: '' })).toBe(false)
    expect(isModelMentionRef(null)).toBe(false)
  })

  it('finds and counts inline tokens and respects MODEL_MENTION_LIMIT', () => {
    const refs = Array.from({ length: 10 }, (_, i) => ({
      ...CLAUDE_REF,
      id: `m${i + 1}`,
      modelId: `model-${i + 1}`,
    }))
    const text = refs.map((r) => modelMentionToken(r.id)).join(' ')
    const byId = new Map(refs.map((r) => [r.id, r]))
    expect(findModelMentionTokens(text, (id) => byId.get(id) ?? null)).toHaveLength(10)
    expect(countModelMentionTokens(text, (id) => byId.get(id) ?? null)).toBe(10)
    expect(referencedModelMentions(text, refs)).toHaveLength(MODEL_MENTION_LIMIT)
  })

  it('clamps permission mode against session ceiling', () => {
    const allowed = [
      { id: 'plan', name: 'Plan' },
      { id: 'acceptEdits', name: 'Auto edits' },
    ]
    const inherited = { id: 'acceptEdits', name: 'Auto edits' }

    expect(clampModelMentionMode('plan', allowed, inherited)).toEqual({ id: 'plan', name: 'Plan' })
    expect(clampModelMentionMode('full-access', allowed, inherited)).toEqual(inherited)
    expect(clampModelMentionMode(null, allowed, inherited)).toEqual(inherited)
    expect(clampModelMentionMode('full-access', [], inherited)).toBeNull()
  })

  it('serializes single and multi-harness assignments and round-trips losslessly', () => {
    const input = `Please let ${modelMentionToken('m1')} review the backend and ${modelMentionToken('m2')} build the UI.`
    const serialized = serializeModelMentionsPrompt(input, [CLAUDE_REF, CODEX_REF])

    expect(serialized).toContain('[@Claude Code · Claude Opus 5.5 High · Auto edits]')
    expect(serialized).toContain('[@Codex · GPT-5.4 XHigh · Full access]')
    expect(serialized).toContain('`agent`: `claude-code`')
    expect(serialized).toContain('`model`: `claude-opus-5-5`')
    expect(serialized).toContain('`effort`: `high`')
    expect(serialized).toContain('`mode`: `acceptEdits`')
    expect(serialized).toContain('`agent`: `codex`')
    expect(serialized).toContain('`mode`: `full-access`')

    const parsed = splitModelMentionsPrompt(serialized)
    expect(parsed).not.toBeNull()
    expect(parsed!.models).toHaveLength(2)
    expect(parsed!.models[0]).toMatchObject({
      agentId: 'claude-code',
      agentName: 'Claude Code',
      modelId: 'claude-opus-5-5',
      modelName: 'Claude Opus 5.5',
      effort: 'high',
      effortLabel: 'High',
      mode: 'acceptEdits',
      modeLabel: 'Auto edits',
    })
    expect(parsed!.models[1]).toMatchObject({
      agentId: 'codex',
      agentName: 'Codex',
      modelId: 'gpt-5.4',
      modelName: 'GPT-5.4',
      effort: 'xhigh',
      mode: 'full-access',
    })
    expect(parsed!.text).toBe(
      `Please let ${modelMentionToken('m1')} review the backend and ${modelMentionToken('m2')} build the UI.`,
    )
  })

  it('omits permission mode in Bot chats when includeMode is false', () => {
    const input = `Hand off to ${modelMentionToken('m1')}`
    const serialized = serializeModelMentionsPrompt(input, [CLAUDE_REF], { includeMode: false })
    expect(serialized).not.toContain('`mode`')
    expect(serialized).not.toContain('Auto edits')

    const parsed = splitModelMentionsPrompt(serialized)
    expect(parsed).not.toBeNull()
    expect(parsed!.models[0]?.mode).toBeUndefined()
    expect(parsed!.text).toBe(`Hand off to ${modelMentionToken('m1')}`)
  })

  it('disambiguates identical display labels with distinct backend model ids during round-trip', () => {
    const refA: ModelMentionRef = { ...PROVIDER_REF, id: 'a1', modelId: 'claude-opus-5-5' }
    const refB: ModelMentionRef = {
      ...PROVIDER_REF,
      id: 'b1',
      modelId: 'provider:prov-oneapi:claude-opus-5-5',
    }
    const serialized = serializeModelMentionsPrompt(
      `Compare ${modelMentionToken('a1')} vs ${modelMentionToken('b1')}`,
      [refA, refB],
      { includeMode: false },
    )
    const parsed = splitModelMentionsPrompt(serialized)
    expect(parsed).not.toBeNull()
    expect(parsed!.models).toHaveLength(2)
    expect(parsed!.models[0]?.modelId).toBe('claude-opus-5-5')
    expect(parsed!.models[1]?.modelId).toBe('provider:prov-oneapi:claude-opus-5-5')
    expect(parsed!.text).toBe(`Compare ${modelMentionToken('m1')} vs ${modelMentionToken('m2')}`)
  })

  it('returns null from splitModelMentionsPrompt for ordinary user messages', () => {
    expect(splitModelMentionsPrompt('Just a normal message [@foo]')).toBeNull()
  })

  it('matches non-empty keywords with 1 row per agent × model and flags duplicate model names', () => {
    const candidates: ModelMentionCandidate[] = [
      {
        agentId: 'claude-code',
        agentName: 'Claude Code',
        harnessId: 'claude-code',
        harnessName: 'Claude Code',
        modelId: 'claude-opus-5-5',
        modelName: 'Claude Opus 5.5',
        defaultEffort: 'high',
        defaultEffortLabel: 'High',
      },
      // Duplicate `(agentId, modelId)` entry should be deduplicated
      {
        agentId: 'claude-code',
        agentName: 'Claude Code',
        harnessId: 'claude-code',
        harnessName: 'Claude Code',
        modelId: 'claude-opus-5-5',
        modelName: 'Claude Opus 5.5',
        defaultEffort: 'low',
        defaultEffortLabel: 'Low',
      },
      {
        agentId: 'antigravity~skauto',
        agentName: 'SkAuto',
        harnessId: 'antigravity',
        harnessName: 'Antigravity',
        modelId: 'claude-opus-5-5',
        modelName: 'Claude Opus 5.5',
        defaultEffort: 'high',
        defaultEffortLabel: 'High',
      },
      {
        agentId: 'codex',
        agentName: 'Codex',
        harnessId: 'codex',
        harnessName: 'Codex',
        modelId: 'gpt-5.4',
        modelName: 'GPT-5.4',
      },
    ]

    expect(matchModelMentionCandidates(candidates, '')).toEqual([])
    const opusHits = matchModelMentionCandidates(candidates, 'opus')
    expect(opusHits).toHaveLength(2)
    expect(opusHits.every((hit) => hit.disambiguate)).toBe(true)

    const codexHits = matchModelMentionCandidates(candidates, 'codex')
    expect(codexHits).toHaveLength(1)
    expect(codexHits[0]?.modelId).toBe('gpt-5.4')
    expect(codexHits[0]?.disambiguate).toBe(false)
  })

  it('derives cross-harness permission mode ceiling and prefers authoritative delegate rows', () => {
    const codexConfig: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'agent',
        choices: [
          { value: 'read-only', name: 'Read only' },
          { value: 'workspace-write', name: 'Workspace write' },
          { value: 'agent', name: 'Agent' },
          { value: 'agent-full-access', name: 'Full access' },
        ],
      },
    ]
    const parentConfig: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Permission Mode',
        category: 'mode',
        type: 'select',
        value: 'acceptEdits',
        choices: [
          { value: 'plan', name: 'Plan' },
          { value: 'acceptEdits', name: 'Auto edits' },
          { value: 'bypassPermissions', name: 'Full access' },
        ],
      },
    ]

    const derived = resolveTargetAgentModes({
      targetAgentId: 'codex',
      targetConfig: codexConfig,
      parentAgentId: 'claude-code',
      parentConfig,
    })
    expect(derived.allModes.map((m) => m.id)).toEqual([
      'read-only',
      'workspace-write',
      'agent',
      'agent-full-access',
    ])
    expect(derived.allowedModes.map((m) => m.id)).toEqual(['read-only', 'workspace-write'])
    expect(derived.inheritedMode?.id).toBe('workspace-write')

    const authoritative = resolveTargetAgentModes({
      targetAgentId: 'codex',
      targetConfig: codexConfig,
      delegateRow: {
        modes: [{ id: 'read-only', name: 'Read only' }],
        inheritedMode: { id: 'read-only', name: 'Read only' },
      },
      parentAgentId: 'claude-code',
      parentConfig,
    })
    expect(authoritative.allowedModes.map((m) => m.id)).toEqual(['read-only'])
    expect(authoritative.inheritedMode?.id).toBe('read-only')
  })
})
