// Pure unit tests for top-level native/unranked handoff caller permission derivation (#13319)
// and local Bot workspace `additionalDirectories` & permission classification (#13521).

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ConfigOption, ToolEntry } from '@shared/thread'
import type { SessionRecord } from '../storage'
import {
  buildBotWorkPermissionSnapshot,
  resolveBotWorkspaceAdditionalDirectories,
  resolveNativeCallerLevel,
  savedModeRankOfRecord,
  storedModeOfRecord,
  type NativeCallerLevelInput,
} from './native-caller'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function makeSettings(overrides?: Partial<HostSettings>): HostSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...overrides,
  } as unknown as HostSettings
}

describe('the mode of a session whose agent was switched and has not opened yet (#13887)', () => {
  const pending = (
    agentId: SessionRecord['agentId'],
    carry: Partial<NonNullable<SessionRecord['carry']>>,
  ) => ({ agentId, config: undefined, carry: { entryId: 'e1', fromTurn: 1, ...carry } })

  it('is the one chosen with the switch', () => {
    const record = pending('claude-code', { values: { mode: 'bypassPermissions' }, maxRank: 4 })
    expect(storedModeOfRecord(record, null)).toBe('bypassPermissions')
    expect(savedModeRankOfRecord(record, makeSettings(), null)).toEqual({ hasMode: true, rank: 4 })
    // A remembered or configured mode comes before what the old agent had, so that says nothing.
    const fallback = pending('claude-code', { fallbackValues: { mode: 'bypassPermissions' } })
    expect(savedModeRankOfRecord(fallback, makeSettings(), null)).toEqual({
      hasMode: false,
      rank: 1,
    })
    const plan = pending('opencode', { values: { mode: 'plan' }, maxRank: 1 })
    expect(savedModeRankOfRecord(plan, makeSettings(), 'mode')).toEqual({ hasMode: true, rank: 1 })
  })

  it('never goes past the limit of the switch, or by what another carry holds', () => {
    const past = pending('claude-code', { values: { mode: 'bypassPermissions' }, maxRank: 3 })
    expect(savedModeRankOfRecord(past, makeSettings(), null)).toEqual({ hasMode: false, rank: 1 })
    const values = { mode: 'build' }
    expect(storedModeOfRecord(pending('opencode', { values, maxRank: 1 }), 'mode')).toBeUndefined()
    const recovered = pending('opencode', { values, entryId: '__recovered__' })
    expect(storedModeOfRecord(recovered, 'mode')).toBeUndefined()
    // Once the session has options of its own, they say.
    const opened = { ...past, config: { mode: 'default' } }
    expect(savedModeRankOfRecord(opened, makeSettings(), null).rank).toBe(1)
  })
})

function makeNativeInput(
  recordOverrides: Partial<NonNullable<NativeCallerLevelInput['record']>> = {},
  overrides: Partial<Omit<NativeCallerLevelInput, 'record'>> = {},
): NativeCallerLevelInput {
  return {
    record: {
      agentId: 'pi',
      origin: 'user',
      parentId: null,
      startedBy: undefined,
      remoteStartedBy: undefined,
      side: undefined,
      startedOutside: undefined,
      bot: undefined,
      config: undefined,
      permissionPolicy: undefined,
      ...recordOverrides,
    },
    prepared: false,
    liveConfig: [],
    cachedModeId: null,
    settings: makeSettings(),
    turnOrigin: 'owner',
    outsideHeld: false,
    botTurn: false,
    routineScope: null,
    hasStartedMode: false,
    taskPermission: null,
    isReadOnlyOrPlan: false,
    ...overrides,
  }
}

