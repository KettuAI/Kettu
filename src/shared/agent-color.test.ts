import { describe, expect, it } from 'vitest'
import {
  agentColorVar,
  agentDotGeometry,
  resolveAgentDot,
  resolveModelTriggerGlyphKind,
  resolveTrayAgentDot,
} from './agent-color'
import { AGENT_COLORS, agentColor, isAgentColor, nextAgentColor, type AddedAgent } from './settings'

function added(id: AddedAgent['id'], color?: AddedAgent['color']): AddedAgent {
  return {
    id,
    name: id,
    configDir: `/tmp/${id}`,
    created: true,
    ...(color ? { color } : {}),
  }
}

describe('agentColor palette helpers', () => {
  it('validates the 6-color palette and formats CSS custom property references', () => {
    expect(AGENT_COLORS).toEqual(['teal', 'violet', 'amber', 'rose', 'green', 'slate'])
    for (const color of AGENT_COLORS) {
      expect(isAgentColor(color)).toBe(true)
      expect(agentColorVar(color)).toBe(`var(--agent-${color})`)
    }
    expect(isAgentColor('blue')).toBe(false)
    expect(isAgentColor(null)).toBe(false)
  })

  it('returns null for default agents and resolves explicit or indexed colors for added agents', () => {
    const list: AddedAgent[] = [
      added('antigravity~work', 'violet'),
      added('codex~second'), // legacy entry without persisted color falls back by index (1 -> violet)
      added('claude-code~third', 'amber'),
    ]
    expect(agentColor(list, 'antigravity')).toBeNull()
    expect(agentColor(list, 'codex')).toBeNull()
    expect(agentColor(list, 'antigravity~work')).toBe('violet')
    expect(agentColor(list, 'codex~second')).toBe('violet')
    expect(agentColor(list, 'claude-code~third')).toBe('amber')
  })

  it('picks the first unused color and wraps to teal when all 6 colors are taken', () => {
    expect(nextAgentColor([])).toBe('teal')
    expect(nextAgentColor([added('antigravity~1', 'teal')])).toBe('violet')
    const allSix = AGENT_COLORS.map((color, i) => added(`antigravity~a${i}`, color))
    expect(nextAgentColor(allSix)).toBe('teal')
  })
})

describe('agentDotGeometry', () => {
  it('scales corner dot diameter and ring smoothly and clamps small and large marks', () => {
    expect(agentDotGeometry(9)).toEqual({ diameter: 3, ring: 0.75 })
    expect(agentDotGeometry(12)).toEqual({ diameter: 3, ring: 0.75 })
    expect(agentDotGeometry(14)).toEqual({ diameter: 4, ring: 1 })
    expect(agentDotGeometry(16)).toEqual({ diameter: 4, ring: 1 })
    expect(agentDotGeometry(20)).toEqual({ diameter: 5, ring: 1.25 })
    expect(agentDotGeometry(22)).toEqual({ diameter: 6, ring: 1.5 })
    expect(agentDotGeometry(28)).toEqual({ diameter: 7, ring: 1.5 })
    expect(agentDotGeometry(48)).toEqual({ diameter: 7, ring: 1.5 })
  })
})

