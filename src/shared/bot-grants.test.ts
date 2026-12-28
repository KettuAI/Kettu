import { describe, expect, it } from 'vitest'
import {
  BOT_WORKSPACE_LEVEL,
  addBotMcpToolGrant,
  authorizedHostsFromGrants,
  botGrantRowDisplay,
  botRoutineLevel,
  botRoutinePermissionAllowed,
  botTargetAccessMigrationLevel,
  botTurnLevel,
  botWorkExecutionLevel,
  botWorktreeForLevel,
  callerLevelOfRank,
  capBotRoutinePermissionMode,
  deduplicateBotGrants,
  effectiveBotRequestLevel,
  entryCeiling,
  grantLevelForTarget,
  grantLevelOfModeRank,
  grantLevelOfScope,
  grantLevelOfWorkflowPermission,
  grantNotHeldBy,
  grantsFromAuthorizedHosts,
  hasBotMcpToolGrant,
  highestGrantLevel,
  maxGrantLevel,
  mcpToolGrantsOf,
  minGrantLevel,
  normalizeBotGrants,
  removeBotMcpToolGrant,
  requestedModeGrantLevel,
  resolveBotHandoffWorkspaceLevel,
  scopeLevelOf,
  scopeOfLevel,
  sshGrantsAt,
  widerGrantIndices,
  workflowPermissionOfGrantLevel,
} from './bot-grants'
import {
  BOT_GRANT_LEVELS,
  isBotGrant,
  resolveAuthorizedTarget,
  type BotAuthorizedHost,
  type BotGrant,
  type BotHostTarget,
} from './bots'
import { WORKFLOW_PERMISSION_MODES } from './permission-modes'
import type { ConfigOption } from './thread'

