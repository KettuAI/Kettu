import { describe, expect, it, vi } from 'vitest'
import { PortRequestError } from '@shared/port-rpc'
import {
  agentInboxHost,
  artifactHost,
  artifactRefOf,
  botHost,
  botWorkspaceHost,
  dispatchShowOnHosts,
  errorLogSummary,
  forgetHostSessions,
  fromHost,
  fromHostEvent,
  hintArtifactHost,
  learnArtifactHost,
  learnBotHost,
  learnBotWorkspaceHost,
  learnRoutineHost,
  routeOf,
  routineHost,
  sessionHost,
  toHost,
} from './host'
import { onHost } from './host-paths'

const HOST_A = 'a'.repeat(32)
const HOST_B = 'b'.repeat(32)
const id = (n: number): string => `art_01J9Z3K4V5W6X7Y8Z9A0B1C2D${n}`

describe('the host an artifact request goes to', () => {
  it('is this computer for an artifact no other host has named', () => {
    expect(routeOf('artifacts.read', { id: id(0) })).toBeNull()
    expect(artifactRefOf(id(0))).toBe(id(0))
  })

  it('is the host that keeps the artifact, for every request that names it', () => {
    learnArtifactHost(id(1), HOST_A)
    expect(routeOf('artifacts.read', { id: id(1) })).toBe(HOST_A)
    expect(routeOf('artifacts.delete', { id: id(1), permanently: true })).toBe(HOST_A)
    expect(
      routeOf('artifacts.deleteComment', {
        id: id(1),
        threadId: 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
      }),
    ).toBe(HOST_A)
    expect(
      routeOf('artifacts.deleteCommentMessage', {
        id: id(1),
        threadId: 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
        commentN: 2,
      }),
    ).toBe(HOST_A)
    expect(routeOf('artifacts.runtime', { artifactId: id(1), message: {} })).toBe(HOST_A)
    expect(artifactRefOf(id(1))).toBe(`${HOST_A}:${id(1)}`)
  })

  it('goes by the artifact only for artifact requests', () => {
    learnArtifactHost(id(2), HOST_A)
    expect(routeOf('attachments.read', { id: id(2) })).toBeNull()
    expect(routeOf('sessions.get', { id: id(2) })).toBeNull()
  })

  it('never leaves this computer for an artifact it keeps, whatever another host claims', () => {
    learnArtifactHost(id(3), null)
    learnArtifactHost(id(3), HOST_A)
    expect(artifactHost(id(3))).toBeNull()
    expect(routeOf('artifacts.comment', { id: id(3), body: 'x' })).toBeNull()
  })

  it('returns to this computer once this computer is known to keep the artifact', () => {
    learnArtifactHost(id(4), HOST_A)
    learnArtifactHost(id(4), null)
    expect(artifactHost(id(4))).toBeNull()
  })

  it('forgets the artifacts of a host this computer no longer connects to, and no others', () => {
    learnArtifactHost(id(5), HOST_A)
    learnArtifactHost(id(6), HOST_B)
    forgetHostSessions(HOST_A)
    expect(artifactHost(id(5))).toBeNull()
    expect(artifactHost(id(6))).toBe(HOST_B)
  })

  it('does not clear a remote artifact or mark it local when hinted with a null session host', () => {
    // Already known remote artifact referenced while sessionHost is null (unsynced or local session).
    learnArtifactHost(id(7), HOST_A)
    hintArtifactHost(id(7), null)
    expect(artifactHost(id(7))).toBe(HOST_A)
    expect(artifactRefOf(id(7))).toBe(`${HOST_A}:${id(7)}`)

    // Unknown remote artifact hinted with null before its host's list arrives must not be locked local.
    hintArtifactHost(id(8), null)
    expect(artifactHost(id(8))).toBeNull()
    learnArtifactHost(id(8), HOST_A)
    expect(artifactHost(id(8))).toBe(HOST_A)
    expect(artifactRefOf(id(8))).toBe(`${HOST_A}:${id(8)}`)
  })

  it('hints an unknown remote artifact without overriding an already known owner', () => {
    hintArtifactHost(id(9), HOST_A)
    expect(artifactHost(id(9))).toBe(HOST_A)

    // Cross-host reference from another remote host keeps the already known owner.
    hintArtifactHost(id(9), HOST_B)
    expect(artifactHost(id(9))).toBe(HOST_A)

    // Authoritative ownership from a host list still updates an earlier hint.
    learnArtifactHost(id(9), HOST_B)
    expect(artifactHost(id(9))).toBe(HOST_B)

    // Local artifacts confirmed on this computer ignore remote hints.
    learnArtifactHost(id(10), null)
    hintArtifactHost(id(10), HOST_A)
    expect(artifactHost(id(10))).toBeNull()
  })

  it('hints artifact entries from remote snapshots and patches and learns promoted artifacts', () => {
    const knownOnB = id(11)
    const fromSnapshot = id(12)
    const fromPatch = id(13)
    const promoted = id(14)
    learnArtifactHost(knownOnB, HOST_B)

    fromHost(HOST_A, 'sessions.open', {
      entries: [
        { kind: 'artifact', id: 'e1', artifactId: fromSnapshot, title: 'A' },
        { kind: 'artifact', id: 'e2', artifactId: knownOnB, title: 'B' },
      ],
    })
    expect(artifactHost(fromSnapshot)).toBe(HOST_A)
    expect(artifactHost(knownOnB)).toBe(HOST_B)

    fromHostEvent(HOST_A, {
      type: 'session.patches',
      batch: {
        sessionId: 's-art-patch',
        seq: 1,
        patches: [
          {
            op: 'entry.add',
            entry: {
              kind: 'artifact',
              id: 'e3',
              artifactId: fromPatch,
              title: 'Patched',
              action: 'create',
              version: 1,
              writes: 1,
              after: null,
            },
          },
        ],
      },
    })
    expect(artifactHost(fromPatch)).toBe(HOST_A)

    fromHost(HOST_A, 'genui.promote', { artifactId: promoted })
    expect(artifactHost(promoted)).toBe(HOST_A)
  })
})

const routine = (n: number): string => `r-00000000000${n}`

