import { describe, expect, it } from 'vitest'
import { ANTIGRAVITY_FULL_ACCESS } from './agents'
import type { ConfigOption } from './thread'
import { effectiveModeOf, resolveInheritedParentMode } from './permission-modes'

const modeSelect = (value: string, choices: string[], id = 'mode'): ConfigOption => ({
  id,
  name: 'Mode',
  category: 'mode',
  type: 'select',
  value,
  choices: choices.map((c) => ({ value: c, name: c })),
})

const collabSelect = (value: string): ConfigOption => ({
  id: 'collaboration_mode',
  name: 'Collaboration',
  category: 'other',
  type: 'select',
  value,
  choices: [
    { value: 'default', name: 'Default' },
    { value: 'plan', name: 'Plan' },
  ],
})

const CLAUDE_CHOICES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']
const CODEX_CHOICES = ['read-only', 'workspace-write', 'agent', 'agent-full-access']
const AGY_CHOICES = ['default', 'accept-edits', 'auto', 'plan', ANTIGRAVITY_FULL_ACCESS]
const DSH_CHOICES = ['plan', 'read-only', 'workspace-write', 'danger-full-access']

describe('permission mode inheritance mapping', () => {
  it('inherits exact modes within the same ranked harness and clamps when unavailable', () => {
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'claude-code',
        parentConfig: [modeSelect('bypassPermissions', CLAUDE_CHOICES)],
        targetAgentId: 'claude-code',
        targetConfig: [modeSelect('default', CLAUDE_CHOICES)],
      }),
    ).toEqual({ optionId: 'mode', value: 'bypassPermissions' })

    // Added agent of the same harness preserves the parent mode as well.
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'claude-code',
        parentConfig: [modeSelect('acceptEdits', CLAUDE_CHOICES)],
        targetAgentId: 'claude-code~work',
        targetConfig: [modeSelect('default', CLAUDE_CHOICES)],
      }),
    ).toEqual({ optionId: 'mode', value: 'acceptEdits' })

    // When Full access is unavailable on the host, clamp down to the widest safe non-full mode.
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'claude-code',
        parentConfig: [modeSelect('bypassPermissions', CLAUDE_CHOICES)],
        targetAgentId: 'claude-code',
        targetConfig: [modeSelect('default', ['default', 'acceptEdits', 'plan', 'auto'])],
        allowFullAccess: false,
      }),
    ).toEqual({ optionId: 'mode', value: 'auto' })

    // When target config omits the parent's exact mode (e.g. auto), clamp down without widening.
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'claude-code',
        parentConfig: [modeSelect('auto', CLAUDE_CHOICES)],
        targetAgentId: 'claude-code',
        targetConfig: [modeSelect('default', ['default', 'acceptEdits', 'bypassPermissions'])],
      }),
    ).toEqual({ optionId: 'mode', value: 'acceptEdits' })

    // Unknown parent mode on a ranked harness fails closed to rank 1.
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'claude-code',
        parentConfig: [modeSelect('future-unknown-mode', ['future-unknown-mode'])],
        targetAgentId: 'claude-code',
        targetConfig: [modeSelect('default', CLAUDE_CHOICES)],
      }),
    ).toEqual({ optionId: 'mode', value: 'default' })
  })

  it('maps cross-harness parent modes without ever widening beyond the parent rank', () => {
    // Full access (rank 4) propagates across all ranked harnesses.
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'claude-code',
        parentConfig: [modeSelect('bypassPermissions', CLAUDE_CHOICES)],
        targetAgentId: 'codex',
        targetConfig: [modeSelect('agent', CODEX_CHOICES)],
      }),
    ).toEqual({ optionId: 'mode', value: 'agent-full-access' })
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'claude-code',
        parentConfig: [modeSelect('bypassPermissions', CLAUDE_CHOICES)],
        targetAgentId: 'antigravity',
        targetConfig: [modeSelect('default', AGY_CHOICES)],
      }),
    ).toEqual({ optionId: 'mode', value: ANTIGRAVITY_FULL_ACCESS })
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'codex',
        parentConfig: [modeSelect('agent-full-access', CODEX_CHOICES)],
        targetAgentId: 'deepseek',
        targetConfig: [modeSelect('workspace-write', DSH_CHOICES)],
      }),
    ).toEqual({ optionId: 'mode', value: 'danger-full-access' })

    // Rank 3 (auto) clamps to rank 2 (workspace-write) on DeepSeek rather than widening to rank 4.
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'claude-code',
        parentConfig: [modeSelect('auto', CLAUDE_CHOICES)],
        targetAgentId: 'deepseek',
        targetConfig: [modeSelect('workspace-write', DSH_CHOICES)],
      }),
    ).toEqual({ optionId: 'mode', value: 'workspace-write' })

    // Rank 2 maps cleanly across harnesses.
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'claude-code',
        parentConfig: [modeSelect('acceptEdits', CLAUDE_CHOICES)],
        targetAgentId: 'codex',
        targetConfig: [modeSelect('agent', CODEX_CHOICES)],
      }),
    ).toEqual({ optionId: 'mode', value: 'workspace-write' })

    // Codex collaboration plan mode reduces effective permissions to rank 1 for both same and cross harness.
    const codexPlanning = [modeSelect('agent', CODEX_CHOICES), collabSelect('plan')]
    expect(effectiveModeOf('codex', codexPlanning)).toEqual({
      optionId: 'mode',
      value: 'agent',
      planning: true,
    })
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'codex',
        parentConfig: codexPlanning,
        targetAgentId: 'codex',
        targetConfig: [modeSelect('agent', CODEX_CHOICES)],
      }),
    ).toEqual({ optionId: 'mode', value: 'read-only' })
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'codex',
        parentConfig: codexPlanning,
        targetAgentId: 'claude-code',
        targetConfig: [modeSelect('default', CLAUDE_CHOICES)],
      }),
    ).toEqual({ optionId: 'mode', value: 'default' })
  })

  it('handles unranked harnesses and missing parent modes safely without crashing', () => {
    // Same unranked harness preserves exact mode when supported by the target.
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'opencode',
        parentConfig: [modeSelect('build', ['plan', 'build'])],
        targetAgentId: 'opencode',
        targetConfig: [modeSelect('plan', ['plan', 'build'])],
      }),
    ).toEqual({ optionId: 'mode', value: 'build' })

    // Same unranked harness returns null if the target no longer offers that mode.
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'opencode',
        parentConfig: [modeSelect('removed', ['removed'])],
        targetAgentId: 'opencode',
        targetConfig: [modeSelect('plan', ['plan', 'build'])],
      }),
    ).toBeNull()

    // Cross-harness involving an unranked harness returns null gracefully.
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'opencode',
        parentConfig: [modeSelect('build', ['plan', 'build'])],
        targetAgentId: 'claude-code',
        targetConfig: [modeSelect('default', CLAUDE_CHOICES)],
      }),
    ).toBeNull()
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'claude-code',
        parentConfig: [modeSelect('bypassPermissions', CLAUDE_CHOICES)],
        targetAgentId: 'opencode',
        targetConfig: [modeSelect('plan', ['plan', 'build'])],
      }),
    ).toBeNull()

    // Missing parent config returns null so target defaults apply.
    expect(
      resolveInheritedParentMode({
        parentAgentId: 'claude-code',
        parentConfig: [],
        targetAgentId: 'codex',
      }),
    ).toBeNull()
  })
})
