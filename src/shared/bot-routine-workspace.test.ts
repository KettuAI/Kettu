import { describe, expect, it } from 'vitest'
import type { Project } from '@shared/agent-host'
import type { BotGrant } from '@shared/bots'
import {
  botRoutineGrantLevel,
  botRoutineRunSessionPath,
  botRoutineWorkspaceName,
  botRoutineWorkspaces,
  botRoutineWorkspaceValue,
} from '@shared/bot-routine-workspace'

const HOST_A = 'a'.repeat(32)
const HOST_B = 'b'.repeat(32)

const onHost = (hostId: string | null, path: string): string =>
  hostId === null ? path : `kettu-host:${hostId}:${path}`

function project(hostId: string | null, rawPath: string, name: string): Project {
  return {
    path: onHost(hostId, rawPath),
    name,
    lastOpenedAt: 1_000,
    missing: false,
  }
}

describe('botRoutineWorkspaces', () => {
  it('includes home-host project and folder grants (grant.hostId === null) for a remote Bot', () => {
    const grants: BotGrant[] = [
      { kind: 'project', hostId: null, path: '/srv/api', name: 'API', level: 'commands' },
      { kind: 'folder', hostId: null, path: '/srv/logs', level: 'read' },
      { kind: 'project', hostId: HOST_B, path: '/peer/other', name: 'Peer App', level: 'write' },
      { kind: 'folder', hostId: HOST_B, path: '/peer/docs', name: 'Peer Docs', level: 'read' },
      { kind: 'ssh', serverId: 'srv-1', name: 'Prod', level: 'read' },
      { kind: 'mcp_tool', server: 'github', tool: 'list_issues' },
    ]
    const projects: Project[] = [
      project(null, '/srv/api', 'Local API Shadow'),
      project(HOST_A, '/srv/api', 'Remote API'),
      project(HOST_B, '/peer/other', 'Peer App'),
    ]

    expect(botRoutineWorkspaces({ grants }, projects, HOST_A, null)).toEqual([
      { path: '/srv/api', name: 'API' },
      { path: '/srv/logs', name: 'logs' },
    ])
  })

  it('expands a remote Bot home computer grant (grant.hostId === null) to home-host projects only', () => {
    const grants: BotGrant[] = [
      { kind: 'computer', hostId: null, level: 'commands' },
      { kind: 'computer', hostId: HOST_B, level: 'full' },
    ]
    const projects: Project[] = [
      project(null, '/local/app', 'Local App'),
      project(HOST_A, '/srv/web', 'Remote Web'),
      project(HOST_A, '/srv/worker', 'Remote Worker'),
      project(HOST_B, '/peer/web', 'Peer Web'),
    ]

    expect(botRoutineWorkspaces({ grants }, projects, HOST_A, null)).toEqual([
      { path: '/srv/web', name: 'Remote Web' },
      { path: '/srv/worker', name: 'Remote Worker' },
    ])
  })

  it('does not expand home projects when only a peer host has a computer grant', () => {
    const grants: BotGrant[] = [{ kind: 'computer', hostId: HOST_B, level: 'commands' }]
    const projects: Project[] = [
      project(HOST_A, '/srv/web', 'Remote Web'),
      project(HOST_B, '/peer/web', 'Peer Web'),
    ]

    expect(botRoutineWorkspaces({ grants }, projects, HOST_A, null)).toEqual([])
  })

  it('accepts explicit grant.hostId === home alongside null and keeps local Bot filtering intact', () => {
    const remoteGrants: BotGrant[] = [
      { kind: 'project', hostId: HOST_A, path: '/srv/explicit', name: 'Explicit', level: 'write' },
      { kind: 'project', hostId: null, path: '/srv/home-null', name: 'Home Null', level: 'write' },
    ]
    expect(botRoutineWorkspaces({ grants: remoteGrants }, [], HOST_A, null)).toEqual([
      { path: '/srv/explicit', name: 'Explicit' },
      { path: '/srv/home-null', name: 'Home Null' },
    ])

    const localGrants: BotGrant[] = [
      { kind: 'computer', hostId: null, level: 'commands' },
      { kind: 'project', hostId: HOST_A, path: '/srv/remote', name: 'Remote', level: 'write' },
    ]
    const projects: Project[] = [
      project(null, '/local/app', 'Local App'),
      project(HOST_A, '/srv/remote', 'Remote'),
    ]
    expect(botRoutineWorkspaces({ grants: localGrants }, projects, null, null)).toEqual([
      { path: '/local/app', name: 'Local App' },
    ])
  })

  it('disambiguates same-path projects by home host and deduplicates prefixed currentPath', () => {
    const grants: BotGrant[] = [
      { kind: 'project', hostId: null, path: '/work/app', level: 'write' },
      { kind: 'folder', hostId: null, path: '/work/ops', name: 'Ops Folder', level: 'read' },
    ]
    const projects: Project[] = [
      project(null, '/work/app', 'Local App'),
      project(HOST_A, '/work/app', 'Remote Host A App'),
    ]

    // Qualified currentPath on remote home host matches Remote Host A App and does not duplicate.
    const forProject = botRoutineWorkspaces(
      { grants },
      projects,
      HOST_A,
      onHost(HOST_A, '/work/app'),
    )
    expect(forProject).toEqual([
      { path: '/work/app', name: 'Remote Host A App' },
      { path: '/work/ops', name: 'Ops Folder' },
    ])

    // Qualified currentPath for an extra folder grant retains the folder grant's display label.
    const forFolder = botRoutineWorkspaces(
      { grants },
      projects,
      HOST_A,
      onHost(HOST_A, '/work/ops'),
    )
    expect(forFolder).toEqual([
      { path: '/work/ops', name: 'Ops Folder' },
      { path: '/work/app', name: 'Remote Host A App' },
    ])

    // Revoked workspace still appears once with bare path so existing routines remain selectable.
    const forRevoked = botRoutineWorkspaces(
      { grants },
      projects,
      HOST_A,
      onHost(HOST_A, '/work/legacy'),
    )
    expect(forRevoked).toEqual([
      { path: '/work/legacy', name: 'legacy' },
      { path: '/work/app', name: 'Remote Host A App' },
      { path: '/work/ops', name: 'Ops Folder' },
    ])
  })
})