describe('the host a routine request goes to', () => {
  it('is this computer for a routine no other host has named', () => {
    expect(routeOf('routines.runNow', { routineId: routine(0) })).toBeNull()
  })

  it('is the host that keeps the routine, for every request that names it', () => {
    learnRoutineHost(routine(1), HOST_A)
    expect(routeOf('routines.runNow', { routineId: routine(1) })).toBe(HOST_A)
    expect(routeOf('routines.delete', { routineId: routine(1) })).toBe(HOST_A)
    expect(routeOf('routines.update', { routineId: routine(1), changes: {} })).toBe(HOST_A)
  })

  it('creates a routine on the host of its project', () => {
    expect(routeOf('routines.create', { projectPath: onHost(HOST_A, '/work/app') })).toBe(HOST_A)
  })

  it('never leaves this computer for a routine it keeps, whatever another host claims', () => {
    learnRoutineHost(routine(2), null)
    expect(learnRoutineHost(routine(2), HOST_A)).toBe(false)
    expect(routeOf('routines.runNow', { routineId: routine(2) })).toBeNull()
  })

  it('forgets the routines of a host this computer no longer connects to, and no others', () => {
    learnRoutineHost(routine(3), HOST_A)
    learnRoutineHost(routine(4), HOST_B)
    forgetHostSessions(HOST_A)
    expect(routineHost(routine(3))).toBeNull()
    expect(routineHost(routine(4))).toBe(HOST_B)
  })
})