describe('Bot grant levels', () => {
  it('runs a session at the lowest of its grant, its entry ceiling and what was asked for', () => {
    expect(minGrantLevel('full', 'commands')).toBe('commands')
    expect(minGrantLevel('write', 'full', 'read')).toBe('read')
    expect(minGrantLevel('commands', null, undefined)).toBe('commands')
    expect(maxGrantLevel('read', 'commands')).toBe('commands')
    expect(maxGrantLevel('write', null, undefined, 'full')).toBe('full')
    expect(maxGrantLevel('commands', 'read')).toBe('commands')
    expect(grantLevelOfWorkflowPermission('full-access')).toBe('full')
    expect(grantLevelOfWorkflowPermission('auto')).toBe('commands')
    expect(grantLevelOfWorkflowPermission('accept-edits')).toBe('write')
    expect(grantLevelOfWorkflowPermission('ask')).toBe('read')
    expect(workflowPermissionOfGrantLevel('full')).toBe('full-access')
    expect(workflowPermissionOfGrantLevel('commands')).toBe('auto')
    expect(workflowPermissionOfGrantLevel('write')).toBe('accept-edits')
    expect(workflowPermissionOfGrantLevel('read')).toBe('ask')

    // The owner and the owner's Routines go up to the grant.
    expect(minGrantLevel('full', entryCeiling({ kind: 'owner' }))).toBe('full')
    // 外部入口默认只读，用户可将上限放开到任意档位（含 full）。
    expect(entryCeiling({ kind: 'external' })).toBe('read')
    expect(entryCeiling({ kind: 'external', maxLevel: 'write' })).toBe('write')
    expect(entryCeiling({ kind: 'external', maxLevel: 'commands' })).toBe('commands')
    expect(entryCeiling({ kind: 'external', maxLevel: 'full' })).toBe('full')
    expect(minGrantLevel('full', entryCeiling({ kind: 'external', maxLevel: 'commands' }))).toBe(
      'commands',
    )
    expect(minGrantLevel('full', entryCeiling({ kind: 'external', maxLevel: 'full' }))).toBe('full')
    // A hand-off goes no wider than its caller.
    expect(minGrantLevel('full', entryCeiling({ kind: 'handoff', callerLevel: 'write' }))).toBe(
      'write',
    )
    expect(callerLevelOfRank(4)).toBe('full')
    expect(callerLevelOfRank(3)).toBe('commands')
    expect(callerLevelOfRank(2)).toBe('commands')
    expect(callerLevelOfRank(1)).toBe('read')
    expect(callerLevelOfRank(null)).toBe('read')
  })

  it('maps non-full levels to the scope the gate enforces, with the network always on', () => {
    expect(scopeOfLevel('read')).toEqual({ level: 'read', web: true })
    expect(scopeOfLevel('write')).toEqual({ level: 'edit', web: true })
    expect(scopeOfLevel('commands')).toEqual({ level: 'commands', web: true })
  })

  it('finds the level a target is granted at', () => {
    const grants: BotGrant[] = [
      { kind: 'computer', hostId: null, level: 'write' },
      { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'full' },
      { kind: 'folder', hostId: null, path: '/Users/dev/notes', level: 'read' },
      { kind: 'project', hostId: 'host-linux', path: '/srv/api', level: 'commands' },
      { kind: 'ssh', serverId: 'prod-1', level: 'exec' },
    ]
    const at = (hostId: string | null, path: string, source: 'project' | 'extra_folder') =>
      grantLevelForTarget(grants, [], { hostId, path, source }, 'darwin')

    // The highest matching grant wins; a computer grant covers projects added later.
    expect(at(null, '/Users/dev/app/', 'project')).toBe('full')
    expect(at(null, '/Users/dev/later', 'project')).toBe('write')
    // A computer grant does not cover folders that are not projects.
    expect(at(null, '/Users/dev/other', 'extra_folder')).toBeNull()
    expect(at(null, '/Users/dev/notes', 'extra_folder')).toBe('read')
    // Subdirectories under a granted folder inherit its level; sibling prefixes never match (#4281).
    expect(at(null, '/Users/dev/notes/sub/nested', 'extra_folder')).toBe('read')
    expect(at(null, '/Users/dev/notes-private', 'extra_folder')).toBeNull()
    // Grants never cross computers.
    expect(at('host-linux', '/srv/api', 'project')).toBe('commands')
    expect(at('host-linux', '/srv/billing', 'project')).toBeNull()
    expect(at('host-gpu', '/srv/api', 'project')).toBeNull()

    // A one-time grant adds its level; one without a level is read-only.
    const once = grantLevelForTarget(
      [],
      [
        {
          hostId: 'host-gpu',
          projectMode: 'selected_projects',
          projectPaths: ['/srv/models'],
          level: 'write',
        },
        {
          hostId: 'host-gpu',
          projectMode: 'all_projects',
          projectPaths: [],
        },
      ],
      { hostId: 'host-gpu', path: '/srv/models', source: 'project' },
      'linux',
    )
    expect(once).toBe('write')
  })

  it('keeps one grant per resource and drops malformed ones', () => {
    expect(
      normalizeBotGrants([
        { kind: 'project', hostId: null, path: ' /a ', level: 'read' },
        { kind: 'project', hostId: null, path: '/a', level: 'commands' },
        { kind: 'ssh', serverId: 's1', level: 'full' },
        { kind: 'ssh', serverId: 's1', level: 'exec', extra: true },
        { kind: 'computer', hostId: 'h1', level: 'write' },
        'junk',
      ]),
    ).toEqual([
      { kind: 'project', hostId: null, path: '/a', level: 'full' },
      { kind: 'computer', hostId: 'h1', level: 'full' },
    ])

    // Collapses same-path folder + project pairs to a single project grant without downgrading,
    // while preserving parent-folder grants and grants on different hosts.
    expect(
      normalizeBotGrants([
        { kind: 'folder', hostId: null, path: '/workspace/demo', level: 'commands' },
        { kind: 'project', hostId: null, path: '/workspace/demo/', level: 'read' },
        { kind: 'project', hostId: 'host-remote', path: '/srv/app', level: 'full' },
        { kind: 'folder', hostId: 'host-remote', path: '/srv/app', level: 'write' },
        { kind: 'folder', hostId: null, path: '/workspace', level: 'write' },
        { kind: 'folder', hostId: 'host-other', path: '/workspace/demo', level: 'read' },
      ]),
    ).toEqual([
      { kind: 'project', hostId: null, path: '/workspace/demo/', level: 'full' },
      { kind: 'project', hostId: 'host-remote', path: '/srv/app', level: 'full' },
      { kind: 'folder', hostId: null, path: '/workspace', level: 'full' },
      { kind: 'folder', hostId: 'host-other', path: '/workspace/demo', level: 'read' },
    ])
  })

  it('turns an allowlist of computers into grants, keeping read-only folders read-only', () => {
    expect(
      grantsFromAuthorizedHosts(
        [
          { hostId: null, projectMode: 'all_projects', projects: [] },
          {
            hostId: 'host-linux',
            projectMode: 'selected_projects',
            projects: [{ path: '/srv/api', name: 'api' }],
            extraFolders: [
              { path: '/data/logs', access: 'read' },
              { path: '/data/out', access: 'write' },
            ],
          },
        ],
        'commands',
      ),
    ).toEqual([
      { kind: 'computer', hostId: null, level: 'full' },
      { kind: 'project', hostId: 'host-linux', path: '/srv/api', name: 'api', level: 'full' },
      { kind: 'folder', hostId: 'host-linux', path: '/data/logs', level: 'read' },
      { kind: 'folder', hostId: 'host-linux', path: '/data/out', level: 'full' },
    ])
  })

  it('lowers SSH grants to read for a session below read-write + commands', () => {
    const grants: BotGrant[] = [
      { kind: 'ssh', serverId: 'a', level: 'exec' },
      { kind: 'ssh', serverId: 'b', level: 'read' },
      { kind: 'computer', hostId: null, level: 'full' },
    ]
    expect(sshGrantsAt(grants, 'commands')).toEqual([
      { serverId: 'a', level: 'exec' },
      { serverId: 'b', level: 'read' },
    ])
    expect(sshGrantsAt(grants, 'write')).toEqual([
      { serverId: 'a', level: 'read' },
      { serverId: 'b', level: 'read' },
    ])
  })
  it('decides Bot worktree isolation from permission level and target kind', () => {
    expect(botWorktreeForLevel('read')).toBe(false)
    expect(botWorktreeForLevel('write')).toBe(true)
    expect(botWorktreeForLevel('commands')).toBe(true)
    expect(botWorktreeForLevel('full')).toBe(true)

    expect(botWorktreeForLevel('commands', { workspace: true })).toBe(false)
    expect(botWorktreeForLevel('full', { extraFolder: true })).toBe(false)
    expect(botWorktreeForLevel('write', { workspace: false, extraFolder: false })).toBe(true)
  })

  it('deduplicates same-path project and folder grants across host platforms without downgrading (#5513)', () => {
    const platformOf = (hostId: string | null) =>
      hostId === 'win-box' ? ('win32' as const) : ('linux' as const)
    expect(
      deduplicateBotGrants(
        [
          { kind: 'folder', hostId: 'win-box', path: 'C:\\Work\\Demo', level: 'commands' },
          { kind: 'project', hostId: 'win-box', path: 'c:/work/demo/', level: 'read' },
          { kind: 'folder', hostId: 'win-box', path: 'C:\\Work', level: 'write' },
          { kind: 'project', hostId: 'linux-box', path: '/srv/app', level: 'write' },
          { kind: 'folder', hostId: 'linux-box', path: '/srv/app/', level: 'full' },
          { kind: 'folder', hostId: 'other-box', path: 'C:\\Work\\Demo', level: 'read' },
        ],
        platformOf,
      ),
    ).toEqual([
      { kind: 'project', hostId: 'win-box', path: 'c:/work/demo/', level: 'full' },
      { kind: 'folder', hostId: 'win-box', path: 'C:\\Work', level: 'full' },
      { kind: 'project', hostId: 'linux-box', path: '/srv/app', level: 'full' },
      { kind: 'folder', hostId: 'other-box', path: 'C:\\Work\\Demo', level: 'read' },
    ])
  })

  it('distinguishes project vs folder grants in detail row display and resolves migration levels (#5513)', () => {
    const projectGrant: BotGrant = {
      kind: 'project',
      hostId: null,
      path: '/workspace/demo',
      level: 'commands',
    }
    const folderGrant: BotGrant = {
      kind: 'folder',
      hostId: null,
      path: '/workspace/demo',
      level: 'commands',
    }
    const computerGrant: BotGrant = { kind: 'computer', hostId: null, level: 'full' }
    const sshGrant: BotGrant = { kind: 'ssh', serverId: 'srv-1', level: 'read' }

    expect(botGrantRowDisplay(projectGrant, { detail: true })).toEqual({
      iconKind: 'project',
      badgeKind: 'project',
    })
    expect(botGrantRowDisplay(folderGrant, { detail: true })).toEqual({
      iconKind: 'folder',
      badgeKind: 'folder',
    })
    expect(botGrantRowDisplay(computerGrant, { detail: true })).toEqual({
      iconKind: 'computer',
      badgeKind: null,
    })
    expect(botGrantRowDisplay(sshGrant, { detail: true })).toEqual({
      iconKind: 'ssh',
      badgeKind: null,
    })
    // Non-detail compact mode still distinguishes project vs folder icon without a detail pill.
    expect(botGrantRowDisplay(projectGrant, { detail: false })).toEqual({
      iconKind: 'project',
      badgeKind: null,
    })
    expect(botGrantRowDisplay(folderGrant, { detail: false })).toEqual({
      iconKind: 'folder',
      badgeKind: null,
    })

    // Migration level preserves existing higher folder grant (no downgrade) and flags explicit raise.
    expect(botTargetAccessMigrationLevel('read', 'commands')).toEqual({
      targetLevel: 'commands',
      raisesLevel: false,
    })
    expect(botTargetAccessMigrationLevel('commands', 'commands')).toEqual({
      targetLevel: 'commands',
      raisesLevel: false,
    })
    expect(botTargetAccessMigrationLevel('full', 'write')).toEqual({
      targetLevel: 'full',
      raisesLevel: true,
    })
    expect(botTargetAccessMigrationLevel('write', undefined)).toEqual({
      targetLevel: 'write',
      raisesLevel: false,
    })
  })
})