describe('resolveNativeCallerLevel (#13319)', () => {
  it('returns full for top-level Pi sessions when agents.pi.permissionModes is off (live or closed without explicit mode)', () => {
    // Live Pi session without injected mode option.
    expect(
      resolveNativeCallerLevel(
        makeNativeInput(
          { agentId: 'pi' },
          {
            liveConfig: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                value: 'claude-sonnet-4',
                choices: [{ value: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
              },
            ],
          },
        ),
      ),
    ).toBe('full')

    // Closed top-level Pi session with no persisted mode key.
    expect(resolveNativeCallerLevel(makeNativeInput({ agentId: 'pi' }, { liveConfig: null }))).toBe(
      'full',
    )

    // Live Pi session without mode option even if stale record.config had an old mode.
    expect(
      resolveNativeCallerLevel(
        makeNativeInput(
          { agentId: 'pi', config: { mode: 'default' } },
          {
            liveConfig: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                value: 'claude-sonnet-4',
                choices: [{ value: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
              },
            ],
          },
        ),
      ),
    ).toBe('full')
  })

  it('fails closed (null) for Pi when agents.pi.permissionModes is enabled or when an explicit mode is present', () => {
    expect(
      resolveNativeCallerLevel(
        makeNativeInput(
          { agentId: 'pi' },
          { settings: makeSettings({ agents: { pi: { permissionModes: true } } }) },
        ),
      ),
    ).toBeNull()

    // Closed Pi session with persisted mode defers to starterRank.
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({ agentId: 'pi', config: { mode: 'default' } }, { liveConfig: null }),
      ),
    ).toBeNull()

    // Live Pi session that does carry an explicit mode option defers to starterRank.
    const piMode: ConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    }
    expect(
      resolveNativeCallerLevel(makeNativeInput({ agentId: 'pi' }, { liveConfig: [piMode] })),
    ).toBeNull()
  })

  it('maps unranked top-level user harnesses accurately (OpenCode build/plan, Kimi auto/yolo) and returns null for ranked harnesses', () => {
    const modeOpt = (value: string): ConfigOption => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value,
      choices: [{ value, name: value }],
    })

    // OpenCode in build mode (no restricting tier) -> full; plan -> read.
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({ agentId: 'opencode' }, { liveConfig: [modeOpt('build')] }),
      ),
    ).toBe('full')
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({ agentId: 'opencode' }, { liveConfig: [modeOpt('plan')] }),
      ),
    ).toBe('read')

    // Kimi Code (#13547): auto is Full access, yolo is routine auto ('commands').
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({ agentId: 'kimi' }, { liveConfig: [modeOpt('auto')] }),
      ),
    ).toBe('full')
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({ agentId: 'kimi' }, { liveConfig: [modeOpt('yolo')] }),
      ),
    ).toBe('commands')

    // Unranked explicit ask/read-only/accept-edits modes stay capped.
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({ agentId: 'opencode' }, { liveConfig: [modeOpt('default')] }),
      ),
    ).toBe('read')
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({ agentId: 'opencode' }, { liveConfig: [modeOpt('accept-edits')] }),
      ),
    ).toBe('write')

    // Ranked harnesses always defer to starterRank (return null).
    for (const agentId of ['claude-code', 'codex', 'antigravity', 'omp'] as const) {
      expect(resolveNativeCallerLevel(makeNativeInput({ agentId }))).toBeNull()
    }
  })

  it('fails closed on derived, Bot, routine, outside, read-only, prepared, and policy-restricted callers', () => {
    expect(resolveNativeCallerLevel({ ...makeNativeInput(), record: null })).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({}, { prepared: true }))).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({ origin: 'routine' }))).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({ origin: 'task' }))).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({ origin: 'bot_main' }))).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({ origin: 'bot_work' }))).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({ parentId: 'parent-1' }))).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({ startedBy: 'starter-1' }))).toBeNull()
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({ remoteStartedBy: { hostId: 'h1', sessionId: 's1' } }),
      ),
    ).toBeNull()
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({ side: { parentId: 'p1', afterEntryId: 'e1' } } as never),
      ),
    ).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({ startedOutside: true }))).toBeNull()
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({
          bot: { botId: 'bot-1', role: 'main', homeHostId: null },
        }),
      ),
    ).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({}, { turnOrigin: 'outside' }))).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({}, { outsideHeld: true }))).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({}, { botTurn: true }))).toBeNull()
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({}, { routineScope: { level: 'read', web: false } }),
      ),
    ).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({}, { hasStartedMode: true }))).toBeNull()
    expect(resolveNativeCallerLevel(makeNativeInput({}, { isReadOnlyOrPlan: true }))).toBeNull()

    // Explicit permissionPolicy narrows cleanly and readOnly clamps to read.
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({ permissionPolicy: { source: 'explicit', level: 'ask', readOnly: true } }),
      ),
    ).toBe('read')
    expect(
      resolveNativeCallerLevel(
        makeNativeInput({ permissionPolicy: { source: 'explicit', level: 'auto' } }),
      ),
    ).toBe('commands')
  })
})