describe('project update and multi-folder host path qualification', () => {
  it('strips host prefixes in projects.update requests and qualifies folders and projectOwner on responses', () => {
    const params = {
      path: onHost(HOST_A, '/work/app'),
      name: 'Client Portal',
      folders: [onHost(HOST_A, '/work/app'), onHost(HOST_A, '/work/docs')],
      icon: { kind: 'icon', value: 'globe', color: 'green' },
    }
    expect(routeOf('projects.update', params)).toBe(HOST_A)
    expect(toHost('projects.update', params, 0)).toEqual({
      path: '/work/app',
      name: 'Client Portal',
      folders: ['/work/app', '/work/docs'],
      icon: { kind: 'icon', value: 'globe', color: 'green' },
    })

    const updated = fromHost(HOST_A, 'projects.update', {
      path: '/work/app',
      name: 'Client Portal',
      customName: true,
      icon: { kind: 'icon', value: 'globe', color: 'green' },
      folders: ['/work/app', '/work/docs'],
      missingFolders: ['/work/docs'],
      missing: false,
      lastOpenedAt: 1,
    })
    expect(updated).toEqual({
      path: onHost(HOST_A, '/work/app'),
      name: 'Client Portal',
      customName: true,
      icon: { kind: 'icon', value: 'globe', color: 'green' },
      folders: [onHost(HOST_A, '/work/app'), onHost(HOST_A, '/work/docs')],
      missingFolders: [onHost(HOST_A, '/work/docs')],
      missing: false,
      lastOpenedAt: 1,
    })

    const session = fromHost(HOST_A, 'sessions.create', {
      id: 's1',
      agentId: 'fake-agent',
      projectPath: '/work/docs',
      projectOwner: '/work/app',
      folders: ['/work/docs', '/work/app', '/work/api'],
    })
    expect(session).toEqual({
      id: 's1',
      agentId: 'fake-agent',
      projectPath: onHost(HOST_A, '/work/docs'),
      projectOwner: onHost(HOST_A, '/work/app'),
      folders: [
        onHost(HOST_A, '/work/docs'),
        onHost(HOST_A, '/work/app'),
        onHost(HOST_A, '/work/api'),
      ],
    })

    const listedSessions = fromHost(HOST_A, 'sessions.list', [
      {
        id: 's2',
        agentId: 'codex',
        projectPath: '/work/app',
        folders: ['/work/app', '/work/app/api', '/srv/cloud'],
      },
    ])
    expect(listedSessions).toEqual([
      {
        id: 's2',
        agentId: 'codex',
        projectPath: onHost(HOST_A, '/work/app'),
        folders: [
          onHost(HOST_A, '/work/app'),
          onHost(HOST_A, '/work/app/api'),
          onHost(HOST_A, '/srv/cloud'),
        ],
      },
    ])

    const summaryEvent = fromHostEvent(HOST_A, {
      type: 'session.summary',
      summary: {
        id: 's3',
        agentId: 'claude-code',
        projectPath: '/work/app',
        folders: ['/work/app', '/srv/cloud'],
      } as never,
    })
    expect(summaryEvent).toEqual({
      type: 'session.summary',
      summary: {
        id: 's3',
        agentId: 'claude-code',
        projectPath: onHost(HOST_A, '/work/app'),
        folders: [onHost(HOST_A, '/work/app'), onHost(HOST_A, '/srv/cloud')],
      },
    })
  })

  it('routes and qualifies projects.archive and projects.unarchive across hosts', () => {
    for (const method of ['projects.archive', 'projects.unarchive'] as const) {
      const params = { path: onHost(HOST_A, '/work/app') }
      expect(routeOf(method, params)).toBe(HOST_A)
      expect(toHost(method, params, 0)).toEqual({ path: '/work/app' })
      const result = fromHost(HOST_A, method, {
        path: '/work/app',
        name: 'App',
        folders: ['/work/app', '/work/docs'],
        missing: false,
        lastOpenedAt: 10,
        pinnedAt: null,
        archivedAt: method === 'projects.archive' ? 20 : null,
        order: null,
      })
      expect(result).toEqual({
        path: onHost(HOST_A, '/work/app'),
        name: 'App',
        folders: [onHost(HOST_A, '/work/app'), onHost(HOST_A, '/work/docs')],
        missing: false,
        lastOpenedAt: 10,
        pinnedAt: null,
        archivedAt: method === 'projects.archive' ? 20 : null,
        order: null,
      })
    }
  })

  it('routes remote session import and worktree settings RPCs and qualifies importedProjectPath', () => {
    const listParams = {
      agentId: 'codex' as const,
      projectPath: onHost(HOST_A, '/srv/app'),
      allFolders: true,
    }
    expect(routeOf('agents.listSessions', listParams)).toBe(HOST_A)
    expect(toHost('agents.listSessions', listParams, 0)).toEqual({
      agentId: 'codex',
      projectPath: '/srv/app',
      allFolders: true,
    })

    const listed = fromHost(HOST_A, 'agents.listSessions', {
      sessions: [
        {
          acpSessionId: 'acp-1',
          title: 'Remote work',
          updatedAt: '2026-11-27T00:00:00Z',
          imported: true,
          cwd: '/srv/app',
          importedProjectPath: '/srv/other',
        },
      ],
      nextCursor: null,
    })
    expect(listed).toEqual({
      sessions: [
        {
          acpSessionId: 'acp-1',
          title: 'Remote work',
          updatedAt: '2026-11-27T00:00:00Z',
          imported: true,
          cwd: '/srv/app',
          importedProjectPath: onHost(HOST_A, '/srv/other'),
        },
      ],
      nextCursor: null,
    })

    const importParams = {
      agentId: 'codex' as const,
      projectPath: onHost(HOST_A, '/srv/app'),
      acpSessionId: 'acp-1',
    }
    expect(routeOf('sessions.import', importParams)).toBe(HOST_A)
    expect(toHost('sessions.import', importParams, 0)).toEqual({
      agentId: 'codex',
      projectPath: '/srv/app',
      acpSessionId: 'acp-1',
    })

    const worktreeParams = { path: onHost(HOST_A, '/srv/app') }
    expect(routeOf('projects.worktreeSettings', worktreeParams)).toBe(HOST_A)
    expect(toHost('projects.worktreeSettings', worktreeParams, 0)).toEqual({ path: '/srv/app' })
    expect(
      routeOf('projects.setWorktreeSettings', {
        path: onHost(HOST_A, '/srv/app'),
        settings: { branchTemplate: 'kettu/{slug}', copy: [], setup: null, waitForSetup: true },
      }),
    ).toBe(HOST_A)
  })

  it('qualifies Project.repositories, projects.rescan and git.repositories across hosts', () => {
    const rescanParams = { path: onHost(HOST_A, '/work/app') }
    expect(routeOf('projects.rescan', rescanParams)).toBe(HOST_A)
    expect(toHost('projects.rescan', rescanParams, 0)).toEqual({ path: '/work/app' })

    const rescanned = fromHost(HOST_A, 'projects.rescan', {
      path: '/work/app',
      name: 'App',
      missing: false,
      lastOpenedAt: 1,
      ignoreRepositories: ['vendor/pkg'],
      repositories: [
        { path: '/work/app', name: 'app', source: 'root', git: false },
        { path: '/work/app/api', name: 'api', source: 'discovered', git: true },
      ],
      suggestedFolders: [{ path: '/work/cloud', name: 'Cloud' }],
    })
    expect(rescanned).toEqual({
      path: onHost(HOST_A, '/work/app'),
      name: 'App',
      missing: false,
      lastOpenedAt: 1,
      ignoreRepositories: ['vendor/pkg'],
      repositories: [
        { path: onHost(HOST_A, '/work/app'), name: 'app', source: 'root', git: false },
        { path: onHost(HOST_A, '/work/app/api'), name: 'api', source: 'discovered', git: true },
      ],
      suggestedFolders: [{ path: onHost(HOST_A, '/work/cloud'), name: 'Cloud' }],
    })

    const event = fromHostEvent(HOST_A, {
      type: 'projects.changed',
      projects: [
        {
          path: '/work/app',
          name: 'App',
          missing: false,
          lastOpenedAt: 1,
          repositories: [{ path: '/work/app/web', name: 'web', source: 'discovered', git: true }],
        },
      ],
      noProject: { pinnedAt: null },
    })
    expect(event).toEqual({
      type: 'projects.changed',
      projects: [
        {
          path: onHost(HOST_A, '/work/app'),
          name: 'App',
          missing: false,
          lastOpenedAt: 1,
          repositories: [
            { path: onHost(HOST_A, '/work/app/web'), name: 'web', source: 'discovered', git: true },
          ],
        },
      ],
      noProject: { pinnedAt: null },
    })

    const repoParams = { projectPath: onHost(HOST_A, '/work/app') }
    const deepParams = { path: onHost(HOST_A, '/work/app'), scanId: 'deep-1' }
    expect(routeOf('projects.deepScan', deepParams)).toBe(HOST_A)
    expect(toHost('projects.deepScan', deepParams, 0)).toEqual({
      path: '/work/app',
      scanId: 'deep-1',
    })
    const deepRes = fromHost(HOST_A, 'projects.deepScan', {
      project: {
        path: '/work/app',
        name: 'App',
        missing: false,
        lastOpenedAt: 1,
        repositories: [
          { path: '/work/app', name: 'app', source: 'root', git: false },
          {
            path: '/work/app/packages/nested/too-deep',
            name: 'too-deep',
            source: 'discovered',
            git: true,
          },
        ],
      },
      scannedDirs: 12,
      maxDirs: 500,
      maxDepth: 6,
      added: ['/work/app/packages/nested/too-deep'],
      foundCount: 1,
      truncated: false,
      cancelled: false,
    })
    expect(deepRes).toEqual({
      project: {
        path: onHost(HOST_A, '/work/app'),
        name: 'App',
        missing: false,
        lastOpenedAt: 1,
        repositories: [
          { path: onHost(HOST_A, '/work/app'), name: 'app', source: 'root', git: false },
          {
            path: onHost(HOST_A, '/work/app/packages/nested/too-deep'),
            name: 'too-deep',
            source: 'discovered',
            git: true,
          },
        ],
      },
      scannedDirs: 12,
      maxDirs: 500,
      maxDepth: 6,
      added: [onHost(HOST_A, '/work/app/packages/nested/too-deep')],
      foundCount: 1,
      truncated: false,
      cancelled: false,
    })

    const addRepoParams = {
      path: onHost(HOST_A, '/work/app'),
      repositoryPath: onHost(HOST_A, '/work/app/packages/nested/too-deep'),
    }
    expect(routeOf('projects.addRepository', addRepoParams)).toBe(HOST_A)
    expect(toHost('projects.addRepository', addRepoParams, 0)).toEqual({
      path: '/work/app',
      repositoryPath: '/work/app/packages/nested/too-deep',
    })
    expect(
      fromHost(HOST_A, 'projects.addRepository', {
        project: { path: '/work/app', name: 'App', missing: false, lastOpenedAt: 1 },
        repositoryPath: '/work/app/packages/nested/too-deep',
        alreadyPresent: false,
      }),
    ).toEqual({
      project: { path: onHost(HOST_A, '/work/app'), name: 'App', missing: false, lastOpenedAt: 1 },
      repositoryPath: onHost(HOST_A, '/work/app/packages/nested/too-deep'),
      alreadyPresent: false,
    })

    expect(
      fromHostEvent(HOST_A, {
        type: 'projects.deepScanProgress',
        progress: {
          path: '/work/app',
          scanId: 'deep-1',
          scannedDirs: 50,
          maxDirs: 500,
          foundCount: 2,
          currentDepth: 3,
          maxDepth: 6,
        },
      }),
    ).toEqual({
      type: 'projects.deepScanProgress',
      progress: {
        path: onHost(HOST_A, '/work/app'),
        scanId: 'deep-1',
        scannedDirs: 50,
        maxDirs: 500,
        foundCount: 2,
        currentDepth: 3,
        maxDepth: 6,
      },
    })
    expect(routeOf('git.repositories', repoParams)).toBe(HOST_A)
    expect(toHost('git.repositories', repoParams, 0)).toEqual({ projectPath: '/work/app' })
    const summaries = fromHost(HOST_A, 'git.repositories', [
      {
        root: '/work/app/api',
        name: 'api',
        source: 'discovered',
        branch: 'main',
        upstream: 'origin/main',
        ahead: 1,
        behind: 0,
        changed: 2,
        github: { owner: 'acme', repo: 'api' },
      },
    ])
    expect(summaries).toEqual([
      {
        root: onHost(HOST_A, '/work/app/api'),
        name: 'api',
        source: 'discovered',
        branch: 'main',
        upstream: 'origin/main',
        ahead: 1,
        behind: 0,
        changed: 2,
        github: { owner: 'acme', repo: 'api' },
      },
    ])
  })

  it('qualifies multi-repo SessionWorktree paths and strips host prefixes for worktree requests', () => {
    const oid = 'a'.repeat(40)
    const createParams = {
      agentId: 'codex' as const,
      projectPath: onHost(HOST_A, '/work/ws'),
      worktree: {
        base: 'main',
        repositories: [onHost(HOST_A, '/work/ws/a'), onHost(HOST_A, '/work/ws/b')],
      },
    }
    expect(routeOf('sessions.create', createParams)).toBe(HOST_A)
    expect(toHost('sessions.create', createParams, 0)).toEqual({
      agentId: 'codex',
      projectPath: '/work/ws',
      worktree: {
        base: 'main',
        repositories: ['/work/ws/a', '/work/ws/b'],
      },
    })

    const created = fromHost(HOST_A, 'sessions.create', {
      id: 's-wt-1',
      agentId: 'codex',
      projectPath: '/work/ws',
      worktree: {
        path: '/work/ws-worktrees/ws-feat',
        cwd: '/work/ws-worktrees/ws-feat/app',
        branch: 'kettu/feat',
        base: 'main',
        baseOid: oid,
        state: 'ready',
        repositories: [
          {
            repo: '/work/ws/a',
            path: '/work/ws-worktrees/ws-feat/a',
            base: 'main',
            baseOid: oid,
          },
        ],
        kept: [
          {
            repo: '/work/ws/b',
            path: '/work/ws-worktrees/ws-feat/b',
            reason: 'Kept b (1 uncommitted change)',
          },
        ],
      },
    })
    expect(created).toEqual({
      id: 's-wt-1',
      agentId: 'codex',
      projectPath: onHost(HOST_A, '/work/ws'),
      worktree: {
        path: onHost(HOST_A, '/work/ws-worktrees/ws-feat'),
        cwd: onHost(HOST_A, '/work/ws-worktrees/ws-feat/app'),
        branch: 'kettu/feat',
        base: 'main',
        baseOid: oid,
        state: 'ready',
        repositories: [
          {
            repo: onHost(HOST_A, '/work/ws/a'),
            path: onHost(HOST_A, '/work/ws-worktrees/ws-feat/a'),
            base: 'main',
            baseOid: oid,
          },
        ],
        kept: [
          {
            repo: onHost(HOST_A, '/work/ws/b'),
            path: onHost(HOST_A, '/work/ws-worktrees/ws-feat/b'),
            reason: 'Kept b (1 uncommitted change)',
          },
        ],
      },
    })

    const addParams = {
      sessionId: 's-wt-1',
      repositoryPath: onHost(HOST_A, '/work/ws/c'),
    }
    expect(routeOf('worktrees.addRepository', addParams)).toBe(HOST_A)
    expect(toHost('worktrees.addRepository', addParams, 0)).toEqual({
      sessionId: 's-wt-1',
      repositoryPath: '/work/ws/c',
    })
    const addedResult = fromHost(HOST_A, 'worktrees.addRepository', {
      path: '/work/ws-worktrees/ws-feat',
      branch: 'kettu/feat',
      base: 'main',
      baseOid: oid,
      state: 'ready',
      repositories: [
        { repo: '/work/ws/a', path: '/work/ws-worktrees/ws-feat/a', base: 'main', baseOid: oid },
        { repo: '/work/ws/c', path: '/work/ws-worktrees/ws-feat/c', base: 'main', baseOid: oid },
      ],
    })
    expect(addedResult).toEqual({
      path: onHost(HOST_A, '/work/ws-worktrees/ws-feat'),
      branch: 'kettu/feat',
      base: 'main',
      baseOid: oid,
      state: 'ready',
      repositories: [
        {
          repo: onHost(HOST_A, '/work/ws/a'),
          path: onHost(HOST_A, '/work/ws-worktrees/ws-feat/a'),
          base: 'main',
          baseOid: oid,
        },
        {
          repo: onHost(HOST_A, '/work/ws/c'),
          path: onHost(HOST_A, '/work/ws-worktrees/ws-feat/c'),
          base: 'main',
          baseOid: oid,
        },
      ],
    })

    const settingsParams = {
      path: onHost(HOST_A, '/work/ws'),
      settings: {
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: true,
        repositories: [onHost(HOST_A, '/work/ws/a')],
      },
    }
    expect(toHost('projects.setWorktreeSettings', settingsParams, 0)).toEqual({
      path: '/work/ws',
      settings: {
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: true,
        repositories: ['/work/ws/a'],
      },
    })
    expect(
      fromHost(HOST_A, 'projects.worktreeSettings', {
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: true,
        repositories: ['/work/ws/a'],
      }),
    ).toEqual({
      branchTemplate: 'kettu/{slug}',
      copy: [],
      setup: null,
      waitForSetup: true,
      repositories: [onHost(HOST_A, '/work/ws/a')],
    })
  })

  it('fast-paths append patches in fromHostEvent while still qualifying path-bearing patches', () => {
    const appendPatch = { op: 'entry.appendText' as const, id: 'a1', text: 'hello' }
    const outputPatch = { op: 'entry.appendOutput' as const, id: 't1', text: 'out\n' }
    let unexpectedPropertyRead = false
    const guardedAppend = new Proxy(appendPatch, {
      get(target, prop, receiver) {
        if (prop === 'projectPath' || prop === 'worktree') unexpectedPropertyRead = true
        return Reflect.get(target, prop, receiver)
      },
    })
    const guardedOutput = new Proxy(outputPatch, {
      get(target, prop, receiver) {
        if (prop === 'projectPath' || prop === 'worktree') unexpectedPropertyRead = true
        return Reflect.get(target, prop, receiver)
      },
    })

    const patchEvent = fromHostEvent(HOST_A, {
      type: 'session.patches',
      batch: {
        sessionId: 's-patch-1',
        seq: 5,
        patches: [
          guardedAppend,
          guardedOutput,
          { op: 'session.update', changes: { projectPath: '/work/app' } },
          {
            op: 'entry.add',
            entry: {
              kind: 'bot_dispatch',
              id: 'b1',
              requestId: 'r1',
              botId: 'bot1',
              title: 'Task',
              projectPath: '/work/other',
              projectName: 'other',
              targetHostId: null,
              targetHostName: 'Mac',
              targetPlatform: 'darwin',
              agentId: 'claude-code',
              sessionId: 's-child',
              status: 'running',
              summary: null,
              error: null,
              after: null,
            } as never,
          },
        ],
      },
    })

    expect(unexpectedPropertyRead).toBe(false)
    expect(routeOf('sessions.open', { sessionId: 's-patch-1' })).toBe(HOST_A)
    expect(patchEvent.type).toBe('session.patches')
    if (patchEvent.type === 'session.patches') {
      const sessionUpdate = patchEvent.batch.patches[2]
      expect(sessionUpdate?.op === 'session.update' && sessionUpdate.changes.projectPath).toBe(
        onHost(HOST_A, '/work/app'),
      )
      const added = patchEvent.batch.patches[3]
      expect(
        added?.op === 'entry.add' && (added.entry as { projectPath?: string }).projectPath,
      ).toBe(onHost(HOST_A, '/work/other'))
    }
  })
})