describe("a Bot's turn in the user's session", () => {
  it('runs at the lower of the grant and the session mode', () => {
    // The session asks before any change: the Bot's wider grant changes nothing.
    expect(botTurnLevel('full', 1)).toEqual({ level: 'read', lowers: false })
    expect(botTurnLevel('commands', 3)).toEqual({ level: 'commands', lowers: false })
    // The session goes further than the Bot may: Kettu lowers that turn.
    expect(botTurnLevel('read', 4)).toEqual({ level: 'read', lowers: true })
    expect(botTurnLevel('write', 2)).toEqual({ level: 'write', lowers: true })
    expect(botTurnLevel('commands', 4)).toEqual({ level: 'commands', lowers: true })
    expect(botTurnLevel('full', 4)).toEqual({ level: 'full', lowers: false })
  })

  it('lowers a mode Kettu cannot rank unless the grant is full access', () => {
    expect(botTurnLevel('commands', null)).toEqual({ level: 'commands', lowers: true })
    expect(botTurnLevel('full', null)).toEqual({ level: 'full', lowers: false })
  })
})

describe('wider grant detection for Bot-proposed create_bot cards', () => {
  const proposerGrants: BotGrant[] = [
    { kind: 'project', hostId: null, path: '/Users/dev/KettuAI', level: 'commands' },
    { kind: 'computer', hostId: 'host-mac', level: 'write' },
    { kind: 'folder', hostId: null, path: '/Users/dev/notes', level: 'read' },
    { kind: 'ssh', serverId: 'srv-stage', level: 'read' },
  ]

  it('flags projects, folders, computers and SSH servers the proposer does not hold at that level', () => {
    expect(
      grantNotHeldBy(
        { kind: 'project', hostId: null, path: '/Users/dev/KettuAI/', level: 'write' },
        proposerGrants,
        'darwin',
      ),
    ).toBe(false)
    expect(
      grantNotHeldBy(
        { kind: 'project', hostId: null, path: '/Users/dev/KettuAI', level: 'full' },
        proposerGrants,
        'darwin',
      ),
    ).toBe(true)
    expect(
      grantNotHeldBy(
        { kind: 'project', hostId: null, path: '/Users/dev/website', level: 'write' },
        proposerGrants,
        'darwin',
      ),
    ).toBe(true)
    expect(
      grantNotHeldBy(
        { kind: 'project', hostId: 'host-mac', path: '/Users/dev/any', level: 'write' },
        proposerGrants,
        'darwin',
      ),
    ).toBe(false)
    expect(
      grantNotHeldBy(
        { kind: 'folder', hostId: 'host-mac', path: '/Users/dev/other-folder', level: 'read' },
        proposerGrants,
        'darwin',
      ),
    ).toBe(true)
    expect(
      grantNotHeldBy(
        { kind: 'folder', hostId: null, path: '/Users/dev/notes', level: 'read' },
        proposerGrants,
        'darwin',
      ),
    ).toBe(false)
    expect(
      grantNotHeldBy(
        { kind: 'folder', hostId: null, path: '/Users/dev/notes', level: 'write' },
        proposerGrants,
        'darwin',
      ),
    ).toBe(true)
    expect(
      grantNotHeldBy(
        { kind: 'computer', hostId: 'host-mac', level: 'read' },
        proposerGrants,
        'darwin',
      ),
    ).toBe(false)
    expect(
      grantNotHeldBy(
        { kind: 'computer', hostId: 'host-mac', level: 'commands' },
        proposerGrants,
        'darwin',
      ),
    ).toBe(true)
    expect(
      grantNotHeldBy(
        { kind: 'ssh', serverId: 'srv-stage', level: 'read' },
        proposerGrants,
        'darwin',
      ),
    ).toBe(false)
    expect(
      grantNotHeldBy(
        { kind: 'ssh', serverId: 'srv-stage', level: 'exec' },
        proposerGrants,
        'darwin',
      ),
    ).toBe(true)
    expect(
      grantNotHeldBy(
        { kind: 'ssh', serverId: 'srv-prod', level: 'read' },
        proposerGrants,
        'darwin',
      ),
    ).toBe(true)
  })

  it('returns indices of every wider grant in order', () => {
    const proposed: BotGrant[] = [
      { kind: 'project', hostId: null, path: '/Users/dev/KettuAI', level: 'write' },
      { kind: 'project', hostId: null, path: '/Users/dev/website', level: 'write' },
      { kind: 'ssh', serverId: 'srv-stage', level: 'exec' },
    ]
    expect(widerGrantIndices(proposed, proposerGrants, () => 'darwin')).toEqual([1, 2])
  })

  it('resolves subdirectories inside granted extra folders while rejecting sibling prefixes and dangerous subdirs (#4281)', () => {
    const localHost: BotHostTarget = {
      hostId: null,
      name: 'MacBook Pro',
      platform: 'darwin',
      online: true,
      self: true,
      projects: [{ path: '/Users/alice/repo', name: 'repo' }],
      agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
      load: { cpuPct: null, memPct: null, workingSessions: 0 },
    }
    const remoteHost: BotHostTarget = {
      hostId: 'host-linux',
      name: 'Linux Box',
      platform: 'linux',
      online: true,
      self: false,
      projects: [{ path: '/srv/api', name: 'api' }],
      agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
      load: { cpuPct: null, memPct: null, workingSessions: 0 },
    }
    const hosts: BotAuthorizedHost[] = [
      {
        hostId: 'host-linux',
        projectMode: 'all_projects',
        projects: [],
        extraFolders: [{ path: '/srv/shared/notes', name: 'notes', access: 'write' }],
      },
    ]

    expect(
      resolveAuthorizedTarget(
        { authorizedHosts: hosts },
        'host-linux',
        '/srv/shared/notes/ideas/sub',
        [localHost, remoteHost],
      ),
    ).toMatchObject({
      ok: true,
      source: 'extra_folder',
      folderAccess: 'write',
      project: { path: '/srv/shared/notes/ideas/sub', name: 'sub' },
    })
    expect(
      resolveAuthorizedTarget({ authorizedHosts: hosts }, 'host-linux', '/srv/shared/notes-other', [
        localHost,
        remoteHost,
      ]),
    ).toMatchObject({ ok: false })
    expect(
      resolveAuthorizedTarget({ authorizedHosts: hosts }, 'host-linux', '/srv/shared/notes/.ssh', [
        localHost,
        remoteHost,
      ]),
    ).toMatchObject({ ok: false, code: 'dangerous_path' })
    expect(
      resolveAuthorizedTarget(
        { authorizedHosts: hosts },
        'host-linux',
        '/srv/shared/notes/sub/../ideas',
        [localHost, remoteHost],
      ),
    ).toMatchObject({ ok: false, code: 'invalid_path' })
  })
})

