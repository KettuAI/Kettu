import { describe, expect, it } from 'vitest'
import { isFullAccessMode } from '@shared/agents'
import {
  defaultMode,
  FULL_ACCESS_RANK,
  fullAccessModeId,
  inheritedMode,
  isSafeUnrankedMode,
  isUnrankedFullAccessMode,
  matchUnrankedMode,
  modeLabel,
  modeRank,
  normalizeModeAlias,
  resolveStartedScope,
  safeUnrankedModeFrom,
  startableModes,
  startedCeiling,
  startedMode,
  starterRank,
  unrankedCeiling,
  unrankedModeAllowed,
  type ModeRank,
  type RankedHarness,
  type StartedScope,
} from './started-mode'

// The mode a started session gets when the starter asks for none:
// - In cross-scope (the default), its agent's start mode or own value, held to the ceiling.
// - In same-scope with a ranked starter, the parent's current effective permission tier directly.
function started(
  starter: { harness: RankedHarness; mode: string; planning?: boolean },
  agent: { harness: RankedHarness; mode: string | null },
  wanted?: string,
  scope: StartedScope = 'cross-scope',
): string {
  const rank = starterRank(starter.harness, starter.mode, starter.planning ?? false)
  const ceiling = startedCeiling(rank, agent.harness, agent.mode, scope)
  const fallback =
    scope === 'same-scope' && rank !== null
      ? inheritedMode(agent.harness, ceiling)
      : (agent.mode ?? defaultMode(agent.harness))
  return startedMode(agent.harness, wanted ?? fallback, ceiling)
}