describe('remote Bot memory and workspace routing', () => {
  it('routes bot-scoped and project-scoped memory requests to their owning host', () => {
    const remoteBot = 'bot-mem-remote-1'
    const localBot = 'bot-mem-local-1'
    learnBotHost(remoteBot, HOST_B)
    learnBotHost(localBot, null)

    // Remote Bot memory operations route via nested params.scope.botId.
    expect(routeOf('memory.list', { scope: { layer: 'bot', botId: remoteBot } })).toBe(HOST_B)
    expect(
      routeOf('memory.save', {
        scope: { layer: 'bot', botId: remoteBot },
        id: null,
        draft: { title: 'Note', description: 'Desc', body: 'Body' },
      }),
    ).toBe(HOST_B)
    expect(
      routeOf('memory.remove', { scope: { layer: 'bot', botId: remoteBot }, id: 'note-1' }),
    ).toBe(HOST_B)

    // Local Bot memory and global memory stay on this computer, even if a remote host claims the id.
    expect(learnBotHost(localBot, HOST_B)).toBe(false)
    expect(routeOf('memory.list', { scope: { layer: 'bot', botId: localBot } })).toBeNull()
    expect(routeOf('memory.list', { scope: { layer: 'global' } })).toBeNull()

    // Project-scoped memory routes by qualified project path and strips the host prefix in toHost.
    const qualifiedProject = onHost(HOST_A, '/srv/app')
    const projectScope = { layer: 'project' as const, project: qualifiedProject }
    expect(routeOf('memory.list', { scope: projectScope })).toBe(HOST_A)
    expect(
      routeOf('memory.save', {
        scope: projectScope,
        id: null,
        draft: { title: 'Style', description: 'Rules', body: 'Details' },
      }),
    ).toBe(HOST_A)
    expect(routeOf('memory.remove', { scope: projectScope, id: 'style' })).toBe(HOST_A)
    expect(routeOf('memory.moveToGlobal', { project: qualifiedProject, id: 'style' })).toBe(HOST_A)

    expect(toHost('memory.list', { scope: projectScope }, 0)).toEqual({
      scope: { layer: 'project', project: '/srv/app' },
    })
    expect(toHost('memory.moveToGlobal', { project: qualifiedProject, id: 'style' }, 0)).toEqual({
      project: '/srv/app',
      id: 'style',
    })
    // Settings passes already-unqualified host-native paths via hostAt; toHost leaves them intact.
    expect(toHost('memory.list', { scope: { layer: 'project', project: '/srv/app' } }, 0)).toEqual({
      scope: { layer: 'project', project: '/srv/app' },
    })

    // Forgetting HOST_B drops its Bot memory routes without affecting HOST_A.
    learnBotHost('bot-mem-host-a', HOST_A)
    forgetHostSessions(HOST_B)
    expect(routeOf('memory.list', { scope: { layer: 'bot', botId: remoteBot } })).toBeNull()
    expect(routeOf('memory.list', { scope: { layer: 'bot', botId: 'bot-mem-host-a' } })).toBe(
      HOST_A,
    )
  })

  it('learns remote Bot workspaces from bots.workspaceList, bot_main sessions, and workspace requests', () => {
    const botFromList = 'bot-ws-list-1'
    const wsFromList = '/root/.local/share/kettu/bots/bot-ws-list-1/workspace'

    // bots.workspaceList keeps displayPath host-native while learning the workspace route.
    const wsRes = fromHost(HOST_B, 'bots.workspaceList', {
      botId: botFromList,
      displayPath: wsFromList,
      currentPath: '',
      entries: [],
      totalBytes: 0,
    })
    expect(wsRes).toMatchObject({ botId: botFromList, displayPath: wsFromList })
    expect(botHost(botFromList)).toBe(HOST_B)
    expect(botWorkspaceHost(wsFromList)).toBe(HOST_B)
    expect(botWorkspaceHost(`${wsFromList}/`)).toBe(HOST_B)
    expect(botWorkspaceHost(`${wsFromList}/drafts`)).toBe(HOST_B)
    // Sibling prefix collision must not match.
    expect(botWorkspaceHost(`${wsFromList}-other`)).toBeNull()

    // All files.* operations on both raw and qualified Bot workspace paths route to HOST_B.
    for (const target of [wsFromList, onHost(HOST_B, wsFromList)]) {
      expect(routeOf('files.list', { projectPath: target })).toBe(HOST_B)
      expect(routeOf('files.watch', { projectPath: target })).toBe(HOST_B)
      expect(routeOf('files.unwatch', { projectPath: target })).toBe(HOST_B)
      expect(routeOf('files.listFolder', { projectPath: target, path: 'drafts' })).toBe(HOST_B)
      expect(routeOf('files.read', { projectPath: target, path: 'notes.md' })).toBe(HOST_B)
      expect(
        routeOf('files.write', {
          projectPath: target,
          path: 'notes.md',
          text: 'hi',
          version: 'v1',
        }),
      ).toBe(HOST_B)
      expect(routeOf('files.search', { projectPath: target, query: 'todo' })).toBe(HOST_B)
      expect(routeOf('files.create', { projectPath: target, path: 'new.md', kind: 'file' })).toBe(
        HOST_B,
      )
      expect(routeOf('files.rename', { projectPath: target, from: 'a.md', to: 'b.md' })).toBe(
        HOST_B,
      )
      expect(routeOf('files.copy', { projectPath: target, paths: ['a.md'], folder: 'sub' })).toBe(
        HOST_B,
      )
      expect(routeOf('files.delete', { projectPath: target, paths: ['a.md'] })).toBe(HOST_B)
      expect(
        routeOf('attachments.add', { source: { projectPath: target, path: 'notes.md' } }),
      ).toBe(HOST_B)
      expect(routeOf('media.open', { projectPath: target, path: 'chart.png' })).toBe(HOST_B)
      expect(toHost('files.read', { projectPath: target, path: 'notes.md' }, 0)).toEqual({
        projectPath: wsFromList,
        path: 'notes.md',
      })
    }

    // bot_main sessions qualify projectPath AND learn both the Bot host and raw workspace path.
    const botFromSession = 'bot-ws-session-1'
    const wsFromSession = '/home/ops/.local/share/kettu/bots/bot-ws-session-1/workspace'
    const sessions = fromHost(HOST_B, 'sessions.list', [
      {
        id: 'sess-bot-main-1',
        agentId: 'codex',
        projectPath: wsFromSession,
        origin: 'bot_main',
        bot: { botId: botFromSession, role: 'main' },
      },
    ]) as { projectPath: string }[]
    expect(sessions[0]?.projectPath).toBe(onHost(HOST_B, wsFromSession))
    expect(routeOf('memory.list', { scope: { layer: 'bot', botId: botFromSession } })).toBe(HOST_B)
    expect(routeOf('files.list', { projectPath: wsFromSession })).toBe(HOST_B)
    expect(routeOf('files.read', { projectPath: wsFromSession, path: 'plan.md' })).toBe(HOST_B)

    // Remote workspace BotRequest also teaches the raw workspace path.
    const botFromReq = 'bot-ws-req-1'
    const wsFromReq = 'C:\\Users\\Ops\\AppData\\Roaming\\Kettu\\bots\\bot-ws-req-1\\workspace'
    fromHost(HOST_A, 'bots.list', {
      bots: [{ id: botFromReq, handle: 'ops', mainSessionId: null }],
      requests: [
        {
          id: 'req-ws-1',
          botId: botFromReq,
          prompt: 'Summarize',
          workspace: true,
          targetHostId: null,
          projectPath: wsFromReq,
        },
      ],
      channels: [],
    })
    expect(
      routeOf('files.read', {
        projectPath: 'c:/users/ops/appdata/roaming/kettu/bots/bot-ws-req-1/workspace/sub',
        path: 'out.md',
      }),
    ).toBe(HOST_A)

    // Local Bot workspaces stay local even if a remote host claims the same path.
    const localBot = 'bot-ws-local-1'
    const localWs = '/Users/me/Library/Application Support/Kettu/bots/bot-ws-local-1/workspace'
    learnBotWorkspaceHost(localBot, localWs, null)
    learnBotWorkspaceHost('bot-spoofed', localWs, HOST_B)
    expect(routeOf('files.list', { projectPath: localWs })).toBeNull()

    // Forgetting HOST_B clears its Bot workspaces without affecting HOST_A.
    forgetHostSessions(HOST_B)
    expect(routeOf('files.list', { projectPath: wsFromList })).toBeNull()
    expect(routeOf('files.read', { projectPath: wsFromSession, path: 'plan.md' })).toBeNull()
    expect(routeOf('files.list', { projectPath: wsFromReq })).toBe(HOST_A)
  })

  it('routes remote folder attachments to their host, strips the qualifier, and tracks attachment ids', () => {
    const qualified = onHost(HOST_B, '/mnt/shared/datasets')
    expect(routeOf('attachments.add', { source: { folderPath: qualified }, thumb: null })).toBe(
      HOST_B,
    )
    expect(
      toHost('attachments.add', { source: { folderPath: qualified }, thumb: null }, 0),
    ).toEqual({
      source: { folderPath: '/mnt/shared/datasets' },
      thumb: null,
    })

    fromHost(HOST_B, 'attachments.add', {
      id: 'att-remote-folder-1',
      type: 'folder',
      name: 'datasets',
      uri: 'file:///mnt/shared/datasets/',
      mimeType: null,
      size: null,
      sent: null,
      thumb: null,
      blob: null,
    })
    expect(routeOf('attachments.remove', { id: 'att-remote-folder-1' })).toBe(HOST_B)
  })

  it('routes remote file attachments to their host, strips the qualifier, and tracks attachment ids', () => {
    const qualified = onHost(HOST_B, '/mnt/shared/report.png')
    expect(routeOf('attachments.add', { source: { filePath: qualified }, thumb: null })).toBe(
      HOST_B,
    )
    expect(toHost('attachments.add', { source: { filePath: qualified }, thumb: null }, 0)).toEqual({
      source: { filePath: '/mnt/shared/report.png' },
      thumb: null,
    })

    fromHost(HOST_B, 'attachments.add', {
      id: 'att-remote-file-1',
      type: 'image',
      name: 'report.png',
      uri: 'file:///mnt/shared/report.png',
      mimeType: 'image/png',
      size: 128,
      sent: null,
      thumb: null,
      blob: null,
    })
    expect(routeOf('attachments.read', { id: 'att-remote-file-1' })).toBe(HOST_B)
    expect(
      routeOf('attachments.update', {
        id: 'att-remote-file-1',
        thumb: 'data:image/webp;base64,AAAA',
        scaled: null,
      }),
    ).toBe(HOST_B)
    expect(routeOf('attachments.remove', { id: 'att-remote-file-1' })).toBe(HOST_B)
  })
})

