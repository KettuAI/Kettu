import { describe, expect, it } from 'vitest'
import {
  addBotMcpToolGrant,
  authorizedHostsFromGrants,
  botGrantRowDisplay,
  botTargetAccessMigrationLevel,
  botTurnLevel,
  botWorktreeForLevel,
  callerLevelOfRank,
  deduplicateBotGrants,
  entryCeiling,
  grantLevelForTarget,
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
  scopeOfLevel,
  sshGrantsAt,
  widerGrantIndices,
  workflowPermissionOfGrantLevel,
} from './bot-grants'
import {
  isBotGrant,
  resolveAuthorizedTarget,
  type BotAuthorizedHost,
  type BotGrant,
  type BotHostTarget,
} from './bots'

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
      { kind: 'project', hostId: null, path: '/a', level: 'commands' },
      { kind: 'computer', hostId: 'h1', level: 'write' },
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
      { kind: 'project', hostId: null, path: '/workspace/demo/', level: 'commands' },
      { kind: 'project', hostId: 'host-remote', path: '/srv/app', level: 'full' },
      { kind: 'folder', hostId: null, path: '/workspace', level: 'write' },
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
      { kind: 'computer', hostId: null, level: 'commands' },
      { kind: 'project', hostId: 'host-linux', path: '/srv/api', name: 'api', level: 'commands' },
      { kind: 'folder', hostId: 'host-linux', path: '/data/logs', level: 'read' },
      { kind: 'folder', hostId: 'host-linux', path: '/data/out', level: 'commands' },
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
      { kind: 'project', hostId: 'win-box', path: 'c:/work/demo/', level: 'commands' },
      { kind: 'folder', hostId: 'win-box', path: 'C:\\Work', level: 'write' },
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