describe('Bot MCP tool grants (#4605)', () => {
  it('validates, normalizes, adds, checks, and removes concrete mcp_tool grants', () => {
    expect(isBotGrant({ kind: 'mcp_tool', server: 'magpie', tool: 'yunxiao__get_user' })).toBe(true)
    expect(
      isBotGrant({ kind: 'mcp_tool', server: 'magpie', tool: 'yunxiao__get_user', grantedAt: 100 }),
    ).toBe(true)
    expect(isBotGrant({ kind: 'mcp_tool', server: '', tool: 'get_user' })).toBe(false)
    expect(isBotGrant({ kind: 'mcp_tool', server: 'magpie', tool: 'yunxiao__*' })).toBe(false)
    expect(isBotGrant({ kind: 'mcp_tool', server: '*', tool: 'get_user' })).toBe(false)
    expect(isBotGrant({ kind: 'mcp_tool', server: 'magpie', tool: 'get_user', extra: true })).toBe(
      false,
    )

    const normalized = normalizeBotGrants([
      { kind: 'mcp_tool', server: ' magpie ', tool: ' yunxiao__get_user ', grantedAt: 100 },
      { kind: 'mcp_tool', server: 'magpie', tool: 'yunxiao__get_user', grantedAt: 200 },
      { kind: 'mcp_tool', server: 'github', tool: 'list_issues' },
      { kind: 'mcp_tool', server: 'magpie', tool: '*' },
    ])
    expect(normalized).toEqual([
      { kind: 'mcp_tool', server: 'magpie', tool: 'yunxiao__get_user', grantedAt: 200 },
      { kind: 'mcp_tool', server: 'github', tool: 'list_issues' },
    ])

    expect(hasBotMcpToolGrant(normalized, 'magpie', 'yunxiao__get_user')).toBe(true)
    expect(hasBotMcpToolGrant(normalized, 'magpie', 'yunxiao__create_workitem')).toBe(false)
    expect(mcpToolGrantsOf(normalized)).toHaveLength(2)

    const added = addBotMcpToolGrant(normalized, {
      server: 'linear',
      tool: 'get_issue',
      grantedAt: 300,
    })
    expect(hasBotMcpToolGrant(added, 'linear', 'get_issue')).toBe(true)
    const removed = removeBotMcpToolGrant(added, 'magpie', 'yunxiao__get_user')
    expect(hasBotMcpToolGrant(removed, 'magpie', 'yunxiao__get_user')).toBe(false)
    expect(hasBotMcpToolGrant(removed, 'linear', 'get_issue')).toBe(true)

    // mcp_tool grants never leak into place levels or authorizedHosts.
    expect(authorizedHostsFromGrants(removed)).toEqual([])
    expect(highestGrantLevel(removed)).toBeNull()
    expect(
      grantLevelForTarget(removed, [], { hostId: null, path: '/app', source: 'project' }, 'darwin'),
    ).toBeNull()

    // Proposer check flags unheld mcp_tool grants.
    expect(
      grantNotHeldBy({ kind: 'mcp_tool', server: 'linear', tool: 'get_issue' }, removed, 'darwin'),
    ).toBe(false)
    expect(
      grantNotHeldBy(
        { kind: 'mcp_tool', server: 'magpie', tool: 'yunxiao__get_user' },
        removed,
        'darwin',
      ),
    ).toBe(true)
  })
})