describe('dispatchShowOnHosts', () => {
  it('propagates remote sessions.show failures instead of swallowing them and retries clearing failed remote hosts', async () => {
    const shownHosts = new Set<string>()
    const hostsBySession = new Map<string, string | null>([
      ['local-1', null],
      ['remote-a', HOST_A],
    ])
    const localCalls: string[][] = []
    const remoteCalls: [string, string[]][] = []

    // 1. Transient remote failure rejects so bootstrap does not commit shownSessions cache.
    await expect(
      dispatchShowOnHosts(['remote-a'], shownHosts, {
        hostOf: (id) => hostsBySession.get(id) ?? null,
        sendLocal: async (ids) => {
          localCalls.push(ids)
        },
        sendRemote: async (hostId, ids) => {
          remoteCalls.push([hostId, ids])
          throw new Error('remote offline')
        },
      }),
    ).rejects.toThrow('remote offline')
    expect(localCalls).toEqual([[]])
    expect(remoteCalls).toEqual([[HOST_A, ['remote-a']]])
    expect(shownHosts.has(HOST_A)).toBe(true)

    // 2. Subsequent sync succeeds when the remote host comes back.
    await dispatchShowOnHosts(['remote-a'], shownHosts, {
      hostOf: (id) => hostsBySession.get(id) ?? null,
      sendLocal: async (ids) => {
        localCalls.push(ids)
      },
      sendRemote: async (hostId, ids) => {
        remoteCalls.push([hostId, ids])
      },
    })
    expect(remoteCalls.at(-1)).toEqual([HOST_A, ['remote-a']])

    // 3. Switching away to a local session while remote clear fails keeps HOST_A in shownHosts
    // so the next sync retries telling HOST_A that none of its sessions are shown.
    const sendRemote = vi
      .fn<(hostId: string, ids: string[]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('clear failed'))
      .mockResolvedValueOnce(undefined)

    await expect(
      dispatchShowOnHosts(['local-1'], shownHosts, {
        hostOf: (id) => hostsBySession.get(id) ?? null,
        sendLocal: async () => {},
        sendRemote,
      }),
    ).rejects.toThrow('clear failed')
    expect(shownHosts.has(HOST_A)).toBe(true)

    await dispatchShowOnHosts(['local-1'], shownHosts, {
      hostOf: (id) => hostsBySession.get(id) ?? null,
      sendLocal: async () => {},
      sendRemote,
    })
    expect(sendRemote).toHaveBeenCalledTimes(2)
    expect(sendRemote).toHaveBeenLastCalledWith(HOST_A, [])
    expect(shownHosts.has(HOST_A)).toBe(false)
  })
})