describe('the mode of a started session', () => {
  it('follows a Claude Code starter down for a Codex session in Auto review', () => {
    const codex = { harness: 'codex', mode: 'agent' } as const
    expect(started({ harness: 'claude-code', mode: 'auto' }, codex)).toBe('agent')
    expect(started({ harness: 'claude-code', mode: 'acceptEdits' }, codex)).toBe('workspace-write')
    expect(started({ harness: 'claude-code', mode: 'default' }, codex)).toBe('read-only')
  })

  it('holds a session to its agent start mode however wide the starter is', () => {
    const codex = { harness: 'codex', mode: 'read-only' } as const
    expect(started({ harness: 'claude-code', mode: 'auto' }, codex)).toBe('read-only')
    expect(started({ harness: 'claude-code', mode: 'auto' }, codex, 'agent')).toBe('read-only')
  })

  it('never gives full access, even when the agent and the starter have it', () => {
    const claude = { harness: 'claude-code', mode: 'bypassPermissions' } as const
    expect(started({ harness: 'claude-code', mode: 'bypassPermissions' }, claude)).toBe('auto')
    const codex = { harness: 'codex', mode: 'agent' } as const
    expect(started({ harness: 'codex', mode: 'agent-full-access' }, codex)).toBe('agent')
    expect(started({ harness: 'claude-code', mode: 'auto' }, codex, 'agent-full-access')).toBe(
      'agent',
    )
    const dsh = { harness: 'deepseek', mode: 'danger-full-access' } as const
    expect(started({ harness: 'claude-code', mode: 'auto' }, dsh)).toBe('workspace-write')
    const agy = { harness: 'antigravity', mode: 'auto' } as const
    expect(started({ harness: 'antigravity', mode: 'dangerously-skip-permissions' }, agy)).toBe(
      'auto',
    )
    expect(
      started({ harness: 'claude-code', mode: 'auto' }, agy, 'dangerously-skip-permissions'),
    ).toBe('auto')
  })

  it("ranks agy's modes, with Kettu's full access over agy's flag as the widest", () => {
    expect(isFullAccessMode('dangerously-skip-permissions')).toBe(true)
    const ranks = ['default', 'plan', 'accept-edits', 'auto', 'dangerously-skip-permissions'].map(
      (mode) => modeRank('antigravity', mode),
    )
    expect(ranks).toEqual([1, 1, 2, 3, 4])
    expect(defaultMode('antigravity')).toBe('default')
    expect(startableModes('antigravity', 3)).toEqual(['default', 'accept-edits', 'auto'])
    // agy starts in Default, so a session it is given starts there whatever the starter's mode.
    const agy = { harness: 'antigravity', mode: 'default' } as const
    expect(started({ harness: 'claude-code', mode: 'auto' }, agy)).toBe('default')
    const codex = { harness: 'codex', mode: 'agent' } as const
    expect(started({ harness: 'antigravity', mode: 'accept-edits' }, codex)).toBe('workspace-write')
    expect(started({ harness: 'antigravity', mode: 'plan' }, codex)).toBe('read-only')
  })

  it('为 Grok 权限模式正确分级、归一化别名并输出英文标签', () => {
    const ranks = ['default', 'plan', 'auto', 'bypassPermissions'].map((mode) =>
      modeRank('grok', mode),
    )
    expect(ranks).toEqual([1, 1, 3, 4])
    expect(defaultMode('grok')).toBe('default')
    expect(fullAccessModeId('grok')).toBe('bypassPermissions')
    expect(normalizeModeAlias('grok', 'always-approve')).toBe('bypassPermissions')
    expect(normalizeModeAlias('grok', 'full-access')).toBe('bypassPermissions')
    expect(startableModes('grok', 3)).toEqual(['default', 'auto'])
    expect(startableModes('grok', 4)).toEqual(['default', 'auto', 'bypassPermissions'])
    expect(modeLabel('grok', 'bypassPermissions').name).toBe('Full access')
    // 跨范围不允许继承 Full access，封顶到 Auto。
    const grok = { harness: 'grok', mode: 'bypassPermissions' } as const
    expect(started({ harness: 'grok', mode: 'bypassPermissions' }, grok)).toBe('auto')
    // 同范围继承允许 Full access。
    expect(
      started({ harness: 'grok', mode: 'bypassPermissions' }, grok, undefined, 'same-scope'),
    ).toBe('bypassPermissions')
  })

  it('counts planning and modes it does not know as asking', () => {
    const codex = { harness: 'codex', mode: 'agent' } as const
    expect(started({ harness: 'claude-code', mode: 'plan' }, codex)).toBe('read-only')
    expect(started({ harness: 'codex', mode: 'agent', planning: true }, codex)).toBe('read-only')
    expect(started({ harness: 'claude-code', mode: 'someNewMode' }, codex)).toBe('read-only')
    const claude = { harness: 'claude-code', mode: 'someNewMode' } as const
    expect(started({ harness: 'claude-code', mode: 'auto' }, claude)).toBe('default')
  })

  it('never picks a plan mode', () => {
    const claude = { harness: 'claude-code', mode: 'plan' } as const
    expect(started({ harness: 'claude-code', mode: 'auto' }, claude)).toBe('default')
    const dsh = { harness: 'deepseek', mode: 'workspace-write' } as const
    expect(started({ harness: 'claude-code', mode: 'auto' }, dsh, 'plan')).toBe('read-only')
    for (const harness of [
      'claude-code',
      'codex',
      'deepseek',
      'antigravity',
      'pi',
      'omp',
    ] as const) {
      for (const ceiling of [1, 2, 3] as ModeRank[]) {
        expect(startableModes(harness, ceiling)).not.toContain('plan')
      }
    }
  })

  it('gives a narrower mode the starter asks for and lowers a wider one', () => {
    const codex = { harness: 'codex', mode: 'agent' } as const
    expect(started({ harness: 'claude-code', mode: 'auto' }, codex, 'read-only')).toBe('read-only')
    expect(started({ harness: 'claude-code', mode: 'acceptEdits' }, codex, 'agent')).toBe(
      'workspace-write',
    )
  })

  it('leaves agents whose modes it cannot rank uncapped', () => {
    expect(starterRank('opencode', 'build', false)).toBeNull()
    const codex = { harness: 'codex', mode: 'agent' } as const
    expect(startedCeiling(null, codex.harness, codex.mode)).toBe(3)
  })

  it('offers no mode above the ceiling and none with full access', () => {
    expect(startableModes('claude-code', 3)).toEqual(['default', 'acceptEdits', 'auto'])
    expect(startableModes('codex', 2)).toEqual(['read-only', 'workspace-write'])
    expect(startableModes('deepseek', 3)).toEqual(['read-only', 'workspace-write'])
  })

  it('uses each ranked harness built-in default when agentMode is null instead of widening to 3', () => {
    expect(defaultMode('claude-code')).toBe('default')
    expect(defaultMode('codex')).toBe('agent')
    expect(defaultMode('deepseek')).toBe('workspace-write')
    expect(defaultMode('antigravity')).toBe('default')
    expect(defaultMode('pi')).toBe('auto')
    expect(defaultMode('omp')).toBe('auto')

    // With no explicit Settings > Agents start mode or resolved override, null falls back to each
    // harness's own built-in default so list_agents never promises wider modes than start_session.
    expect(startedCeiling(4, 'claude-code', null)).toBe(1)
    expect(startedCeiling(3, 'claude-code', null)).toBe(1)
    expect(startedCeiling(4, 'antigravity', null)).toBe(1)
    expect(startedCeiling(4, 'deepseek', null)).toBe(2)
    expect(startedCeiling(4, 'codex', null)).toBe(3)
    expect(startedCeiling(2, 'codex', null)).toBe(2)
    expect(startedCeiling(4, 'pi', null)).toBe(3)
    expect(startedCeiling(2, 'pi', null)).toBe(2)
    expect(startedCeiling(4, 'omp', null)).toBe(3)
    expect(startedCeiling(2, 'omp', null)).toBe(2)

    // Explicit resolved defaults (such as Claude Code permissions.defaultMode) raise the ceiling
    // up to STARTED_MAX (never full access), while staying bounded by the starter's rank.
    expect(startedCeiling(3, 'claude-code', 'acceptEdits')).toBe(2)
    expect(startedCeiling(3, 'claude-code', 'auto')).toBe(3)
    expect(startedCeiling(4, 'claude-code', 'bypassPermissions')).toBe(3)
    expect(startedCeiling(2, 'claude-code', 'auto')).toBe(2)
    expect(startedCeiling(3, 'claude-code', 'plan')).toBe(1)
    expect(startedCeiling(3, 'claude-code', 'dontAsk')).toBe(1)
  })

  it('keeps unranked harnesses uncapped as starters while ranking all ranked harnesses consistently', () => {
    for (const harness of ['opencode', 'gemini', 'cursor'] as const) {
      expect(starterRank(harness, 'default', false)).toBeNull()
    }
    expect(starterRank('pi', 'plan', false)).toBe(1)
    expect(starterRank('pi', 'auto', false)).toBe(3)
    expect(starterRank('pi', 'full-access', false)).toBe(4)
    expect(startableModes('pi', 3)).toEqual(['default', 'accept-edits', 'auto'])
    expect(startableModes('pi', 4)).toEqual(['default', 'accept-edits', 'auto', 'full-access'])
    expect(starterRank('omp', 'plan', false)).toBe(1)
    expect(starterRank('omp', 'auto', false)).toBe(3)
    expect(starterRank('omp', 'full-access', false)).toBe(4)
    expect(startableModes('omp', 3)).toEqual(['default', 'auto'])
    expect(startableModes('omp', 4)).toEqual(['default', 'auto', 'full-access'])
    expect(modeLabel('omp', 'full-access').name).toBe('Full access')
    expect(startedMode('pi', 'full-access', startedCeiling(4, 'pi', null))).toBe('auto')
    expect(startedMode('claude-code', 'auto', startedCeiling(3, 'claude-code', null))).toBe(
      'default',
    )
    expect(
      startedMode('claude-code', 'acceptEdits', startedCeiling(3, 'claude-code', 'acceptEdits')),
    ).toBe('acceptEdits')
    expect(startedMode('deepseek', 'danger-full-access', startedCeiling(4, 'deepseek', null))).toBe(
      'workspace-write',
    )
  })

  it('inherits the parent effective permission rank (including Full access) under same-scope across harnesses', () => {
    // Full access parent -> every ranked target harness inherits Full access by default even when
    // the target agent's own default or Settings > Agents start mode is narrower.
    expect(
      started(
        { harness: 'claude-code', mode: 'bypassPermissions' },
        { harness: 'claude-code', mode: 'default' },
        undefined,
        'same-scope',
      ),
    ).toBe('bypassPermissions')
    expect(
      started(
        { harness: 'claude-code', mode: 'bypassPermissions' },
        { harness: 'codex', mode: 'read-only' },
        undefined,
        'same-scope',
      ),
    ).toBe('agent-full-access')
    expect(
      started(
        { harness: 'claude-code', mode: 'bypassPermissions' },
        { harness: 'antigravity', mode: 'default' },
        undefined,
        'same-scope',
      ),
    ).toBe('dangerously-skip-permissions')
    expect(
      started(
        { harness: 'claude-code', mode: 'bypassPermissions' },
        { harness: 'deepseek', mode: 'read-only' },
        undefined,
        'same-scope',
      ),
    ).toBe('danger-full-access')
    expect(
      started(
        { harness: 'claude-code', mode: 'bypassPermissions' },
        { harness: 'pi', mode: 'default' },
        undefined,
        'same-scope',
      ),
    ).toBe('full-access')

    // Reverse cross-harness: Antigravity Full access parent -> Claude Code & Codex Full access.
    expect(
      started(
        { harness: 'antigravity', mode: 'dangerously-skip-permissions' },
        { harness: 'claude-code', mode: null },
        undefined,
        'same-scope',
      ),
    ).toBe('bypassPermissions')
    expect(
      started(
        { harness: 'codex', mode: 'agent-full-access' },
        { harness: 'antigravity', mode: null },
        undefined,
        'same-scope',
      ),
    ).toBe('dangerously-skip-permissions')

    // Lower parent modes map cleanly without escalating, and explicit narrower choices are honored.
    expect(
      started(
        { harness: 'claude-code', mode: 'auto' },
        { harness: 'deepseek', mode: null },
        undefined,
        'same-scope',
      ),
    ).toBe('workspace-write')
    expect(
      started(
        { harness: 'claude-code', mode: 'acceptEdits' },
        { harness: 'codex', mode: 'agent-full-access' },
        'agent-full-access',
        'same-scope',
      ),
    ).toBe('workspace-write')
    expect(
      started(
        { harness: 'claude-code', mode: 'bypassPermissions' },
        { harness: 'codex', mode: 'agent' },
        'read-only',
        'same-scope',
      ),
    ).toBe('read-only')
    expect(
      started(
        { harness: 'claude-code', mode: 'bypassPermissions' },
        { harness: 'antigravity', mode: 'default' },
        'auto',
        'same-scope',
      ),
    ).toBe('auto')
  })

  it('allows Full access for same-scope unranked owner starters, caps cross-scope and allowFullAccess=false', () => {
    expect(startedCeiling(null, 'claude-code', 'bypassPermissions', 'same-scope')).toBe(4)
    expect(startedCeiling(null, 'codex', 'agent-full-access', 'same-scope')).toBe(4)
    expect(startedCeiling(null, 'claude-code', 'bypassPermissions', 'cross-scope')).toBe(3)
    expect(startedCeiling(null, 'codex', 'agent-full-access', 'cross-scope')).toBe(3)
    expect(startableModes('claude-code', FULL_ACCESS_RANK, { allowFullAccess: false })).toEqual([
      'default',
      'acceptEdits',
      'auto',
    ])
    expect(
      startedMode('claude-code', 'bypassPermissions', FULL_ACCESS_RANK, { allowFullAccess: false }),
    ).toBe('auto')
    expect(inheritedMode('antigravity', FULL_ACCESS_RANK, { allowFullAccess: false })).toBe('auto')
  })

  it('resolves same-scope only when parent, host, and project identities all verify and match', () => {
    const same = (a: string, b: string) => a === b
    expect(
      resolveStartedScope(
        {
          verifiedParent: true,
          parentHostId: 'host-a',
          targetHostId: 'host-a',
          parentProject: '/repo',
          targetProject: '/repo',
        },
        same,
      ),
    ).toBe('same-scope')
    // Cross-project fails closed.
    expect(
      resolveStartedScope(
        {
          verifiedParent: true,
          parentHostId: 'host-a',
          targetHostId: 'host-a',
          parentProject: '/repo',
          targetProject: '/other-repo',
        },
        same,
      ),
    ).toBe('cross-scope')
    // Cross-host fails closed even for identical path strings.
    expect(
      resolveStartedScope(
        {
          verifiedParent: true,
          parentHostId: 'host-a',
          targetHostId: 'host-b',
          parentProject: '/repo',
          targetProject: '/repo',
        },
        same,
      ),
    ).toBe('cross-scope')
    // Unverified parent or missing identities fail closed.
    expect(
      resolveStartedScope(
        {
          verifiedParent: false,
          parentHostId: 'host-a',
          targetHostId: 'host-a',
          parentProject: '/repo',
          targetProject: '/repo',
        },
        same,
      ),
    ).toBe('cross-scope')
    expect(
      resolveStartedScope(
        {
          verifiedParent: true,
          parentHostId: null,
          targetHostId: 'host-a',
          parentProject: '/repo',
          targetProject: '/repo',
        },
        same,
      ),
    ).toBe('cross-scope')
  })

  it('enforces unranked ceiling and mode classification across same-scope and cross-scope callers (#6374)', () => {
    expect(unrankedCeiling(4, 'same-scope')).toBe(4)
    expect(unrankedCeiling(null, 'same-scope')).toBe(4)
    expect(unrankedCeiling(3, 'same-scope')).toBe(3)
    expect(unrankedCeiling(2, 'same-scope')).toBe(2)
    expect(unrankedCeiling(1, 'same-scope')).toBe(1)
    expect(unrankedCeiling(4, 'cross-scope')).toBe(3)
    expect(unrankedCeiling(null, 'cross-scope')).toBe(3)
    expect(unrankedCeiling(1, 'cross-scope')).toBe(1)

    expect(isUnrankedFullAccessMode('yolo')).toBe(true)
    expect(isUnrankedFullAccessMode('YOLO')).toBe(true)
    expect(isUnrankedFullAccessMode('full-access')).toBe(true)
    expect(isUnrankedFullAccessMode('bypassPermissions')).toBe(true)
    expect(isUnrankedFullAccessMode('default')).toBe(false)

    expect(isSafeUnrankedMode('default')).toBe(true)
    expect(isSafeUnrankedMode('ask')).toBe(true)
    expect(isSafeUnrankedMode('read-only')).toBe(true)
    expect(isSafeUnrankedMode('plan')).toBe(true)
    expect(isSafeUnrankedMode('act')).toBe(false)
    expect(isSafeUnrankedMode('build')).toBe(false)
    expect(isSafeUnrankedMode('yolo')).toBe(false)

    // Restricted callers (rank 1..3) and cross-scope callers cannot request yolo/act/build/autoEdit.
    for (const ceiling of [1, 2, 3] as ModeRank[]) {
      expect(unrankedModeAllowed('yolo', ceiling)).toBe(false)
      expect(unrankedModeAllowed('act', ceiling)).toBe(false)
      expect(unrankedModeAllowed('build', ceiling)).toBe(false)
      expect(unrankedModeAllowed('autoEdit', ceiling)).toBe(false)
      expect(unrankedModeAllowed('full-access', ceiling)).toBe(false)
      expect(unrankedModeAllowed('default', ceiling)).toBe(true)
      expect(unrankedModeAllowed('ask', ceiling)).toBe(true)
      expect(unrankedModeAllowed('read-only', ceiling)).toBe(true)
      expect(unrankedModeAllowed('plan', ceiling)).toBe(true)
    }

    // Same-scope Full access / unranked owner callers (ceiling 4) may select any advertised mode.
    for (const mode of ['yolo', 'act', 'build', 'autoEdit', 'default', 'plan']) {
      expect(unrankedModeAllowed(mode, FULL_ACCESS_RANK)).toBe(true)
    }

    // Clamping prefers non-plan asking modes over plan and fails closed when none exist.
    expect(safeUnrankedModeFrom(['yolo', 'autoEdit', 'default', 'plan'])).toBe('default')
    expect(safeUnrankedModeFrom(['act', 'plan'])).toBe('plan')
    expect(safeUnrankedModeFrom(['build', 'plan'])).toBe('plan')
    expect(safeUnrankedModeFrom(['yolo', 'act'])).toBeNull()

    // Kimi Code (#13529): auto is Full access while yolo is Ask When Needed.
    expect(isUnrankedFullAccessMode('auto', 'kimi')).toBe(true)
    expect(isUnrankedFullAccessMode('yolo', 'kimi')).toBe(false)
    expect(isUnrankedFullAccessMode('yolo', 'zcode')).toBe(true)
    expect(unrankedModeAllowed('auto', 3, 'kimi')).toBe(false)
    expect(unrankedModeAllowed('yolo', 3, 'kimi')).toBe(false)
    expect(unrankedModeAllowed('default', 1, 'kimi')).toBe(true)

    // Cross-harness full-access alias matching for unranked harnesses (#13887).
    const opencodeModes = [
      { id: 'build', name: 'Build' },
      { id: 'plan', name: 'Plan' },
      { id: 'custom-agent', name: 'Custom' },
    ]
    expect(matchUnrankedMode(opencodeModes, 'full-access', 'opencode')?.id).toBe('build')
    expect(matchUnrankedMode(opencodeModes, 'plan', 'opencode')?.id).toBe('plan')
    expect(matchUnrankedMode(opencodeModes, 'unknown', 'opencode')).toBeUndefined()

    const clineModes = [
      { id: 'plan', name: 'Plan' },
      { id: 'act', name: 'Act' },
    ]
    expect(matchUnrankedMode(clineModes, 'full-access', 'cline')?.id).toBe('act')

    const geminiModes = [
      { id: 'default', name: 'Default' },
      { id: 'autoEdit', name: 'Auto edit' },
      { id: 'yolo', name: 'YOLO' },
      { id: 'plan', name: 'Plan' },
    ]
    expect(matchUnrankedMode(geminiModes, 'full-access', 'gemini')?.id).toBe('yolo')

    const kimiModes = [
      { id: 'default', name: 'Default' },
      { id: 'yolo', name: 'Ask When Needed' },
      { id: 'auto', name: 'Auto' },
      { id: 'plan', name: 'Plan' },
    ]
    expect(matchUnrankedMode(kimiModes, 'full-access', 'kimi')?.id).toBe('auto')

    const readOnlyOnly = [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
    ]
    expect(matchUnrankedMode(readOnlyOnly, 'full-access', 'opencode')).toBeUndefined()

    // Negative fail-closed cases: never mis-map non-full-access modes when full-access is absent.
    const kimiWithoutAuto = [
      { id: 'default', name: 'Default' },
      { id: 'yolo', name: 'Ask When Needed' },
      { id: 'plan', name: 'Plan' },
    ]
    expect(matchUnrankedMode(kimiWithoutAuto, 'full-access', 'kimi')).toBeUndefined()

    const geminiWithoutYolo = [
      { id: 'default', name: 'Default' },
      { id: 'autoEdit', name: 'Auto edit' },
      { id: 'plan', name: 'Plan' },
    ]
    expect(matchUnrankedMode(geminiWithoutYolo, 'full-access', 'gemini')).toBeUndefined()

    const unknownHarnessModes = [
      { id: 'default', name: 'Default' },
      { id: 'custom-write', name: 'Custom Write' },
      { id: 'plan', name: 'Plan' },
    ]
    expect(matchUnrankedMode(unknownHarnessModes, 'full-access', 'qwen')).toBeUndefined()
  })

  it('ranks Factory Droid autonomy_level modes without offering spec as startable or Full access (#12895)', () => {
    expect(defaultMode('droid')).toBe('normal')
    expect(fullAccessModeId('droid')).toBeNull()
    expect(
      ['spec', 'normal', 'auto-low', 'auto-medium', 'auto-high'].map((m) => modeRank('droid', m)),
    ).toEqual([1, 1, 2, 2, 3])
    expect(starterRank('droid', 'spec', true)).toBe(1)
    expect(starterRank('droid', 'auto-high', false)).toBe(3)
    expect(starterRank('droid', 'unknown', false)).toBe(1)
    expect(startableModes('droid', 1)).toEqual(['normal'])
    expect(startableModes('droid', 2)).toEqual(['normal', 'auto-low', 'auto-medium'])
    expect(startableModes('droid', 3)).toEqual(['normal', 'auto-low', 'auto-medium', 'auto-high'])
    expect(startableModes('droid', 4)).toEqual(['normal', 'auto-low', 'auto-medium', 'auto-high'])
    expect(modeLabel('droid', 'auto-high').name).toBe('Auto (High)')
    expect(modeLabel('droid', 'spec').name).toBe('Spec')
    expect(startedMode('droid', 'spec', 3)).toBe('normal')
    expect(startedMode('droid', 'full-access', 4)).toBe('normal')
    expect(startedMode('droid', 'auto', 3)).toBe('auto-high')
    expect(
      started(
        { harness: 'claude-code', mode: 'bypassPermissions' },
        { harness: 'droid', mode: 'normal' },
        undefined,
        'same-scope',
      ),
    ).toBe('auto-high')
  })
})
