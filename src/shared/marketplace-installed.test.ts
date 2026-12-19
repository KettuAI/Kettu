import { describe, expect, it } from 'vitest'
import {
  BUILTIN_GROUPS_INITIAL_VISIBLE,
  BUILTIN_GROUP_DISPLAY_ORDER,
  countInstalledOnComputer,
  excludeLiftedItems,
  partitionNeedsYou,
  summarizeBuiltinContext,
  type NeedsYouCandidate,
} from './marketplace-installed'

describe('partitionNeedsYou & excludeLiftedItems', () => {
  const mcpServers = [
    { id: 'github', name: 'GitHub' },
    { id: 'linear', name: 'Linear' },
    { id: 'figma', name: 'Figma' },
  ]
  const plugins = [
    { id: 'p-telegram', name: 'Telegram Bot' },
    { id: 'p-ntfy', name: 'ntfy' },
  ]
  const nativePlugins = [
    { id: 'sh.kettu.dynamic-island', name: 'Dynamic Island' },
    { id: 'sh.kettu.remote-desktop', name: 'Remote Desktop' },
  ]

  it('lifts items that need attention out of their kinds so each item appears once', () => {
    const candidates: NeedsYouCandidate<string>[] = [
      { itemKey: 'mcp:linear', kind: 'mcp', entityId: 'linear', priority: 2, meta: 'sign-in' },
      {
        itemKey: 'plugin:p-ntfy',
        kind: 'plugins',
        entityId: 'p-ntfy',
        entitySubkind: 'plugin',
        priority: 3,
        meta: 'held',
      },
      {
        itemKey: 'native:sh.kettu.remote-desktop',
        kind: 'plugins',
        entityId: 'sh.kettu.remote-desktop',
        entitySubkind: 'native',
        priority: 1,
        meta: 'failed',
      },
    ]

    const result = partitionNeedsYou(candidates, 'all')
    expect(result.visible.map((c) => c.itemKey)).toEqual([
      'mcp:linear',
      'plugin:p-ntfy',
      'native:sh.kettu.remote-desktop',
    ])

    const remainingMcp = excludeLiftedItems(mcpServers, (s) => s.id, result.liftedMcp)
    const remainingPlugins = excludeLiftedItems(plugins, (p) => p.id, result.liftedPlugins)
    const remainingNative = excludeLiftedItems(
      nativePlugins,
      (p) => p.id,
      result.liftedNativePlugins,
    )

    expect(remainingMcp.map((s) => s.id)).toEqual(['github', 'figma'])
    expect(remainingPlugins.map((p) => p.id)).toEqual(['p-telegram'])
    expect(remainingNative.map((p) => p.id)).toEqual(['sh.kettu.dynamic-island'])
  })

  it('returns an item to its original position in its kind once its issue is fixed', () => {
    const before = partitionNeedsYou(
      [{ itemKey: 'mcp:linear', kind: 'mcp', entityId: 'linear', priority: 2, meta: 'sign-in' }],
      'all',
    )
    expect(excludeLiftedItems(mcpServers, (s) => s.id, before.liftedMcp).map((s) => s.id)).toEqual([
      'github',
      'figma',
    ])

    const after = partitionNeedsYou([], 'all')
    expect(after.visible).toEqual([])
    expect(excludeLiftedItems(mcpServers, (s) => s.id, after.liftedMcp).map((s) => s.id)).toEqual([
      'github',
      'linear',
      'figma',
    ])
  })

  it('deduplicates multiple issues for the same item by keeping the highest-priority cause', () => {
    const candidates: NeedsYouCandidate<string>[] = [
      {
        itemKey: 'plugin:p-ntfy',
        kind: 'plugins',
        entityId: 'p-ntfy',
        entitySubkind: 'plugin',
        priority: 3,
        meta: 'held',
      },
      {
        itemKey: 'plugin:p-ntfy',
        kind: 'plugins',
        entityId: 'p-ntfy',
        entitySubkind: 'plugin',
        priority: 1,
        meta: 'needs-setup',
      },
      {
        itemKey: 'mcp:linear',
        kind: 'mcp',
        entityId: 'linear',
        priority: 2,
        meta: 'sign-in',
      },
      {
        itemKey: 'mcp:linear',
        kind: 'mcp',
        entityId: 'linear',
        priority: 3,
        meta: 'tool-changes',
      },
    ]

    const result = partitionNeedsYou(candidates, 'all')
    expect(result.visible).toHaveLength(2)
    expect(result.visible[0]).toMatchObject({ itemKey: 'plugin:p-ntfy', meta: 'needs-setup' })
    expect(result.visible[1]).toMatchObject({ itemKey: 'mcp:linear', meta: 'sign-in' })
  })

  it('scopes visible Needs you cards to the selected kind filter while keeping cross-kind lifts intact', () => {
    const candidates: NeedsYouCandidate<string>[] = [
      { itemKey: 'mcp:linear', kind: 'mcp', entityId: 'linear', priority: 2, meta: 'sign-in' },
      {
        itemKey: 'plugin:p-ntfy',
        kind: 'plugins',
        entityId: 'p-ntfy',
        entitySubkind: 'plugin',
        priority: 3,
        meta: 'held',
      },
      { itemKey: 'wf:deploy', kind: 'workflows', entityId: 'deploy', priority: 2, meta: 'review' },
    ]

    const pluginsOnly = partitionNeedsYou(candidates, 'plugins')
    expect(pluginsOnly.visible.map((c) => c.itemKey)).toEqual(['plugin:p-ntfy'])
    expect(pluginsOnly.liftedPlugins.has('p-ntfy')).toBe(true)
    expect(pluginsOnly.liftedMcp.has('linear')).toBe(true)
    expect(pluginsOnly.liftedWorkflows.has('deploy')).toBe(true)

    const skillsOnly = partitionNeedsYou(candidates, 'skills')
    expect(skillsOnly.visible).toEqual([])
  })

  it('keeps cross-cutting alerts without entityId in Needs you without lifting any item card', () => {
    const candidates: NeedsYouCandidate<string>[] = [
      { itemKey: 'terminal-drift:claude-code', kind: 'mcp', priority: 4, meta: 'drift' },
    ]
    const result = partitionNeedsYou(candidates, 'all')
    expect(result.visible).toHaveLength(1)
    expect(result.liftedMcp.size).toBe(0)
    expect(excludeLiftedItems(mcpServers, (s) => s.id, result.liftedMcp)).toHaveLength(3)
  })
})