describe('remote Agent inbox routing and qualification', () => {
  it('qualifies projectPath, routes agentInbox.* by item id, and never mistakes item id for sessionId', () => {
    const remoteItem = {
      id: 'ibx-remote000001',
      sessionId: 'sess-remote-inbox-1',
      projectPath: '/work/remote-repo',
      agentId: 'claude-code' as const,
      agentName: 'Claude Code',
      harness: 'claude-code',
      kind: 'report' as const,
      renderKind: 'approval' as const,
      title: 'Done',
      taskTitle: 'Remote task',
      createdAt: 1_000,
      updatedAt: 1_000,
      unread: true,
      status: 'open' as const,
      artifacts: [{ id: id(9), title: 'Spec', version: 1 }],
    }

    const listed = fromHost(HOST_A, 'agentInbox.list', {
      items: [structuredClone(remoteItem)],
    }) as { items: (typeof remoteItem)[] }

    expect(listed.items[0]?.projectPath).toBe(onHost(HOST_A, '/work/remote-repo'))
    expect(agentInboxHost(remoteItem.id)).toBe(HOST_A)
    expect(sessionHost(remoteItem.sessionId)).toBe(HOST_A)
    // Critical: item.id must NOT be registered as a sessionId even though item also carries agentId.
    expect(sessionHost(remoteItem.id)).toBeNull()
    expect(artifactHost(id(9))).toBe(HOST_A)

    expect(routeOf('agentInbox.answer', { id: remoteItem.id, answer: 'archive' })).toBe(HOST_A)
    expect(routeOf('agentInbox.markRead', { id: remoteItem.id })).toBe(HOST_A)
    expect(routeOf('agentInbox.later', { id: remoteItem.id })).toBe(HOST_A)
    expect(routeOf('agentInbox.reopen', { id: remoteItem.id })).toBe(HOST_A)
    expect(routeOf('agentInbox.archive', { id: remoteItem.id })).toBe(HOST_A)

    // Event updates qualify and clear removedId cleanly
    const changed = fromHostEvent(HOST_A, {
      type: 'agentInbox.changed',
      item: structuredClone({ ...remoteItem, id: 'ibx-remote000002' }),
    })
    expect(changed.type === 'agentInbox.changed' && changed.item?.projectPath).toBe(
      onHost(HOST_A, '/work/remote-repo'),
    )
    expect(agentInboxHost('ibx-remote000002')).toBe(HOST_A)

    fromHostEvent(HOST_A, { type: 'agentInbox.changed', removedId: 'ibx-remote000002' })
    expect(agentInboxHost('ibx-remote000002')).toBeNull()

    forgetHostSessions(HOST_A)
    expect(agentInboxHost(remoteItem.id)).toBeNull()
  })
})