describe('resolveAgentDot', () => {
  const localAdded: AddedAgent[] = [added('antigravity~2', 'rose'), added('codex~work', 'amber')]

  it('returns null when agentId is null or refers to a default harness agent', () => {
    expect(
      resolveAgentDot({
        agentId: null,
        hostId: null,
        statusColor: 'teal',
        statusLoaded: true,
        addedAgents: localAdded,
      }),
    ).toBeNull()
    expect(
      resolveAgentDot({
        agentId: 'antigravity',
        hostId: null,
        statusColor: null,
        statusLoaded: true,
        addedAgents: localAdded,
      }),
    ).toBeNull()
  })

  it('prefers local addedAgents color immediately on this computer even before status catches up', () => {
    // Before agent-host statuses finish loading
    expect(
      resolveAgentDot({
        agentId: 'antigravity~2',
        hostId: null,
        statusColor: undefined,
        statusLoaded: false,
        addedAgents: localAdded,
      }),
    ).toBe('rose')

    // Settings color changed to rose while live status still reports stale teal
    expect(
      resolveAgentDot({
        agentId: 'antigravity~2',
        hostId: null,
        statusColor: 'teal',
        statusLoaded: true,
        addedAgents: localAdded,
      }),
    ).toBe('rose')
  })

  it('falls back to live status color on local host when addedAgents has not loaded yet', () => {
    expect(
      resolveAgentDot({
        agentId: 'antigravity~2',
        hostId: null,
        statusColor: 'green',
        statusLoaded: true,
        addedAgents: [],
      }),
    ).toBe('green')
  })

  it('never leaks local addedAgents colors onto remote hosts', () => {
    expect(
      resolveAgentDot({
        agentId: 'antigravity~2',
        hostId: 'remote-mac',
        statusColor: 'teal',
        statusLoaded: true,
        addedAgents: localAdded,
      }),
    ).toBe('teal')

    expect(
      resolveAgentDot({
        agentId: 'antigravity~2',
        hostId: 'remote-mac',
        statusColor: null,
        statusLoaded: true,
        addedAgents: localAdded,
      }),
    ).toBeNull()

    expect(
      resolveAgentDot({
        agentId: 'antigravity~2',
        hostId: 'remote-mac',
        statusColor: undefined,
        statusLoaded: false,
        addedAgents: localAdded,
      }),
    ).toBeNull()
  })

  it('rejects non-palette status colors defensively', () => {
    expect(
      resolveAgentDot({
        agentId: 'antigravity~2',
        hostId: 'remote-mac',
        statusColor: 'invalid' as never,
        statusLoaded: true,
      }),
    ).toBeNull()
  })
})

describe('resolveTrayAgentDot', () => {
  it('resolves from settings fallback before status loads and prefers updated local color', () => {
    const addedAgents: AddedAgent[] = [added('antigravity~2', 'violet')]
    const emptyMap = new Map<AddedAgent['id'], { color?: AddedAgent['color'] | null }>()
    expect(resolveTrayAgentDot('antigravity~2', emptyMap, addedAgents)).toBe('violet')
    expect(resolveTrayAgentDot('antigravity', emptyMap, addedAgents)).toBeNull()

    const staleMap = new Map<AddedAgent['id'], { color?: AddedAgent['color'] | null }>([
      ['antigravity~2', { color: 'teal' }],
      ['claude-code~alt', { color: 'green' }],
    ])
    expect(resolveTrayAgentDot('antigravity~2', staleMap, addedAgents)).toBe('violet')
    expect(resolveTrayAgentDot('claude-code~alt', staleMap, addedAgents)).toBe('green')
  })
})

describe('resolveModelTriggerGlyphKind', () => {
  it('selects model-with-dot for added single-vendor accounts so composer trigger shows the dot', () => {
    expect(
      resolveModelTriggerGlyphKind({
        hasActiveProvider: false,
        agentId: 'antigravity~2',
        agentDot: 'violet',
      }),
    ).toBe('model-with-dot')
    expect(
      resolveModelTriggerGlyphKind({
        hasActiveProvider: false,
        agentId: 'codex~work',
        agentDot: 'amber',
      }),
    ).toBe('model-with-dot')
    expect(
      resolveModelTriggerGlyphKind({
        hasActiveProvider: false,
        agentId: 'claude-code~alt',
        agentDot: 'rose',
      }),
    ).toBe('model-with-dot')
  })

  it('keeps default picker glyph for default single-vendor accounts without a dot', () => {
    expect(
      resolveModelTriggerGlyphKind({
        hasActiveProvider: false,
        agentId: 'antigravity',
        agentDot: null,
      }),
    ).toBe('default')
    expect(
      resolveModelTriggerGlyphKind({
        hasActiveProvider: false,
        agentId: 'codex',
        agentDot: null,
      }),
    ).toBe('default')
  })

  it('preserves agent glyph for multi-vendor harnesses and provider glyph when provider-bound', () => {
    expect(
      resolveModelTriggerGlyphKind({
        hasActiveProvider: false,
        agentId: 'opencode',
        agentDot: null,
      }),
    ).toBe('agent')
    expect(
      resolveModelTriggerGlyphKind({
        hasActiveProvider: false,
        agentId: 'pi',
        agentDot: null,
      }),
    ).toBe('agent')
    expect(
      resolveModelTriggerGlyphKind({
        hasActiveProvider: true,
        agentId: 'claude-code~work',
        agentDot: 'teal',
      }),
    ).toBe('provider')
    expect(
      resolveModelTriggerGlyphKind({
        hasActiveProvider: true,
        agentId: 'opencode',
        agentDot: null,
      }),
    ).toBe('provider')
  })
})