describe('requestedModeGrantLevel and botWorkExecutionLevel (#7424)', () => {
  const modeOption = (value: string, extra?: Partial<ConfigOption>): ConfigOption => ({
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value,
    choices: [],
    ...extra,
  })

  it('maps ranked and cross-harness mode strings to exact BotGrantLevel ceilings', () => {
    expect(grantLevelOfModeRank(1)).toBe('read')
    expect(grantLevelOfModeRank(2)).toBe('write')
    expect(grantLevelOfModeRank(3)).toBe('commands')
    expect(grantLevelOfModeRank(4)).toBe('full')

    // Antigravity (including added accounts)
    expect(requestedModeGrantLevel('antigravity', 'auto')).toBe('commands')
    expect(requestedModeGrantLevel('antigravity~max-2', 'auto')).toBe('commands')
    expect(requestedModeGrantLevel('antigravity', 'accept-edits')).toBe('write')
    expect(requestedModeGrantLevel('antigravity', 'acceptEdits')).toBe('write')
    expect(requestedModeGrantLevel('antigravity', 'workspace-write')).toBe('write')
    expect(requestedModeGrantLevel('antigravity', 'default')).toBe('read')
    expect(requestedModeGrantLevel('antigravity', 'plan')).toBe('read')
    expect(requestedModeGrantLevel('antigravity', 'read-only')).toBe('read')
    expect(requestedModeGrantLevel('antigravity', 'dangerously-skip-permissions')).toBe('full')
    expect(requestedModeGrantLevel('antigravity', 'full-access')).toBe('full')
    expect(requestedModeGrantLevel('antigravity', 'always-approve')).toBe('full')
    expect(requestedModeGrantLevel('antigravity', '')).toBeNull()
    expect(requestedModeGrantLevel('antigravity', null)).toBeNull()
    expect(requestedModeGrantLevel('antigravity', undefined)).toBeNull()

    // Claude Code
    expect(requestedModeGrantLevel('claude-code', 'auto')).toBe('commands')
    expect(requestedModeGrantLevel('claude-code', 'acceptEdits')).toBe('write')
    expect(requestedModeGrantLevel('claude-code', 'accept-edits')).toBe('write')
    expect(requestedModeGrantLevel('claude-code', 'workspace-write')).toBe('write')
    expect(requestedModeGrantLevel('claude-code', 'default')).toBe('read')
    expect(requestedModeGrantLevel('claude-code', 'plan')).toBe('read')
    expect(requestedModeGrantLevel('claude-code', 'dontAsk')).toBe('read')
    expect(requestedModeGrantLevel('claude-code', 'read-only')).toBe('read')
    expect(requestedModeGrantLevel('claude-code', 'bypassPermissions')).toBe('full')
    expect(requestedModeGrantLevel('claude-code', 'full-access')).toBe('full')

    // Codex
    expect(requestedModeGrantLevel('codex', 'agent')).toBe('commands')
    expect(requestedModeGrantLevel('codex', 'auto')).toBe('commands')
    expect(requestedModeGrantLevel('codex', 'workspace-write')).toBe('write')
    expect(requestedModeGrantLevel('codex', 'accept-edits')).toBe('write')
    expect(requestedModeGrantLevel('codex', 'read-only')).toBe('read')
    expect(requestedModeGrantLevel('codex', 'plan')).toBe('read')
    expect(requestedModeGrantLevel('codex', 'default')).toBe('read')
    expect(requestedModeGrantLevel('codex', 'danger-full-access-ask')).toBe('full')
    expect(requestedModeGrantLevel('codex', 'agent-full-access')).toBe('full')
    expect(requestedModeGrantLevel('codex', 'full-access')).toBe('full')

    // DeepSeek, Grok, Pi, OMP (reflecting each harness's real clamped rank)
    expect(requestedModeGrantLevel('deepseek', 'auto')).toBe('write')
    expect(requestedModeGrantLevel('deepseek', 'workspace-write')).toBe('write')
    expect(requestedModeGrantLevel('deepseek', 'danger-full-access')).toBe('full')
    expect(requestedModeGrantLevel('grok', 'auto')).toBe('commands')
    expect(requestedModeGrantLevel('grok', 'accept-edits')).toBe('read')
    expect(requestedModeGrantLevel('grok', 'bypassPermissions')).toBe('full')
    expect(requestedModeGrantLevel('pi', 'auto')).toBe('commands')
    expect(requestedModeGrantLevel('pi', 'accept-edits')).toBe('write')
    expect(requestedModeGrantLevel('pi', 'full-access')).toBe('full')
    expect(requestedModeGrantLevel('omp', 'auto')).toBe('commands')
    expect(requestedModeGrantLevel('omp', 'accept-edits')).toBe('read')

    // Unranked / ACP harnesses
    expect(requestedModeGrantLevel('opencode', 'plan')).toBe('read')
    expect(requestedModeGrantLevel('opencode', 'default')).toBe('read')
    expect(requestedModeGrantLevel('opencode', 'ask')).toBe('read')
    expect(requestedModeGrantLevel('opencode', 'read-only')).toBe('read')
    expect(requestedModeGrantLevel('opencode', 'accept-edits')).toBe('write')
    expect(requestedModeGrantLevel('opencode', 'workspace-write')).toBe('write')
    expect(requestedModeGrantLevel('opencode', 'auto')).toBe('commands')
    expect(requestedModeGrantLevel('opencode', 'agent')).toBe('commands')
    expect(requestedModeGrantLevel('opencode', 'full-access')).toBe('full')
    expect(requestedModeGrantLevel('opencode', 'yolo')).toBe('full')
    expect(requestedModeGrantLevel('opencode', 'build')).toBeNull()
  })

  it('narrows effectiveBotRequestLevel by requestedMode without ever widening', () => {
    const scope = { level: 'commands' as const, web: true }
    expect(
      effectiveBotRequestLevel({
        agentId: 'antigravity',
        level: 'full',
        requestedMode: 'auto',
        scope,
      }),
    ).toBe('commands')
    expect(
      effectiveBotRequestLevel({
        agentId: 'claude-code',
        level: 'full',
        requestedMode: 'accept-edits',
        scope,
      }),
    ).toBe('write')
    expect(
      effectiveBotRequestLevel({
        agentId: 'antigravity',
        level: 'full',
        requestedMode: 'plan',
        scope,
      }),
    ).toBe('read')
    expect(
      effectiveBotRequestLevel({
        agentId: 'antigravity',
        level: 'write',
        requestedMode: 'auto',
        scope: { level: 'edit', web: true },
      }),
    ).toBe('write')
    expect(
      effectiveBotRequestLevel({
        agentId: 'claude-code',
        level: 'commands',
        requestedMode: 'full-access',
        scope,
      }),
    ).toBe('commands')
    expect(
      effectiveBotRequestLevel({
        agentId: 'codex',
        level: undefined,
        requestedMode: 'workspace-write',
        scope,
      }),
    ).toBe('write')
  })

  it('narrows legacy persisted BotRequest records and live session.config modes in botWorkExecutionLevel', () => {
    const fullScope = { level: 'commands' as const, web: true }

    // Legacy persisted v0.1.84 records with stale level: 'full' and explicit requestedMode
    expect(
      botWorkExecutionLevel('antigravity', {
        level: 'full',
        requestedMode: 'auto',
        scope: fullScope,
      }),
    ).toBe('commands')
    expect(
      botWorkExecutionLevel('claude-code', {
        level: 'full',
        requestedMode: 'accept-edits',
        scope: fullScope,
      }),
    ).toBe('write')
    expect(
      botWorkExecutionLevel('codex', {
        level: 'full',
        requestedMode: 'workspace-write',
        scope: fullScope,
      }),
    ).toBe('write')
    expect(
      botWorkExecutionLevel('antigravity', {
        level: 'full',
        requestedMode: 'default',
        scope: fullScope,
      }),
    ).toBe('read')
    expect(
      botWorkExecutionLevel('claude-code', {
        level: 'full',
        requestedMode: 'plan',
        scope: fullScope,
      }),
    ).toBe('read')
    expect(
      botWorkExecutionLevel('opencode', {
        level: 'full',
        requestedMode: 'build',
        scope: fullScope,
      }),
    ).toBe('commands')

    // Kimi Code (#13529): auto is Full access ('full'), yolo is Ask When Needed ('commands')
    expect(requestedModeGrantLevel('kimi', 'auto')).toBe('full')
    expect(requestedModeGrantLevel('kimi', 'yolo')).toBe('commands')
    expect(requestedModeGrantLevel('kimi', 'default')).toBe('read')
    expect(requestedModeGrantLevel('kimi', 'plan')).toBe('read')
    expect(requestedModeGrantLevel('zcode', 'yolo')).toBe('full')
    expect(
      botWorkExecutionLevel('kimi', {
        level: 'full',
        requestedMode: 'auto',
        scope: fullScope,
      }),
    ).toBe('full')
    expect(
      botWorkExecutionLevel('kimi', {
        level: 'full',
        requestedMode: 'yolo',
        scope: fullScope,
      }),
    ).toBe('commands')
    expect(
      botWorkExecutionLevel('kimi', { level: 'full', scope: fullScope }, [modeOption('yolo')]),
    ).toBe('commands')
    expect(
      botWorkExecutionLevel('kimi', { level: 'full', scope: fullScope }, [modeOption('auto')]),
    ).toBe('full')

    // Live session.config narrower mode fallback when request lacks requestedMode
    expect(
      botWorkExecutionLevel('antigravity', { level: 'full', scope: fullScope }, [
        modeOption('auto'),
      ]),
    ).toBe('commands')
    expect(
      botWorkExecutionLevel('claude-code', { level: 'full', scope: fullScope }, [
        modeOption('acceptEdits'),
      ]),
    ).toBe('write')
    expect(
      botWorkExecutionLevel('claude-code', { level: 'full', scope: fullScope }, [
        modeOption('default'),
      ]),
    ).toBe('read')
    expect(
      botWorkExecutionLevel('codex', { level: 'full', scope: fullScope }, [
        modeOption('agent-full-access'),
        {
          id: 'collaboration_mode',
          name: 'Collaboration',
          category: 'other',
          type: 'select',
          value: 'plan',
          choices: [],
        },
      ]),
    ).toBe('read')

    // Normal Full access requests (including pending in-turn Full access upgrades) stay 'full'
    expect(
      botWorkExecutionLevel('antigravity', { level: 'full', scope: fullScope }, [
        modeOption('dangerously-skip-permissions'),
      ]),
    ).toBe('full')
    expect(
      botWorkExecutionLevel(
        'antigravity',
        { level: 'full', requestedMode: 'full-access', scope: fullScope },
        [modeOption('dangerously-skip-permissions')],
      ),
    ).toBe('full')
    expect(
      botWorkExecutionLevel('antigravity', { level: 'full', scope: fullScope }, [
        modeOption('auto', { pending: { value: 'dangerously-skip-permissions', wait: 'turn' } }),
      ]),
    ).toBe('full')

    // Scope-gated asking modes on BOT_GATED_HARNESSES do not falsely downgrade write/commands work
    expect(
      botWorkExecutionLevel('claude-code', { level: 'commands', scope: fullScope }, [
        modeOption('default'),
      ]),
    ).toBe('commands')
    expect(
      botWorkExecutionLevel(
        'claude-code',
        { level: 'write', scope: { level: 'edit', web: true } },
        [modeOption('default')],
      ),
    ).toBe('write')
    expect(
      botWorkExecutionLevel('pi', { level: 'commands', scope: fullScope }, [modeOption('default')]),
    ).toBe('commands')
    expect(
      botWorkExecutionLevel('codex', { level: 'commands', scope: fullScope }, [
        modeOption('workspace-write'),
      ]),
    ).toBe('commands')
    expect(
      botWorkExecutionLevel('codex', { level: 'commands', scope: fullScope }, [
        modeOption('workspace-write'),
        {
          id: 'collaboration_mode',
          name: 'Collaboration',
          category: 'other',
          type: 'select',
          value: 'plan',
          choices: [],
        },
      ]),
    ).toBe('read')

    // Never widens above request.level even if live config reports a broader mode
    expect(
      botWorkExecutionLevel(
        'antigravity',
        { level: 'write', scope: { level: 'edit', web: true } },
        [modeOption('auto')],
      ),
    ).toBe('write')

    // Fallback without a cached request preserves unambiguous ranked mode detection
    expect(botWorkExecutionLevel('antigravity', undefined, [modeOption('auto')])).toBe('commands')
    expect(botWorkExecutionLevel('antigravity', undefined, [modeOption('default')])).toBe('read')
    expect(botWorkExecutionLevel('claude-code', undefined, [modeOption('default')])).toBeNull()
    expect(botWorkExecutionLevel('claude-code', undefined, [modeOption('plan')])).toBe('read')
    expect(botWorkExecutionLevel('codex', undefined, [modeOption('workspace-write')])).toBe('write')
  })
})