describe('remote lazy archived session qualification and routing', () => {
  it('qualifies archivedStats, listArchived, summary, and search hits and routes follow-ups', () => {
    const stats = fromHost(HOST_A, 'sessions.archivedStats', {
      total: 4,
      topLevel: 3,
      lastUserStartedAt: 1_500,
      byProject: { '/work/repo': 3 },
      byProjectTopLevel: { '/work/repo': 2 },
      byBot: { bot1: { mainChats: 1, workSessions: 0 } },
    }) as {
      byProject: Record<string, number>
      byProjectTopLevel: Record<string, number>
    }
    expect(stats.byProject).toEqual({ [onHost(HOST_A, '/work/repo')]: 3 })
    expect(stats.byProjectTopLevel).toEqual({ [onHost(HOST_A, '/work/repo')]: 2 })

    expect(
      toHost('sessions.listArchived', { projectPath: onHost(HOST_A, '/work/repo'), limit: 20 }, 0),
    ).toEqual({ projectPath: '/work/repo', limit: 20 })
    expect(toHost('sessions.listArchived', { projectPath: null, limit: 20 }, 0)).toEqual({
      projectPath: null,
      limit: 20,
    })

    const page = fromHost(HOST_A, 'sessions.listArchived', {
      items: [
        {
          summary: {
            id: 'remote-arch-1',
            agentId: 'codex',
            projectPath: '/work/repo',
            projectOwner: '/work/repo',
            archivedAt: 2_000,
          },
          parentTitle: null,
          subSessionCount: 1,
        },
      ],
      nextCursor: '2000:remote-arch-1',
      total: 2,
      totalArchived: 2,
      projectFacets: [
        { projectPath: '/work/repo', count: 1 },
        { projectPath: null, count: 1 },
      ],
      agentFacets: [{ agentId: 'codex', count: 2 }],
    }) as {
      items: Array<{ summary: { projectPath: string; projectOwner?: string } }>
      projectFacets: Array<{ projectPath: string | null; count: number }>
    }
    expect(page.items[0]?.summary.projectPath).toBe(onHost(HOST_A, '/work/repo'))
    expect(page.items[0]?.summary.projectOwner).toBe(onHost(HOST_A, '/work/repo'))
    expect(page.projectFacets).toEqual([
      { projectPath: onHost(HOST_A, '/work/repo'), count: 1 },
      { projectPath: null, count: 1 },
    ])
    expect(sessionHost('remote-arch-1')).toBe(HOST_A)
    expect(routeOf('sessions.unarchive', { sessionId: 'remote-arch-1' })).toBe(HOST_A)

    const lookedUp = fromHost(HOST_A, 'sessions.summary', {
      summary: { id: 'remote-arch-child', agentId: 'codex', projectPath: '/work/repo' },
      related: [{ id: 'remote-arch-parent', agentId: 'codex', projectPath: '/work/repo' }],
    }) as {
      summary: { projectPath: string } | null
      related?: Array<{ projectPath: string }>
    }
    expect(lookedUp.summary?.projectPath).toBe(onHost(HOST_A, '/work/repo'))
    expect(lookedUp.related?.[0]?.projectPath).toBe(onHost(HOST_A, '/work/repo'))
    expect(sessionHost('remote-arch-child')).toBe(HOST_A)
    expect(sessionHost('remote-arch-parent')).toBe(HOST_A)

    const searched = fromHost(HOST_A, 'sessions.search', {
      hits: [
        {
          sessionId: 'remote-arch-hit',
          entryId: 'e1',
          pos: 0,
          snippet: 'found text',
          archived: true,
          summary: {
            id: 'remote-arch-hit',
            agentId: 'codex',
            projectPath: '/work/repo',
            archivedAt: 3_000,
          },
        },
      ],
    }) as { hits: Array<{ summary?: { projectPath: string } }> }
    expect(searched.hits[0]?.summary?.projectPath).toBe(onHost(HOST_A, '/work/repo'))
    expect(sessionHost('remote-arch-hit')).toBe(HOST_A)

    forgetHostSessions(HOST_A)
    expect(sessionHost('remote-arch-1')).toBeNull()
    expect(sessionHost('remote-arch-child')).toBeNull()
    expect(sessionHost('remote-arch-hit')).toBeNull()
  })
})

