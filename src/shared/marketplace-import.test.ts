import { describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/agents'
import type { AgentOwnSkill, MarketSkill } from '@shared/marketplace'
import type { McpDiscovery, McpDiscoveryRow } from '@shared/mcp-discovery'
import {
  buildAgentImportSummary,
  collectExternalSkills,
  createImportSelectionOverrides,
  deselectAllImportKeys,
  invertImportSelection,
  resolveImportSelection,
  selectAllImportKeys,
  toggleAllImportKeys,
  toggleImportKey,
} from './marketplace-import'

const AGENT_NAMES: Partial<Record<AgentId, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
}

function agentName(id: AgentId): string {
  return AGENT_NAMES[id] ?? id
}

function makeMcpRow(
  id: string,
  name: string,
  overrides: Partial<McpDiscoveryRow> = {},
): McpDiscoveryRow {
  return {
    id,
    name,
    spec: { type: 'stdio', command: 'npx', args: ['-y', name], env: [] },
    sources: [
      {
        id: `src-${id}`,
        name,
        path: `/Users/alice/.claude.json`,
        agentId: 'claude-code',
        keys: [],
      },
    ],
    differentKeys: [],
    existing: [],
    nameConflict: false,
    isNew: true,
    ...overrides,
  }
}

function makeOwnSkill(
  name: string,
  path: string,
  overrides: Partial<AgentOwnSkill> = {},
): AgentOwnSkill {
  return {
    agentId: 'claude-code',
    name,
    description: `Skill ${name}`,
    path,
    enabled: true,
    plugin: null,
    ...overrides,
  }
}

function makeKeptSkill(name: string): MarketSkill {
  return {
    id: `local:${name}`,
    name,
    description: `Kept ${name}`,
    source: 'local',
    origin: `/Users/alice/.kettu/skills/${name}`,
    version: null,
    agents: 'all',
    on: true,
  }
}