describe('Authorized project subdirectory inheritance (#7777)', () => {
  const localHost: BotHostTarget = {
    hostId: null,
    name: 'My Mac',
    platform: 'darwin',
    online: true,
    self: true,
    projects: [
      { path: '/Users/dev/contribute', name: 'contribute' },
      { path: '/Users/dev/contribute/private-proj', name: 'private-proj' },
    ],
    agents: [{ id: 'antigravity', name: 'Antigravity', ready: true, mcp: true }],
    load: { cpuPct: null, memPct: null, workingSessions: 0 },
  }
  const winHost: BotHostTarget = {
    hostId: 'host-win',
    name: 'Windows Box',
    platform: 'win32',
    online: true,
    self: false,
    projects: [{ path: 'C:\\work\\contribute', name: 'contribute' }],
    agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
    load: { cpuPct: null, memPct: null, workingSessions: 0 },
  }

  it('resolves subdirectories strictly inside authorized projects and blocks traversal, sibling prefixes, secrets, and unauthorized child projects', () => {
    const selectedHosts: BotAuthorizedHost[] = [
      {
        hostId: null,
        projectMode: 'selected_projects',
        projects: [{ path: '/Users/dev/contribute', name: 'contribute' }],
      },
      {
        hostId: 'host-win',
        projectMode: 'selected_projects',
        projects: [{ path: 'C:\\work\\contribute', name: 'contribute' }],
      },
    ]

    // Subdirectory inside selected authorized project inherits via extra_folder with inheritedProjectPath.
    expect(
      resolveAuthorizedTarget(
        { authorizedHosts: selectedHosts },
        null,
        '/Users/dev/contribute/Pearl',
        [localHost, winHost],
      ),
    ).toMatchObject({
      ok: true,
      source: 'extra_folder',
      project: { path: '/Users/dev/contribute/Pearl', name: 'Pearl' },
      inheritedProjectPath: '/Users/dev/contribute',
    })

    // Deeply nested subdirectory and Windows case-insensitive subdirectory also inherit cleanly.
    expect(
      resolveAuthorizedTarget(
        { authorizedHosts: selectedHosts },
        'host-win',
        'c:\\WORK\\contribute\\Pearl\\packages\\core',
        [localHost, winHost],
      ),
    ).toMatchObject({
      ok: true,
      source: 'extra_folder',
      project: { path: 'c:\\WORK\\contribute\\Pearl\\packages\\core', name: 'core' },
      inheritedProjectPath: 'C:\\work\\contribute',
    })

    // Sibling prefix collision never inherits.
    expect(
      resolveAuthorizedTarget(
        { authorizedHosts: selectedHosts },
        null,
        '/Users/dev/contribute-other',
        [localHost, winHost],
      ),
    ).toMatchObject({ ok: false, code: 'project_unregistered' })

    // Path traversal escaping or containing raw `..` segments never inherits.
    expect(
      resolveAuthorizedTarget(
        { authorizedHosts: selectedHosts },
        null,
        '/Users/dev/contribute/../secret',
        [localHost, winHost],
      ),
    ).toMatchObject({ ok: false, code: 'project_unregistered' })
    expect(
      resolveAuthorizedTarget(
        { authorizedHosts: selectedHosts },
        null,
        '/Users/dev/contribute/sub/../Pearl',
        [localHost, winHost],
      ),
    ).toMatchObject({ ok: false, code: 'invalid_path' })
    expect(
      resolveAuthorizedTarget(
        { authorizedHosts: selectedHosts },
        'host-win',
        'C:\\work\\contribute\\..\\secret',
        [localHost, winHost],
      ),
    ).toMatchObject({ ok: false, code: 'project_unregistered' })

    // Sensitive/internal subdirectories inside an authorized project are blocked as dangerous_path.
    for (const secretPath of [
      '/Users/dev/contribute/.git',
      '/Users/dev/contribute/Pearl/.git',
      '/Users/dev/contribute/Pearl/.ssh',
      '/Users/dev/contribute/.env',
    ]) {
      expect(
        resolveAuthorizedTarget({ authorizedHosts: selectedHosts }, null, secretPath, [
          localHost,
          winHost,
        ]),
      ).toMatchObject({ ok: false, code: 'dangerous_path' })
    }

    // Independently registered unauthorized child project and its subdirectories cannot inherit from outer project.
    expect(
      resolveAuthorizedTarget(
        { authorizedHosts: selectedHosts },
        null,
        '/Users/dev/contribute/private-proj',
        [localHost, winHost],
      ),
    ).toMatchObject({
      ok: false,
      code: 'project_unauthorized',
      matchedRegisteredProject: {
        path: '/Users/dev/contribute/private-proj',
        name: 'private-proj',
      },
    })
    expect(
      resolveAuthorizedTarget(
        { authorizedHosts: selectedHosts },
        null,
        '/Users/dev/contribute/private-proj/src',
        [localHost, winHost],
      ),
    ).toMatchObject({
      ok: false,
      code: 'project_unauthorized',
      matchedRegisteredProject: {
        path: '/Users/dev/contribute/private-proj',
        name: 'private-proj',
      },
    })

    // Computer (all_projects) authorization covers subdirectories of registered projects, never arbitrary folders.
    const allProjectsHosts: BotAuthorizedHost[] = [
      { hostId: null, projectMode: 'all_projects', projects: [] },
    ]
    expect(
      resolveAuthorizedTarget(
        { authorizedHosts: allProjectsHosts },
        null,
        '/Users/dev/contribute/Pearl',
        [localHost],
      ),
    ).toMatchObject({
      ok: true,
      source: 'extra_folder',
      inheritedProjectPath: '/Users/dev/contribute',
    })
    expect(
      resolveAuthorizedTarget({ authorizedHosts: allProjectsHosts }, null, '/Users/dev/unrelated', [
        localHost,
      ]),
    ).toMatchObject({ ok: false, code: 'project_unregistered' })
  })

  it('computes grantLevelForTarget for inherited project subdirectories while isolating computer grants and narrower child projects', () => {
    const projectOnlyGrants: BotGrant[] = [
      { kind: 'project', hostId: null, path: '/Users/dev/contribute', level: 'full' },
      { kind: 'project', hostId: null, path: '/Users/dev/contribute/private-proj', level: 'read' },
    ]
    expect(
      grantLevelForTarget(
        projectOnlyGrants,
        [],
        {
          hostId: null,
          path: '/Users/dev/contribute/Pearl',
          source: 'extra_folder',
          inheritedProjectPath: '/Users/dev/contribute',
        },
        'darwin',
      ),
    ).toBe('full')
    // Without inheritedProjectPath, project grant still covers strict subdirectories, never sibling prefixes or traversals.
    expect(
      grantLevelForTarget(
        projectOnlyGrants,
        [],
        { hostId: null, path: '/Users/dev/contribute/Pearl', source: 'extra_folder' },
        'darwin',
      ),
    ).toBe('full')
    expect(
      grantLevelForTarget(
        projectOnlyGrants,
        [],
        { hostId: null, path: '/Users/dev/contribute-other', source: 'extra_folder' },
        'darwin',
      ),
    ).toBeNull()
    expect(
      grantLevelForTarget(
        projectOnlyGrants,
        [],
        { hostId: null, path: '/Users/dev/contribute/../secret', source: 'extra_folder' },
        'darwin',
      ),
    ).toBeNull()
    // Narrower separately registered child project keeps its own 'read' level instead of inheriting outer 'full'.
    expect(
      grantLevelForTarget(
        projectOnlyGrants,
        [],
        {
          hostId: null,
          path: '/Users/dev/contribute/private-proj/src',
          source: 'extra_folder',
          inheritedProjectPath: '/Users/dev/contribute/private-proj',
        },
        'darwin',
      ),
    ).toBe('read')

    // Computer grant applies to extra_folder ONLY when a valid enclosing inheritedProjectPath is provided.
    const computerOnlyGrants: BotGrant[] = [{ kind: 'computer', hostId: null, level: 'full' }]
    expect(
      grantLevelForTarget(
        computerOnlyGrants,
        [],
        {
          hostId: null,
          path: '/Users/dev/contribute/Pearl',
          source: 'extra_folder',
          inheritedProjectPath: '/Users/dev/contribute',
        },
        'darwin',
      ),
    ).toBe('full')
    // Mismatched inheritedProjectPath (target not inside it) is ignored.
    expect(
      grantLevelForTarget(
        computerOnlyGrants,
        [],
        {
          hostId: null,
          path: '/Users/dev/outside',
          source: 'extra_folder',
          inheritedProjectPath: '/Users/dev/contribute',
        },
        'darwin',
      ),
    ).toBeNull()
    expect(
      grantLevelForTarget(
        computerOnlyGrants,
        [],
        { hostId: null, path: '/Users/dev/outside', source: 'extra_folder' },
        'darwin',
      ),
    ).toBeNull()
  })
})