describe('errorLogSummary', () => {
  it('formats structured port rejections with safe code and concise reason without dumping data', () => {
    const out = errorLogSummary({
      name: 'PortRequestError',
      code: 'agent_error',
      message: 'Not logged in.\n  Please run /login',
      data: { prompt: 'private user input', requestParams: { sessionId: 'sess-secret' } },
    })
    expect(out).toBe('agent_error: Not logged in. Please run /login')
    expect(out).not.toContain('[object Object]')
    expect(out).not.toContain('private user input')
    expect(out).not.toContain('sess-secret')

    const instance = new PortRequestError({
      code: 'auth_required',
      message: 'Sign in required',
      data: { token: 'sk-secret' },
    })
    expect(errorLogSummary(instance)).toBe('auth_required: Sign in required')
  })

  it('never stringifies raw objects or leaks arbitrary properties when message is missing', () => {
    expect(errorLogSummary({ code: 'agent_error' })).toBe('agent_error')
    expect(errorLogSummary({ code: 'agent_error', message: '   ' })).toBe('agent_error')
    expect(errorLogSummary({ code: 'agent_error', message: { nested: 'secret' } })).toBe(
      'agent_error',
    )
    expect(errorLogSummary({ code: 'agent_error', message: 'agent_error' })).toBe('agent_error')

    expect(errorLogSummary({ prompt: 'private text', params: { a: 1 } })).toBe('unknown_error')
    expect(errorLogSummary(Object.create(null))).toBe('unknown_error')
    expect(errorLogSummary(null)).toBe('unknown_error')
    expect(errorLogSummary(undefined)).toBe('unknown_error')
    expect(errorLogSummary(42)).toBe('unknown_error')
  })

  it('translates known port codes, rejects unsafe codes, and truncates overly long reasons', () => {
    const timedOut = errorLogSummary({ code: 'timeout' })
    expect(timedOut.startsWith('timeout: ')).toBe(true)
    expect(timedOut).not.toContain('[object Object]')

    expect(errorLogSummary({ code: 'bad code\ninjected', message: 'Draft failed' })).toBe(
      'Draft failed',
    )
    expect(errorLogSummary({ code: 'x'.repeat(65), message: 'Too long code' })).toBe(
      'Too long code',
    )

    const longReason = 'a'.repeat(250)
    const truncated = errorLogSummary({ code: 'agent_error', message: longReason })
    expect(truncated).toBe(`agent_error: ${'a'.repeat(200)}…`)

    expect(errorLogSummary(new Error('Connection closed'))).toBe('Connection closed')
    expect(errorLogSummary(new Error('[object Object]'))).toBe('unknown_error')
    expect(errorLogSummary('Plain failure')).toBe('Plain failure')
  })
})