describe('resolveBotWorkspaceAdditionalDirectories & buildBotWorkPermissionSnapshot (#13521)', () => {
  it('adds deduplicated granted botWriteRoots only for writable local non-worktree bot_work sessions', () => {
    const baseRecord: Pick<
      SessionRecord,
      'origin' | 'worktree' | 'bot' | 'botWorkPermission' | 'permissionPolicy'
    > = {
      origin: 'bot_work',
      bot: { botId: 'bot-1', role: 'work', homeHostId: null, sourceKind: 'handoff' },
      botWorkPermission: { level: 'full' },
      permissionPolicy: { source: 'explicit', level: 'full-access' },
    }

    // Writable local non-worktree handoff session merges outside-cwd botWriteRoots cleanly.
    expect(
      resolveBotWorkspaceAdditionalDirectories({
        record: baseRecord,
        cwd: '/Users/dev/bots/bot-1/workspace',
        extraRoots: ['/Users/dev/extra-a'],
        botWriteRoots: [
          '/Users/dev/bots/bot-1/workspace',
          '/Users/dev/bots/bot-1/workspace/sub',
          '/Users/dev/extra-a',
          '/Volumes/External/project',
          '/Volumes/External/project/sub',
        ],
        routineScopeLevel: null,
        isReadOnlyOrPlan: false,
        platform: 'darwin',
      }),
    ).toEqual(['/Users/dev/extra-a', '/Volumes/External/project', '/Volumes/External/project/sub'])

    // Read-only / plan / ask / worktree / cross-host / non-bot_work sessions NEVER add botWriteRoots.
    const blockedCases: Array<Parameters<typeof resolveBotWorkspaceAdditionalDirectories>[0]> = [
      {
        record: { ...baseRecord, botWorkPermission: { level: 'read' } },
        cwd: '/ws',
        extraRoots: [],
        botWriteRoots: ['/Volumes/External/project'],
        routineScopeLevel: null,
        isReadOnlyOrPlan: false,
        platform: 'darwin',
      },
      {
        record: { ...baseRecord, permissionPolicy: { source: 'explicit', level: 'ask' } },
        cwd: '/ws',
        extraRoots: [],
        botWriteRoots: ['/Volumes/External/project'],
        routineScopeLevel: null,
        isReadOnlyOrPlan: false,
        platform: 'darwin',
      },
      {
        record: baseRecord,
        cwd: '/ws',
        extraRoots: [],
        botWriteRoots: ['/Volumes/External/project'],
        routineScopeLevel: 'read',
        isReadOnlyOrPlan: false,
        platform: 'darwin',
      },
      {
        record: baseRecord,
        cwd: '/ws',
        extraRoots: [],
        botWriteRoots: ['/Volumes/External/project'],
        routineScopeLevel: null,
        isReadOnlyOrPlan: true,
        platform: 'darwin',
      },
      {
        record: {
          ...baseRecord,
          worktree: { path: '/wt/branch', branch: 'feat/x', base: 'dev', baseOid: 'abc123' },
        },
        cwd: '/wt/branch',
        extraRoots: [],
        botWriteRoots: ['/Volumes/External/project'],
        routineScopeLevel: null,
        isReadOnlyOrPlan: false,
        platform: 'darwin',
      },
      {
        record: {
          ...baseRecord,
          bot: { botId: 'bot-1', role: 'work', homeHostId: 'remote-host-1', sourceKind: 'handoff' },
        },
        cwd: '/ws',
        extraRoots: [],
        botWriteRoots: ['/Volumes/External/project'],
        routineScopeLevel: null,
        isReadOnlyOrPlan: false,
        platform: 'darwin',
      },
      {
        record: { ...baseRecord, origin: 'bot_main' },
        cwd: '/ws',
        extraRoots: [],
        botWriteRoots: ['/Volumes/External/project'],
        routineScopeLevel: null,
        isReadOnlyOrPlan: false,
        platform: 'darwin',
      },
    ]

    for (const c of blockedCases) {
      expect(resolveBotWorkspaceAdditionalDirectories(c)).toEqual([])
    }
  })

  it('classifies granted writeRoot edits as in-grant rather than outside_scope while keeping ungranted paths outside_scope', async () => {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-perm-snap-')))
    tempDirs.push(base)
    const ws = path.join(base, 'workspace')
    const grantedDir = path.join(base, 'granted-non-git')
    const grantedSub = path.join(grantedDir, 'sub')
    const ungrantedDir = path.join(base, 'ungranted')
    await Promise.all([
      mkdir(ws, { recursive: true }),
      mkdir(grantedSub, { recursive: true }),
      mkdir(ungrantedDir, { recursive: true }),
    ])

    const makeTool = (targetPath: string): ToolEntry => ({
      kind: 'tool',
      id: 'tool-1',
      title: 'Write file',
      toolKind: 'edit',
      status: 'pending',
      content: [],
      locations: [{ path: targetPath }],
      permission: null,
      permissionResult: null,
    })

    const live = {
      id: 'sess-1',
      routineScope: null,
      record: {
        agentId: 'omp' as const,
        projectPath: ws,
        bot: { botId: 'bot-1', role: 'work' as const, requestId: 'req-1', homeHostId: null },
        permissionPolicy: { source: 'explicit' as const, level: 'full-access' as const },
      } as SessionRecord,
    }
    const permission: NonNullable<ToolEntry['permission']> = {
      requestId: 'perm-1',
      options: [{ id: 'allow', name: 'Allow', kind: 'allow_once' }],
    }

    const grantedSnap = buildBotWorkPermissionSnapshot({
      live,
      requestId: 'perm-1',
      tool: makeTool(path.join(grantedSub, 'doc.md')),
      permission,
      hostId: null,
      platform: 'darwin',
      defaultTitle: 'Permission',
      readRoots: [grantedDir],
      writeRoots: [grantedDir],
    })
    expect(grantedSnap).toMatchObject({ reason: 'other', requiresUser: false })

    const ungrantedSnap = buildBotWorkPermissionSnapshot({
      live,
      requestId: 'perm-2',
      tool: makeTool(path.join(ungrantedDir, 'secret.md')),
      permission,
      hostId: null,
      platform: 'darwin',
      defaultTitle: 'Permission',
      readRoots: [grantedDir],
      writeRoots: [grantedDir],
    })
    expect(ungrantedSnap).toMatchObject({ reason: 'outside_scope', requiresUser: true })
  })
})