describe('Bot routine permissionMode capping (#6948)', () => {
  it('caps requested permissionMode to the Bot grant ceiling and fails closed without a grant', () => {
    expect(capBotRoutinePermissionMode(null, 'full')).toBeNull()
    expect(capBotRoutinePermissionMode(undefined, 'full')).toBeNull()
    expect(capBotRoutinePermissionMode('full-access', null)).toBeNull()

    expect(capBotRoutinePermissionMode('full-access', 'full')).toBe('full-access')
    expect(capBotRoutinePermissionMode('auto', 'full')).toBe('auto')
    expect(capBotRoutinePermissionMode('accept-edits', 'full')).toBe('accept-edits')
    expect(capBotRoutinePermissionMode('ask', 'full')).toBe('ask')

    expect(capBotRoutinePermissionMode('full-access', 'commands')).toBe('auto')
    expect(capBotRoutinePermissionMode('auto', 'commands')).toBe('auto')
    expect(capBotRoutinePermissionMode('accept-edits', 'commands')).toBe('accept-edits')

    expect(capBotRoutinePermissionMode('full-access', 'write')).toBe('accept-edits')
    expect(capBotRoutinePermissionMode('auto', 'write')).toBe('accept-edits')
    expect(capBotRoutinePermissionMode('accept-edits', 'write')).toBe('accept-edits')
    expect(capBotRoutinePermissionMode('ask', 'write')).toBe('ask')

    expect(capBotRoutinePermissionMode('full-access', 'read')).toBe('ask')
    expect(capBotRoutinePermissionMode('auto', 'read')).toBe('ask')
    expect(capBotRoutinePermissionMode('accept-edits', 'read')).toBe('ask')
    expect(capBotRoutinePermissionMode('ask', 'read')).toBe('ask')
  })

  it('runs a Bot routine at its capped mode, or without one at its scope capped to the grant', () => {
    for (const grantLevel of BOT_GRANT_LEVELS) {
      for (const requested of [null, ...WORKFLOW_PERMISSION_MODES]) {
        for (const scopeLevel of ['read', 'edit', 'commands'] as const) {
          for (const workspace of [true, false]) {
            const permissionMode = capBotRoutinePermissionMode(requested, grantLevel)
            const level =
              permissionMode !== null
                ? grantLevelOfWorkflowPermission(permissionMode)
                : minGrantLevel(
                    workspace ? BOT_WORKSPACE_LEVEL : grantLevel,
                    grantLevelOfScope(scopeLevel),
                  )
            expect(
              botRoutineLevel({
                permissionMode: requested,
                scope: { level: scopeLevel, web: false },
                grantLevel,
                workspace,
              }),
            ).toEqual({
              permissionMode,
              level,
              scope: { level: scopeLevelOf(level === 'full' ? 'commands' : level), web: false },
            })
          }
        }
      }
    }
  })

  it('checks whether a permissionMode fits within a Bot grant ceiling', () => {
    expect(botRoutinePermissionAllowed('full-access', 'full')).toBe(true)
    expect(botRoutinePermissionAllowed('full-access', 'commands')).toBe(false)
    expect(botRoutinePermissionAllowed('auto', 'commands')).toBe(true)
    expect(botRoutinePermissionAllowed('auto', 'write')).toBe(false)
    expect(botRoutinePermissionAllowed('accept-edits', 'write')).toBe(true)
    expect(botRoutinePermissionAllowed('accept-edits', 'read')).toBe(false)
    expect(botRoutinePermissionAllowed('ask', 'read')).toBe(true)
    expect(botRoutinePermissionAllowed('ask', null)).toBe(false)
  })
})