describe('marketplace agent import model & selection (#4706)', () => {
  it('filters plugin-owned and already-managed skills and merges duplicates by directory', () => {
    const own: AgentOwnSkill[] = [
      makeOwnSkill('plugin-skill', '/Users/alice/.claude/skills/plugin-skill/SKILL.md', {
        plugin: 'demo@market',
      }),
      makeOwnSkill('kept-skill', '/Users/alice/.claude/skills/kept-skill/SKILL.md'),
      makeOwnSkill('alpha', '/Users/alice/.agents/skills/alpha/SKILL.md', {
        agentId: 'claude-code',
      }),
      makeOwnSkill('alpha', '/Users/alice/.agents/skills/alpha/', { agentId: 'codex' }),
      makeOwnSkill('beta', '/Users/alice/.codex/skills/beta/SKILL.md', { agentId: 'codex' }),
    ]

    const skills = collectExternalSkills(own, [makeKeptSkill('kept-skill')])

    expect(skills.map((item) => item.name)).toEqual(['alpha', 'beta'])
    expect(skills[0]).toMatchObject({
      key: 'skill:/Users/alice/.agents/skills/alpha',
      folderShort: '~/.agents/skills',
      agents: ['claude-code', 'codex'],
    })
  })

  it('flags conflicting or duplicate MCP rows as needsReview and skips them in selection', () => {
    const discovery: McpDiscovery = {
      servers: [
        makeMcpRow('ok-1', 'github'),
        makeMcpRow('conflict-name', 'linear', { nameConflict: true }),
        makeMcpRow('diff-keys', 'sentry', { differentKeys: ['SENTRY_TOKEN'] }),
        makeMcpRow('dup-1', 'Postgres'),
        makeMcpRow('dup-2', 'postgres'),
      ],
      errors: [],
      notice: null,
    }
    const ownSkills: AgentOwnSkill[] = [
      makeOwnSkill('commit-helper', '/Users/alice/.claude/skills/commit-helper/SKILL.md'),
      makeOwnSkill('pr-review', '/Users/alice/.claude/skills/pr-review/SKILL.md'),
    ]

    const summary = buildAgentImportSummary(discovery, ownSkills, [], agentName, 'Project', 'en')

    expect(summary.mcp.map((item) => [item.row.id, item.needsReview])).toEqual([
      ['ok-1', false],
      ['conflict-name', true],
      ['diff-keys', true],
      ['dup-1', true],
      ['dup-2', true],
    ])

    const resolved = resolveImportSelection(summary, createImportSelectionOverrides())
    expect(resolved.selectableKeys).toEqual([
      'mcp:ok-1',
      'skill:/Users/alice/.claude/skills/commit-helper',
      'skill:/Users/alice/.claude/skills/pr-review',
    ])
    expect(resolved.selectableCount).toBe(3)
    expect(resolved.selectedCount).toBe(3)
    expect(resolved.allSelected).toBe(true)
    expect(resolved.showSelectionBar).toBe(true)
  })

  it('only shows the selection bar when directly importable items count is at least 2', () => {
    const onlyNeedsReviewDiscovery: McpDiscovery = {
      servers: [
        makeMcpRow('r1', 'linear', { nameConflict: true }),
        makeMcpRow('r2', 'sentry', { differentKeys: ['TOKEN'] }),
      ],
      errors: [],
      notice: null,
    }

    const zeroSelectable = resolveImportSelection(
      buildAgentImportSummary(onlyNeedsReviewDiscovery, [], [], agentName, 'Project', 'en'),
      createImportSelectionOverrides(),
    )
    expect(zeroSelectable.selectableCount).toBe(0)
    expect(zeroSelectable.showSelectionBar).toBe(false)

    const oneSelectable = resolveImportSelection(
      buildAgentImportSummary(
        onlyNeedsReviewDiscovery,
        [makeOwnSkill('solo', '/Users/alice/.claude/skills/solo/SKILL.md')],
        [],
        agentName,
        'Project',
        'en',
      ),
      createImportSelectionOverrides(),
    )
    expect(oneSelectable.selectableCount).toBe(1)
    expect(oneSelectable.selectedCount).toBe(1)
    expect(oneSelectable.showSelectionBar).toBe(false)

    const twoSelectable = resolveImportSelection(
      buildAgentImportSummary(
        { servers: [makeMcpRow('ok', 'github')], errors: [], notice: null },
        [makeOwnSkill('solo', '/Users/alice/.claude/skills/solo/SKILL.md')],
        [],
        agentName,
        'Project',
        'en',
      ),
      createImportSelectionOverrides(),
    )
    expect(twoSelectable.selectableCount).toBe(2)
    expect(twoSelectable.showSelectionBar).toBe(true)
  })

  it('supports select all, deselect all, toggle all, and invert while skipping needsReview items', () => {
    const discovery: McpDiscovery = {
      servers: [
        makeMcpRow('ok-mcp', 'github'),
        makeMcpRow('review-mcp', 'linear', { nameConflict: true }),
      ],
      errors: [],
      notice: null,
    }
    const ownSkills: AgentOwnSkill[] = [
      makeOwnSkill('alpha', '/Users/alice/.claude/skills/alpha/SKILL.md'),
      makeOwnSkill('beta', '/Users/alice/.claude/skills/beta/SKILL.md'),
      makeOwnSkill('gamma', '/Users/alice/.claude/skills/gamma/SKILL.md'),
    ]
    const summary = buildAgentImportSummary(discovery, ownSkills, [], agentName, 'Project', 'en')

    let overrides = createImportSelectionOverrides()
    let state = resolveImportSelection(summary, overrides)
    expect(state.selectedCount).toBe(4)
    expect(state.selectableCount).toBe(4)
    expect(state.allSelected).toBe(true)

    // Toggle all from full selection clears every selectable item.
    overrides = toggleAllImportKeys(overrides, state.selectableKeys, state.defaultSelected)
    state = resolveImportSelection(summary, overrides)
    expect(state.selectedCount).toBe(0)
    expect(state.allSelected).toBe(false)
    expect(state.selectedMcp).toEqual([])
    expect(state.selectedSkills).toEqual([])

    // Attempting to check a disabled needsReview row is ignored.
    overrides = toggleImportKey(
      overrides,
      'mcp:review-mcp',
      true,
      state.defaultSelected,
      state.selectableKeySet,
    )
    state = resolveImportSelection(summary, overrides)
    expect(state.selectedCount).toBe(0)

    // Pick a single skill, then invert to select the other 3 importable items (never review-mcp).
    overrides = toggleImportKey(
      overrides,
      'skill:/Users/alice/.claude/skills/beta',
      true,
      state.defaultSelected,
      state.selectableKeySet,
    )
    state = resolveImportSelection(summary, overrides)
    expect(state.selectedSkills.map((item) => item.name)).toEqual(['beta'])
    expect(state.selectedCount).toBe(1)

    overrides = invertImportSelection(overrides, state.selectableKeys, state.defaultSelected)
    state = resolveImportSelection(summary, overrides)
    expect(state.selectedMcp.map((item) => item.row.id)).toEqual(['ok-mcp'])
    expect(state.selectedSkills.map((item) => item.name)).toEqual(['alpha', 'gamma'])
    expect(state.selectedCount).toBe(3)
    expect(state.allSelected).toBe(false)

    // Inverting a second time restores the exact previous selection.
    overrides = invertImportSelection(overrides, state.selectableKeys, state.defaultSelected)
    state = resolveImportSelection(summary, overrides)
    expect(state.selectedMcp).toEqual([])
    expect(state.selectedSkills.map((item) => item.name)).toEqual(['beta'])

    // Toggle all from partial selection selects every importable item except needsReview.
    overrides = toggleAllImportKeys(overrides, state.selectableKeys, state.defaultSelected)
    state = resolveImportSelection(summary, overrides)
    expect(state.selectedCount).toBe(4)
    expect(state.allSelected).toBe(true)
    expect(state.selectedMcp.map((item) => item.row.id)).toEqual(['ok-mcp'])
  })

  it('handles duplicate skill names cleanly across default, select-all, deselect-all, and invert', () => {
    const ownSkills: AgentOwnSkill[] = [
      makeOwnSkill('shared', '/Users/alice/.claude/skills/shared/SKILL.md', {
        agentId: 'claude-code',
      }),
      makeOwnSkill('shared', '/Users/alice/.codex/skills/shared/SKILL.md', { agentId: 'codex' }),
    ]
    const summary = buildAgentImportSummary(null, ownSkills, [], agentName, 'Project', 'en')

    let overrides = createImportSelectionOverrides()
    let state = resolveImportSelection(summary, overrides)
    // Only the first copy of a duplicate skill name is selected by default.
    expect(state.selectableCount).toBe(2)
    expect(state.selectedCount).toBe(1)
    expect(state.allSelected).toBe(false)
    expect(state.showSelectionBar).toBe(true)
    expect(state.selectedSkills.map((item) => item.key)).toEqual([
      'skill:/Users/alice/.claude/skills/shared',
    ])

    // Invert switches to the second copy cleanly.
    overrides = invertImportSelection(overrides, state.selectableKeys, state.defaultSelected)
    state = resolveImportSelection(summary, overrides)
    expect(state.selectedCount).toBe(1)
    expect(state.selectedSkills.map((item) => item.key)).toEqual([
      'skill:/Users/alice/.codex/skills/shared',
    ])

    // Select all includes both selectable copies.
    overrides = selectAllImportKeys(overrides, state.selectableKeys, state.defaultSelected)
    state = resolveImportSelection(summary, overrides)
    expect(state.selectedCount).toBe(2)
    expect(state.allSelected).toBe(true)

    // Deselect all clears both copies.
    overrides = deselectAllImportKeys(overrides, state.selectableKeys, state.defaultSelected)
    state = resolveImportSelection(summary, overrides)
    expect(state.selectedCount).toBe(0)
    expect(state.allSelected).toBe(false)
  })

  it('preserves user overrides when discovery updates asynchronously', () => {
    const skillsOnly = buildAgentImportSummary(
      null,
      [
        makeOwnSkill('alpha', '/Users/alice/.claude/skills/alpha/SKILL.md'),
        makeOwnSkill('beta', '/Users/alice/.claude/skills/beta/SKILL.md'),
      ],
      [],
      agentName,
      'Project',
      'en',
    )

    let overrides = createImportSelectionOverrides()
    const initial = resolveImportSelection(skillsOnly, overrides)
    overrides = toggleImportKey(
      overrides,
      'skill:/Users/alice/.claude/skills/alpha',
      false,
      initial.defaultSelected,
      initial.selectableKeySet,
    )

    // Discovery finishes and adds a newly discovered MCP server.
    const withDiscovery = buildAgentImportSummary(
      { servers: [makeMcpRow('github', 'github')], errors: [], notice: null },
      [
        makeOwnSkill('alpha', '/Users/alice/.claude/skills/alpha/SKILL.md'),
        makeOwnSkill('beta', '/Users/alice/.claude/skills/beta/SKILL.md'),
      ],
      [],
      agentName,
      'Project',
      'en',
    )

    const updated = resolveImportSelection(withDiscovery, overrides)
    expect(updated.selectableCount).toBe(3)
    expect(updated.selectedMcp.map((item) => item.row.id)).toEqual(['github'])
    expect(updated.selectedSkills.map((item) => item.name)).toEqual(['beta'])
    expect(updated.selectedCount).toBe(2)
    expect(updated.allSelected).toBe(false)
  })
})