describe('botRoutineWorkspaceValue and botRoutineWorkspaceName', () => {
  it('strips kettu-host prefix so dropdown value aligns with workspaces[*].path', () => {
    expect(botRoutineWorkspaceValue(null)).toBe('')
    expect(botRoutineWorkspaceValue('/local/app')).toBe('/local/app')
    expect(botRoutineWorkspaceValue(onHost(HOST_A, '/srv/app'))).toBe('/srv/app')
    expect(botRoutineWorkspaceValue(onHost(HOST_A, 'C:\\Work\\App'))).toBe('C:\\Work\\App')

    const grants: BotGrant[] = [
      { kind: 'project', hostId: null, path: '/srv/app', name: 'Srv App', level: 'write' },
    ]
    const remoteRoutinePath = onHost(HOST_A, '/srv/app')
    const choices = botRoutineWorkspaces({ grants }, [], HOST_A, remoteRoutinePath)
    const selectValue = botRoutineWorkspaceValue(remoteRoutinePath)
    expect(choices.some((choice) => choice.path === selectValue)).toBe(true)
  })

  it('formats workspace names from home host without leaking kettu-host prefixes on root paths', () => {
    const projects: Project[] = [
      project(null, '/srv/app', 'Local App'),
      project(HOST_A, '/srv/app', 'Remote App'),
    ]
    const grants: BotGrant[] = [
      { kind: 'folder', hostId: null, path: '/srv/logs', name: 'Server Logs', level: 'read' },
    ]

    expect(botRoutineWorkspaceName(onHost(HOST_A, '/srv/app'), projects, HOST_A, grants)).toBe(
      'Remote App',
    )
    expect(botRoutineWorkspaceName(onHost(HOST_A, '/srv/logs'), projects, HOST_A, grants)).toBe(
      'Server Logs',
    )
    expect(botRoutineWorkspaceName(onHost(HOST_A, '/'), projects, HOST_A)).toBe('/')
    expect(botRoutineWorkspaceName(onHost(HOST_A, 'C:\\'), projects, HOST_A)).toBe('C:')
  })
})