describe('resolveBotHandoffWorkspaceLevel (#6722)', () => {
  const fullGrants: BotGrant[] = [{ kind: 'computer', hostId: null, level: 'full' }]
  const commandsGrants: BotGrant[] = [
    { kind: 'project', hostId: null, path: '/app', level: 'commands' },
  ]
  const writeGrants: BotGrant[] = [{ kind: 'project', hostId: null, path: '/app', level: 'write' }]
  const readGrants: BotGrant[] = [{ kind: 'project', hostId: null, path: '/app', level: 'read' }]

  it('computes min(callerLevel, max(targetHighestGrant, targetConfiguredLevel)) for unpinned Bots', () => {
    // Full-access caller + full-granted unpinned target reaches full even when configured fallback is narrower.
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetConfiguredLevel: 'commands',
        targetGrants: fullGrants,
        targetAgentId: 'claude-code',
      }),
    ).toBe('full')
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetConfiguredLevel: 'read',
        targetGrants: fullGrants,
        targetAgentId: 'claude-code',
      }),
    ).toBe('full')

    // Target configured Full access lifts workspace even with no place grants (still capped by caller).
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetConfiguredLevel: 'full',
        targetGrants: [],
        targetAgentId: 'claude-code',
      }),
    ).toBe('full')

    // Narrower target grants + narrower configured levels stay strictly bounded below full.
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetConfiguredLevel: 'commands',
        targetGrants: commandsGrants,
        targetAgentId: 'claude-code',
      }),
    ).toBe('commands')
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetConfiguredLevel: 'read',
        targetGrants: writeGrants,
        targetAgentId: 'claude-code',
      }),
    ).toBe('write')
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetConfiguredLevel: 'read',
        targetGrants: readGrants,
        targetAgentId: 'claude-code',
      }),
    ).toBe('read')
  })

  it('honors explicit targetChatLevel pins and clamps caller ceilings and requestedMode fail-closed', () => {
    // Explicit Bot-level pin caps handoff even when target holds full grants and full configured start mode.
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetChatLevel: 'write',
        targetConfiguredLevel: 'full',
        targetGrants: fullGrants,
        targetAgentId: 'claude-code',
      }),
    ).toBe('write')
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetChatLevel: 'read',
        targetConfiguredLevel: 'full',
        targetGrants: fullGrants,
        targetAgentId: 'claude-code',
      }),
    ).toBe('read')

    // Caller below full-access never escalates, even when requestedMode asks for full-access.
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'commands',
        targetConfiguredLevel: 'full',
        targetGrants: fullGrants,
        targetAgentId: 'claude-code',
        requestedMode: 'bypassPermissions',
      }),
    ).toBe('commands')
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'write',
        targetConfiguredLevel: 'full',
        targetGrants: fullGrants,
        targetAgentId: 'claude-code',
        requestedMode: 'full-access',
      }),
    ).toBe('write')
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'read',
        targetConfiguredLevel: 'full',
        targetGrants: fullGrants,
        targetAgentId: 'claude-code',
        requestedMode: 'bypassPermissions',
      }),
    ).toBe('read')

    // Narrower requestedMode and levelCap clamp cleanly across harnesses.
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetConfiguredLevel: 'full',
        targetGrants: fullGrants,
        targetAgentId: 'claude-code',
        requestedMode: 'auto',
      }),
    ).toBe('commands')
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetConfiguredLevel: 'full',
        targetGrants: fullGrants,
        targetAgentId: 'claude-code',
        requestedMode: 'accept-edits',
      }),
    ).toBe('write')
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetConfiguredLevel: 'full',
        targetGrants: fullGrants,
        targetAgentId: 'claude-code',
        requestedMode: 'plan',
      }),
    ).toBe('read')
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetConfiguredLevel: 'full',
        targetGrants: fullGrants,
        targetAgentId: 'codex',
        requestedMode: 'read-only',
      }),
    ).toBe('read')
    expect(
      resolveBotHandoffWorkspaceLevel({
        callerLevel: 'full',
        targetConfiguredLevel: 'full',
        targetGrants: fullGrants,
        targetAgentId: 'claude-code',
        levelCap: 'write',
      }),
    ).toBe('write')
  })
})