describe('countInstalledOnComputer', () => {
  it('triggers empty state when only built-in items exist', () => {
    expect(
      countInstalledOnComputer({
        plugins: 0,
        nativePlugins: 0,
        skills: 0,
        mcp: 0,
        workflows: 0,
        userThemes: 0,
        hasBuiltInTheme: true,
      }),
    ).toEqual({
      userInstalled: 0,
      summaryTotal: 0,
      showThemesInAll: false,
    })
  })

  it('includes the built-in theme in summaryTotal only when the Themes section is shown', () => {
    expect(
      countInstalledOnComputer({
        plugins: 2,
        nativePlugins: 1,
        skills: 5,
        mcp: 4,
        workflows: 2,
        userThemes: 2,
        hasBuiltInTheme: true,
      }),
    ).toEqual({
      userInstalled: 16,
      summaryTotal: 17,
      showThemesInAll: true,
    })

    expect(
      countInstalledOnComputer({
        plugins: 2,
        nativePlugins: 0,
        skills: 3,
        mcp: 1,
        workflows: 0,
        userThemes: 0,
        hasBuiltInTheme: true,
      }),
    ).toEqual({
      userInstalled: 6,
      summaryTotal: 6,
      showThemesInAll: false,
    })
  })
})

describe('summarizeBuiltinContext', () => {
  it('computes up-front and on-demand token shares cleanly', () => {
    const summary = summarizeBuiltinContext({
      groupsOn: 13,
      groupsTotal: 15,
      onTokens: 21_100,
      upfrontTokens: 5_100,
    })
    expect(summary).toEqual({
      groupsOn: 13,
      groupsTotal: 15,
      upfrontTokens: 5_100,
      whenUsedTokens: 16_000,
      totalOnTokens: 21_100,
      upfrontPercent: 24,
      whenUsedPercent: 76,
    })
  })

  it('handles zero active tools and clamps tiny upfront shares so the bar stays visible', () => {
    expect(
      summarizeBuiltinContext({
        groupsOn: 0,
        groupsTotal: 15,
        onTokens: 0,
        upfrontTokens: 0,
      }),
    ).toEqual({
      groupsOn: 0,
      groupsTotal: 15,
      upfrontTokens: 0,
      whenUsedTokens: 0,
      totalOnTokens: 0,
      upfrontPercent: 0,
      whenUsedPercent: 0,
    })

    const tiny = summarizeBuiltinContext({
      groupsOn: 1,
      groupsTotal: 15,
      onTokens: 50_000,
      upfrontTokens: 100,
    })
    expect(tiny.upfrontPercent).toBe(4)
    expect(tiny.whenUsedPercent).toBe(96)
  })

  it('exposes the everyday groups within the initial visible slice', () => {
    expect(BUILTIN_GROUP_DISPLAY_ORDER.slice(0, BUILTIN_GROUPS_INITIAL_VISIBLE)).toEqual([
      'sessions',
      'artifacts',
      'browser',
      'terminal',
      'routines',
      'bots',
      'devices',
      'marketplace',
      'memory',
    ])
  })
})