describe('botRoutineRunSessionPath', () => {
  it('does not double-prefix already qualified remote session projectPath', () => {
    const qualified = onHost(HOST_A, '/srv/app')
    expect(botRoutineRunSessionPath(HOST_A, qualified)).toBe(qualified)
    expect(botRoutineRunSessionPath(HOST_A, botRoutineRunSessionPath(HOST_A, qualified))).toBe(
      qualified,
    )

    // Qualified empty remote path (e.g. remote scratch session) must also stay single-prefixed.
    const qualifiedEmpty = onHost(HOST_A, '')
    expect(botRoutineRunSessionPath(HOST_A, qualifiedEmpty)).toBe(qualifiedEmpty)
  })

  it('qualifies bare paths once for a remote Bot and leaves local paths bare', () => {
    expect(botRoutineRunSessionPath(HOST_A, '/srv/app')).toBe(onHost(HOST_A, '/srv/app'))
    expect(botRoutineRunSessionPath(HOST_A, '')).toBe(onHost(HOST_A, ''))
    expect(botRoutineRunSessionPath(null, '/local/app')).toBe('/local/app')
  })

  it('preserves paths already qualified for another host without double-prefixing', () => {
    const onPeer = onHost(HOST_B, '/peer/app')
    expect(botRoutineRunSessionPath(HOST_A, onPeer)).toBe(onPeer)
    expect(botRoutineRunSessionPath(null, onPeer)).toBe(onPeer)
  })
})

describe('botRoutineGrantLevel (#6948)', () => {
  it('returns full for Bot workspace and enforces project, folder, computer, and host boundaries', () => {
    const grants: BotGrant[] = [
      { kind: 'project', hostId: null, path: '/srv/full-app', level: 'full' },
      { kind: 'project', hostId: null, path: '/srv/write-app', level: 'write' },
      { kind: 'folder', hostId: null, path: '/srv/logs', level: 'read' },
      { kind: 'project', hostId: HOST_B, path: '/peer/full', level: 'full' },
    ]
    const projects: Project[] = [
      project(HOST_A, '/srv/full-app', 'Full App'),
      project(HOST_A, '/srv/write-app', 'Write App'),
      project(HOST_A, '/srv/ungranted', 'Ungranted'),
    ]

    expect(botRoutineGrantLevel({ grants }, projects, HOST_A, null)).toBe('full')
    expect(
      botRoutineGrantLevel({ grants }, projects, HOST_A, onHost(HOST_A, '/srv/full-app')),
    ).toBe('full')
    expect(botRoutineGrantLevel({ grants }, projects, HOST_A, '/srv/write-app')).toBe('write')
    expect(botRoutineGrantLevel({ grants }, projects, HOST_A, '/srv/logs/2026')).toBe('read')
    expect(botRoutineGrantLevel({ grants }, projects, HOST_A, '/srv/ungranted')).toBeNull()
    // Cross-host paths fail closed even when the Bot has a peer grant.
    expect(
      botRoutineGrantLevel({ grants }, projects, HOST_A, onHost(HOST_B, '/peer/full')),
    ).toBeNull()

    // Computer grants cover registered home-host projects and their subdirectories, not arbitrary folders.
    const computerGrants: BotGrant[] = [{ kind: 'computer', hostId: null, level: 'commands' }]
    expect(
      botRoutineGrantLevel({ grants: computerGrants }, projects, HOST_A, '/srv/ungranted'),
    ).toBe('commands')
    expect(
      botRoutineGrantLevel({ grants: computerGrants }, projects, HOST_A, '/srv/ungranted/sub'),
    ).toBe('commands')
    expect(
      botRoutineGrantLevel({ grants: computerGrants }, projects, HOST_A, '/etc/random'),
    ).toBeNull()
  })
})
