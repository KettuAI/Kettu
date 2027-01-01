import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { threadFromSnapshot, type Patch } from '@shared/thread'
import {
  applySessionSettingsChanged,
  enrichAutoCompactPatches,
  enrichBreakdownAutoCompact,
  syncAttachedAutoCompact,
} from './auto-compact-sync'
import type { Live } from './live'

function makeLive(
  agentId: 'antigravity' | 'gemini' | 'codebuddy',
  usage: { used: number; size: number; autoCompactWindow?: number } | null = null,
): Live {
  const thread = threadFromSnapshot({
    session: {
      id: 's1',
      agentId,
      projectPath: '/repo',
      acpSessionId: 'acp-1',
      status: 'ready',
      title: null,
      config: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          category: 'model',
          value: 'gemini-3-pro',
          choices: [],
        },
      ],
      commands: [],
      usage: usage ? { ...usage, cost: null, tokens: null } : null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  return {
    id: 's1',
    record: { id: 's1', agentId, acpSessionId: 'acp-1' },
    thread,
    lastBreakdown: null,
  } as unknown as Live
}

const BASE_SETTINGS = DEFAULT_SETTINGS as unknown as HostSettings

function withAgyThreshold(threshold: number | false): HostSettings {
  return {
    ...BASE_SETTINGS,
    agents: {
      ...BASE_SETTINGS.agents,
      antigravity: { ...BASE_SETTINGS.agents.antigravity, autoCompactThreshold: threshold },
    },
  }
}

describe('sessions auto-compact sync', () => {
  it('enriches usage patches and breakdowns for file-based harnesses', () => {
    const live = makeLive('gemini')
    live.autoCompactPolicy = { unit: 'percent', all: 50 }

    const patches: Patch[] = [
      {
        op: 'session.update',
        changes: {
          usage: { used: 420_000, size: 1_000_000, cost: null, tokens: null },
        },
      },
    ]
    const enriched = enrichAutoCompactPatches(live, patches, BASE_SETTINGS)
    expect(enriched[0]).toMatchObject({
      op: 'session.update',
      changes: { usage: { used: 420_000, size: 1_000_000, autoCompactWindow: 500_000 } },
    })

    const breakdown = enrichBreakdownAutoCompact(
      live,
      {
        model: 'gemini-3-pro',
        used: 420_000,
        size: 1_000_000,
        categories: [
          { name: 'Messages', tokens: 420_000, share: 0.42 },
          { name: 'Free space', tokens: 580_000, share: 0.58 },
        ],
        lists: [],
        observedAt: 1,
      },
      BASE_SETTINGS,
    )
    expect(breakdown.autoCompactWindow).toBe(500_000)
    expect(breakdown.categories.find((c) => c.name === 'Free space')?.tokens).toBe(80_000)
  })

  it('reconciles Antigravity sessions on attach and live threshold changes', async () => {
    const live = makeLive('antigravity', { used: 400_000, size: 1_000_000 })
    const applied: Array<Record<string, unknown>> = []
    const settings80 = withAgyThreshold(80)

    await syncAttachedAutoCompact(
      { agents: {} as never, settings: () => settings80 },
      live,
      () => true,
      (changes) => {
        applied.push(changes as Record<string, unknown>)
        if (changes.usage !== undefined) live.thread.session.usage = changes.usage
      },
    )
    expect(live.thread.session.usage?.autoCompactWindow).toBe(800_000)

    const settingsOff = withAgyThreshold(false)
    let atLimitCalled = false
    applySessionSettingsChanged(
      settings80,
      settingsOff,
      [live],
      () => {
        atLimitCalled = true
      },
      (_target, changes) => {
        if (changes.usage !== undefined) live.thread.session.usage = changes.usage
      },
    )
    expect(atLimitCalled).toBe(false)
    expect(live.thread.session.usage?.autoCompactWindow).toBeUndefined()
  })
})
