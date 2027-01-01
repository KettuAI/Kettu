import { describe, expect, it, vi } from 'vitest'
import { filterValidAgentStatuses, hasValidAgentId } from '@shared/agents'
import type { HostEvent } from '@shared/agent-host'
import { PortRequestError } from '@shared/port-rpc'
import {
  botRoutineRunSessionPath,
  botRoutineWorkspaces,
  botRoutineWorkspaceValue,
} from '@shared/bot-routine-workspace'
import { sortedBotsForHost } from '@shared/bot-sidebar-dedupe'
import { remoteCommitUrl, remoteHostOf, sameGitlabProject, type GitStatus } from '@shared/git'
import type { BotChannelView, BotRequest, BotView } from '@shared/bots'
import { resolveRoutineBot, routineBotHostsToLoad } from '@shared/routine-bot'
import {
  agentInboxHost,
  artifactHost,
  artifactRefOf,
  botHost,
  botKey,
  botRequestHost,
  botWorkspaceHost,
  dispatchManualCrossHostDelegation,
  dispatchShowOnHosts,
  errorLogSummary,
  errorMessage,
  followPairedRemoteHosts,
  followRemoteHosts,
  forgetBotHost,
  forgetHostSessions,
  forgetSessionHost,
  fromHost,
  fromHostEvent,
  fromLocalHost,
  fromLocalHostEvent,
  hasBotOnHost,
  hintArtifactHost,
  host,
  hostAt,
  hostOfBotKey,
  isWindowRevokedError,
  learnArtifactHost,
  learnAttachmentHost,
  learnBotHost,
  learnBotRequestHost,
  learnBotWorkspaceHost,
  learnSessionHosts,
  markSessionLocal,
  normalizeOpenSessionId,
  probeLocalSession,
  qualifySessionBot,
  rawBotId,
  resolveRecordTargetHost,
  resolveSessionHost,
  retargetSessionSummary,
  routeOf,
  routineHost,
  routineKey,
  sessionHost,
  sessionKeyForHost,
  toHost,
} from './host'
import { onHost } from './host-paths'
import {
  agentName,
  agentsOn,
  forgetHostAgents,
  hostAgentChanged,
  planReadingsOf,
  setHostAgents,
  useAgentsStore,
} from '@renderer/stores/agents'
import { withOfficialDisabledAgents } from '@renderer/stores/agent-providers'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  accountAgents,
  focusUnidentifiedAccounts,
  limitWays,
  newestLimits,
  newestReadings,
  resetsOf,
} from '@renderer/lib/plan-readings'
import { planTier } from '@renderer/lib/plan-tier'
import { usageCards } from '@renderer/features/usage/plan-cards'
import { dueReads, limitsView } from '@renderer/features/tray/model'
import type {
  AgentStatus,
  HostMethod,
  HostParams,
  HostResult,
  SessionSummary,
} from '@shared/agent-host'
import { pairedHostTargets } from '@renderer/features/session/composer/cross-host-delegation'
import {
  finalizeSessionStorageMigration,
  hasPendingSessionStorageMigration,
  migrateSessionStorage,
  SESSION_STORAGE_MIGRATION_KEY,
  SESSION_STORAGE_MIGRATION_PENDING_KEY,
} from './session-storage-migration'
import {
  botByHandle,
  botsHostClosed,
  botsOn,
  followBotHosts,
  isSummaryBotWorkReadOnly,
  requestsOfBot,
  shownProjectBotIdsKey,
  useBotsStore,
} from '@renderer/stores/bots'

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
    expect(routeOf('artifacts.commentBatches', { id: id(1) })).toBe(HOST_A)
    expect(
      routeOf('artifacts.startCommentBatch', {
        id: id(1),
        threadIds: ['thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'],
        sessionId: 's1',
      }),
    ).toBe(HOST_A)
    expect(
      routeOf('artifacts.stopCommentBatch', {
        id: id(1),
        batchId: 'bat_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
      }),
    ).toBe(HOST_A)
    expect(
      routeOf('artifacts.reconcileCommentBatch', {
        id: id(1),
        batchId: 'bat_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
        requestId: 'req-1',
      }),
    ).toBe(HOST_A)
    expect(
      routeOf('artifacts.dismissCommentBatch', {
        id: id(1),
        batchId: 'bat_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
      }),
    ).toBe(HOST_A)
    expect(
      routeOf('artifacts.editCommentMessage', {
        id: id(1),
        threadId: 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
        commentN: 0,
        body: 'Reworded',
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
    const routineId = routineKey(HOST_A, routine(1))
    expect(routeOf('routines.runNow', { routineId })).toBe(HOST_A)
    expect(routeOf('routines.delete', { routineId })).toBe(HOST_A)
    expect(routeOf('routines.update', { routineId, changes: {} })).toBe(HOST_A)
    expect(toHost('routines.runNow', { routineId }, 0)).toEqual({ routineId: routine(1) })
  })

  it('creates a routine on the host of its project', () => {
    expect(routeOf('routines.create', { projectPath: onHost(HOST_A, '/work/app') })).toBe(HOST_A)
  })

  it('never leaves this computer for a routine it keeps, whatever another host lists', () => {
    const [listed] = (
      fromHost(HOST_A, 'routines.list', {
        routines: [{ id: routine(2), prompt: 'Check', projectPath: null }],
        problem: null,
      }) as { routines: { id: string }[] }
    ).routines
    expect(routineHost(listed!.id)).toBe(HOST_A)
    expect(routeOf('routines.runNow', { routineId: routine(2) })).toBeNull()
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
      id: `kettu-host:${HOST_A}:s1`,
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
        id: `kettu-host:${HOST_A}:s2`,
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
        id: `kettu-host:${HOST_A}:s3`,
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

    expect(
      toHost(
        'workflows.answerSuggestion',
        {
          id: 'wfs-aaaaaaaaaaaa',
          answer: 'start',
          worktree: { repositories: [onHost(HOST_A, '/srv/app/api')] },
        },
        0,
      ),
    ).toEqual({
      id: 'wfs-aaaaaaaaaaaa',
      answer: 'start',
      worktree: { repositories: ['/srv/app/api'] },
    })
  })

  it('qualifies Project.repositories, projects.rescan and git.repositories across hosts', () => {
    const rescanParams = { path: onHost(HOST_A, '/work/app') }
    expect(routeOf('projects.rescan', rescanParams)).toBe(HOST_A)
    expect(toHost('projects.rescan', rescanParams, 0)).toEqual({ path: '/work/app' })
    expect(
      fromHost(HOST_A, 'projects.refreshMissing', [
        { path: '/work/app', name: 'App', missing: false, lastOpenedAt: 1 },
      ]),
    ).toEqual([{ path: onHost(HOST_A, '/work/app'), name: 'App', missing: false, lastOpenedAt: 1 }])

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

    const openParams = { path: onHost(HOST_A, '/work/extra') }
    expect(routeOf('projects.checkOpen', openParams)).toBe(HOST_A)
    expect(toHost('projects.checkOpen', openParams, 0)).toEqual({ path: '/work/extra' })
    const lost = { name: 'App', archived: false, others: [] }
    expect(
      fromHost(HOST_A, 'projects.checkOpen', {
        lost: {
          ...lost,
          path: '/work/app',
          check: { to: '/work/extra', refusal: { reason: 'missing' }, counts: null },
        },
      }),
    ).toEqual({
      lost: {
        ...lost,
        path: onHost(HOST_A, '/work/app'),
        check: {
          to: onHost(HOST_A, '/work/extra'),
          refusal: { reason: 'missing' },
          counts: null,
        },
      },
    })
    expect(fromHost(HOST_A, 'projects.checkOpen', { lost: null })).toEqual({ lost: null })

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
    const named = { ...repoParams, repositories: [onHost(HOST_A, '/work/app/api')] }
    expect(toHost('git.repositories', named, 0)).toEqual({
      projectPath: '/work/app',
      repositories: ['/work/app/api'],
    })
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

  it.each(['fullPath', 'projectPath'])(
    'keeps the links of a GitLab project whose host names its path %s',
    (field) => {
      const gitlab = {
        host: 'gitlab.example.com',
        webOrigin: 'https://gitlab.example.com',
        glabHost: 'gitlab.example.com',
        namespace: 'team/sub',
        repo: 'project',
        [field]: 'team/sub/project',
      }
      const oid = 'a'.repeat(40)
      const url = 'git@gitlab.example.com:team/sub/project.git'
      const status = {
        projectPath: '/work/project',
        repo: { root: '/work/project', gitDir: '/work/project/.git' },
        head: { branch: 'feature', oid, detached: false },
        upstream: { name: 'origin/feature', ahead: 1, behind: 0 },
        base: { name: 'origin/main', ahead: 1, behind: 0 },
        changes: {
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicted: 0,
          insertions: 0,
          deletions: 0,
        },
        operation: null,
        commits: [{ oid, subject: 'Add a page', authoredAt: 1, pushed: true }],
        remote: { name: 'origin', url, github: null, gitlab },
        defaultBranch: 'main',
        push: {
          kind: 'remote',
          remote: 'origin',
          github: null,
          gitlab,
          branch: 'feature',
          setUpstream: false,
        },
        lastFetchedAt: 1,
        updatedAt: 1,
        stale: false,
      } satisfies GitStatus
      const page = 'https://gitlab.example.com/team/sub/project'
      const read = fromHost(HOST_A, 'git.status', structuredClone(status)) as GitStatus
      const event = fromHostEvent(HOST_A, {
        type: 'git.changed',
        status: structuredClone(status),
      }) as Extract<HostEvent, { type: 'git.changed' }>
      for (const seen of [status, read, event.status]) {
        expect(remoteHostOf(seen.remote)?.webUrl).toBe(page)
        expect(remoteCommitUrl(seen.remote, oid)).toBe(`${page}/-/commit/${oid}`)
        expect(seen.push?.kind === 'remote' && remoteHostOf(seen.push)?.webUrl).toBe(page)
        expect(sameGitlabProject(seen.remote!.gitlab!, gitlab)).toBe(true)
      }
      // The project's own folder is still one of its host.
      expect(read.projectPath).toBe(onHost(HOST_A, '/work/project'))
      expect(event.status.projectPath).toBe(onHost(HOST_A, '/work/project'))
    },
  )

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

    const existingWorktreeParams = {
      agentId: 'codex' as const,
      projectPath: onHost(HOST_A, '/work/ws'),
      worktree: { path: onHost(HOST_A, '/work/ws-worktrees/ws-feat') },
    }
    expect(routeOf('sessions.create', existingWorktreeParams)).toBe(HOST_A)
    expect(toHost('sessions.create', existingWorktreeParams, 0)).toEqual({
      agentId: 'codex',
      projectPath: '/work/ws',
      worktree: { path: '/work/ws-worktrees/ws-feat' },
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
      id: `kettu-host:${HOST_A}:s-wt-1`,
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
      toHost(
        'projects.updateWorktreeSettings',
        {
          path: onHost(HOST_A, '/work/ws'),
          changes: { repositories: [onHost(HOST_A, '/work/ws/a')] },
        },
        0,
      ),
    ).toEqual({ path: '/work/ws', changes: { repositories: ['/work/ws/a'] } })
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
    expect(
      fromHost(HOST_A, 'projects.list', [
        {
          path: '/work/ws',
          name: 'ws',
          missing: false,
          lastOpenedAt: 1,
          worktreeRepositories: ['/work/ws/a'],
        },
        {
          path: '/work/all',
          name: 'all',
          missing: false,
          lastOpenedAt: 2,
          worktreeRepositories: 'all',
        },
      ]),
    ).toEqual([
      {
        path: onHost(HOST_A, '/work/ws'),
        name: 'ws',
        missing: false,
        lastOpenedAt: 1,
        worktreeRepositories: [onHost(HOST_A, '/work/ws/a')],
      },
      {
        path: onHost(HOST_A, '/work/all'),
        name: 'all',
        missing: false,
        lastOpenedAt: 2,
        worktreeRepositories: 'all',
      },
    ])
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

    // Local Bot memory and global memory stay on this computer even when a remote host runs a
    // synced Bot with the same raw id; the remote Bot routes via its host-scoped key instead.
    expect(learnBotHost(localBot, HOST_B)).toBe(true)
    expect(routeOf('memory.list', { scope: { layer: 'bot', botId: localBot } })).toBeNull()
    expect(
      routeOf('memory.list', { scope: { layer: 'bot', botId: botKey(HOST_B, localBot) } }),
    ).toBe(HOST_B)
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

    // bots.workspaceList keeps displayPath host-native while qualifying botId and learning the route.
    const wsRes = fromHost(HOST_B, 'bots.workspaceList', {
      botId: botFromList,
      displayPath: wsFromList,
      currentPath: '',
      entries: [],
      totalBytes: 0,
    })
    expect(wsRes).toMatchObject({ botId: botKey(HOST_B, botFromList), displayPath: wsFromList })
    expect(botHost(botFromList)).toBe(HOST_B)
    expect(botHost(botKey(HOST_B, botFromList))).toBe(HOST_B)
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
      expect(routeOf('files.stat', { projectPath: target, path: 'docs/报告.md' })).toBe(HOST_B)
      expect(
        routeOf('files.stat', {
          projectPath: target,
          path: 'docs/报告.md',
          sessionId: 'unseen-remote-bot-session',
        }),
      ).toBe(HOST_B)
      expect(routeOf('files.read', { projectPath: target, path: 'notes.md' })).toBe(HOST_B)
      expect(
        routeOf('files.read', {
          projectPath: target,
          path: 'notes.md',
          sessionId: 'unseen-remote-bot-session',
        }),
      ).toBe(HOST_B)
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
      expect(routeOf('files.move', { projectPath: target, paths: ['a.md'], folder: 'sub' })).toBe(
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

  it('routes restored remote attachment preview, update, and remove calls after learnAttachmentHost', () => {
    expect(routeOf('attachments.read', { id: 'att-restored-remote-1' })).toBeNull()
    learnAttachmentHost('att-restored-remote-1', HOST_B)
    expect(routeOf('attachments.read', { id: 'att-restored-remote-1' })).toBe(HOST_B)
    expect(
      routeOf('attachments.update', {
        id: 'att-restored-remote-1',
        thumb: null,
        scaled: null,
      }),
    ).toBe(HOST_B)
    expect(routeOf('attachments.remove', { id: 'att-restored-remote-1' })).toBe(HOST_B)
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
      byBot: Record<string, { mainChats: number; workSessions: number }>
    }
    expect(stats.byProject).toEqual({ [onHost(HOST_A, '/work/repo')]: 3 })
    expect(stats.byProjectTopLevel).toEqual({ [onHost(HOST_A, '/work/repo')]: 2 })
    expect(stats.byBot).toEqual({ [botKey(HOST_A, 'bot1')]: { mainChats: 1, workSessions: 0 } })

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

  it('formats plain structured errors in errorMessage without returning [object Object]', () => {
    expect(
      errorMessage({
        name: 'PortRequestError',
        code: 'invalid_params',
        message: 'host is not a valid SSH host',
      }),
    ).toBe('host is not a valid SSH host')
    expect(errorMessage({ reason: 'Socket closed' })).toBe('Socket closed')
    expect(errorMessage({ code: 'invalid_params', message: '' })).toBe('invalid_params')
    expect(errorMessage({})).not.toContain('[object Object]')
  })
})

function makeBotView(overrides: Partial<BotView> & { id: string }): BotView {
  return {
    name: 'Synced Bot',
    handle: 'dev',
    description: '',
    roleMarkdown: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'codex',
    model: null,
    effort: null,
    grants: [],
    authorizedHosts: [],
    unassignedTargetPolicy: 'ask',
    targetMode: 'selected',
    targets: [],
    scope: { level: 'read', web: true },
    limits: {
      maxConcurrent: 2,
      maxDaily: 20,
      timeLimitMinutes: 60,
      maxUnattendedRounds: null,
    },
    paused: false,
    unread: false,
    status: 'idle',
    mainSessionId: null,
    chats: [],
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    lastActivityAt: null,
    ...overrides,
  }
}

function makeBotRequest(
  overrides: Partial<BotRequest> & { id: string; botId: string },
): BotRequest {
  return {
    title: 'Check build',
    prompt: 'Run tests',
    source: { kind: 'main' },
    targetHostId: null,
    targetHostName: 'Mac',
    targetPlatform: 'darwin',
    projectPath: '/work/app',
    projectName: 'app',
    agentId: 'codex',
    model: null,
    scope: { level: 'read', web: true },
    worktree: false,
    branch: null,
    sessionId: null,
    status: 'running',
    summary: null,
    error: null,
    dedupKey: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    startedAt: 1_000,
    endedAt: null,
    archivedAt: null,
    ...overrides,
  }
}

function makeChannelView(
  channelKey: string,
  defaultBotId: string | null,
  connectionBotId?: string,
): BotChannelView {
  return {
    channelKey,
    pluginId: 'plug-chat',
    pluginTitle: 'Chat',
    title: 'Chat',
    capabilities: { direct: true, group: true },
    state: 'connected',
    missingRequiredSettings: [],
    config: { enabled: true, defaultBotId, ownerIds: [] },
    ...(connectionBotId
      ? {
          connections: [
            {
              botId: connectionBotId,
              active: true,
              state: 'connected',
              owners: [],
              groups: [],
            },
          ],
        }
      : {}),
  } as unknown as BotChannelView
}

describe('synced Bots sharing botId across hosts', () => {
  const SELF = 'f'.repeat(32)

  it('scopes botKey, learnBotHost, botHost, workspaces, routeOf and toHost by (hostId, botId)', () => {
    const sharedId = 'bot-synced-01'
    const remoteKeyA = botKey(HOST_A, sharedId)
    const remoteKeyB = botKey(HOST_B, sharedId)

    expect(botKey(null, sharedId)).toBe(sharedId)
    expect(remoteKeyB).toBe(onHost(HOST_B, sharedId))
    expect(botKey(HOST_B, remoteKeyB)).toBe(remoteKeyB)
    expect(hostOfBotKey(sharedId)).toBeNull()
    expect(hostOfBotKey(remoteKeyB)).toBe(HOST_B)
    expect(rawBotId(remoteKeyB)).toBe(sharedId)
    expect(rawBotId(`kettu-host:${HOST_A}:${remoteKeyB}`)).toBe(sharedId)

    // Register local, HOST_A, and HOST_B all owning the same raw botId.
    expect(learnBotHost(sharedId, null)).toBe(true)
    expect(learnBotHost(remoteKeyB, HOST_B)).toBe(true)
    expect(learnBotHost(sharedId, HOST_A)).toBe(true)
    // Mismatched host prefix is rejected.
    expect(learnBotHost(remoteKeyA, HOST_B)).toBe(false)
    expect(learnBotHost(remoteKeyA, null)).toBe(false)

    expect(hasBotOnHost(sharedId, null)).toBe(true)
    expect(hasBotOnHost(remoteKeyB, HOST_B)).toBe(true)
    expect(hasBotOnHost(remoteKeyA, HOST_A)).toBe(true)

    // Bare local id always stays local; host-scoped keys route to their own remote host.
    expect(botHost(sharedId)).toBeNull()
    expect(botHost(remoteKeyA)).toBe(HOST_A)
    expect(botHost(remoteKeyB)).toBe(HOST_B)
    expect(routeOf('bots.sendMain', { botId: sharedId, text: 'hi local' })).toBeNull()
    expect(routeOf('bots.sendMain', { botId: remoteKeyA, text: 'hi A' })).toBe(HOST_A)
    expect(routeOf('bots.sendMain', { botId: remoteKeyB, text: 'hi B' })).toBe(HOST_B)
    expect(routeOf('memory.list', { scope: { layer: 'bot', botId: sharedId } })).toBeNull()
    expect(routeOf('memory.list', { scope: { layer: 'bot', botId: remoteKeyB } })).toBe(HOST_B)

    // Outgoing RPC parameters strip the renderer host prefix back to host-native raw botIds.
    expect(toHost('bots.sendMain', { botId: remoteKeyB, text: 'hi B' }, 0)).toEqual({
      botId: sharedId,
      text: 'hi B',
    })
    expect(
      toHost(
        'bots.update',
        {
          botId: remoteKeyB,
          changes: { collab: { private: true, exceptions: [botKey(HOST_B, 'bot-other')] } },
        },
        0,
      ),
    ).toEqual({
      botId: sharedId,
      changes: { collab: { private: true, exceptions: ['bot-other'] } },
    })
    expect(toHost('bots.dismissIdle', { botIds: [remoteKeyB] }, 0)).toEqual({
      botIds: [sharedId],
    })
    expect(
      toHost(
        'bots.answerChange',
        { sessionId: 's1', entryId: 'e1', decision: 'confirm', createdBotId: remoteKeyB },
        0,
      ),
    ).toEqual({
      sessionId: 's1',
      entryId: 'e1',
      decision: 'confirm',
      createdBotId: sharedId,
    })
    expect(
      toHost(
        'bots.channelConfigure',
        { channelKey: 'plugin:tg:bot', config: { defaultBotId: remoteKeyB } },
        0,
      ),
    ).toEqual({
      channelKey: 'plugin:tg:bot',
      config: { defaultBotId: sharedId },
    })
    expect(toHost('memory.list', { scope: { layer: 'bot', botId: remoteKeyB } }, 0)).toEqual({
      scope: { layer: 'bot', botId: sharedId },
    })
    expect(toHost('routines.create', { botId: remoteKeyB, name: 'Daily' }, 0)).toEqual({
      botId: sharedId,
      name: 'Daily',
    })

    // Local and remote synced Bots with distinct workspace paths route independently.
    const localWs = '/Users/me/Library/Application Support/Kettu/bots/bot-synced-01/workspace'
    const remoteWsB = '/home/ops/.local/share/kettu/bots/bot-synced-01/workspace'
    learnBotWorkspaceHost(sharedId, localWs, null)
    learnBotWorkspaceHost(remoteKeyB, remoteWsB, HOST_B)
    expect(botWorkspaceHost(localWs)).toBeNull()
    expect(botWorkspaceHost(remoteWsB)).toBe(HOST_B)

    // Ambiguous bare lookup across two remote hosts (when no local Bot owns it) refuses to guess.
    const remoteOnlyDup = 'bot-synced-remote-dup'
    learnBotHost(remoteOnlyDup, HOST_A)
    learnBotHost(remoteOnlyDup, HOST_B)
    expect(botHost(remoteOnlyDup)).toBeNull()
    expect(botHost(botKey(HOST_A, remoteOnlyDup))).toBe(HOST_A)
    expect(botHost(botKey(HOST_B, remoteOnlyDup))).toBe(HOST_B)

    // Forgetting HOST_A removes only HOST_A ownership, leaving local and HOST_B intact.
    forgetHostSessions(HOST_A)
    expect(hasBotOnHost(remoteKeyA, HOST_A)).toBe(false)
    expect(hasBotOnHost(remoteKeyB, HOST_B)).toBe(true)
    expect(hasBotOnHost(sharedId, null)).toBe(true)
    expect(botHost(remoteOnlyDup)).toBe(HOST_B)

    // Cleanup for shared module state.
    forgetBotHost(sharedId, null)
    forgetHostSessions(HOST_B)
    expect(hasBotOnHost(sharedId, null)).toBe(false)
    expect(hasBotOnHost(remoteKeyB, HOST_B)).toBe(false)
  })

  it('qualifies remote Bot lists, events, and cross-host session Bot refs cleanly', () => {
    const sharedId = 'bot-synced-02'
    const peerId = 'bot-peer-02'
    followRemoteHosts((id) => id === HOST_A || id === HOST_B)
    try {
      learnBotHost(sharedId, null)

      const list = fromHost(HOST_B, 'bots.list', {
        bots: [
          makeBotView({
            id: sharedId,
            name: 'Remote Dev',
            mainSessionId: 'sess-remote-main-2',
            collab: { private: true, acceptHandoffs: true, exceptions: [peerId] },
            handoffs: [
              {
                id: 'ho-1',
                fromBotId: peerId,
                toBotId: sharedId,
                title: 'Review',
                status: 'completed',
                createdAt: 100,
              } as never,
            ],
          }),
        ],
        requests: [
          makeBotRequest({
            id: 'req-remote-2',
            botId: sharedId,
            handoffChain: [peerId, sharedId],
          }),
        ],
        channels: [makeChannelView('plugin:tg:bot', sharedId, sharedId)],
      }) as {
        bots: BotView[]
        requests: BotRequest[]
        channels: BotChannelView[]
      }

      const remoteKeyB = botKey(HOST_B, sharedId)
      const peerKeyB = botKey(HOST_B, peerId)
      expect(list.bots[0]?.id).toBe(remoteKeyB)
      expect(list.bots[0]?.collab?.exceptions).toEqual([peerKeyB])
      expect(list.bots[0]?.handoffs?.[0]).toMatchObject({
        fromBotId: peerKeyB,
        toBotId: remoteKeyB,
      })
      expect(list.requests[0]?.botId).toBe(remoteKeyB)
      expect(list.requests[0]?.handoffChain).toEqual([peerKeyB, remoteKeyB])
      expect(list.channels[0]?.config.defaultBotId).toBe(remoteKeyB)
      expect(list.channels[0]?.connections?.[0]?.botId).toBe(remoteKeyB)
      expect(sessionHost('sess-remote-main-2')).toBe(HOST_B)
      expect(botRequestHost('req-remote-2')).toBe(HOST_B)
      expect(routeOf('bots.cancelRequest', { requestId: 'req-remote-2' })).toBe(HOST_B)

      // Thread bot_dispatch / bot_delivery cards also register requestId -> hostId for routing.
      fromHost(HOST_B, 'sessions.open', {
        session: {
          id: 'sess-remote-cards-2',
          agentId: 'codex',
          projectPath: '/remote/ws',
          origin: 'bot_main',
          bot: { botId: sharedId, role: 'main', homeHostId: null },
        },
        entries: [
          {
            kind: 'bot_dispatch',
            id: 'bd-1',
            requestId: 'req-card-dispatch-2',
            botId: sharedId,
            projectPath: '/remote/repo',
            after: null,
          },
          {
            kind: 'bot_delivery',
            id: 'bdl-1',
            requestId: 'req-card-delivery-2',
            botId: sharedId,
            projectPath: '/remote/repo',
            after: null,
          },
        ],
        seq: 1,
      })
      expect(botRequestHost('req-card-dispatch-2')).toBe(HOST_B)
      expect(botRequestHost('req-card-delivery-2')).toBe(HOST_B)
      expect(routeOf('bots.retryPending', { requestId: 'req-card-dispatch-2' })).toBe(HOST_B)
      expect(
        routeOf('bots.deliveryAction', { requestId: 'req-card-delivery-2', action: 'hold' }),
      ).toBe(HOST_B)

      // Bot events qualify their botId in place.
      const removedEvt = fromHostEvent(HOST_B, { type: 'bot.removed', botId: sharedId })
      expect(removedEvt).toEqual({ type: 'bot.removed', botId: remoteKeyB })
      const proposalsEvt = fromHostEvent(HOST_B, {
        type: 'bot.memoryProposals',
        botId: sharedId,
        proposals: [],
      })
      expect(proposalsEvt).toEqual({
        type: 'bot.memoryProposals',
        botId: remoteKeyB,
        proposals: [],
      })

      // Cross-host session.bot refs resolve homeHostId from the renderer's perspective.
      const remoteSessions = fromHost(HOST_B, 'sessions.list', [
        {
          id: 'sess-remote-own',
          agentId: 'codex',
          projectPath: '/remote/ws',
          origin: 'bot_main',
          bot: { botId: sharedId, role: 'main', homeHostId: null },
        },
        {
          id: 'sess-local-bot-work-on-b',
          agentId: 'codex',
          projectPath: '/remote/repo',
          origin: 'bot_work',
          bot: { botId: sharedId, role: 'work', homeHostId: SELF },
        },
        {
          id: 'sess-host-a-bot-work-on-b',
          agentId: 'codex',
          projectPath: '/remote/repo2',
          origin: 'bot_work',
          bot: { botId: sharedId, role: 'work', homeHostId: HOST_A },
        },
      ]) as Array<{ bot?: { botId: string } }>
      expect(remoteSessions[0]?.bot?.botId).toBe(remoteKeyB)
      expect(remoteSessions[1]?.bot?.botId).toBe(sharedId)
      expect(remoteSessions[2]?.bot?.botId).toBe(botKey(HOST_A, sharedId))

      // Local work session dispatched by HOST_B's synced Bot links to HOST_B's Bot key.
      const localSessions = fromLocalHost('sessions.list', [
        {
          id: 'sess-remote-bot-work-on-local',
          agentId: 'codex',
          projectPath: '/local/repo',
          origin: 'bot_work',
          bot: { botId: sharedId, role: 'work', homeHostId: HOST_B },
        },
        {
          id: 'sess-local-own-work',
          agentId: 'codex',
          projectPath: '/local/repo',
          origin: 'bot_work',
          bot: { botId: sharedId, role: 'work', homeHostId: null },
        },
      ]) as Array<{ bot?: { botId: string } }>
      expect(localSessions[0]?.bot?.botId).toBe(remoteKeyB)
      expect(localSessions[1]?.bot?.botId).toBe(sharedId)

      const localEvt = fromLocalHostEvent({
        type: 'session.summary',
        summary: {
          id: 'sess-local-evt-work',
          agentId: 'codex',
          projectPath: '/local/repo',
          origin: 'bot_work',
          bot: { botId: sharedId, role: 'work', homeHostId: HOST_B },
        } as never,
      })
      expect(localEvt.type === 'session.summary' ? localEvt.summary.bot?.botId : undefined).toBe(
        remoteKeyB,
      )
    } finally {
      followRemoteHosts(() => true)
      forgetBotHost(sharedId, null)
      forgetHostSessions(HOST_A)
      forgetHostSessions(HOST_B)
    }
  })

  it('points local work at the Bot of the host behind the sending device (#8634)', () => {
    const DEVICE_B = 'd'.repeat(32)
    const DEVICE_X = 'e'.repeat(32)
    const botId = 'bot-device-home'
    const work = (id: string, requestId: string, device = DEVICE_B): SessionSummary =>
      ({
        id,
        agentId: 'codex',
        projectPath: '/local/repo',
        origin: 'bot_work',
        archivedAt: null,
        bot: { botId, role: 'work', requestId, homeHostId: device },
      }) as unknown as SessionSummary
    const arrive = (summary: SessionSummary): SessionSummary =>
      (fromLocalHost('sessions.list', [summary]) as SessionSummary[])[0]!
    const botOf = (id: string) => useSessionsStore.getState().byId[id]?.bot
    const connects = (id: string): boolean => id === HOST_A || id === HOST_B
    followRemoteHosts(connects)
    followBotHosts(connects)
    try {
      // The sessions arrive first: only the device that sent them is known.
      useSessionsStore
        .getState()
        .upsertMany([
          arrive(work('sent-1', 'req-sent-1')),
          arrive(work('sent-old', 'req-pruned')),
          arrive(work('sent-other', 'req-unknown', DEVICE_X)),
        ])
      expect(botOf('sent-1')?.botId).toBe(botKey(DEVICE_B, botId))

      // Another host with the same synced Bot, but not the request, proves nothing.
      const bots = [makeBotView({ id: botId, name: 'Dev', handle: 'dev' })]
      useBotsStore.getState().receiveBotList({ bots, requests: [], channels: [] }, HOST_A)
      expect(botOf('sent-1')?.botId).toBe(botKey(DEVICE_B, botId))

      useBotsStore
        .getState()
        .receiveBotList(
          { bots, requests: [makeBotRequest({ id: 'req-sent-1', botId })], channels: [] },
          HOST_B,
        )
      const key = botKey(HOST_B, botId)
      expect(useBotsStore.getState().byId[key]).toBeDefined()
      // Delivery is authorized by the device ID, which stays as the session's host stored it.
      expect(botOf('sent-1')).toMatchObject({ botId: key, homeHostId: DEVICE_B })
      expect(botOf('sent-old')).toMatchObject({ botId: key, homeHostId: DEVICE_B })
      expect(botOf('sent-other')?.botId).toBe(botKey(DEVICE_X, botId))

      // A session that arrives after the list resolves at once.
      expect(arrive(work('sent-2', 'req-sent-2')).bot?.botId).toBe(key)
    } finally {
      for (const id of ['sent-1', 'sent-old', 'sent-other']) {
        useSessionsStore.getState().remove(id)
        forgetSessionHost(id)
      }
      forgetSessionHost('sent-2')
      followRemoteHosts(() => true)
      followBotHosts(() => true)
      forgetHostSessions(HOST_A)
      forgetHostSessions(HOST_B)
    }
  })

  it('keeps duplicate synced Bot entries, requests, proposals, and channels isolated in useBotsStore', () => {
    const sharedId = 'bot-synced-store-01'
    const remoteKeyB = botKey(HOST_B, sharedId)
    const store = useBotsStore.getState()
    useBotsStore.setState({
      byId: {},
      homes: {},
      requestsById: {},
      syncedAt: {},
      loadedHosts: {},
      loadingHosts: {},
      memoryProposals: {},
      channels: [],
      remoteChannels: {},
      channelGrace: {},
      pendingMain: {},
      pendingChat: {},
      emptyStart: {},
      chatShown: {},
      loaded: false,
      error: null,
    })
    followBotHosts(() => true)

    try {
      // 1. Hydrate local and remote snapshots with the exact same raw botId and handle.
      store.receiveBotList(
        {
          bots: [
            makeBotView({
              id: sharedId,
              name: 'Local Dev',
              handle: 'dev',
              showWorkInProjects: true,
            }),
          ],
          requests: [makeBotRequest({ id: 'req-local-1', botId: sharedId, title: 'Local task' })],
          channels: [makeChannelView('plugin:tg:bot', sharedId, sharedId)],
        },
        null,
      )
      store.receiveBotList(
        {
          bots: [
            makeBotView({
              id: sharedId,
              name: 'Remote Dev',
              handle: 'dev',
              showWorkInProjects: false,
            }),
          ],
          requests: [makeBotRequest({ id: 'req-remote-1', botId: sharedId, title: 'Remote task' })],
          channels: [makeChannelView('plugin:tg:bot', sharedId, sharedId)],
        },
        HOST_B,
      )

      let state = useBotsStore.getState()
      expect(Object.keys(state.byId).sort()).toEqual([sharedId, remoteKeyB].sort())
      expect(state.byId[sharedId]?.name).toBe('Local Dev')
      expect(state.byId[remoteKeyB]?.name).toBe('Remote Dev')
      expect(state.homes[sharedId]).toBeNull()
      expect(state.homes[remoteKeyB]).toBe(HOST_B)
      expect(botsOn(state.byId, state.homes, null).map((b) => b.name)).toEqual(['Local Dev'])
      expect(botsOn(state.byId, state.homes, HOST_B).map((b) => b.name)).toEqual(['Remote Dev'])
      expect(
        sortedBotsForHost({ byId: state.byId, homes: state.homes, hostId: HOST_B }).map(
          (b) => b.name,
        ),
      ).toEqual(['Remote Dev'])
      expect(
        sortedBotsForHost({ byId: state.byId, homes: state.homes, hostId: null }).map(
          (b) => b.name,
        ),
      ).toEqual(['Local Dev'])
      expect(requestsOfBot(state.requestsById, sharedId).map((r) => r.id)).toEqual(['req-local-1'])
      expect(requestsOfBot(state.requestsById, remoteKeyB).map((r) => r.id)).toEqual([
        'req-remote-1',
      ])
      expect(state.remoteChannels[HOST_B]?.[0]?.config.defaultBotId).toBe(remoteKeyB)
      expect(state.remoteChannels[HOST_B]?.[0]?.connections?.[0]?.botId).toBe(remoteKeyB)

      // Per-host work visibility and @handle resolution stay distinct.
      expect(shownProjectBotIdsKey(state.byId)).toBe(sharedId)
      expect(
        isSummaryBotWorkReadOnly(
          { origin: 'bot_work', bot: { botId: sharedId, role: 'work' } },
          state.byId,
        ),
      ).toBe(false)
      expect(
        isSummaryBotWorkReadOnly(
          { origin: 'bot_work', bot: { botId: remoteKeyB, role: 'work' } },
          state.byId,
        ),
      ).toBe(true)
      expect(
        botByHandle(state.byId, 'dev', { homes: state.homes, preferredHostId: HOST_B })?.id,
      ).toBe(remoteKeyB)
      expect(
        botByHandle(state.byId, 'dev', { homes: state.homes, preferredHostId: null })?.id,
      ).toBe(sharedId)

      // 2. Remote events update only HOST_B's Bot without overwriting or rejecting local state.
      store.receiveBot(
        makeBotView({ id: sharedId, name: 'Remote Dev v2', handle: 'dev', status: 'running' }),
        HOST_B,
      )
      store.receiveRequest(
        makeBotRequest({ id: 'req-remote-2', botId: sharedId, title: 'Remote task 2' }),
        HOST_B,
      )
      expect(botRequestHost('req-remote-2')).toBe(HOST_B)
      // Even without an explicit hostId, an update for an already-tracked remote request keeps HOST_B.
      store.receiveRequest(
        makeBotRequest({
          id: 'req-remote-2',
          botId: sharedId,
          title: 'Remote task 2 updated',
          targetHostId: null,
        }),
      )
      expect(useBotsStore.getState().requestsById['req-remote-2']).toMatchObject({
        botId: remoteKeyB,
        targetHostId: HOST_B,
        title: 'Remote task 2 updated',
      })
      // Clearing a local request id via learnBotRequestHost keeps it routed locally.
      learnBotRequestHost('req-local-1', HOST_B)
      store.receiveRequest(makeBotRequest({ id: 'req-local-1', botId: sharedId }), null)
      expect(botRequestHost('req-local-1')).toBeNull()
      store.receiveMemoryProposals(
        sharedId,
        [
          {
            sessionId: 's-rem',
            entryId: 'e-rem',
            title: 'Remote mem',
            description: '',
            createdAt: 1,
          },
        ],
        HOST_B,
      )
      store.receiveMemoryProposals(
        sharedId,
        [
          {
            sessionId: 's-loc',
            entryId: 'e-loc',
            title: 'Local mem',
            description: '',
            createdAt: 1,
          },
        ],
        null,
      )

      // Spoofed/unowned host events are rejected.
      store.receiveBot(makeBotView({ id: remoteKeyB, name: 'Spoofed' }), HOST_A)
      store.receiveRequest(makeBotRequest({ id: 'req-rogue', botId: sharedId }), HOST_A)
      store.receiveMemoryProposals(
        sharedId,
        [{ sessionId: 's-bad', entryId: 'e-bad', title: 'Rogue', description: '', createdAt: 1 }],
        HOST_A,
      )

      state = useBotsStore.getState()
      expect(state.byId[sharedId]?.name).toBe('Local Dev')
      expect(state.byId[remoteKeyB]?.name).toBe('Remote Dev v2')
      expect(state.byId[remoteKeyB]?.status).toBe('running')
      expect(
        requestsOfBot(state.requestsById, remoteKeyB)
          .map((r) => r.id)
          .sort(),
      ).toEqual(['req-remote-1', 'req-remote-2'])
      expect(state.requestsById['req-rogue']).toBeUndefined()
      expect(state.memoryProposals[sharedId]?.[0]?.title).toBe('Local mem')
      expect(state.memoryProposals[remoteKeyB]?.[0]?.title).toBe('Remote mem')

      // 3. Removing a request or Bot on HOST_B never removes local Bot's state.
      store.receiveRequestsRemoved(sharedId, ['req-remote-2', 'req-local-1'], HOST_B)
      state = useBotsStore.getState()
      expect(state.requestsById['req-remote-2']).toBeUndefined()
      expect(state.requestsById['req-local-1']).toBeDefined()

      store.receiveRemoved(sharedId, HOST_B)
      state = useBotsStore.getState()
      expect(state.byId[remoteKeyB]).toBeUndefined()
      expect(state.byId[sharedId]?.name).toBe('Local Dev')
      expect(state.requestsById['req-local-1']).toBeDefined()
      expect(state.requestsById['req-remote-1']).toBeUndefined()

      // 4. Closing HOST_B after re-adding drops only HOST_B's entry while keeping local intact.
      store.receiveBot(makeBotView({ id: sharedId, name: 'Remote Dev v3', handle: 'dev' }), HOST_B)
      followBotHosts((id) => id !== HOST_B)
      botsHostClosed(HOST_B)
      state = useBotsStore.getState()
      expect(state.byId[remoteKeyB]).toBeUndefined()
      expect(state.byId[sharedId]?.name).toBe('Local Dev')
      expect(state.remoteChannels[HOST_B]).toBeUndefined()
      expect(state.syncedAt[HOST_B]).toBeUndefined()
      expect(state.loadedHosts[HOST_B]).toBeUndefined()
    } finally {
      followBotHosts(() => true)
      forgetBotHost(sharedId, null)
      forgetHostSessions(HOST_A)
      forgetHostSessions(HOST_B)
      useBotsStore.setState({
        byId: {},
        homes: {},
        requestsById: {},
        syncedAt: {},
        loadedHosts: {},
        loadingHosts: {},
        memoryProposals: {},
        channels: [],
        remoteChannels: {},
        channelGrace: {},
        pendingMain: {},
        pendingChat: {},
        emptyStart: {},
        chatShown: {},
      })
    }
  })
})

describe('isWindowRevokedError', () => {
  it('detects both window_revoked port errors and main untrusted-sender IPC rejections', () => {
    expect(
      isWindowRevokedError(
        new PortRequestError({ code: 'window_revoked', message: 'Window access was paused' }),
      ),
    ).toBe(true)
    expect(
      isWindowRevokedError(
        new Error(
          'Error invoking remote method: Rejected "remote:discovery-answer" call from untrusted sender',
        ),
      ),
    ).toBe(true)
    expect(
      isWindowRevokedError(new Error('Rejected "settings:get" message from untrusted sender')),
    ).toBe(true)
    expect(
      isWindowRevokedError(new PortRequestError({ code: 'host_offline', message: 'offline' })),
    ).toBe(false)
    expect(isWindowRevokedError(new Error('Network timeout'))).toBe(false)
  })
})

describe('fromHost and fromHostEvent fast qualification paths', () => {
  it.for(['providers.discover', 'agentProviders.discover'])(
    'keeps %s IDs unchanged for import without learning session routes',
    (method, { onTestFinished }) => {
      onTestFinished(() => forgetHostSessions(HOST_A))
      const entry = { id: 'pi:command-code', agentId: 'pi', sourceFile: '/pi/models.json' }
      const result = fromHost(HOST_A, method, [{ ...entry }]) as (typeof entry)[]
      expect.soft(result).toEqual([entry])
      expect.soft(sessionHost(entry.id)).toBeNull()
      const input = { agentId: entry.agentId, discoveredId: result[0]!.id, name: 'command-code' }
      for (const importing of ['providers.import', 'agentProviders.import']) {
        expect(toHost(importing, input, 0)).toEqual({ ...input, discoveredId: entry.id })
      }
    },
  )

  it.for(['sessions.list', 'sessions.get'])(
    'still qualifies %s IDs and learns their session routes',
    (method, { onTestFinished }) => {
      onTestFinished(() => forgetHostSessions(HOST_A))
      const rawId = `provider-regression-${method}`
      const summary = { id: rawId, agentId: 'pi', projectPath: '/repo' }
      fromHost(HOST_A, method, method === 'sessions.list' ? [summary] : summary)
      expect(summary.id).toBe(`kettu-host:${HOST_A}:${rawId}`)
      expect(summary.projectPath).toBe(onHost(HOST_A, '/repo'))
      expect(sessionHost(rawId)).toBe(HOST_A)
    },
  )

  it('qualifies sessions.list arrays and SessionListDelta with worktrees and bot refs', () => {
    try {
      const worktree = {
        path: '/wt/feat',
        cwd: '/wt/feat/sub',
        repositories: [{ repo: '/repo/a', path: '/wt/feat/a' }],
        kept: [{ repo: '/repo/b', path: '/wt/feat/b' }],
      }
      const agentWorktree = {
        path: '/wt/agent',
        cwd: '/wt/agent',
      }
      const delta = fromHost(HOST_A, 'sessions.list', {
        changed: [
          {
            id: 'sess-delta-1',
            agentId: 'codex',
            projectPath: '/repo/a',
            projectOwner: '/repo/owner',
            folders: ['/repo/a', '/repo/extra'],
            origin: 'bot_main',
            bot: { botId: 'bot-fast-1', role: 'main', homeHostId: null },
            worktree,
            agentWorktree,
          },
        ],
        removed: ['sess-gone-1'],
        token: 'tok-1',
      }) as {
        changed: Array<{
          id: string
          projectPath: string
          projectOwner: string
          folders: string[]
          bot?: { botId: string }
          worktree?: {
            path: string
            cwd: string
            repositories: Array<{ repo: string; path: string }>
            kept: Array<{ repo: string; path: string }>
          }
          agentWorktree?: { path: string; cwd: string }
        }>
        removed: string[]
      }

      const item = delta.changed[0]!
      expect(sessionHost('sess-delta-1')).toBe(HOST_A)
      expect(item.projectPath).toBe(onHost(HOST_A, '/repo/a'))
      expect(item.projectOwner).toBe(onHost(HOST_A, '/repo/owner'))
      expect(item.folders).toEqual([onHost(HOST_A, '/repo/a'), onHost(HOST_A, '/repo/extra')])
      expect(item.bot?.botId).toBe(botKey(HOST_A, 'bot-fast-1'))
      expect(item.worktree).toEqual({
        path: onHost(HOST_A, '/wt/feat'),
        cwd: onHost(HOST_A, '/wt/feat/sub'),
        repositories: [{ repo: onHost(HOST_A, '/repo/a'), path: onHost(HOST_A, '/wt/feat/a') }],
        kept: [{ repo: onHost(HOST_A, '/repo/b'), path: onHost(HOST_A, '/wt/feat/b') }],
      })
      expect(item.agentWorktree).toEqual({
        path: onHost(HOST_A, '/wt/agent'),
        cwd: onHost(HOST_A, '/wt/agent'),
      })
    } finally {
      forgetHostSessions(HOST_A)
    }
  })

  it('qualifies sessions.open, sessions.snapshot, and sessions.page across queue handoffs and all entry kinds', () => {
    const makeEntries = (suffix: string) => [
      { kind: 'agent', id: `a-${suffix}`, content: [{ type: 'text', text: 'hello' }] },
      { kind: 'thought', id: `th-${suffix}`, text: 'hmm' },
      { kind: 'plan', id: `pl-${suffix}`, entries: [] },
      { kind: 'compaction', id: `cp-${suffix}`, summary: 'compact' },
      { kind: 'turn_end', id: `te-${suffix}`, stopReason: 'end_turn' },
      { kind: 'subagent', id: `sa-${suffix}`, sessionId: `child-${suffix}` },
      { kind: 'session_started', id: `ss-${suffix}`, sessionId: `other-${suffix}` },
      { kind: 'session_message', id: `sm-${suffix}`, text: 'msg' },
      { kind: 'notice', id: `nt-${suffix}`, text: 'note' },
      {
        kind: 'user',
        id: `u-${suffix}`,
        content: [{ type: 'text', text: 'hi' }],
        from: { handoff: { botId: `bot-ho-${suffix}`, name: 'Helper' } },
      },
      {
        kind: 'tool',
        id: `tl-${suffix}`,
        structured: {
          kind: 'bot_change',
          botId: `bot-tool-${suffix}`,
          proposer: { botId: `bot-prop-${suffix}` },
          outcome: { kind: 'done', botId: `bot-out-${suffix}` },
          worktree: { path: `/wt/tool-${suffix}` },
        },
      },
      { kind: 'artifact', id: `ar-${suffix}`, artifactId: `art-fast-${suffix}` },
      {
        kind: 'custom_unknown',
        id: `cu-${suffix}`,
        projectPath: `/custom/${suffix}`,
        handoff: { botId: `bot-custom-${suffix}`, name: 'Custom' },
      },
    ]

    try {
      for (const method of ['sessions.open', 'sessions.snapshot'] as const) {
        const tag = method === 'sessions.open' ? 'open' : 'snap'
        const res = fromHost(HOST_A, method, {
          session: {
            id: `sess-${tag}`,
            agentId: 'claude-code',
            projectPath: `/proj/${tag}`,
            worktree: { path: `/wt/${tag}` },
            agentWorktree: { cwd: `/awt/${tag}` },
            queue: [
              {
                id: 'q1',
                content: [],
                from: { handoff: { botId: `bot-q-${tag}`, name: 'Queued' } },
              },
            ],
          },
          entries: makeEntries(tag),
          seq: 1,
        }) as {
          session: {
            projectPath: string
            worktree: { path: string }
            agentWorktree: { cwd: string }
            queue: Array<{ from: { handoff: { botId: string } } }>
          }
          entries: Array<Record<string, unknown>>
        }

        expect(sessionHost(`sess-${tag}`)).toBe(HOST_A)
        expect(res.session.projectPath).toBe(onHost(HOST_A, `/proj/${tag}`))
        expect(res.session.worktree.path).toBe(onHost(HOST_A, `/wt/${tag}`))
        expect(res.session.agentWorktree.cwd).toBe(onHost(HOST_A, `/awt/${tag}`))
        expect(res.session.queue[0]?.from.handoff.botId).toBe(botKey(HOST_A, `bot-q-${tag}`))

        const userEntry = res.entries.find((e) => e.kind === 'user') as {
          from: { handoff: { botId: string } }
        }
        expect(userEntry.from.handoff.botId).toBe(botKey(HOST_A, `bot-ho-${tag}`))

        const toolEntry = res.entries.find((e) => e.kind === 'tool') as {
          structured: {
            botId: string
            proposer: { botId: string }
            outcome: { botId: string }
            worktree: { path: string }
          }
        }
        expect(toolEntry.structured.botId).toBe(botKey(HOST_A, `bot-tool-${tag}`))
        expect(toolEntry.structured.proposer.botId).toBe(botKey(HOST_A, `bot-prop-${tag}`))
        expect(toolEntry.structured.outcome.botId).toBe(botKey(HOST_A, `bot-out-${tag}`))
        expect(toolEntry.structured.worktree.path).toBe(onHost(HOST_A, `/wt/tool-${tag}`))

        expect(routeOf('artifacts.get', { id: `art-fast-${tag}` })).toBe(HOST_A)

        const customEntry = res.entries.find((e) => e.kind === 'custom_unknown') as {
          projectPath: string
          handoff: { botId: string }
        }
        expect(customEntry.projectPath).toBe(onHost(HOST_A, `/custom/${tag}`))
        expect(customEntry.handoff.botId).toBe(botKey(HOST_A, `bot-custom-${tag}`))
      }

      const page = fromHost(HOST_A, 'sessions.page', {
        entries: makeEntries('page'),
        older: null,
      }) as { entries: Array<Record<string, unknown>> }
      const pageUser = page.entries.find((e) => e.kind === 'user') as {
        from: { handoff: { botId: string } }
      }
      expect(pageUser.from.handoff.botId).toBe(botKey(HOST_A, 'bot-ho-page'))
      expect(routeOf('artifacts.get', { id: 'art-fast-page' })).toBe(HOST_A)
      const pageTool = page.entries.find((e) => e.kind === 'tool') as {
        structured: { worktree: { path: string } }
      }
      expect(pageTool.structured.worktree.path).toBe(onHost(HOST_A, '/wt/tool-page'))

      const pageWindow = fromHost(HOST_A, 'sessions.pageWindow', {
        entries: makeEntries('win'),
        older: null,
        newer: 200,
      }) as { entries: Array<Record<string, unknown>> }
      const winUser = pageWindow.entries.find((e) => e.kind === 'user') as {
        from: { handoff: { botId: string } }
      }
      expect(winUser.from.handoff.botId).toBe(botKey(HOST_A, 'bot-ho-win'))
      expect(routeOf('artifacts.get', { id: 'art-fast-win' })).toBe(HOST_A)
      const winTool = pageWindow.entries.find((e) => e.kind === 'tool') as {
        structured: { worktree: { path: string } }
      }
      expect(winTool.structured.worktree.path).toBe(onHost(HOST_A, '/wt/tool-win'))
    } finally {
      forgetHostSessions(HOST_A)
    }
  })

  it('qualifies session.patches entry.add and session.summary fast paths in fromHostEvent', () => {
    try {
      const patched = fromHostEvent(HOST_A, {
        type: 'session.patches',
        batch: {
          sessionId: 'sess-patch-1',
          seq: 2,
          patches: [
            { op: 'entry.appendText', id: 'a1', text: 'chunk' } as never,
            {
              op: 'entry.add',
              entry: {
                kind: 'user',
                id: 'u-patch',
                content: [{ type: 'text', text: 'ping' }],
                from: { handoff: { botId: 'bot-patch-ho', name: 'Peer' } },
              } as never,
            },
            {
              op: 'entry.add',
              entry: { kind: 'artifact', id: 'ar-patch', artifactId: 'art-patch-1' } as never,
            },
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id: 'tl-patch',
                structured: { worktree: { path: '/wt/patch-tool' } },
              } as never,
            },
            {
              op: 'session.update',
              changes: {
                worktree: { path: '/wt/patch-session' },
                agentWorktree: { cwd: '/awt/patch-session' },
              } as never,
            },
          ],
        },
      })

      expect(sessionHost('sess-patch-1')).toBe(HOST_A)
      expect(routeOf('artifacts.get', { id: 'art-patch-1' })).toBe(HOST_A)
      if (patched.type !== 'session.patches') throw new Error('Expected session.patches')
      const addedUser = patched.batch.patches[1] as unknown as {
        entry: { from: { handoff: { botId: string } } }
      }
      expect(addedUser.entry.from.handoff.botId).toBe(botKey(HOST_A, 'bot-patch-ho'))
      const addedTool = patched.batch.patches[3] as unknown as {
        entry: { structured: { worktree: { path: string } } }
      }
      expect(addedTool.entry.structured.worktree.path).toBe(onHost(HOST_A, '/wt/patch-tool'))
      const sessionUpdate = patched.batch.patches[4] as unknown as {
        changes: { worktree: { path: string }; agentWorktree: { cwd: string } }
      }
      expect(sessionUpdate.changes.worktree.path).toBe(onHost(HOST_A, '/wt/patch-session'))
      expect(sessionUpdate.changes.agentWorktree.cwd).toBe(onHost(HOST_A, '/awt/patch-session'))

      const summaryEvt = fromHostEvent(HOST_A, {
        type: 'session.summary',
        summary: {
          id: 'sess-sum-fast',
          agentId: 'codex',
          projectPath: '/repo/sum',
          projectOwner: '/repo/sum-owner',
          folders: ['/repo/sum'],
          worktree: { path: '/wt/sum' },
          agentWorktree: { path: '/awt/sum', branch: null },
          origin: 'bot_main',
          bot: { botId: 'bot-sum-1', role: 'main', homeHostId: null },
        } as never,
      })
      expect(sessionHost('sess-sum-fast')).toBe(HOST_A)
      if (summaryEvt.type !== 'session.summary') throw new Error('Expected session.summary')
      expect(summaryEvt.summary.projectPath).toBe(onHost(HOST_A, '/repo/sum'))
      expect(summaryEvt.summary.projectOwner).toBe(onHost(HOST_A, '/repo/sum-owner'))
      expect(summaryEvt.summary.folders).toEqual([onHost(HOST_A, '/repo/sum')])
      expect(summaryEvt.summary.worktree?.path).toBe(onHost(HOST_A, '/wt/sum'))
      expect(summaryEvt.summary.agentWorktree?.path).toBe(onHost(HOST_A, '/awt/sum'))
      expect(summaryEvt.summary.bot?.botId).toBe(botKey(HOST_A, 'bot-sum-1'))
    } finally {
      forgetHostSessions(HOST_A)
    }
  })

  it('filters malformed or empty agent IDs from remote agents.list while keeping unknown harnesses', () => {
    try {
      const filtered = fromHost(HOST_A, 'agents.list', [
        null,
        { id: '', harnessId: 'codex', name: 'Empty' },
        { id: '   ', harnessId: 'codex', name: 'Whitespace' },
        { harnessId: 'codex', name: 'Missing' },
        { id: 42, harnessId: 'codex', name: 'Numeric' },
        { id: 'codex', harnessId: 'codex', name: 'Codex' },
        { id: 'future-agent~work', harnessId: 'future-agent', name: 'Future Work' },
      ]) as { id: string; name: string }[]

      expect(filtered.map((item) => item.id)).toEqual(['codex', 'future-agent~work'])
      expect(filterValidAgentStatuses(null)).toEqual([])
      expect(hasValidAgentId({ id: 'future-agent' })).toBe(true)
      expect(hasValidAgentId({ id: '' })).toBe(false)

      setHostAgents(HOST_A, [
        { id: '', name: 'Bad' } as never,
        { id: 'future-agent~work', harnessId: 'future-agent', name: 'Future Work' } as never,
      ])
      hostAgentChanged(HOST_A, { id: '   ', name: 'Whitespace' } as never)
      hostAgentChanged(HOST_A, { id: 'future-agent', harnessId: 'future-agent' } as never)

      const remote = agentsOn(useAgentsStore.getState(), HOST_A)
      expect(remote.order).toEqual(['future-agent', 'future-agent~work'])
      expect(agentName('future-agent~work' as never, HOST_A)).toBe('Future Work')
      expect(agentName('future-agent' as never, HOST_A)).toBe('future-agent')
      expect(agentName('constructor' as never, HOST_A)).toBe('constructor')
    } finally {
      forgetHostAgents(HOST_A)
    }
  })

  it('qualifies entry.from.bot.id across all local/remote directions in snapshots, pages, patches, and queues', () => {
    const SELF_ID_ON_REMOTE = '11111111-1111-1111-1111-111111111111'
    followRemoteHosts((id) => id === HOST_A || id === HOST_B)
    try {
      // 1. Local Bot -> Local work session: stays bare local Bot ID.
      const localSnap = fromLocalHost('sessions.open', {
        session: {
          id: 'work-local-local',
          agentId: 'codex',
          projectPath: '/repo/local',
          origin: 'bot_work',
          bot: { botId: 'bot-1', role: 'work', homeHostId: null },
          queue: [
            {
              id: 'q-ll',
              from: {
                sessionId: 'chat-ll',
                title: 'Local Chat',
                bot: { id: 'bot-1', name: 'Local Bot', level: 'commands' },
              },
            },
          ],
        },
        entries: [
          {
            kind: 'user',
            id: 'e-ll',
            from: {
              sessionId: 'chat-ll',
              title: 'Local Chat',
              bot: { id: 'bot-1', name: 'Local Bot', level: 'commands' },
            },
          },
        ],
      }) as {
        session: { bot: { botId: string }; queue: { from: { bot: { id: string } } }[] }
        entries: { from: { bot: { id: string } } }[]
      }
      expect(localSnap.session.bot.botId).toBe('bot-1')
      expect(localSnap.session.queue[0]!.from.bot.id).toBe('bot-1')
      expect(localSnap.entries[0]!.from.bot.id).toBe('bot-1')

      // 2. Remote Bot on HOST_A -> Same-host work session on HOST_A: qualified to HOST_A.
      const remoteSameSnap = fromHost(HOST_A, 'sessions.open', {
        session: {
          id: 'work-a-a',
          agentId: 'codex',
          projectPath: '/repo/a',
          origin: 'bot_work',
          bot: { botId: 'bot-1', role: 'work', homeHostId: null },
          queue: [
            {
              id: 'q-aa',
              from: {
                sessionId: 'chat-aa',
                title: 'Remote Chat',
                bot: { id: 'bot-1', name: 'Remote Bot', level: 'commands' },
              },
            },
          ],
        },
        entries: [
          {
            kind: 'user',
            id: 'e-aa',
            from: {
              sessionId: 'chat-aa',
              title: 'Remote Chat',
              bot: { id: 'bot-1', name: 'Remote Bot', level: 'commands' },
            },
          },
        ],
      }) as {
        session: { bot: { botId: string }; queue: { from: { bot: { id: string } } }[] }
        entries: { from: { bot: { id: string } } }[]
      }
      expect(remoteSameSnap.session.bot.botId).toBe(botKey(HOST_A, 'bot-1'))
      expect(remoteSameSnap.session.queue[0]!.from.bot.id).toBe(botKey(HOST_A, 'bot-1'))
      expect(remoteSameSnap.entries[0]!.from.bot.id).toBe(botKey(HOST_A, 'bot-1'))

      const remoteSamePage = fromHost(
        HOST_A,
        'sessions.page',
        {
          entries: [
            {
              kind: 'user',
              id: 'e-aa-old',
              from: {
                sessionId: 'chat-aa',
                title: 'Older Remote',
                bot: { id: 'bot-1', name: 'Remote Bot', level: 'commands' },
              },
            },
          ],
        },
        'work-a-a',
      ) as { entries: { from: { bot: { id: string } } }[] }
      expect(remoteSamePage.entries[0]!.from.bot.id).toBe(botKey(HOST_A, 'bot-1'))

      const remoteSamePatch = fromHostEvent(HOST_A, {
        type: 'session.patches',
        batch: {
          sessionId: 'work-a-a',
          seq: 2,
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'user',
                id: 'e-aa-live',
                content: [{ type: 'text', text: 'hi' }],
                from: {
                  sessionId: 'chat-aa',
                  title: 'Remote Chat',
                  bot: { id: 'bot-1', name: 'Remote Bot', level: 'commands' },
                },
              } as never,
            },
            {
              op: 'entry.update',
              id: 'e-aa-live',
              changes: {
                from: {
                  sessionId: 'chat-aa',
                  title: 'Remote Chat',
                  bot: { id: 'bot-1', name: 'Remote Bot', level: 'commands' },
                },
              } as never,
            },
          ],
        },
      })
      if (remoteSamePatch.type !== 'session.patches') throw new Error('Expected session.patches')
      const aaAdded = remoteSamePatch.batch.patches[0] as unknown as {
        entry: { from: { bot: { id: string } } }
      }
      const aaUpdated = remoteSamePatch.batch.patches[1] as unknown as {
        changes: { from: { bot: { id: string } } }
      }
      expect(aaAdded.entry.from.bot.id).toBe(botKey(HOST_A, 'bot-1'))
      expect(aaUpdated.changes.from.bot.id).toBe(botKey(HOST_A, 'bot-1'))

      // 3. Remote Bot on HOST_B -> Local cross-host work session (both with and without legacy from.hostId).
      const remoteToLocalSnap = fromLocalHost('sessions.snapshot', {
        session: {
          id: 'work-b-local',
          agentId: 'codex',
          projectPath: '/repo/local',
          origin: 'bot_work',
          bot: { botId: 'bot-1', role: 'work', homeHostId: HOST_B },
          queue: [
            {
              id: 'q-bl',
              from: {
                sessionId: 'chat-b',
                title: 'From B',
                bot: { id: 'bot-1', name: 'Host B Bot', level: 'commands' },
              },
            },
          ],
        },
        entries: [
          {
            kind: 'user',
            id: 'e-bl-new',
            from: {
              sessionId: 'chat-b',
              title: 'From B',
              hostId: HOST_B,
              hostName: 'Host B',
              bot: { id: 'bot-1', name: 'Host B Bot', level: 'commands' },
            },
          },
          {
            kind: 'user',
            id: 'e-bl-legacy',
            from: {
              sessionId: '',
              title: 'Host B Bot',
              bot: { id: 'bot-1', name: 'Host B Bot', level: 'commands' },
            },
          },
        ],
      }) as {
        session: { bot: { botId: string }; queue: { from: { bot: { id: string } } }[] }
        entries: { from: { bot: { id: string } } }[]
      }
      expect(remoteToLocalSnap.session.bot.botId).toBe(botKey(HOST_B, 'bot-1'))
      expect(remoteToLocalSnap.session.queue[0]!.from.bot.id).toBe(botKey(HOST_B, 'bot-1'))
      expect(remoteToLocalSnap.entries[0]!.from.bot.id).toBe(botKey(HOST_B, 'bot-1'))
      expect(remoteToLocalSnap.entries[1]!.from.bot.id).toBe(botKey(HOST_B, 'bot-1'))

      const remoteToLocalPage = fromLocalHost(
        'sessions.page',
        {
          entries: [
            {
              kind: 'user',
              id: 'e-bl-page',
              from: {
                sessionId: '',
                title: 'Host B Bot',
                bot: { id: 'bot-1', name: 'Host B Bot', level: 'commands' },
              },
            },
          ],
        },
        'work-b-local',
      ) as { entries: { from: { bot: { id: string } } }[] }
      expect(remoteToLocalPage.entries[0]!.from.bot.id).toBe(botKey(HOST_B, 'bot-1'))

      const remoteToLocalPatch = fromLocalHostEvent({
        type: 'session.patches',
        batch: {
          sessionId: 'work-b-local',
          seq: 3,
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'user',
                id: 'e-bl-live',
                content: [{ type: 'text', text: 'follow up' }],
                from: {
                  sessionId: 'chat-b',
                  title: 'From B',
                  bot: { id: 'bot-1', name: 'Host B Bot', level: 'commands' },
                },
              } as never,
            },
          ],
        },
      })
      if (remoteToLocalPatch.type !== 'session.patches') throw new Error('Expected session.patches')
      const blAdded = remoteToLocalPatch.batch.patches[0] as unknown as {
        entry: { from: { bot: { id: string } } }
      }
      expect(blAdded.entry.from.bot.id).toBe(botKey(HOST_B, 'bot-1'))

      // 4. Local Bot -> Remote cross-host work session on HOST_A (homeHostId is self ID unknown in remote hosts):
      // resolves back to bare local Bot ID for new entries, legacy entries, pages, patches, and queues.
      const localToRemoteSnap = fromHost(HOST_A, 'sessions.open', {
        session: {
          id: 'work-local-a',
          agentId: 'codex',
          projectPath: '/repo/a',
          origin: 'bot_work',
          bot: { botId: 'bot-1', role: 'work', homeHostId: SELF_ID_ON_REMOTE },
          queue: [
            {
              id: 'q-la',
              from: {
                sessionId: 'chat-local',
                title: 'Local Chat',
                bot: { id: 'bot-1', name: 'Local Bot', level: 'commands' },
              },
            },
          ],
        },
        entries: [
          {
            kind: 'user',
            id: 'e-la-new',
            from: {
              sessionId: 'chat-local',
              title: 'Local Chat',
              hostId: SELF_ID_ON_REMOTE,
              hostName: 'My Mac',
              bot: { id: 'bot-1', name: 'Local Bot', level: 'commands' },
            },
          },
          {
            kind: 'user',
            id: 'e-la-legacy',
            from: {
              sessionId: '',
              title: 'Local Bot',
              bot: { id: 'bot-1', name: 'Local Bot', level: 'commands' },
            },
          },
        ],
      }) as {
        session: { bot: { botId: string }; queue: { from: { bot: { id: string } } }[] }
        entries: { from: { bot: { id: string } } }[]
      }
      expect(localToRemoteSnap.session.bot.botId).toBe('bot-1')
      expect(localToRemoteSnap.session.queue[0]!.from.bot.id).toBe('bot-1')
      expect(localToRemoteSnap.entries[0]!.from.bot.id).toBe('bot-1')
      expect(localToRemoteSnap.entries[1]!.from.bot.id).toBe('bot-1')

      const localToRemotePage = fromHost(
        HOST_A,
        'sessions.page',
        {
          entries: [
            {
              kind: 'user',
              id: 'e-la-page',
              from: {
                sessionId: '',
                title: 'Local Bot',
                bot: { id: 'bot-1', name: 'Local Bot', level: 'commands' },
              },
            },
          ],
        },
        'work-local-a',
      ) as { entries: { from: { bot: { id: string } } }[] }
      expect(localToRemotePage.entries[0]!.from.bot.id).toBe('bot-1')

      const localToRemotePatch = fromHostEvent(HOST_A, {
        type: 'session.patches',
        batch: {
          sessionId: 'work-local-a',
          seq: 4,
          patches: [
            {
              op: 'entry.update',
              id: 'e-la-legacy',
              changes: {
                from: {
                  sessionId: '',
                  title: 'Local Bot',
                  bot: { id: 'bot-1', name: 'Local Bot', level: 'commands' },
                },
              } as never,
            },
          ],
        },
      })
      if (localToRemotePatch.type !== 'session.patches') throw new Error('Expected session.patches')
      const laUpdated = localToRemotePatch.batch.patches[0] as unknown as {
        changes: { from: { bot: { id: string } } }
      }
      expect(laUpdated.changes.from.bot.id).toBe('bot-1')
    } finally {
      forgetHostSessions(HOST_A)
      forgetHostSessions(HOST_B)
      followRemoteHosts(() => true)
    }
  })
})

describe('plan-limit views respect officialDisabled (#6702)', () => {
  it('hides stale official plan limits across Usage cards, tray views, readings, and older-host overlays', () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    const staleLimit = {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 95,
      resetsAt: now + 3 * 60 * 60_000,
      state: 'warning' as const,
      observedAt: now - 14 * 60 * 60_000,
    }
    const baseAgent = (overrides: Partial<AgentStatus> = {}): AgentStatus =>
      ({
        id: 'codex',
        name: 'Codex',
        harnessId: 'codex',
        harnessName: 'Codex',
        isDefault: true,
        hidden: false,
        disabled: false,
        registered: true,
        apiKey: null,
        state: 'ready',
        version: '1.0.0',
        package: null,
        signIn: 'signed-in',
        authMethods: [],
        canLogout: true,
        account: { kind: 'account', label: 'ChatGPT Plus', email: 'dev@example.com' },
        limits: [staleLimit],
        resets: { count: 1, each: null, observedAt: now - 1_000 },
        detail: null,
        installUrl: null,
        progress: [],
        launchCommand: 'codex',
        binaryOverride: null,
        binaryCommand: null,
        update: null,
        updateCheckedAt: null,
        updateSkipped: false,
        task: null,
        installMethods: [],
        cli: null,
        configDir: null,
        kettuServer: { runs: true, active: true },
        capabilities: {
          loadSession: true,
          listSessions: true,
          resumeSession: true,
          closeSession: true,
          deleteSession: true,
          forkSession: false,
          forkAtMessage: false,
          steering: false,
          reports: true,
          context: false,
          liveContext: false,
          account: true,
          mcpHttp: null,
          prompt: null,
        },
        ...overrides,
      }) as AgentStatus

    const disabledCodex = baseAgent({ officialDisabled: true })
    const activeSibling = baseAgent({
      id: 'codex~work',
      name: 'Codex Work',
      officialDisabled: undefined,
      limits: [{ ...staleLimit, usedPercent: 30, state: 'ok', observedAt: now - 60_000 }],
    })

    // 1. Even with an active sibling on the same email, disabledCodex gets no limits/resets and is excluded from cards/tray/ways.
    const readings = planReadingsOf({
      byId: { codex: disabledCodex, 'codex~work': activeSibling },
      hosts: {},
    })
    expect(newestLimits(readings, disabledCodex)).toEqual([])
    expect(newestLimits(readings, activeSibling).map((l) => l.usedPercent)).toEqual([30])
    expect(resetsOf(disabledCodex, null)).toBeNull()
    expect(accountAgents([{ hostId: null, agents: [disabledCodex] }], readings)).toEqual([])
    expect(limitWays([{ hostId: null, agents: [disabledCodex] }], () => true).size).toBe(0)

    // Only a refresh the user asked for reads an account its administrator manages (#8829).
    const managed = baseAgent({
      officialDisabled: undefined,
      limits: [],
      limitsReason: 'administrator-managed',
      capabilities: { ...disabledCodex.capabilities, reports: false },
    })
    const unsupported = { ...managed, limitsReason: 'not-yet-supported' as const }
    const waysOf = (agent: AgentStatus, options?: { force?: boolean }) =>
      limitWays([{ hostId: null, agents: [agent] }], () => true, options)
    expect(waysOf(managed).size).toBe(0)
    expect([...waysOf(managed, { force: true }).values()]).toEqual([
      [{ hostId: null, agentId: 'codex' }],
    ])
    expect(waysOf(unsupported, { force: true }).size).toBe(0)

    const { cards, unreported, limitsOff } = usageCards(
      [{ hostId: null, agents: [disabledCodex] }],
      readings,
      { '': ['codex'] },
      {},
      now,
    )
    expect(cards).toEqual([])
    expect(unreported).toEqual([])
    expect(limitsOff).toEqual([])

    const trayView = limitsView([disabledCodex], [], now)
    expect(trayView.cells).toEqual([])
    expect(dueReads([disabledCodex], [], now).size).toBe(0)

    // 2. Older remote host statuses lacking `officialDisabled` are still stripped once provider config is loaded.
    const legacyRemoteCodex = baseAgent({ officialDisabled: undefined })
    const providersByHost = {
      [HOST_A]: {
        providers: [],
        configs: { codex: { bindings: [], officialDisabled: true } },
        loaded: true,
        loading: false,
      },
    }
    const overlaid = withOfficialDisabledAgents([legacyRemoteCodex], providersByHost, HOST_A)
    expect(overlaid[0]?.officialDisabled).toBe(true)
    expect(overlaid[0]?.limits).toEqual([])
    expect(
      planReadingsOf(
        { byId: {}, hosts: { [HOST_A]: { byId: { codex: legacyRemoteCodex }, order: ['codex'] } } },
        providersByHost,
      ).size,
    ).toBe(0)
  })

  it('deduplicates multi-host Antigravity AI Ultra across missing/differing tiers and labels mixed unidentified host cards (#7316)', () => {
    const now = Date.UTC(2026, 11, 18, 12, 0, 0)
    const olderLimit = {
      window: 'seven_day_gemini',
      label: 'Weekly · Gemini',
      usedPercent: 30,
      resetsAt: now + 86_400_000,
      state: 'ok' as const,
      observedAt: now - 120_000,
    }
    const newerLimit = {
      window: 'seven_day_gemini',
      label: 'Weekly · Gemini',
      usedPercent: 45,
      resetsAt: now + 86_400_000,
      state: 'ok' as const,
      observedAt: now - 10_000,
    }

    const agyAgent = (overrides: Partial<AgentStatus> = {}): AgentStatus =>
      ({
        id: 'antigravity',
        harnessId: 'antigravity',
        harnessName: 'Google Antigravity',
        name: 'Google Antigravity',
        state: 'ready',
        signIn: 'signed-in',
        authMethods: [],
        canLogout: true,
        account: {
          kind: 'account',
          label: 'Google AI Ultra',
          email: 'a@example.test',
          tier: '5x',
        },
        limits: [olderLimit],
        detail: null,
        installUrl: null,
        progress: [],
        launchCommand: 'agy',
        binaryOverride: null,
        binaryCommand: null,
        update: null,
        updateCheckedAt: null,
        updateSkipped: false,
        task: null,
        installMethods: [],
        cli: null,
        configDir: null,
        kettuServer: { runs: true, active: true },
        capabilities: {
          loadSession: true,
          listSessions: true,
          resumeSession: true,
          closeSession: true,
          deleteSession: true,
          forkSession: false,
          forkAtMessage: false,
          steering: false,
          reports: true,
          context: false,
          liveContext: false,
          account: true,
          mcpHttp: null,
          prompt: null,
        },
        ...overrides,
      }) as AgentStatus

    const hostA = agyAgent()

    // 1. Same email & plan on both hosts, Host B missing `tier` -> merged into 1 card using B's newer reading.
    const hostBMissingTier = agyAgent({
      account: { kind: 'account', label: 'Google AI Ultra', email: 'a@example.test' },
      limits: [newerLimit],
    })
    const hostsMissingTier = [
      { hostId: null, agents: [hostA] },
      { hostId: HOST_A, agents: [hostBMissingTier] },
    ]
    const mergedMissingTier = focusUnidentifiedAccounts(
      accountAgents(hostsMissingTier, newestReadings(hostsMissingTier)),
      null,
    )
    expect(mergedMissingTier).toHaveLength(1)
    expect(mergedMissingTier[0]?.hostIds).toEqual([null, HOST_A])
    expect(mergedMissingTier[0]?.limits[0]?.usedPercent).toBe(45)
    expect(planTier(mergedMissingTier[0]!.agent.account)).toBe('AI Ultra')

    // 2. Same email & plan on both hosts, Host B has a different multiplier (`20x`) -> merged into 1 card.
    const hostBDifferentTier = agyAgent({
      account: { kind: 'account', label: 'Google AI Ultra', email: 'a@example.test', tier: '20x' },
      limits: [newerLimit],
    })
    const hostsDifferentTier = [
      { hostId: null, agents: [hostA] },
      { hostId: HOST_A, agents: [hostBDifferentTier] },
    ]
    const mergedDifferentTier = focusUnidentifiedAccounts(
      accountAgents(hostsDifferentTier, newestReadings(hostsDifferentTier)),
      null,
    )
    expect(mergedDifferentTier).toHaveLength(1)
    expect(mergedDifferentTier[0]?.hostIds).toEqual([null, HOST_A])
    expect(mergedDifferentTier[0]?.limits[0]?.usedPercent).toBe(45)

    // 3. Host A has email, Host B lacks email -> kept separate (never merged by quota/reset time),
    //    and Host B's unidentified card is marked hostScoped / showHostLabel so its host is shown.
    const hostBNoEmail = agyAgent({
      account: { kind: 'account', label: 'Google AI Ultra', email: null, tier: '5x' },
      limits: [newerLimit],
    })
    const hostsMixedIdentity = [
      { hostId: null, agents: [hostA] },
      { hostId: HOST_A, agents: [hostBNoEmail] },
    ]
    const mixedReadings = newestReadings(hostsMixedIdentity)
    const mixedFocused = focusUnidentifiedAccounts(
      accountAgents(hostsMixedIdentity, mixedReadings),
      null,
    )
    expect(mixedFocused).toHaveLength(2)
    expect(mixedFocused[0]?.hostId).toBeNull()
    expect(mixedFocused[0]?.hostScoped).toBeUndefined()
    expect(mixedFocused[1]?.hostId).toBe(HOST_A)
    expect(mixedFocused[1]?.hostScoped).toBe(true)

    const mixedUsage = usageCards(hostsMixedIdentity, mixedReadings, {}, {}, now)
    expect(mixedUsage.cards).toHaveLength(2)
    expect(mixedUsage.cards[0]?.showHostLabel).toBe(false)
    expect(mixedUsage.cards[1]?.showHostLabel).toBe(true)

    // 4. Independent accounts (different emails, same or different plans) stay separate and unscoped.
    const hostBOtherAccount = agyAgent({
      account: { kind: 'account', label: 'Google AI Ultra', email: 'b@example.test', tier: '5x' },
      limits: [newerLimit],
    })
    const hostAProAccount = agyAgent({
      id: 'antigravity~pro',
      name: 'Google Antigravity Pro',
      account: { kind: 'account', label: 'Google AI Pro', email: 'c@example.test' },
      limits: [olderLimit],
    })
    const hostsDistinct = [
      { hostId: null, agents: [hostA, hostAProAccount] },
      { hostId: HOST_A, agents: [hostBOtherAccount] },
    ]
    const distinctFocused = focusUnidentifiedAccounts(
      accountAgents(hostsDistinct, newestReadings(hostsDistinct)),
      null,
    )
    expect(distinctFocused).toHaveLength(3)
    expect(distinctFocused.every((entry) => entry.hostScoped === undefined)).toBe(true)

    // 5. Mixed identified + unidentified on a single host does not add redundant host labels.
    const singleHostMixed = [
      {
        hostId: null,
        agents: [
          hostA,
          agyAgent({
            id: 'antigravity~2',
            account: hostBNoEmail.account,
            limits: hostBNoEmail.limits,
          }),
        ],
      },
    ]
    const singleReadings = newestReadings(singleHostMixed)
    const singleFocused = focusUnidentifiedAccounts(
      accountAgents(singleHostMixed, singleReadings),
      null,
    )
    expect(singleFocused).toHaveLength(2)
    expect(singleFocused.every((entry) => entry.hostScoped === undefined)).toBe(true)
    const singleUsage = usageCards(singleHostMixed, singleReadings, {}, {}, now)
    expect(singleUsage.cards.every((card) => card.showHostLabel === false)).toBe(true)
  })

  describe('OpenCode workspaces and own balances on the Usage page', () => {
    const now = 1_800_000_000_000
    const limit = (usedPercent: number, ago: number) => ({
      window: 'rolling',
      label: 'Rolling',
      usedPercent,
      resetsAt: now + 3_600_000,
      state: 'ok' as const,
      observedAt: now - ago,
    })
    const agentOf = (overrides: Partial<AgentStatus>): AgentStatus =>
      ({
        id: 'opencode',
        harnessId: 'opencode',
        harnessName: 'OpenCode',
        name: 'OpenCode',
        state: 'available',
        signIn: 'signed-in',
        account: { kind: 'external', label: 'OpenCode Console', email: null },
        limits: [],
        capabilities: { reports: true },
        ...overrides,
      }) as AgentStatus
    const openCode = (
      workspace: string | undefined,
      usedPercent: number,
      ago: number,
      state: 'ready' | 'error' = 'ready',
    ) =>
      agentOf({
        providers: [
          {
            id: 'opencode',
            name: 'OpenCode Console',
            methods: [],
            accounts: [],
            loginCommand: '',
            usage: {
              state,
              limits: [limit(usedPercent, ago)],
              balances: [],
              observedAt: now - ago,
              error: state === 'error' ? 'Usage could not be read.' : null,
              ...(workspace ? { workspace } : {}),
            },
          },
        ],
      })
    const cardsOf = (hosts: { hostId: string | null; agents: AgentStatus[] }[]) =>
      usageCards(hosts, newestReadings(hosts), {}, {}, now).cards

    it('is one card for one workspace, at its newest reading, with every computer (#9867)', () => {
      const hosts = [
        { hostId: null, agents: [openCode('hash-1', 20, 60_000)] },
        { hostId: HOST_A, agents: [openCode('hash-1', 35, 1_000)] },
      ]
      const cards = cardsOf(hosts)
      expect(cards).toHaveLength(1)
      expect(cards[0]?.rings.map((ring) => ring.percent)).toEqual([35])
      expect(cards[0]?.places.map((place) => place.hostId)).toEqual([null, HOST_A])
      // The key is saved with the cards' order, so it names no workspace.
      expect(cards[0]?.key).toBe('/opencode:opencode')

      // A failed read keeps an older number, which the other computer's newer one replaces.
      const failed = cardsOf([
        { hostId: null, agents: [openCode('hash-1', 20, 60_000, 'error')] },
        { hostId: HOST_A, agents: [openCode('hash-1', 35, 1_000)] },
      ])
      expect(failed.map((card) => [card.state, card.rings[0]?.percent])).toEqual([['ready', 35]])

      // With the first computer away, the card is read through the other.
      expect(limitWays(hosts, (hostId) => hostId === HOST_A).get('/opencode')).toEqual([
        { hostId: HOST_A, agentId: 'opencode' },
      ])
      expect(limitWays(hosts, () => true).get('/opencode')).toEqual([
        { hostId: null, agentId: 'opencode' },
      ])
    })

    it('stays a card per computer when the workspace is another or not known (#9867)', () => {
      for (const [mine, other] of [
        ['hash-1', 'hash-2'],
        ['hash-1', undefined],
        [undefined, undefined],
      ]) {
        const cards = cardsOf([
          { hostId: null, agents: [openCode(mine, 20, 60_000)] },
          { hostId: HOST_A, agents: [openCode(other, 35, 1_000)] },
        ])
        expect(cards.map((card) => card.rings[0]?.percent)).toEqual([20, 35])
      }
    })

    it('has a card for a DeepSeek Harness balance, and says a failed read (#10393)', () => {
      const deepSeek = (balance: AgentStatus['balance'], signIn: AgentStatus['signIn']) =>
        agentOf({
          id: 'deepseek',
          harnessId: 'deepseek',
          name: 'DeepSeek Harness',
          account: { kind: 'account', label: 'DeepSeek account', email: null },
          capabilities: { reports: false } as AgentStatus['capabilities'],
          signIn,
          balance,
        })
      const wallets = [
        { label: 'Recharge balance', amount: 88.5, currency: 'CNY' },
        { label: 'Bonus balance', amount: 10, currency: 'CNY' },
      ]
      const usage = { limits: [], observedAt: now, error: null }
      const ready = { ...usage, state: 'ready' as const, balances: wallets }
      const only = (agent: AgentStatus) => cardsOf([{ hostId: null, agents: [agent] }])

      expect(only(deepSeek(ready, 'signed-in'))).toMatchObject([
        { state: 'ready', balances: wallets, totals: [{ amount: 98.5, currency: 'CNY' }] },
      ])
      expect(only(deepSeek({ ...ready, balances: [wallets[0]!] }, 'signed-in'))).toMatchObject([
        { state: 'ready', balances: [wallets[0]], totals: [] },
      ])
      expect(
        only(
          deepSeek(
            { ...usage, state: 'error', balances: [], error: 'Sign in again.' },
            'signed-in',
          ),
        ),
      ).toMatchObject([{ state: 'failed', limitsError: 'Sign in again.', readAt: null }])
      expect(only(deepSeek(ready, 'required'))).toEqual([])

      // It is read when the page opens, not only from Settings.
      const hosts = [{ hostId: null, agents: [deepSeek(null, 'signed-in')] }]
      expect([...limitWays(hosts, () => true).keys()]).toEqual(['/deepseek'])
    })
  })

  it('never merges quotas across uncertain-identity Claude Code agents even when observedAt differs (#8060)', () => {
    const now = 1_800_000_000_000
    const makeClaude = (overrides: Partial<AgentStatus>): AgentStatus =>
      ({
        id: 'claude-code',
        harnessId: 'claude-code',
        harnessName: 'Claude Code',
        name: 'Claude Code',
        isDefault: true,
        state: 'ready',
        signIn: 'signed-in',
        account: { kind: 'account', label: 'Claude Max', email: 'alice@example.com', tier: '5x' },
        limits: [],
        balances: [],
        capabilities: {
          reports: true,
          sessions: true,
          resume: true,
          fork: false,
          mcp: true,
          prompt: null,
        },
        ...overrides,
      }) as AgentStatus

    const accountA = makeClaude({
      id: 'claude-code',
      name: 'Claude Code',
      account: { kind: 'account', label: 'Claude Max', email: 'alice@example.com', tier: '5x' },
      limits: [
        {
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 19,
          resetsAt: now + 3 * 86_400_000,
          state: 'ok',
          observedAt: now - 10_000,
        },
      ],
    })
    const tokenB = makeClaude({
      id: 'claude-code~token-b',
      name: 'Claude Token B',
      isDefault: false,
      account: { kind: 'account', label: 'Claude', email: null },
      limits: [
        {
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 87,
          resetsAt: now + 5 * 86_400_000,
          state: 'ok',
          observedAt: now - 60_000,
        },
      ],
    })
    const tokenC = makeClaude({
      id: 'claude-code~token-c',
      name: 'Claude Token C',
      isDefault: false,
      account: { kind: 'account', label: 'Claude', email: null },
      limits: [
        {
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 42,
          resetsAt: now + 2 * 86_400_000,
          state: 'ok',
          observedAt: now - 1_000,
        },
      ],
    })

    const hosts = [{ hostId: null, agents: [accountA, tokenB, tokenC] }]
    const readings = newestReadings(hosts)

    expect(newestLimits(readings, accountA).map((limit) => limit.usedPercent)).toEqual([19])
    expect(newestLimits(readings, tokenB).map((limit) => limit.usedPercent)).toEqual([87])
    expect(newestLimits(readings, tokenC).map((limit) => limit.usedPercent)).toEqual([42])

    const entries = focusUnidentifiedAccounts(accountAgents(hosts, readings), null)
    expect(entries).toHaveLength(3)
    expect(entries.map((entry) => [entry.agent.id, entry.limits[0]?.usedPercent])).toEqual([
      ['claude-code', 19],
      ['claude-code~token-b', 87],
      ['claude-code~token-c', 42],
    ])

    const cards = usageCards(hosts, readings, {}, {}, now).cards
    expect(cards).toHaveLength(3)
    expect(cards.map((card) => [card.agentId, card.email, card.rings[0]?.percent])).toEqual([
      ['claude-code', 'alice@example.com', 19],
      ['claude-code~token-b', null, 87],
      ['claude-code~token-c', null, 42],
    ])
  })
})

describe('ssh.revokeLease host routing contract', () => {
  it('does not infer a remote host from leaseId alone and preserves payload/result via hostAt helpers', () => {
    expect(routeOf('ssh.revokeLease', { leaseId: 'lease-remote-1' })).toBeNull()
    expect(toHost('ssh.revokeLease', { leaseId: 'lease-remote-1' }, 0)).toEqual({
      leaseId: 'lease-remote-1',
    })
    expect(fromHost(HOST_A, 'ssh.revokeLease', { revoked: 1 })).toEqual({ revoked: 1 })
    expect(fromHost(HOST_A, 'ssh.revokeLease', { revoked: 0 })).toEqual({ revoked: 0 })
  })
})

describe('remote Bot routine workspace and run-session host-path alignment', () => {
  it('aligns fromHost remote bots, projects, routines, and run sessions without losing grants or double-prefixing', () => {
    const remoteProjects = fromHost(HOST_A, 'projects.list', [
      { path: '/srv/app', name: 'Remote App', lastOpenedAt: 100, missing: false },
      { path: '/srv/extra', name: 'Remote Extra', lastOpenedAt: 90, missing: false },
    ]) as Array<{ path: string; name: string; lastOpenedAt: number; missing: boolean }>
    const localProjects = [
      { path: '/srv/app', name: 'Local Shadow', lastOpenedAt: 200, missing: false },
    ]
    const [remoteBot] = fromHost(HOST_A, 'bots.list', [
      {
        id: 'bot-remote-1',
        handle: 'ops',
        name: 'Ops Bot',
        grants: [
          { kind: 'project', hostId: null, path: '/srv/app', level: 'commands' },
          { kind: 'folder', hostId: null, path: '/srv/notes', name: 'Notes', level: 'read' },
          {
            kind: 'project',
            hostId: HOST_B,
            path: '/peer/repo',
            name: 'Peer Repo',
            level: 'write',
          },
        ],
      },
    ]) as [Pick<BotView, 'grants'>]
    const routineList = fromHost(HOST_A, 'routines.list', {
      routines: [
        {
          id: 'r-remote-1',
          botId: 'bot-remote-1',
          projectPath: '/srv/app',
        },
      ],
      problem: null,
    }) as { routines: Array<{ id: string; botId: string; projectPath: string | null }> }
    const runsPage = fromHost(HOST_A, 'routines.runs', {
      runs: [
        {
          id: 'run-remote-1',
          routineId: 'r-remote-1',
          session: {
            id: 'sess-remote-run-1',
            agentId: 'codex',
            projectPath: '/srv/app',
          },
        },
      ],
      older: null,
    }) as {
      runs: Array<{
        id: string
        session: { id: string; agentId: string; projectPath: string } | null
      }>
    }

    const routinePath = routineList.routines[0]!.projectPath
    expect(routinePath).toBe(onHost(HOST_A, '/srv/app'))

    const choices = botRoutineWorkspaces(
      remoteBot,
      [...localProjects, ...remoteProjects],
      HOST_A,
      routinePath,
    )
    expect(choices).toEqual([
      { path: '/srv/app', name: 'Remote App' },
      { path: '/srv/notes', name: 'Notes' },
    ])
    expect(botRoutineWorkspaceValue(routinePath)).toBe('/srv/app')
    expect(choices.some((c) => c.path === botRoutineWorkspaceValue(routinePath))).toBe(true)

    const runSession = runsPage.runs[0]!.session!
    expect(runSession.projectPath).toBe(onHost(HOST_A, '/srv/app'))
    expect(botRoutineRunSessionPath(HOST_A, runSession.projectPath)).toBe(
      onHost(HOST_A, '/srv/app'),
    )
  })
})

describe('cross-host manual delegation routing and summary normalization (#7686)', () => {
  const SELF_HOST = '1'.repeat(32)

  function sampleTargetSummary(id: string): SessionSummary {
    return {
      id,
      agentId: 'codex',
      projectPath: '/target/app/sub',
      projectOwner: '/target/app',
      folders: ['/target/app', '/target/app/sub', '/target/docs'],
      scratch: false,
      title: 'Delegated work',
      status: 'running',
      attention: 'none',
      permissionCount: 0,
      createdAt: 100,
      updatedAt: 100,
      parentId: null,
      origin: 'user',
      routine: null,
      description: null,
      missing: false,
      branch: 'kettu/wt-1',
      pr: null,
      cache: null,
      model: null,
      pinnedAt: null,
      archivedAt: null,
      acpSessionId: null,
      worktree: {
        path: '/target/.worktrees/wt-1',
        cwd: '/target/.worktrees/wt-1/sub',
        branch: 'kettu/wt-1',
        base: 'HEAD',
        baseOid: 'deadbeef',
        repositories: [
          {
            repo: '/target/app',
            path: '/target/.worktrees/wt-1/app',
            base: 'HEAD',
            baseOid: 'deadbeef',
          },
        ],
        kept: [
          {
            repo: '/target/docs',
            path: '/target/.worktrees/wt-1/docs',
            reason: 'dirty',
          },
        ],
        state: 'ready',
      },
      agentWorktree: {
        path: '/target/.worktrees/agent-wt',
        branch: 'agent/wt',
      },
    }
  }

  it('does not pollute sessionHosts or summary paths in fromHost for sessions.dispatchRemote', () => {
    const raw = {
      delegationId: 'rdel-1',
      summary: sampleTargetSummary('sess-remote-to-local-raw'),
    }
    const result = fromHost(HOST_A, 'sessions.dispatchRemote', raw) as typeof raw
    expect(sessionHost('sess-remote-to-local-raw')).toBeNull()
    expect(result.summary.projectPath).toBe('/target/app/sub')
    expect(result.summary.projectOwner).toBe('/target/app')
    expect(result.summary.folders).toEqual(['/target/app', '/target/app/sub', '/target/docs'])
    expect(result.summary.worktree?.path).toBe('/target/.worktrees/wt-1')
    expect(result.summary.worktree?.cwd).toBe('/target/.worktrees/wt-1/sub')
    expect(result.summary.worktree?.repositories?.[0]?.repo).toBe('/target/app')
    expect(result.summary.worktree?.repositories?.[0]?.path).toBe('/target/.worktrees/wt-1/app')
    expect(result.summary.worktree?.kept?.[0]?.repo).toBe('/target/docs')
    expect(result.summary.worktree?.kept?.[0]?.path).toBe('/target/.worktrees/wt-1/docs')
    expect(result.summary.agentWorktree?.path).toBe('/target/.worktrees/agent-wt')
  })

  it('retargets every summary path field cleanly for both another remote host and local host', () => {
    // Even if a summary arrived pre-polluted with HOST_A prefixes, retargetSessionSummary rewrites
    // every path field without mutating the input.
    const polluted = fromHost(
      HOST_A,
      'sessions.create',
      structuredClone(sampleTargetSummary('sess-polluted')),
    ) as SessionSummary
    expect(polluted.projectPath).toBe(onHost(HOST_A, '/target/app/sub'))
    expect(polluted.worktree?.path).toBe(onHost(HOST_A, '/target/.worktrees/wt-1'))

    const forHostB = retargetSessionSummary(HOST_B, polluted)
    expect(forHostB.projectPath).toBe(onHost(HOST_B, '/target/app/sub'))
    expect(forHostB.projectOwner).toBe(onHost(HOST_B, '/target/app'))
    expect(forHostB.folders).toEqual([
      onHost(HOST_B, '/target/app'),
      onHost(HOST_B, '/target/app/sub'),
      onHost(HOST_B, '/target/docs'),
    ])
    expect(forHostB.worktree?.path).toBe(onHost(HOST_B, '/target/.worktrees/wt-1'))
    expect(forHostB.worktree?.cwd).toBe(onHost(HOST_B, '/target/.worktrees/wt-1/sub'))
    expect(forHostB.worktree?.repositories?.[0]?.repo).toBe(onHost(HOST_B, '/target/app'))
    expect(forHostB.worktree?.repositories?.[0]?.path).toBe(
      onHost(HOST_B, '/target/.worktrees/wt-1/app'),
    )
    expect(forHostB.worktree?.kept?.[0]?.repo).toBe(onHost(HOST_B, '/target/docs'))
    expect(forHostB.worktree?.kept?.[0]?.path).toBe(onHost(HOST_B, '/target/.worktrees/wt-1/docs'))
    expect(forHostB.agentWorktree?.path).toBe(onHost(HOST_B, '/target/.worktrees/agent-wt'))

    // Re-targeting to local (null) strips every kettu-host prefix back to local paths.
    const forLocal = retargetSessionSummary(null, polluted)
    expect(forLocal.projectPath).toBe('/target/app/sub')
    expect(forLocal.projectOwner).toBe('/target/app')
    expect(forLocal.folders).toEqual(['/target/app', '/target/app/sub', '/target/docs'])
    expect(forLocal.worktree?.path).toBe('/target/.worktrees/wt-1')
    expect(forLocal.worktree?.cwd).toBe('/target/.worktrees/wt-1/sub')
    expect(forLocal.worktree?.repositories?.[0]?.repo).toBe('/target/app')
    expect(forLocal.worktree?.repositories?.[0]?.path).toBe('/target/.worktrees/wt-1/app')
    expect(forLocal.worktree?.kept?.[0]?.repo).toBe('/target/docs')
    expect(forLocal.worktree?.kept?.[0]?.path).toBe('/target/.worktrees/wt-1/docs')
    expect(forLocal.agentWorktree?.path).toBe('/target/.worktrees/agent-wt')

    // Preserves empty worktree sentinels and does not mutate the input.
    expect(polluted.projectPath).toBe(onHost(HOST_A, '/target/app/sub'))
    const unreadable = retargetSessionSummary(HOST_B, {
      ...sampleTargetSummary('sess-unreadable-wt'),
      worktree: { path: '', branch: '', base: 'HEAD', baseOid: '', state: 'missing' },
    })
    expect(unreadable.worktree?.path).toBe('')
    forgetSessionHost('sess-polluted')
  })

  it('exposes self remoteHostId in pairedHostTargets and marks local offline when Remote access is off', () => {
    const accountStatus = {
      state: 'signed-in' as const,
      account: { id: 'acct-1', email: 'dev@example.com' },
      plan: null,
      subscription: null,
      usage: null,
      points: null,
    }
    const baseHostsStatus = {
      self: {
        name: 'My Mac',
        hostId: SELF_HOST,
        platform: 'darwin' as const,
        version: '0.1.86',
        model: 'Mac16,1',
      },
      hosts: [
        {
          id: HOST_A,
          publicKey: 'pk-a',
          name: 'Host A',
          platform: 'linux' as const,
          version: '0.1.86',
          addresses: [],
          deviceName: 'My Mac',
          addedAt: 1,
          lastOnlineAt: 1,
          removed: false,
          account: 'acct-1',
          connection: { state: 'online' as const, peer: true as const },
        },
        {
          id: HOST_B,
          publicKey: 'pk-b',
          name: 'Host B',
          platform: 'linux' as const,
          version: '0.1.86',
          addresses: [],
          deviceName: 'My Mac',
          addedAt: 1,
          lastOnlineAt: 1,
          removed: false,
          account: 'acct-1',
          connection: { state: 'online' as const, peer: true as const },
        },
      ],
      plainTextKey: false,
      keyFailed: false,
    }

    const withRemoteOn = pairedHostTargets({
      accountStatus: accountStatus as never,
      hostsStatus: baseHostsStatus,
      originHostId: HOST_A,
      isWebClient: false,
      selfName: 'This Mac',
      selfPlatform: 'darwin',
    })
    const localWithOn = withRemoteOn.find((t) => t.hostId === null)
    expect(localWithOn).toEqual({
      hostId: null,
      remoteHostId: SELF_HOST,
      name: 'My Mac',
      platform: 'darwin',
      availability: 'online',
      selectable: true,
    })

    const withRemoteOff = pairedHostTargets({
      accountStatus: accountStatus as never,
      hostsStatus: {
        ...baseHostsStatus,
        self: {
          name: 'My Mac',
          platform: 'darwin' as const,
          version: '0.1.86',
          model: 'Mac16,1',
        },
      },
      originHostId: HOST_A,
      isWebClient: false,
      selfName: 'This Mac',
      selfPlatform: 'darwin',
    })
    const localWithOff = withRemoteOff.find((t) => t.hostId === null)
    expect(localWithOff).toEqual({
      hostId: null,
      name: 'My Mac',
      platform: 'darwin',
      availability: 'offline',
      selectable: false,
    })
  })

  it('sends selfHostId (never null) for remote-to-local delegation and clears origin-host routing pollution', async () => {
    const calls: { hostId: string | null; method: HostMethod; params: unknown }[] = []
    const upserted: SessionSummary[] = []
    // Pre-seed a stale HOST_A routing entry to prove local delegation forgets it.
    learnSessionHosts(HOST_A, ['sess-del-local'])

    const res = await dispatchManualCrossHostDelegation(
      {
        originSessionId: 'origin-on-a',
        originHostId: HOST_A,
        targetHostId: null,
        selfHostId: SELF_HOST,
        targetHostName: 'My Mac',
        targetHostPlatform: 'darwin',
        targetProjectPath: '/target/app/sub',
        targetProjectName: 'App',
        targetAgentId: 'codex',
        targetAgentName: 'Codex',
        taskText: 'Run local verification',
        promptText: 'Run local verification',
        worktree: true,
      },
      {
        requestAt: async <M extends HostMethod>(
          hostId: string | null,
          method: M,
          params: HostParams<M>,
        ) => {
          calls.push({ hostId, method, params })
          const raw = {
            delegationId: 'rdel-local',
            summary: sampleTargetSummary('sess-del-local'),
          }
          return (
            hostId === null ? fromLocalHost(method, raw) : fromHost(hostId, method, raw)
          ) as HostResult<M>
        },
        upsertSession: (summary) => upserted.push(summary),
        language: () => 'en',
      },
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.hostId).toBe(HOST_A)
    expect(calls[0]!.method).toBe('sessions.dispatchRemote')
    expect((calls[0]!.params as { targetHostId: string | null }).targetHostId).toBe(SELF_HOST)

    // Routed locally: sessionHosts must NOT point at HOST_A, and every path field must be local.
    expect(sessionHost('sess-del-local')).toBeNull()
    expect(routeOf('sessions.open', { sessionId: 'sess-del-local' })).toBeNull()
    expect(routeOf('files.list', { projectPath: res.summary.worktree!.path })).toBeNull()
    expect(routeOf('git.status', { projectPath: res.summary.folders![1]! })).toBeNull()
    expect(upserted).toEqual([res.summary])
    expect(res.summary.projectPath).toBe('/target/app/sub')
    expect(res.summary.projectOwner).toBe('/target/app')
    expect(res.summary.folders).toEqual(['/target/app', '/target/app/sub', '/target/docs'])
    expect(res.summary.worktree?.path).toBe('/target/.worktrees/wt-1')
    expect(res.summary.agentWorktree?.path).toBe('/target/.worktrees/agent-wt')
  })

  it('rejects remote-to-local delegation before calling origin host when selfHostId is unavailable', async () => {
    const requestAt = vi.fn()
    await expect(
      dispatchManualCrossHostDelegation(
        {
          originSessionId: 'origin-on-a',
          originHostId: HOST_A,
          targetHostId: null,
          targetHostName: 'My Mac',
          targetProjectPath: '/target/app',
          targetProjectName: 'App',
          targetAgentId: 'codex',
          targetAgentName: 'Codex',
          taskText: 'Run local verification',
          promptText: 'Run local verification',
        },
        {
          requestAt: requestAt as never,
          getSelfHostId: () => null,
          upsertSession: () => {},
          language: () => 'en',
        },
      ),
    ).rejects.toThrow()
    expect(requestAt).not.toHaveBeenCalled()
  })

  it('rewrites all worktree/folders/owner paths and sessionHosts to targetHostB on remote-to-remote delegation', async () => {
    const calls: { hostId: string | null; method: HostMethod; params: unknown }[] = []
    const upserted: SessionSummary[] = []

    const res = await dispatchManualCrossHostDelegation(
      {
        originSessionId: 'origin-on-a',
        originHostId: HOST_A,
        targetHostId: HOST_B,
        targetHostName: 'Host B',
        targetHostPlatform: 'linux',
        targetProjectPath: onHost(HOST_B, '/target/app/sub'),
        targetProjectName: 'App',
        targetAgentId: 'codex',
        targetAgentName: 'Codex',
        taskText: 'Run on host B',
        promptText: 'Run on host B',
        worktree: true,
      },
      {
        requestAt: async <M extends HostMethod>(
          hostId: string | null,
          method: M,
          params: HostParams<M>,
        ) => {
          calls.push({ hostId, method, params })
          const raw = {
            delegationId: 'rdel-b',
            summary: sampleTargetSummary('sess-del-b'),
          }
          return (
            hostId === null ? fromLocalHost(method, raw) : fromHost(hostId, method, raw)
          ) as HostResult<M>
        },
        upsertSession: (summary) => upserted.push(summary),
        language: () => 'en',
      },
    )

    expect(calls[0]!.hostId).toBe(HOST_A)
    expect((calls[0]!.params as { targetHostId: string | null }).targetHostId).toBe(HOST_B)
    expect((calls[0]!.params as { targetProjectPath: string | null }).targetProjectPath).toBe(
      '/target/app/sub',
    )

    expect(sessionHost('sess-del-b')).toBe(HOST_B)
    expect(routeOf('sessions.open', { sessionId: 'sess-del-b' })).toBe(HOST_B)
    expect(routeOf('files.list', { projectPath: res.summary.worktree!.path })).toBe(HOST_B)
    expect(routeOf('files.list', { projectPath: res.summary.worktree!.cwd! })).toBe(HOST_B)
    expect(
      routeOf('git.status', { projectPath: res.summary.worktree!.repositories![0]!.path }),
    ).toBe(HOST_B)
    expect(routeOf('files.list', { projectPath: res.summary.folders![2]! })).toBe(HOST_B)
    expect(routeOf('files.list', { projectPath: res.summary.agentWorktree!.path })).toBe(HOST_B)
    expect(res.summary.projectOwner).toBe(onHost(HOST_B, '/target/app'))
    expect(upserted).toEqual([res.summary])
    forgetSessionHost('sess-del-b')
  })
})

describe('remote routine Bot resolution with host qualification and store sync (#7376)', () => {
  it('keeps remote routine Bot loading until bots.list arrives even if bot.request touched syncedAt, then resolves strictly per host', () => {
    const sharedRawBotId = 'bot-shared-7376'
    const remoteOnlyRawBotId = 'bot-wsl-only-7376'
    const localOnlyRawBotId = 'bot-local-only-7376'
    const remoteRoutineId = 'r-wsl-7376-1'
    const missingRemoteRoutineId = 'r-wsl-7376-2'
    const localRoutineId = 'r-local-7376-1'

    useBotsStore.setState({
      byId: {},
      homes: {},
      requestsById: {},
      syncedAt: {},
      loadedHosts: {},
      loadingHosts: {},
      memoryProposals: {},
      channels: [],
      remoteChannels: {},
      channelGrace: {},
      pendingMain: {},
      pendingChat: {},
      emptyStart: {},
      chatShown: {},
      loaded: false,
      error: null,
      remoteErrors: {},
    })
    followBotHosts(() => true)

    try {
      // Local computer has both sharedRawBotId and localOnlyRawBotId.
      useBotsStore.getState().receiveBotList(
        {
          bots: [
            makeBotView({ id: sharedRawBotId, name: 'Local Shared', handle: 'local-shared' }),
            makeBotView({ id: localOnlyRawBotId, name: 'Local Only', handle: 'local-only' }),
          ],
          requests: [],
          channels: [],
        },
        null,
      )

      // Remote host sends its routines list before its bots.list finishes.
      const qualifiedList = fromHost(HOST_B, 'routines.list', {
        routines: [
          { id: remoteRoutineId, botId: remoteOnlyRawBotId, projectPath: '/srv/app' },
          { id: missingRemoteRoutineId, botId: localOnlyRawBotId, projectPath: '/srv/app' },
        ],
      }) as { routines: Array<{ id: string; botId: string }> }

      const wslRoutine = qualifiedList.routines[0]!
      const missingRoutine = qualifiedList.routines[1]!
      expect(wslRoutine.botId).toBe(botKey(HOST_B, remoteOnlyRawBotId))
      expect(routineHost(wslRoutine.id)).toBe(HOST_B)

      // Simulate a bot_main session learning sharedRawBotId on HOST_B and a bot.request event
      // arriving BEFORE bots.list completes: syncedAt[HOST_B] is set, but loadedHosts[HOST_B] must stay unset.
      learnBotHost(botKey(HOST_B, sharedRawBotId), HOST_B)
      useBotsStore
        .getState()
        .receiveRequest(
          makeBotRequest({ id: 'req-early-7376', botId: sharedRawBotId, title: 'Early work' }),
          HOST_B,
        )

      let state = useBotsStore.getState()
      expect(HOST_B in state.syncedAt).toBe(true)
      expect(HOST_B in state.loadedHosts).toBe(false)

      // Before HOST_B's bots.list finishes, RoutinesPage must still request HOST_B's Bot list
      // and must NOT show "Removed Bot" for the remote routine.
      expect(
        routineBotHostsToLoad({
          windowHostId: undefined,
          windowHostAway: false,
          routines: [wslRoutine, missingRoutine],
          hostOfRoutine: routineHost,
          loadedHosts: state.loadedHosts,
          loadingHosts: state.loadingHosts,
        }),
      ).toEqual([HOST_B])

      expect(
        resolveRoutineBot({
          hostId: routineHost(wslRoutine.id),
          botId: wslRoutine.botId,
          byId: state.byId,
          homes: state.homes,
          botsLoaded: HOST_B in state.loadedHosts,
          botsLoading: HOST_B in state.loadingHosts,
          botsError: HOST_B in state.remoteErrors,
        }),
      ).toMatchObject({ status: 'loading', bot: null, missingBot: false })

      // Once HOST_B's bots.list arrives, wslRoutine resolves its remote Bot while missingRoutine
      // (whose raw botId only exists locally) is flagged missing without matching the local Bot.
      useBotsStore.getState().receiveBotList(
        {
          bots: [
            makeBotView({ id: sharedRawBotId, name: 'Remote Shared', handle: 'remote-shared' }),
            makeBotView({ id: remoteOnlyRawBotId, name: 'WSL Bot', handle: 'wsl-bot' }),
          ],
          requests: [],
          channels: [],
        },
        HOST_B,
      )
      state = useBotsStore.getState()
      expect(HOST_B in state.loadedHosts).toBe(true)

      const resolvedRemote = resolveRoutineBot({
        hostId: routineHost(wslRoutine.id),
        botId: wslRoutine.botId,
        byId: state.byId,
        homes: state.homes,
        botsLoaded: HOST_B in state.loadedHosts,
      })
      expect(resolvedRemote.status).toBe('resolved')
      expect(resolvedRemote.missingBot).toBe(false)
      expect(resolvedRemote.bot?.name).toBe('WSL Bot')
      expect(resolvedRemote.bot?.id).toBe(botKey(HOST_B, remoteOnlyRawBotId))

      const resolvedMissing = resolveRoutineBot({
        hostId: routineHost(missingRoutine.id),
        botId: missingRoutine.botId,
        byId: state.byId,
        homes: state.homes,
        botsLoaded: HOST_B in state.loadedHosts,
      })
      expect(resolvedMissing).toEqual({
        status: 'missing',
        bot: null,
        scopedBotId: botKey(HOST_B, localOnlyRawBotId),
        missingBot: true,
      })

      const resolvedLocal = resolveRoutineBot({
        hostId: routineHost(localRoutineId),
        botId: sharedRawBotId,
        byId: state.byId,
        homes: state.homes,
        botsLoaded: '' in state.loadedHosts,
      })
      expect(resolvedLocal.status).toBe('resolved')
      expect(resolvedLocal.bot?.name).toBe('Local Shared')
      expect(resolvedLocal.missingBot).toBe(false)
    } finally {
      followBotHosts(() => true)
      forgetBotHost(sharedRawBotId, null)
      forgetBotHost(localOnlyRawBotId, null)
      forgetHostSessions(HOST_B)
      useBotsStore.setState({
        byId: {},
        homes: {},
        requestsById: {},
        syncedAt: {},
        loadedHosts: {},
        loadingHosts: {},
        memoryProposals: {},
        channels: [],
        remoteChannels: {},
        channelGrace: {},
        pendingMain: {},
        pendingChat: {},
        emptyStart: {},
        chatShown: {},
        loaded: false,
        error: null,
        remoteErrors: {},
      })
    }
  })

  it('preserves remote host prefix on bots.routineRuns sessions, entry.update bot_change outcomes, and 3-host bot_work refs', () => {
    const HOST_C = 'host-c-third'
    const DEVICE_B_ON_C = 'f'.repeat(32)
    followRemoteHosts((id) => id === HOST_A || id === HOST_B || id === HOST_C)
    try {
      // 1. bots.routineRuns on a remote host must qualify run.session.bot.botId, projectPath, and sessionHosts.
      const runsResult = fromHost(HOST_B, 'bots.routineRuns', {
        runs: [
          {
            id: 'run-remote-1',
            routineId: 'rout-1',
            sessionId: 'sess-routine-work-1',
            session: {
              id: 'sess-routine-work-1',
              agentId: 'codex',
              projectPath: '/remote/repo',
              origin: 'bot_work',
              bot: {
                botId: 'bot-remote-1',
                role: 'work',
                homeHostId: null,
                botName: 'Remote Bot',
              },
              routine: { routineId: 'rout-1', runId: 'run-remote-1' },
            },
          },
        ],
      }) as {
        runs: Array<{
          session?: {
            projectPath: string
            bot?: { botId: string }
            routine?: { routineId: string }
          }
        }>
      }
      expect(runsResult.runs[0]?.session?.bot?.botId).toBe(botKey(HOST_B, 'bot-remote-1'))
      expect(runsResult.runs[0]?.session?.projectPath).toBe(onHost(HOST_B, '/remote/repo'))
      expect(sessionHost('sess-routine-work-1')).toBe(HOST_B)

      // 2. entry.update settling a remote bot_change card must qualify outcome.botId.
      const patchEvt = fromHostEvent(HOST_B, {
        type: 'session.patches',
        batch: {
          sessionId: 'sess-remote-main-1',
          seq: 5,
          patches: [
            {
              op: 'entry.update',
              id: 'entry-bot-change-1',
              changes: {
                outcome: { kind: 'done', botId: 'bot-created-remote', botName: 'Created' },
              },
            },
          ],
        },
      } as never)
      const outcome =
        patchEvt.type === 'session.patches'
          ? (patchEvt.batch.patches[0] as { changes?: { outcome?: { botId?: string } } })?.changes
              ?.outcome
          : undefined
      expect(outcome?.botId).toBe(botKey(HOST_B, 'bot-created-remote'))

      // 3. 3-host bot_work session on HOST_C dispatched by HOST_B's Bot (with HOST_C's device ID for HOST_B)
      // resolves to HOST_B via botRequestHost instead of dropping to a bare local botId.
      fromHost(HOST_B, 'bots.list', {
        bots: [{ id: 'bot-three-host', handle: 'ops', mainSessionId: null }],
        requests: [{ id: 'req-three-host-1', botId: 'bot-three-host', prompt: 'Run on C' }],
        channels: [],
      })
      const threeHostSessions = fromHost(HOST_C, 'sessions.list', [
        {
          id: 'sess-on-c-from-b',
          agentId: 'codex',
          projectPath: '/c/repo',
          origin: 'bot_work',
          bot: {
            botId: 'bot-three-host',
            role: 'work',
            requestId: 'req-three-host-1',
            homeHostId: DEVICE_B_ON_C,
          },
        },
      ]) as Array<{ bot?: { botId: string } }>
      expect(threeHostSessions[0]?.bot?.botId).toBe(botKey(HOST_B, 'bot-three-host'))

      // 4. Cached remote session re-qualified before paired hosts load keeps its existing remote prefix.
      followRemoteHosts(() => false)
      const cached = {
        id: 'sess-cached-remote-work',
        agentId: 'codex',
        projectPath: onHost(HOST_C, '/c/repo'),
        origin: 'bot_work',
        bot: {
          botId: botKey(HOST_B, 'bot-three-host'),
          role: 'work',
          requestId: 'req-cached-unloaded',
          homeHostId: HOST_B,
        },
      }
      qualifySessionBot(HOST_C, cached)
      expect(cached.bot.botId).toBe(botKey(HOST_B, 'bot-three-host'))
    } finally {
      followRemoteHosts(() => true)
      forgetHostSessions(HOST_B)
      forgetHostSessions(HOST_C)
    }
  })
})

describe('errorMessage empty Error and structured port errors (#11642)', () => {
  it('preserves empty plain Error messages while formatting plain PortError rejections', () => {
    expect(errorMessage(new Error(''))).toBe('')
    expect(errorLogSummary(new Error(''))).toBe('unknown_error')
    expect(errorMessage(new PortRequestError({ code: 'internal', message: '' }))).toBe('internal')
    expect(errorMessage({ code: 'invalid_params', message: 'Host is not valid.' })).toBe(
      'Host is not valid.',
    )
    expect(errorMessage({})).toBe('Unknown error')
  })

  it('translates raw unknown_method wire errors to a localized upgrade message while keeping custom messages (#13486)', () => {
    const rawUnknown = new PortRequestError({
      code: 'unknown_method',
      message: 'Unknown method "sessions.planContinue"',
    })
    expect(errorMessage(rawUnknown)).toMatch(/older version of Kettu/i)
    expect(errorMessage(rawUnknown)).not.toContain('Unknown method')

    const custom = Object.assign(new Error('Update Win-PC to 0.1.112'), {
      code: 'unknown_method',
    })
    expect(errorMessage(custom)).toBe('Update Win-PC to 0.1.112')
  })
})

describe('strict session host resolution and no silent local fallback (#11158)', () => {
  it('probes local read-only for unknown bare IDs and never sends mutations when absent', async () => {
    const localReq = vi.fn(async (method: string) => {
      if (method === 'sessions.summary') return { summary: null }
      return { ok: true }
    })
    const remoteReq = vi.fn(async (_hostId: string, method: string) =>
      method === 'projects.list' || method === 'agents.list' ? [] : { ok: true },
    )
    const prevWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = {
      kettu: {
        agents: { request: localReq },
        hosts: { request: remoteReq },
      },
    }
    try {
      followPairedRemoteHosts(() => true)

      // Unknown bare session ID must NOT silently resolve to local (null).
      expect(resolveSessionHost('mystery-bare-session')).toBeUndefined()
      await expect(
        host('sessions.rename', { sessionId: 'mystery-bare-session', title: 'oops' }),
      ).rejects.toMatchObject({ code: 'host_unknown' })
      // Only a single read-only local sessions.summary probe ran; the mutation never ran.
      expect(localReq).toHaveBeenCalledTimes(1)
      expect(localReq).toHaveBeenCalledWith('sessions.summary', {
        sessionId: 'mystery-bare-session',
      })
      expect(remoteReq).not.toHaveBeenCalled()

      // Known local session learned via fromLocalHost resolves to null and routes to local directly.
      localReq.mockClear()
      fromLocalHost('sessions.list', [
        { id: 'known-local-1', agentId: 'claude-code', projectPath: '/local/proj' },
      ])
      expect(resolveSessionHost('known-local-1')).toBeNull()
      await host('sessions.rename', { sessionId: 'known-local-1', title: 'ok' })
      expect(localReq).toHaveBeenCalledTimes(1)
      expect(localReq).toHaveBeenCalledWith('sessions.rename', {
        sessionId: 'known-local-1',
        title: 'ok',
      })

      // Scoped remote session key always resolves to its embedded host without mutating globals.
      const scopedA = `kettu-host:${HOST_A}:shared-id`
      const scopedB = `kettu-host:${HOST_B}:shared-id`
      expect(resolveSessionHost(scopedA)).toBe(HOST_A)
      expect(resolveSessionHost(scopedB)).toBe(HOST_B)

      // dispatchShowOnHosts probes unknown bare IDs when probeLocal is given and skips absent ones.
      const shownLocal: string[][] = []
      const shownRemote: Array<[string, string[]]> = []
      const probed: string[] = []
      await dispatchShowOnHosts(
        ['mystery-bare-session', 'local-step-show', 'known-local-1', scopedA],
        new Set(),
        {
          sendLocal: async (ids) => {
            shownLocal.push(ids)
          },
          sendRemote: async (hostId, ids) => {
            shownRemote.push([hostId, ids])
          },
          probeLocal: async (id) => {
            probed.push(id)
            return id === 'local-step-show'
          },
        },
      )
      expect(probed).toEqual(['mystery-bare-session', 'local-step-show'])
      expect(shownLocal).toEqual([['known-local-1', 'local-step-show']])
      expect(shownRemote).toEqual([[HOST_A, [scopedA]]])

      // Parameterless remote RPCs (`given === undefined`) proceed without throwing.
      await expect(hostAt(HOST_A, 'projects.list', undefined)).resolves.toEqual([])
      await expect(hostAt(HOST_A, 'agents.list', undefined)).resolves.toEqual([])

      // Remote hosts sent `focused: false` stay tracked across empty `sessionIds` until refocus or `forgetHostSessions`.
      remoteReq.mockClear()
      followRemoteHosts((id) => id === HOST_A || id === HOST_B)
      await host('sessions.show', { sessionIds: [scopedA, scopedB], focused: false, opened: [] })
      await host('sessions.show', { sessionIds: [], focused: false, opened: [] })
      forgetHostSessions(HOST_B)
      remoteReq.mockClear()
      await host('sessions.show', { sessionIds: [], focused: true, opened: [] })
      expect(remoteReq).toHaveBeenCalledTimes(1)
      expect(remoteReq).toHaveBeenCalledWith(HOST_A, 'sessions.show', {
        sessionIds: [],
        focused: true,
      })
      remoteReq.mockClear()
      await host('sessions.show', { sessionIds: [], focused: true, opened: [] })
      expect(remoteReq).not.toHaveBeenCalled()

      // Non-`sessions.show` remote RPCs carrying `focused: false` do not add the host to `showing`.
      await hostAt(HOST_A, 'bots.show', { botId: null, focused: false } as never)
      remoteReq.mockClear()
      await host('sessions.show', { sessionIds: [], focused: true, opened: [] })
      expect(remoteReq).not.toHaveBeenCalled()

      // Remote Bot workbench with no chat session (`bots.show`) stays tracked in `botShowing` across focused local `sessions.show`
      // updates until `bots.show({ botId: null })` or `forgetHostSessions`.
      await hostAt(HOST_A, 'bots.show', { botId: 'bot-blank-chat', opened: true })
      remoteReq.mockClear()
      await host('sessions.show', {
        sessionIds: ['known-local-1'],
        focused: true,
        opened: ['known-local-1'],
      })
      expect(remoteReq).toHaveBeenCalledWith(HOST_A, 'sessions.show', {
        sessionIds: [],
        focused: true,
      })
      remoteReq.mockClear()
      await host('sessions.show', { sessionIds: ['known-local-1'], focused: false, opened: [] })
      expect(remoteReq).toHaveBeenCalledWith(HOST_A, 'sessions.show', {
        sessionIds: [],
        focused: false,
      })
      await hostAt(HOST_A, 'bots.show', { botId: null })
      remoteReq.mockClear()
      await host('sessions.show', { sessionIds: [], focused: true, opened: [] })
      expect(remoteReq).toHaveBeenCalledWith(HOST_A, 'sessions.show', {
        sessionIds: [],
        focused: true,
      })
      remoteReq.mockClear()
      await host('sessions.show', { sessionIds: [], focused: false, opened: [] })
      expect(remoteReq).not.toHaveBeenCalled()

      // Per-host `dispatchHostShow` serializes `host('sessions.show')` and `hostAt(..., 'bots.show' / 'sessions.show')`
      // on the same host without blocking local or other remote hosts.
      const orderA: string[] = []
      const orderOther: string[] = []
      let releaseFirstA!: () => void
      const firstAGate = new Promise<void>((resolve) => {
        releaseFirstA = resolve
      })
      remoteReq.mockImplementation(async (targetHost: string, method: string, params?: unknown) => {
        if (targetHost === HOST_A) {
          const p = params as { botId?: string | null; sessionIds?: string[] } | undefined
          const tag =
            method === 'bots.show'
              ? `bots.show:${String(p?.botId)}`
              : `sessions.show:${(p?.sessionIds ?? []).join(',')}`
          orderA.push(tag)
          if (tag === 'bots.show:bot-a') await firstAGate
        } else {
          orderOther.push(`${targetHost}:${method}`)
        }
        return { ok: true }
      })
      localReq.mockImplementation(async (method: string) => {
        if (method === 'sessions.show' || method === 'bots.show') orderOther.push(`local:${method}`)
        return { ok: true }
      })

      const p1 = hostAt(HOST_A, 'bots.show', { botId: 'bot-a', opened: true })
      const p2 = hostAt(HOST_A, 'sessions.show', { sessionIds: [], focused: true })
      const p3 = hostAt(HOST_A, 'bots.show', { botId: 'bot-b', opened: true })
      const p4 = host('sessions.show', {
        sessionIds: ['known-local-1', scopedA, scopedB],
        focused: true,
        opened: [scopedA],
      })
      const p5 = hostAt(HOST_A, 'bots.show', { botId: null })

      // While `HOST_A` is stalled on `bots.show:bot-a`, `local` and `HOST_B` complete without head-of-line blocking.
      await vi.waitFor(() =>
        expect([...orderOther].sort()).toEqual(
          ['local:sessions.show', `${HOST_B}:sessions.show`].sort(),
        ),
      )
      expect(orderA).toEqual(['bots.show:bot-a'])

      releaseFirstA()
      await Promise.all([p1, p2, p3, p4, p5])
      expect(orderA).toEqual([
        'bots.show:bot-a',
        'sessions.show:',
        'bots.show:bot-b',
        'sessions.show:shared-id',
        'bots.show:null',
      ])

      // A rejected show request cleans up `showQueues` without producing an unhandled rejection
      // on the queue's internal tracking promise, and later blur (`focused: false`) downgrades
      // queued foreground `sessions.show` / `bots.show` reports before they run.
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => unhandled.push(reason)
      process.on('unhandledRejection', onUnhandled)
      try {
        remoteReq.mockRejectedValueOnce(new Error('offline show failure'))
        await expect(
          hostAt(HOST_A, 'bots.show', { botId: 'bot-fail', opened: true }),
        ).rejects.toThrow('offline show failure')
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(unhandled).toEqual([])

        const payloadsA: Array<{ method: string; params: unknown }> = []
        const payloadsLocal: Array<{ method: string; params: unknown }> = []
        let releaseStallA!: () => void
        const stallAGate = new Promise<void>((resolve) => {
          releaseStallA = resolve
        })
        let releaseStallLocal!: () => void
        const stallLocalGate = new Promise<void>((resolve) => {
          releaseStallLocal = resolve
        })
        remoteReq.mockImplementation(
          async (targetHost: string, method: string, params?: unknown) => {
            if (targetHost === HOST_A) {
              payloadsA.push({ method, params })
              if (
                method === 'bots.show' &&
                (params as { botId?: string })?.botId === 'bot-stall-a'
              ) {
                await stallAGate
              }
            }
            return { ok: true }
          },
        )
        localReq.mockImplementation(async (method: string, params?: unknown) => {
          if (method === 'sessions.show' || method === 'bots.show') {
            payloadsLocal.push({ method, params })
            if (method === 'bots.show' && (params as { botId?: string })?.botId === 'bot-stall-l') {
              await stallLocalGate
            }
          }
          return { ok: true }
        })

        const sA1 = hostAt(HOST_A, 'bots.show', { botId: 'bot-stall-a', opened: true })
        const sL1 = hostAt(null, 'bots.show', { botId: 'bot-stall-l', opened: true })
        await vi.waitFor(() => {
          expect(payloadsA).toHaveLength(1)
          expect(payloadsLocal).toHaveLength(1)
        })
        const sA2 = hostAt(HOST_A, 'bots.show', { botId: 'bot-before-blur', opened: true })
        const staleScopedA = `kettu-host:${HOST_A}:stale-before-blur`
        // Pre-blur `sessions.show` includes `staleScopedA`; later blur removes it.
        const sShowFg = host('sessions.show', {
          sessionIds: ['known-local-1', scopedA, staleScopedA],
          focused: true,
          opened: ['known-local-1', scopedA, staleScopedA],
        })
        const sBlur = host('sessions.show', {
          sessionIds: ['known-local-1', scopedA],
          focused: false,
          opened: [],
        })
        // Focus loss propagates immediately without waiting for stalled `sA1` / `sL1`.
        await vi.waitFor(() => {
          expect(payloadsA).toHaveLength(2)
          expect(payloadsLocal).toHaveLength(2)
        })
        const sRefocus = host('sessions.show', {
          sessionIds: ['known-local-1', scopedA],
          focused: true,
          opened: [],
        })
        // Later refocus stays ordered behind the stalled queue + blur rather than overtaking blur.
        expect(payloadsA).toHaveLength(2)
        expect(payloadsLocal).toHaveLength(2)

        releaseStallA()
        releaseStallLocal()
        await Promise.all([sA1, sL1, sA2, sShowFg, sBlur, sRefocus])

        expect(payloadsA).toEqual([
          { method: 'bots.show', params: { botId: 'bot-stall-a', opened: true } },
          {
            method: 'sessions.show',
            params: { sessionIds: ['shared-id'], reminders: true, focused: false, opened: [] },
          },
          { method: 'bots.show', params: { botId: 'bot-before-blur', opened: false } },
          {
            method: 'sessions.show',
            params: {
              sessionIds: ['shared-id'],
              reminders: true,
              focused: true,
              opened: ['shared-id'],
            },
          },
        ])
        expect(payloadsLocal).toEqual([
          { method: 'bots.show', params: { botId: 'bot-stall-l', opened: true } },
          {
            method: 'sessions.show',
            params: { sessionIds: ['known-local-1'], reminders: true, focused: false, opened: [] },
          },
          {
            method: 'sessions.show',
            params: {
              sessionIds: ['known-local-1'],
              reminders: true,
              focused: true,
              opened: ['known-local-1'],
            },
          },
        ])

        // Once that focused report succeeds, retained openings are cleared for subsequent passive updates.
        payloadsA.length = 0
        payloadsLocal.length = 0
        await host('sessions.show', {
          sessionIds: ['known-local-1', scopedA],
          focused: true,
          opened: [],
        })
        expect(payloadsA).toEqual([
          {
            method: 'sessions.show',
            params: { sessionIds: ['shared-id'], reminders: true, focused: true, opened: [] },
          },
        ])
        expect(payloadsLocal).toEqual([
          {
            method: 'sessions.show',
            params: { sessionIds: ['known-local-1'], reminders: true, focused: true, opened: [] },
          },
        ])

        // Unrelated retained `pendingOpened` IDs must not synthesize `opened: []` when a caller omits `opened`.
        let releaseStaleOpen!: () => void
        const staleOpenGate = new Promise<void>((resolve) => {
          releaseStaleOpen = resolve
        })
        let stallNextA = true
        remoteReq.mockImplementation(async (hostId: string, method: string, params?: unknown) => {
          if (hostId === HOST_A) {
            if (stallNextA) {
              stallNextA = false
              await staleOpenGate
            }
            payloadsA.push({ method, params })
          }
          return { ok: true }
        })
        const stalledOpenA = hostAt(HOST_A, 'sessions.show', {
          sessionIds: ['stale-open-id'],
          focused: true,
          opened: ['stale-open-id'],
        })
        const blurClearStaleA = hostAt(HOST_A, 'sessions.show', {
          sessionIds: [],
          focused: false,
        })
        await blurClearStaleA
        const omittedOpenedA = hostAt(HOST_A, 'sessions.show', {
          sessionIds: ['other-shown-id'],
          focused: true,
        })
        releaseStaleOpen()
        await Promise.all([stalledOpenA, omittedOpenedA])
        expect(payloadsA.at(-1)).toEqual({
          method: 'sessions.show',
          params: { sessionIds: ['other-shown-id'], focused: true },
        })

        // Blurring while `sendLocal` is mid-`probeLocalSession` preempts the in-flight foreground
        // report so its late probe completion does not send stale `focused: true` after the blur.
        payloadsLocal.length = 0
        let releaseBareProbe!: (value: { summary: null }) => void
        const bareProbeGate = new Promise<{ summary: null }>((resolve) => {
          releaseBareProbe = resolve
        })
        localReq.mockImplementation(async (method: string, params?: unknown) => {
          if (method === 'sessions.summary') return bareProbeGate
          if (method === 'sessions.show' || method === 'bots.show') {
            payloadsLocal.push({ method, params })
          }
          return { ok: true }
        })
        const fgDuringProbe = host('sessions.show', {
          sessionIds: ['unprobed-bare-before-blur'],
          focused: true,
          opened: ['unprobed-bare-before-blur'],
        })
        const blurDuringProbe = host('sessions.show', {
          sessionIds: ['known-local-1'],
          focused: false,
          opened: [],
        })
        await blurDuringProbe
        // Refocusing on a known-local session does NOT block behind the obsolete stalled probe!
        const refocusWhileProbeStalled = host('sessions.show', {
          sessionIds: ['known-local-1'],
          focused: true,
          opened: [],
        })
        await refocusWhileProbeStalled
        expect(payloadsLocal).toEqual([
          {
            method: 'sessions.show',
            params: { sessionIds: ['known-local-1'], reminders: true, focused: false, opened: [] },
          },
          {
            method: 'sessions.show',
            params: { sessionIds: ['known-local-1'], reminders: true, focused: true, opened: [] },
          },
        ])
        releaseBareProbe({ summary: { id: 'unprobed-bare-before-blur' } as unknown as null })
        await fgDuringProbe
        expect(payloadsLocal).toHaveLength(2)
        forgetSessionHost('unprobed-bare-before-blur')

        // A blur report carrying both a known local session and an unresolved bare ID delivers
        // `focused: false` immediately without blocking on `sessions.summary`, updates the selection
        // once the probe confirms local ownership if still current, and never clobbers a refocus.
        payloadsLocal.length = 0
        let releaseBlurProbe1!: (value: { summary: null }) => void
        const blurProbeGate1 = new Promise<{ summary: null }>((resolve) => {
          releaseBlurProbe1 = resolve
        })
        localReq.mockImplementation(async (method: string, params?: unknown) => {
          if (method === 'sessions.summary') return blurProbeGate1
          if (method === 'sessions.show' || method === 'bots.show') {
            payloadsLocal.push({ method, params })
          }
          return { ok: true }
        })
        const blurWithUnknown1 = host('sessions.show', {
          sessionIds: ['known-local-1', 'unprobed-during-blur-1'],
          focused: false,
          opened: [],
        })
        await vi.waitFor(() => {
          expect(payloadsLocal).toEqual([
            {
              method: 'sessions.show',
              params: {
                sessionIds: ['known-local-1'],
                reminders: true,
                focused: false,
                opened: [],
              },
            },
          ])
        })
        releaseBlurProbe1({ summary: { id: 'unprobed-during-blur-1' } as unknown as null })
        await blurWithUnknown1
        expect(payloadsLocal).toEqual([
          {
            method: 'sessions.show',
            params: { sessionIds: ['known-local-1'], reminders: true, focused: false, opened: [] },
          },
          {
            method: 'sessions.show',
            params: {
              sessionIds: ['known-local-1', 'unprobed-during-blur-1'],
              reminders: true,
              focused: false,
              opened: [],
            },
          },
        ])
        forgetSessionHost('unprobed-during-blur-1')

        payloadsLocal.length = 0
        let releaseBlurProbe2!: (value: { summary: null }) => void
        const blurProbeGate2 = new Promise<{ summary: null }>((resolve) => {
          releaseBlurProbe2 = resolve
        })
        localReq.mockImplementation(async (method: string, params?: unknown) => {
          if (method === 'sessions.summary') return blurProbeGate2
          if (method === 'sessions.show' || method === 'bots.show') {
            payloadsLocal.push({ method, params })
          }
          return { ok: true }
        })
        const blurWithUnknown2 = host('sessions.show', {
          sessionIds: ['known-local-1', 'unprobed-during-blur-2'],
          focused: false,
          opened: [],
        })
        await vi.waitFor(() => expect(payloadsLocal).toHaveLength(1))
        const refocusBeforeProbeDone = host('sessions.show', {
          sessionIds: ['known-local-1'],
          focused: true,
          opened: [],
        })
        await refocusBeforeProbeDone
        expect(payloadsLocal).toEqual([
          {
            method: 'sessions.show',
            params: { sessionIds: ['known-local-1'], reminders: true, focused: false, opened: [] },
          },
          {
            method: 'sessions.show',
            params: { sessionIds: ['known-local-1'], reminders: true, focused: true, opened: [] },
          },
        ])
        releaseBlurProbe2({ summary: { id: 'unprobed-during-blur-2' } as unknown as null })
        await blurWithUnknown2
        expect(payloadsLocal).toHaveLength(2)
        forgetSessionHost('unprobed-during-blur-2')

        // Back-to-back explicit openings of known-local sessions queued behind an in-flight local
        // `sessions.show` reply are both delivered in order so neither manual unread mark is lost,
        // while a stalled unknown-ID probe still aborts when superseded by a newer known-local show.
        fromLocalHost('sessions.list', [
          { id: 'known-local-2', agentId: 'claude-code', projectPath: '/local/proj' },
        ])
        try {
          payloadsLocal.length = 0
          let releaseInitialShow!: () => void
          const initialShowGate = new Promise<void>((resolve) => {
            releaseInitialShow = resolve
          })
          let stallInitialShow = true
          localReq.mockImplementation(async (method: string, params?: unknown) => {
            if (method === 'sessions.show' || method === 'bots.show') {
              payloadsLocal.push({ method, params })
              if (method === 'sessions.show' && stallInitialShow) {
                stallInitialShow = false
                await initialShowGate
              }
            }
            return { ok: true }
          })
          const initialLocalShow = host('sessions.show', {
            sessionIds: ['known-local-1'],
            focused: true,
            opened: [],
          })
          await vi.waitFor(() => expect(payloadsLocal).toHaveLength(1))
          const openKnown1 = host('sessions.show', {
            sessionIds: ['known-local-1'],
            focused: true,
            opened: ['known-local-1'],
          })
          const openKnown2 = host('sessions.show', {
            sessionIds: ['known-local-2'],
            focused: true,
            opened: ['known-local-2'],
          })
          releaseInitialShow()
          await Promise.all([initialLocalShow, openKnown1, openKnown2])
          expect(payloadsLocal).toEqual([
            {
              method: 'sessions.show',
              params: {
                sessionIds: ['known-local-1'],
                reminders: true,
                focused: true,
                opened: [],
              },
            },
            {
              method: 'sessions.show',
              params: {
                sessionIds: ['known-local-1'],
                reminders: true,
                focused: true,
                opened: ['known-local-1'],
              },
            },
            {
              method: 'sessions.show',
              params: {
                sessionIds: ['known-local-2'],
                reminders: true,
                focused: true,
                opened: ['known-local-2'],
              },
            },
          ])

          payloadsLocal.length = 0
          let releaseSupersededProbe!: (value: { summary: null }) => void
          const supersededProbeGate = new Promise<{ summary: null }>((resolve) => {
            releaseSupersededProbe = resolve
          })
          localReq.mockImplementation(async (method: string, params?: unknown) => {
            if (method === 'sessions.summary') return supersededProbeGate
            if (method === 'sessions.show' || method === 'bots.show') {
              payloadsLocal.push({ method, params })
            }
            return { ok: true }
          })
          const stalledUnknown = host('sessions.show', {
            sessionIds: ['unprobed-bare-superseded'],
            focused: true,
            opened: ['unprobed-bare-superseded'],
          })
          const newerKnownLocal = host('sessions.show', {
            sessionIds: ['known-local-2'],
            focused: true,
            opened: ['known-local-2'],
          })
          await newerKnownLocal
          expect(payloadsLocal).toEqual([
            {
              method: 'sessions.show',
              params: {
                sessionIds: ['known-local-2'],
                reminders: true,
                focused: true,
                opened: ['known-local-2'],
              },
            },
          ])
          releaseSupersededProbe({
            summary: { id: 'unprobed-bare-superseded' } as unknown as null,
          })
          await stalledUnknown
          expect(payloadsLocal).toHaveLength(1)
          forgetSessionHost('unprobed-bare-superseded')
        } finally {
          forgetSessionHost('known-local-2')
        }
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    } finally {
      followRemoteHosts(() => true)
      followPairedRemoteHosts(() => false)
      forgetSessionHost('known-local-1')
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }
  })

  it('deduplicates concurrent read-only local probes and refuses openFailed deletion when unknown', async () => {
    let releaseProbe!: (value: { summary: null }) => void
    const probeGate = new Promise<{ summary: null }>((resolve) => {
      releaseProbe = resolve
    })
    const localReq = vi.fn((method: string) => {
      if (method === 'sessions.summary') return probeGate
      return Promise.resolve({ ok: true })
    })
    const prevWindow = (globalThis as { window?: unknown }).window
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage
    ;(globalThis as { localStorage?: unknown }).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
    }
    ;(globalThis as { window?: unknown }).window = {
      kettu: {
        platform: 'darwin',
        agents: { request: localReq },
        hosts: { request: vi.fn() },
      },
    }
    try {
      const { openFailed } = await import('@renderer/app/open-failed')
      followPairedRemoteHosts(() => true)
      const p1 = host('sessions.rename', { sessionId: 'dedup-unknown', title: 'a' })
      const p2 = host('sessions.cancel', { sessionId: 'dedup-unknown' })
      const p3 = openFailed(
        'dedup-unknown',
        new PortRequestError({ code: 'not_found', message: 'gone' }),
      )
      // Only one in-flight sessions.summary probe for the same bare ID.
      expect(localReq).toHaveBeenCalledTimes(1)
      expect(localReq).toHaveBeenCalledWith('sessions.summary', { sessionId: 'dedup-unknown' })
      releaseProbe({ summary: null })
      await expect(p1).rejects.toMatchObject({ code: 'host_unknown' })
      await expect(p2).rejects.toMatchObject({ code: 'host_unknown' })
      await p3
      expect(localReq).toHaveBeenCalledTimes(1)
    } finally {
      followPairedRemoteHosts(() => false)
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
      if (prevStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
      else (globalThis as { localStorage?: unknown }).localStorage = prevStorage
    }
  })

  it('marks local targets of cross-computer delegations as local and drops only the old remote owner', async () => {
    const localReq = vi.fn(async () => ({ ok: true }))
    const prevWindow = (globalThis as { window?: unknown }).window
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage
    ;(globalThis as { localStorage?: unknown }).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
    }
    ;(globalThis as { window?: unknown }).window = {
      kettu: {
        platform: 'darwin',
        agents: { request: localReq },
        hosts: { request: vi.fn() },
      },
    }
    try {
      const { openRemoteDelegatedSession } =
        await import('@renderer/features/session/cross-host-delegation-tracker')
      followPairedRemoteHosts(() => true)

      // 1. dispatchManualCrossHostDelegation targeting local from HOST_A.
      learnSessionHosts(HOST_A, ['deleg-local-1'])
      await dispatchManualCrossHostDelegation(
        {
          originHostId: HOST_A,
          originSessionId: 'origin-a-1',
          targetHostId: null,
          targetHostName: 'This Mac',
          targetProjectPath: '/local/repo',
          targetProjectName: 'repo',
          targetAgentId: 'codex',
          targetAgentName: 'Codex',
          taskText: 'Fix bug',
          promptText: 'Fix bug',
          selfHostId: 'self-host-id',
        },
        {
          requestAt: (async () => ({
            delegationId: 'del-1',
            summary: {
              id: 'deleg-local-1',
              agentId: 'codex',
              projectPath: '/local/repo',
            } as SessionSummary,
          })) as never,
        },
      )
      expect(resolveSessionHost('deleg-local-1')).toBeNull()
      await host('sessions.cancel', { sessionId: 'deleg-local-1' })
      expect(localReq).toHaveBeenCalledWith('sessions.cancel', { sessionId: 'deleg-local-1' })
      // Removing local ownership must not let the dropped HOST_A owner resurface.
      forgetSessionHost('deleg-local-1', null)
      expect(resolveSessionHost('deleg-local-1')).toBeUndefined()

      // 2. openRemoteDelegatedSession targeting local must record local ownership too.
      learnSessionHosts(HOST_A, ['deleg-open-local'])
      expect(
        openRemoteDelegatedSession({
          targetHostId: null,
          targetSessionId: 'deleg-open-local',
          targetProjectPath: '/local/repo',
        }),
      ).toBe(true)
      expect(resolveSessionHost('deleg-open-local')).toBeNull()
      forgetSessionHost('deleg-open-local', null)
      expect(resolveSessionHost('deleg-open-local')).toBeUndefined()
    } finally {
      followPairedRemoteHosts(() => false)
      forgetSessionHost('deleg-local-1')
      forgetSessionHost('deleg-open-local')
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
      if (prevStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
      else (globalThis as { localStorage?: unknown }).localStorage = prevStorage
    }
  })

  it('learns local ownership from all local session-returning RPC results', () => {
    const ids = [
      'prep-local-1',
      'fork-local-1',
      'imp-local-1',
      'imp-batch-1',
      'imp-batch-2',
      'copy-bw-1',
      'copy-my-local',
      'copy-my-remote',
      'deleg-same-1',
      'wt-rem-1',
      'task-sess-1',
      'bot-prep-1',
    ]
    try {
      followPairedRemoteHosts(() => true)
      fromLocalHost('sessions.prepare', { id: 'prep-local-1', agentId: 'codex', projectPath: '/p' })
      fromLocalHost('sessions.fork', { id: 'fork-local-1', agentId: 'codex', projectPath: '/p' })
      fromLocalHost('sessions.import', { id: 'imp-local-1', agentId: 'codex', projectPath: '/p' })
      fromLocalHost('sessions.importBatch', {
        results: [
          { session: { id: 'imp-batch-1', agentId: 'codex', projectPath: '/p' } },
          { session: { id: 'imp-batch-2', agentId: 'codex', projectPath: '/p' } },
        ],
      })
      fromLocalHost('sessions.copyBotWork', {
        session: { id: 'copy-bw-1', agentId: 'codex', projectPath: '/p' },
      })
      fromLocalHost('bots.copyAsMySession', {
        hostId: null,
        session: { id: 'copy-my-local', agentId: 'codex', projectPath: '/p' },
      })
      fromLocalHost('bots.copyAsMySession', {
        hostId: HOST_A,
        session: { id: 'copy-my-remote', agentId: 'codex', projectPath: '/p' },
      })
      fromLocalHost('sessions.delegate', {
        id: 'deleg-same-1',
        agentId: 'codex',
        projectPath: '/p',
      })
      fromLocalHost('worktrees.remove', { id: 'wt-rem-1', agentId: 'codex', projectPath: '/p' })
      fromLocalHost('tasks.sessions', [{ id: 'task-sess-1', agentId: 'codex', projectPath: '/p' }])
      fromLocalHost('bots.prepareChat', { preparedId: 'bot-prep-1' })

      for (const id of ids) {
        if (id === 'copy-my-remote') expect(resolveSessionHost(id)).toBeUndefined()
        else expect(resolveSessionHost(id)).toBeNull()
      }
    } finally {
      followPairedRemoteHosts(() => false)
      for (const id of ids) forgetSessionHost(id)
    }
  })

  it('keeps a Bot work session on HOST_B usable when Bot home HOST_A mentions it (both arrival orders)', async () => {
    const localReq = vi.fn(async () => ({ summary: null }))
    const remoteReq = vi.fn(async () => ({ ok: true }))
    const prevWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = {
      kettu: {
        agents: { request: localReq },
        hosts: { request: remoteReq },
      },
    }
    try {
      followPairedRemoteHosts(() => true)

      // Order 1: HOST_B proves ownership first, then HOST_A mentions via inbox / bots / search.
      fromHost(HOST_B, 'sessions.list', [
        { id: 'bot-work-on-b', agentId: 'codex', projectPath: '/b/repo' },
      ])
      fromHost(HOST_A, 'agentInbox.list', {
        items: [
          { id: 'inb-a-1', sessionId: 'bot-work-on-b', botId: 'bot-a', projectPath: '/a/repo' },
        ],
      })
      fromHost(HOST_A, 'bots.requests', {
        requests: [
          { id: 'req-a-1', botId: 'bot-a', prompt: 'work', escalatedSessionId: 'bot-work-on-b' },
        ],
      })
      fromHost(HOST_A, 'bots.handoff', { botSessionId: 'bot-work-on-b', entryId: 'e-1' })
      fromHost(HOST_A, 'bots.sendMain', {
        sessionId: 'bot-work-on-b',
        bot: { id: 'bot-a', handle: 'bot-a' },
      })
      fromHost(HOST_A, 'sessions.search', { hits: [{ sessionId: 'bot-work-on-b' }] })

      expect(resolveSessionHost('bot-work-on-b')).toBe(HOST_B)
      await host('sessions.cancel', { sessionId: 'bot-work-on-b' })
      expect(remoteReq).toHaveBeenCalledWith(HOST_B, 'sessions.cancel', {
        sessionId: 'bot-work-on-b',
      })

      // Order 2: HOST_A mentions first, then HOST_B proves ownership via session.patches.
      fromHost(HOST_A, 'agentInbox.list', {
        items: [
          { id: 'inb-a-2', sessionId: 'bot-work-later', botId: 'bot-a', projectPath: '/a/repo' },
        ],
      })
      expect(resolveSessionHost('bot-work-later')).toBe(HOST_A)
      fromHostEvent(HOST_B, {
        type: 'session.patches',
        batch: { sessionId: 'bot-work-later', seq: 1, patches: [] },
      })
      expect(resolveSessionHost('bot-work-later')).toBe(HOST_B)

      // True ambiguity: both HOST_A and HOST_B prove ownership -> host_unknown without probing local.
      fromHost(HOST_A, 'sessions.list', [
        { id: 'true-dup-ab', agentId: 'codex', projectPath: '/a' },
      ])
      fromHost(HOST_B, 'sessions.list', [
        { id: 'true-dup-ab', agentId: 'codex', projectPath: '/b' },
      ])
      expect(resolveSessionHost('true-dup-ab')).toBeUndefined()
      await expect(host('sessions.cancel', { sessionId: 'true-dup-ab' })).rejects.toMatchObject({
        code: 'host_unknown',
      })
      expect(localReq).not.toHaveBeenCalled()
    } finally {
      followPairedRemoteHosts(() => false)
      forgetHostSessions(HOST_A)
      forgetHostSessions(HOST_B)
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }
  })

  it('removes only the reporting computer on per-host forgetSessionHost', () => {
    try {
      followPairedRemoteHosts(() => true)

      // Session on HOST_A and HOST_B: removing HOST_A keeps HOST_B intact.
      learnSessionHosts(HOST_A, ['moved-ab'])
      learnSessionHosts(HOST_B, ['moved-ab'])
      expect(resolveSessionHost('moved-ab')).toBeUndefined()
      forgetSessionHost('moved-ab', HOST_A)
      expect(resolveSessionHost('moved-ab')).toBe(HOST_B)

      // Session moved from HOST_A to local: HOST_A removal must not erase local ownership.
      learnSessionHosts(HOST_A, ['moved-to-local'])
      fromLocalHost('sessions.create', {
        id: 'moved-to-local',
        agentId: 'codex',
        projectPath: '/p',
      })
      expect(resolveSessionHost('moved-to-local')).toBeNull()
      forgetSessionHost('moved-to-local', HOST_A)
      expect(resolveSessionHost('moved-to-local')).toBeNull()

      // Local removal must leave a remaining remote owner intact.
      learnSessionHosts(HOST_B, ['local-and-b'])
      fromLocalHost('sessions.create', { id: 'local-and-b', agentId: 'codex', projectPath: '/p' })
      forgetSessionHost('local-and-b', null)
      expect(resolveSessionHost('local-and-b')).toBe(HOST_B)
    } finally {
      followPairedRemoteHosts(() => false)
      forgetSessionHost('moved-ab')
      forgetSessionHost('moved-to-local')
      forgetSessionHost('local-and-b')
    }
  })

  it('runs normal local flows (prepare->option->discard, fork->open, unlisted workflow step) with a paired computer present', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const localReq = vi.fn(async (method: string, params: unknown) => {
      calls.push({ method, params })
      if (method === 'sessions.prepare') {
        return { id: 'flow-prep-1', agentId: 'codex', projectPath: '/local/proj' }
      }
      if (method === 'sessions.fork') {
        return { id: 'flow-fork-1', agentId: 'codex', projectPath: '/local/proj' }
      }
      if (method === 'sessions.summary') {
        const sid = (params as { sessionId?: string }).sessionId
        // Prepared sessions answer null on sessions.summary, proving prepare learning works directly.
        if (sid === 'flow-wf-step-1') {
          return { summary: { id: 'flow-wf-step-1', agentId: 'codex', projectPath: '/local/proj' } }
        }
        return { summary: null }
      }
      if (method === 'sessions.open') {
        const sid = (params as { sessionId: string }).sessionId
        return {
          session: { id: sid, agentId: 'codex', projectPath: '/local/proj' },
          entries: [],
          seq: 1,
        }
      }
      return undefined
    })
    const remoteReq = vi.fn(async () => ({ ok: true }))
    const prevWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = {
      kettu: {
        agents: { request: localReq },
        hosts: { request: remoteReq },
      },
    }
    try {
      followPairedRemoteHosts(() => true)

      // 1. prepare -> setConfigOption -> discard (zero sessions.summary probes).
      const prepared = await host('sessions.prepare', {
        agentId: 'codex',
        projectPath: '/local/proj',
      })
      await host('sessions.setConfigOption', {
        sessionId: prepared.id,
        optionId: 'model',
        value: 'o3',
      })
      await host('sessions.discard', { sessionId: prepared.id })
      expect(calls.map((c) => c.method)).toEqual([
        'sessions.prepare',
        'sessions.setConfigOption',
        'sessions.discard',
      ])

      // 2. fork -> open (from a known local parent session).
      calls.length = 0
      markSessionLocal('flow-parent-1')
      const forked = await host('sessions.fork', { sessionId: 'flow-parent-1' })
      await host('sessions.open', { sessionId: forked.id })
      expect(calls.map((c) => c.method)).toEqual(['sessions.fork', 'sessions.open'])

      // 3. Open a local workflow step not in the session list: read-only probe learns local, then opens.
      calls.length = 0
      await host('sessions.open', { sessionId: 'flow-wf-step-1' })
      expect(calls.map((c) => c.method)).toEqual(['sessions.summary', 'sessions.open'])
      // Second call uses learned local ownership without probing again.
      calls.length = 0
      await host('sessions.cancel', { sessionId: 'flow-wf-step-1' })
      expect(calls.map((c) => c.method)).toEqual(['sessions.cancel'])
      expect(await probeLocalSession('flow-wf-step-1')).toBe(true)
      expect(remoteReq).not.toHaveBeenCalled()
    } finally {
      followPairedRemoteHosts(() => false)
      forgetSessionHost('flow-prep-1')
      forgetSessionHost('flow-parent-1')
      forgetSessionHost('flow-fork-1')
      forgetSessionHost('flow-wf-step-1')
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }
  })

  it('keeps single-host behavior unchanged when no paired remote hosts exist', async () => {
    followPairedRemoteHosts(() => false)
    expect(resolveSessionHost('any-local-archived-session')).toBeNull()
  })

  it('scopes all inbound remote RPCs/events by hostId while stripping scope on outbound toHost', () => {
    const scopedA = `kettu-host:${HOST_A}:dup-1`
    const scopedB = `kettu-host:${HOST_B}:dup-1`

    // Delta sessions.list qualifies changed and removed without colliding across peers.
    const deltaA = fromHost(HOST_A, 'sessions.list', {
      changed: [{ id: 'dup-1', parentId: 'dup-p', agentId: 'codex', projectPath: '/a' }],
      removed: ['dup-old'],
    }) as { changed: Array<{ id: string; parentId: string }>; removed: string[] }
    const deltaB = fromHost(HOST_B, 'sessions.list', {
      changed: [{ id: 'dup-1', parentId: 'dup-p', agentId: 'codex', projectPath: '/b' }],
      removed: ['dup-old'],
    }) as { changed: Array<{ id: string; parentId: string }>; removed: string[] }
    expect(deltaA.changed[0]?.id).toBe(scopedA)
    expect(deltaA.changed[0]?.parentId).toBe(`kettu-host:${HOST_A}:dup-p`)
    expect(deltaA.removed).toEqual([`kettu-host:${HOST_A}:dup-old`])
    expect(deltaB.changed[0]?.id).toBe(scopedB)
    expect(deltaB.changed[0]?.parentId).toBe(`kettu-host:${HOST_B}:dup-p`)
    expect(deltaB.removed).toEqual([`kettu-host:${HOST_B}:dup-old`])

    // Snapshot entries (subagent, session_started, session_message, user.from) qualify per host.
    const snapA = fromHost(HOST_A, 'sessions.open', {
      session: { id: 'dup-1', agentId: 'codex', projectPath: '/a' },
      entries: [
        { kind: 'subagent', id: 'e1', sessionId: 'sub-1' },
        { kind: 'session_started', id: 'e2', sessionId: 'started-1' },
        { kind: 'session_message', id: 'e3', senderId: 'sender-1', content: [] },
        { kind: 'user', id: 'e4', from: { sessionId: 'from-1', title: 'From' }, content: [] },
        {
          kind: 'user',
          id: 'e5',
          from: { sessionId: 'ext-chat', plugin: 'telegram', title: 'TG' },
          content: [],
        },
      ],
    }) as {
      session: { id: string }
      entries: Array<Record<string, unknown>>
    }
    expect(snapA.session.id).toBe(scopedA)
    expect(snapA.entries[0]?.sessionId).toBe(`kettu-host:${HOST_A}:sub-1`)
    expect(snapA.entries[1]?.sessionId).toBe(`kettu-host:${HOST_A}:started-1`)
    expect(snapA.entries[2]?.senderId).toBe(`kettu-host:${HOST_A}:sender-1`)
    expect((snapA.entries[3]?.from as { sessionId: string }).sessionId).toBe(
      `kettu-host:${HOST_A}:from-1`,
    )
    // Plugin chat IDs are NOT Kettu session IDs and must stay untouched.
    expect((snapA.entries[4]?.from as { sessionId: string }).sessionId).toBe('ext-chat')

    // Search hits, runningWork, usages, archiveCompletedSubsessions, reminders, routines, projects.sessionOrder.
    const searchA = fromHost(HOST_A, 'sessions.search', {
      hits: [{ sessionId: 'dup-1' }],
    }) as { hits: Array<{ sessionId: string }> }
    expect(searchA.hits[0]?.sessionId).toBe(scopedA)

    const runningA = fromHost(HOST_A, 'sessions.runningWork', {
      sessions: [{ sessionId: 'dup-1' }],
    }) as { sessions: Array<{ sessionId: string }> }
    expect(runningA.sessions[0]?.sessionId).toBe(scopedA)

    const remindersA = fromHost(HOST_A, 'reminders.list', {
      reminders: [{ id: 'rem-1', sessionId: 'dup-1' }],
    }) as { reminders: Array<{ sessionId: string }> }
    expect(remindersA.reminders[0]?.sessionId).toBe(scopedA)

    const projectsA = fromHost(HOST_A, 'projects.list', [
      { path: '/a', name: 'A', sessionOrder: ['dup-1', 'task:t-1'] },
    ]) as Array<{ sessionOrder: string[] }>
    expect(projectsA[0]?.sessionOrder).toEqual([scopedA, 'task:t-1'])

    // Session events qualify sessionId per host.
    const removedEvt = fromHostEvent(HOST_A, {
      type: 'session.removed',
      sessionId: 'dup-1',
    } as HostEvent)
    expect(removedEvt.type === 'session.removed' && removedEvt.sessionId).toBe(scopedA)
    const tabsEvt = fromHostEvent(HOST_B, {
      type: 'browser.tabs',
      sessionId: 'dup-1',
      tabs: [],
    } as HostEvent)
    expect(tabsEvt.type === 'browser.tabs' && tabsEvt.sessionId).toBe(scopedB)

    // Outbound toHost always strips kettu-host:<hostId>: back to raw host-native session IDs.
    expect(toHost('sessions.prompt', { sessionId: scopedA, content: [] }, 0)).toEqual({
      sessionId: 'dup-1',
      content: [],
    })
    expect(toHost('sessions.show', { sessionIds: [scopedA], opened: [scopedA] }, 0)).toEqual({
      sessionIds: ['dup-1'],
      opened: ['dup-1'],
    })
    expect(
      toHost(
        'projects.setSessionSort',
        { path: onHost(HOST_A, '/a'), order: [scopedA, 'task:t-1'] },
        0,
      ),
    ).toEqual({
      path: '/a',
      order: ['dup-1', 'task:t-1'],
    })

    forgetHostSessions(HOST_A)
    forgetHostSessions(HOST_B)
  })

  it('strips kettu-host prefixes from every session-ID-bearing HostContract parameter on toHost (#11158)', () => {
    const scoped = (raw: string) => `kettu-host:${HOST_A}:${raw}`
    const botScoped = botKey(HOST_A, 'bot-1')
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      [
        'sessions.create',
        {
          agentId: 'codex',
          projectPath: onHost(HOST_A, '/srv/app'),
          parentId: scoped('parent-1'),
          preparedId: scoped('prep-1'),
          from: { sessionId: scoped('from-1'), title: 'Origin' },
        },
        {
          agentId: 'codex',
          projectPath: '/srv/app',
          parentId: 'parent-1',
          preparedId: 'prep-1',
          from: { sessionId: 'from-1', title: 'Origin' },
        },
      ],
      [
        'sessions.prepare',
        { agentId: 'codex', projectPath: onHost(HOST_A, '/srv/app'), parentId: scoped('parent-1') },
        { agentId: 'codex', projectPath: '/srv/app', parentId: 'parent-1' },
      ],
      ['sessions.discard', { sessionId: scoped('prep-1') }, { sessionId: 'prep-1' }],
      [
        'sessions.show',
        { sessionIds: [scoped('s-1'), scoped('s-2')], opened: [scoped('s-1')] },
        { sessionIds: ['s-1', 's-2'], opened: ['s-1'] },
      ],
      [
        'sessions.checkSend',
        { scope: scoped('s-1'), requestId: 'req-1' },
        { scope: 's-1', requestId: 'req-1' },
      ],
      ['sessions.runningWork', { sessionIds: [scoped('s-1')] }, { sessionIds: ['s-1'] }],
      ['sessions.usages', { sessionIds: [scoped('s-1')] }, { sessionIds: ['s-1'] }],
      ['sessions.reportDrafts', { sessionIds: [scoped('s-1')] }, { sessionIds: ['s-1'] }],
      [
        'sessions.archiveCompletedSubsessions',
        { sessionId: scoped('parent-1'), excludeIds: [scoped('sub-1')] },
        { sessionId: 'parent-1', excludeIds: ['sub-1'] },
      ],
      ['sessions.removeEmpty', { keep: [scoped('s-1')] }, { keep: ['s-1'] }],
      ['sessions.unreadable', { seen: [scoped('s-1')] }, { seen: ['s-1'] }],
      [
        'sessions.dispatchRemote',
        { originSessionId: scoped('orig-1'), targetHostId: HOST_B },
        { originSessionId: 'orig-1', targetHostId: HOST_B },
      ],
      [
        'bots.show',
        { botId: botScoped, chatSessionId: scoped('chat-1'), opened: false },
        { botId: 'bot-1', chatSessionId: 'chat-1', opened: false },
      ],
      [
        'bots.sendMain',
        {
          botId: botScoped,
          text: 'hi',
          sourceSessionId: scoped('src-1'),
          preparedId: scoped('bot-prep-1'),
        },
        { botId: 'bot-1', text: 'hi', sourceSessionId: 'src-1', preparedId: 'bot-prep-1' },
      ],
      [
        'bots.sendChat',
        { botId: botScoped, chatId: 'chat-a', text: 'hi', preparedId: scoped('bot-prep-2') },
        { botId: 'bot-1', chatId: 'chat-a', text: 'hi', preparedId: 'bot-prep-2' },
      ],
      [
        'bots.discardPrepared',
        { botId: botScoped, preparedId: scoped('bot-prep-3') },
        { botId: 'bot-1', preparedId: 'bot-prep-3' },
      ],
      [
        'bots.dispatch',
        { botId: botScoped, sourceSessionId: scoped('src-2') },
        { botId: 'bot-1', sourceSessionId: 'src-2' },
      ],
      ['bots.copyAsMySession', { sessionId: scoped('work-1') }, { sessionId: 'work-1' }],
      ['bots.detachSession', { sessionId: scoped('work-1') }, { sessionId: 'work-1' }],
      [
        'bots.answerMemoryProposal',
        { botId: botScoped, sessionId: scoped('work-1'), entryId: 'e-1', decision: 'allow' },
        { botId: 'bot-1', sessionId: 'work-1', entryId: 'e-1', decision: 'allow' },
      ],
      [
        'computer.remoteControl',
        { sourceSessionId: scoped('src-3') },
        { sourceSessionId: 'src-3' },
      ],
      [
        'media.authorize',
        {
          projectPath: onHost(HOST_A, '/srv/app'),
          path: 'a.png',
          sessionId: scoped('s-1'),
          grantSessionId: scoped('g-1'),
        },
        { projectPath: '/srv/app', path: 'a.png', sessionId: 's-1', grantSessionId: 'g-1' },
      ],
      [
        'artifacts.markSent',
        { id: 'art_1', threadIds: ['t1'], sessionId: scoped('s-1') },
        { id: 'art_1', threadIds: ['t1'], sessionId: 's-1' },
      ],
      [
        'artifacts.startCommentBatch',
        { id: 'art_1', threadIds: ['t1'], sessionId: scoped('s-1') },
        { id: 'art_1', threadIds: ['t1'], sessionId: 's-1' },
      ],
      [
        'projects.setSessionSort',
        { path: onHost(HOST_A, '/srv/app'), sort: 'manual', order: [scoped('s-1'), 'task:t-1'] },
        { path: '/srv/app', sort: 'manual', order: ['s-1', 'task:t-1'] },
      ],
      ['browser.bind', { sessionId: scoped('s-1') }, { sessionId: 's-1' }],
      [
        'browser.reportTabs',
        { sessionId: scoped('s-1'), tabs: [] },
        { sessionId: 's-1', tabs: [] },
      ],
      [
        'permissions.respond',
        { sessionId: scoped('s-1'), requestId: 'r-1', optionId: 'allow' },
        { sessionId: 's-1', requestId: 'r-1', optionId: 'allow' },
      ],
      [
        'terminals.assign',
        { projectPath: onHost(HOST_A, '/srv/app'), sessionId: scoped('s-1') },
        { projectPath: '/srv/app', sessionId: 's-1' },
      ],
      [
        'tasks.start',
        {
          projectPath: onHost(HOST_A, '/srv/app'),
          from: { sessionId: scoped('s-1') },
        },
        { projectPath: '/srv/app', from: { sessionId: 's-1' } },
      ],
      [
        'plugins.mentionSearch',
        { pluginId: 'p1', source: 's', query: 'q', sessionId: scoped('s-1') },
        { pluginId: 'p1', source: 's', query: 'q', sessionId: 's-1' },
      ],
      [
        'sessions.botSend',
        {
          sessionId: scoped('work-1'),
          targetSessionId: scoped('target-1'),
          workSessionId: scoped('work-2'),
          botSessionId: scoped('bot-main-1'),
          from: { sessionId: scoped('from-2') },
        },
        {
          sessionId: 'work-1',
          targetSessionId: 'target-1',
          workSessionId: 'work-2',
          botSessionId: 'bot-main-1',
          from: { sessionId: 'from-2' },
        },
      ],
    ]

    for (const [method, input, expected] of cases) {
      const out = toHost(method, input, 0)
      expect(out, `method ${method}`).toEqual(expected)
      expect(JSON.stringify(out), `method ${method} leaked kettu-host:`).not.toContain(
        'kettu-host:',
      )
    }
  })

  it('qualifies remote artifacts, routine.run, Swarm, computer cards, plugins, and record target hosts (#11158)', () => {
    followRemoteHosts((id) => id === HOST_A || id === HOST_B)
    try {
      // Artifacts list qualifies sessionId & editing while preserving empty NO_SESSION.
      const artifacts = fromHost(HOST_A, 'artifacts.list', [
        {
          id: 'art_01',
          project: '/srv/app',
          sessionId: 'sess-1',
          editing: ['sess-1', 'sess-2'],
        },
        {
          id: 'art_02',
          project: '/srv/app',
          sessionId: '',
          editing: [],
        },
      ]) as Array<{ project: string; sessionId: string; editing: string[] }>
      expect(artifacts[0]).toMatchObject({
        project: onHost(HOST_A, '/srv/app'),
        sessionId: `kettu-host:${HOST_A}:sess-1`,
        editing: [`kettu-host:${HOST_A}:sess-1`, `kettu-host:${HOST_A}:sess-2`],
      })
      expect(artifacts[1]?.sessionId).toBe('')

      // Artifact versions qualify session authors without breaking plugin starter IDs.
      const versions = fromHost(HOST_A, 'artifacts.versions', [
        { version: 1, author: 'sess-1', createdAt: 1, note: null, size: 10 },
        { version: 2, author: 'plugin:acme', createdAt: 2, note: null, size: 10 },
        { version: 3, author: null, createdAt: 3, note: null, size: 10 },
      ]) as Array<{ author: string | null }>
      expect(versions.map((v) => v.author)).toEqual([
        `kettu-host:${HOST_A}:sess-1`,
        'plugin:acme',
        null,
      ])

      // Artifact comments, comment batches, and live artifact events qualify session IDs.
      const comments = fromHost(HOST_A, 'artifacts.comments', [
        {
          id: 'thr_1',
          sentTo: 'sess-1',
          changedBy: 'sess-2',
          comments: [{ n: 1, author: { person: 'owner', session: 'sess-2' }, body: 'ok' }],
        },
      ]) as Array<{
        sentTo: string
        changedBy: string
        comments: Array<{ author: { session: string } }>
      }>
      expect(comments[0]?.sentTo).toBe(`kettu-host:${HOST_A}:sess-1`)
      expect(comments[0]?.changedBy).toBe(`kettu-host:${HOST_A}:sess-2`)
      expect(comments[0]?.comments[0]?.author.session).toBe(`kettu-host:${HOST_A}:sess-2`)

      const batches = fromHost(HOST_A, 'artifacts.commentBatches', [
        { id: 'bat_1', artifactId: 'art_01', sessionId: 'sess-1' },
      ]) as Array<{ sessionId: string }>
      expect(batches[0]?.sessionId).toBe(`kettu-host:${HOST_A}:sess-1`)

      const activityEvt = fromHostEvent(HOST_A, {
        type: 'artifacts.activity',
        id: 'art_01',
        viewers: 1,
        clients: [],
        sessions: [{ sessionId: 'sess-1', editing: true }],
      } as unknown as HostEvent)
      expect(activityEvt.type === 'artifacts.activity' && activityEvt.sessions[0]?.sessionId).toBe(
        `kettu-host:${HOST_A}:sess-1`,
      )

      const batchEvt = fromHostEvent(HOST_A, {
        type: 'artifacts.commentBatch',
        id: 'art_01',
        batch: { id: 'bat_1', artifactId: 'art_01', sessionId: 'sess-1' },
      } as unknown as HostEvent)
      expect(batchEvt.type === 'artifacts.commentBatch' && batchEvt.batch.sessionId).toBe(
        `kettu-host:${HOST_A}:sess-1`,
      )

      // routine.run, plugins.items, plugins.ui events.
      const runEvt = fromHostEvent(HOST_A, {
        type: 'routine.run',
        run: { id: 'run-1', routineId: 'r-1', sessionId: 'sess-1' },
      } as unknown as HostEvent)
      expect(runEvt.type === 'routine.run' && runEvt.run.sessionId).toBe(
        `kettu-host:${HOST_A}:sess-1`,
      )

      const pluginItemsEvt = fromHostEvent(HOST_A, {
        type: 'plugins.items',
        pluginId: 'p1',
        entryId: 'e1',
        sessionId: 'sess-1',
        shows: null,
      } as unknown as HostEvent)
      expect(pluginItemsEvt.type === 'plugins.items' && pluginItemsEvt.sessionId).toBe(
        `kettu-host:${HOST_A}:sess-1`,
      )

      const pluginUiEvt = fromHostEvent(HOST_A, {
        type: 'plugins.ui',
        pluginId: 'p1',
        title: 'P1',
        request: { kind: 'session', sessionId: 'sess-1' },
      } as unknown as HostEvent)
      expect(
        pluginUiEvt.type === 'plugins.ui' &&
          pluginUiEvt.request.kind === 'session' &&
          pluginUiEvt.request.sessionId,
      ).toBe(`kettu-host:${HOST_A}:sess-1`)

      const pluginComposeEvt = fromHostEvent(HOST_A, {
        type: 'plugins.ui',
        pluginId: 'p1',
        title: 'P1',
        request: { kind: 'compose', projectPath: '/srv/app', text: 'Hi', focus: true },
      } as unknown as HostEvent)
      expect(
        pluginComposeEvt.type === 'plugins.ui' &&
          pluginComposeEvt.request.kind === 'compose' &&
          pluginComposeEvt.request.projectPath,
      ).toBe(`kettu-host:${HOST_A}:/srv/app`)

      // Remote sessions.open qualifies computer_app/computer_setup workSessionId, Swarm members, and pendingInterSession.
      const opened = fromHost(HOST_A, 'sessions.open', {
        session: {
          id: 'coord-1',
          agentId: 'codex',
          projectPath: '/srv/app',
          swarm: { swarmId: 'coord-1', members: [{ name: 'w1', sessionId: 'worker-1' }] },
          subagent: { swarmMember: { coordinatorSessionId: 'coord-1' } },
          pendingInterSession: [
            { id: 'q1', sourceSessionId: 'caller-1' },
            { id: 'q2', sourceSessionId: 'other-host-1', sourceHostName: 'Box B' },
          ],
        },
        entries: [
          { kind: 'computer_app', id: 'ca-1', workSessionId: 'work-1' },
          { kind: 'computer_setup', id: 'cs-1', workSessionId: 'work-2' },
        ],
      }) as {
        session: {
          swarm: { members: Array<{ sessionId: string }> }
          subagent: { swarmMember: { coordinatorSessionId: string } }
          pendingInterSession: Array<{ sourceSessionId: string }>
        }
        entries: Array<{ workSessionId: string }>
      }
      expect(opened.session.swarm.members[0]?.sessionId).toBe(`kettu-host:${HOST_A}:worker-1`)
      expect(opened.session.subagent.swarmMember.coordinatorSessionId).toBe(
        `kettu-host:${HOST_A}:coord-1`,
      )
      expect(opened.session.pendingInterSession[0]?.sourceSessionId).toBe(
        `kettu-host:${HOST_A}:caller-1`,
      )
      expect(opened.session.pendingInterSession[1]?.sourceSessionId).toBe('other-host-1')
      expect(opened.entries[0]?.workSessionId).toBe(`kettu-host:${HOST_A}:work-1`)
      expect(opened.entries[1]?.workSessionId).toBe(`kettu-host:${HOST_A}:work-2`)

      // Shared helpers: normalizeOpenSessionId, resolveRecordTargetHost, sessionKeyForHost.
      expect(normalizeOpenSessionId('raw-1', onHost(HOST_A, '/srv/app'))).toBe(
        `kettu-host:${HOST_A}:raw-1`,
      )
      expect(normalizeOpenSessionId(`kettu-host:${HOST_A}:raw-1`, onHost(HOST_A, '/srv/app'))).toBe(
        `kettu-host:${HOST_A}:raw-1`,
      )
      expect(normalizeOpenSessionId('raw-1', '/local/app')).toBe('raw-1')

      expect(resolveRecordTargetHost(null, HOST_A)).toBe(HOST_A)
      expect(resolveRecordTargetHost(null, null)).toBeNull()
      expect(resolveRecordTargetHost(HOST_A, null)).toBe(HOST_A)
      expect(resolveRecordTargetHost(HOST_A, HOST_B)).toBe(HOST_B)
      expect(resolveRecordTargetHost(HOST_A, 'self-device-not-in-remotes')).toBeNull()

      expect(sessionKeyForHost('raw-1', HOST_A)).toBe(`kettu-host:${HOST_A}:raw-1`)
      expect(sessionKeyForHost('raw-1', null)).toBe('raw-1')
      expect(sessionKeyForHost(null, HOST_A)).toBeNull()
    } finally {
      followRemoteHosts(() => true)
      forgetHostSessions(HOST_A)
      forgetHostSessions(HOST_B)
    }
  })

  it('adopts a pre-warmed prepared session on a paired remote host without spawning a second one (#11158)', async () => {
    const remotePrepared = new Map<string, { projectPath: string; adopted: boolean }>()
    const remoteCreatedSessions: string[] = []
    const remoteBotPrepared = new Map<
      string,
      { botId: string; adopted: boolean; discarded: boolean }
    >()
    const remoteReq = vi.fn(
      async (_hostId: string, method: string, params: Record<string, unknown>) => {
        expect(JSON.stringify(params)).not.toContain('kettu-host:')
        if (method === 'sessions.prepare') {
          remotePrepared.set('prep-remote-1', {
            projectPath: String(params.projectPath),
            adopted: false,
          })
          return {
            id: 'prep-remote-1',
            agentId: 'codex',
            projectPath: String(params.projectPath),
            prepared: true,
          }
        }
        if (method === 'sessions.create') {
          const pid = typeof params.preparedId === 'string' ? params.preparedId : null
          const match = pid ? remotePrepared.get(pid) : undefined
          if (match && !match.adopted) {
            match.adopted = true
            remoteCreatedSessions.push(pid!)
            return { id: pid!, agentId: 'codex', projectPath: String(params.projectPath) }
          }
          const extra = `unexpected-extra-${remoteCreatedSessions.length + 1}`
          remoteCreatedSessions.push(extra)
          return { id: extra, agentId: 'codex', projectPath: String(params.projectPath) }
        }
        if (method === 'bots.prepareChat') {
          remoteBotPrepared.set('bot-prep-remote-1', {
            botId: String(params.botId),
            adopted: false,
            discarded: false,
          })
          return { preparedId: 'bot-prep-remote-1' }
        }
        if (method === 'bots.sendChat') {
          const pid = typeof params.preparedId === 'string' ? params.preparedId : null
          const match = pid ? remoteBotPrepared.get(pid) : undefined
          if (match) match.adopted = true
          return {
            sessionId: pid ?? 'fallback-chat',
            bot: { id: String(params.botId), handle: 'b1' },
          }
        }
        if (method === 'bots.discardPrepared') {
          const pid = typeof params.preparedId === 'string' ? params.preparedId : null
          const match = pid ? remoteBotPrepared.get(pid) : undefined
          if (match) match.discarded = true
          return undefined
        }
        return undefined
      },
    )
    const prevWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = {
      kettu: {
        agents: { request: vi.fn() },
        hosts: { request: remoteReq },
      },
    }
    try {
      followPairedRemoteHosts(() => true)
      const remoteProject = onHost(HOST_A, '/srv/project')
      const prepared = await host('sessions.prepare', {
        agentId: 'codex',
        projectPath: remoteProject,
      })
      expect(prepared.id).toBe(`kettu-host:${HOST_A}:prep-remote-1`)

      const created = await host('sessions.create', {
        agentId: 'codex',
        projectPath: remoteProject,
        preparedId: prepared.id,
        prompt: [{ type: 'text', text: 'hello remote' }],
      })
      expect(created.id).toBe(`kettu-host:${HOST_A}:prep-remote-1`)
      expect(remoteCreatedSessions).toEqual(['prep-remote-1'])
      expect(remotePrepared.get('prep-remote-1')?.adopted).toBe(true)

      // Bot blank chat prepare -> sendChat / discardPrepared also strip preparedId cleanly.
      const scopedBotId = botKey(HOST_A, 'bot-1')
      learnBotHost(scopedBotId, HOST_A)
      const botPrepared = await host('bots.prepareChat', { botId: scopedBotId })
      expect(botPrepared.preparedId).toBe(`kettu-host:${HOST_A}:bot-prep-remote-1`)
      await host('bots.sendChat', {
        botId: scopedBotId,
        chatId: 'chat-1',
        text: 'hello bot',
        preparedId: botPrepared.preparedId!,
      })
      expect(remoteBotPrepared.get('bot-prep-remote-1')?.adopted).toBe(true)
      await host('bots.discardPrepared', {
        botId: scopedBotId,
        preparedId: botPrepared.preparedId!,
      })
      expect(remoteBotPrepared.get('bot-prep-remote-1')?.discarded).toBe(true)
    } finally {
      followPairedRemoteHosts(() => false)
      forgetHostSessions(HOST_A)
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }
  })

  it('uses two-phase copy-then-clean migration so an unopened colliding local session keeps all saved data (#11158)', async () => {
    const createStore = (initial: Record<string, string> = {}): Storage => {
      const map = new Map<string, string>(Object.entries(initial))
      return {
        get length() {
          return map.size
        },
        clear: () => map.clear(),
        getItem: (k: string) => map.get(k) ?? null,
        key: (i: number) => [...map.keys()][i] ?? null,
        removeItem: (k: string) => {
          map.delete(k)
        },
        setItem: (k: string, v: string) => {
          map.set(k, v)
        },
      }
    }
    const snapshot = (s: Storage): Record<string, string> => {
      const out: Record<string, string> = {}
      for (let i = 0; i < s.length; i++) {
        const k = s.key(i)!
        out[k] = s.getItem(k)!
      }
      return out
    }

    // 1. Single-host local-only storage: zero writes, completely unchanged.
    const localOnly = createStore({
      'view:v1': JSON.stringify({
        lastSessionId: 'local-1',
        layout: {
          focus: 'p1',
          root: {
            kind: 'pane',
            id: 'p1',
            share: 1,
            view: { kind: 'session', sessionId: 'local-1', projectPath: '/local/app' },
          },
        },
      }),
      'draft:local-1': JSON.stringify({ text: 'hello local', attachments: [] }),
    })
    expect(migrateSessionStorage(localOnly)).toBe(false)
    expect(localOnly.getItem(SESSION_STORAGE_MIGRATION_KEY)).toBeNull()
    expect(localOnly.getItem(SESSION_STORAGE_MIGRATION_PENDING_KEY)).toBeNull()
    expect(localOnly.getItem('draft:local-1')).toContain('hello local')

    // 2. Multi-host storage where local has an UNOPENED session `shared-unopened` (and an archived
    //    local session `archived-local-dup`) with the SAME bare IDs as HOST_A, plus `remote-only-a`.
    const storage = createStore({
      'hosts.sessions.hosts': JSON.stringify([HOST_A, HOST_B]),
      [`hosts.sessions:${HOST_A}`]: JSON.stringify({
        sessions: [
          { id: 'remote-only-a', parentId: null, projectPath: onHost(HOST_A, '/a') },
          { id: 'shared-unopened', parentId: null, projectPath: onHost(HOST_A, '/a') },
          { id: 'archived-local-dup', parentId: null, projectPath: onHost(HOST_A, '/a') },
          { id: 'colliding-id', parentId: null, projectPath: onHost(HOST_A, '/a') },
        ],
        projects: [],
      }),
      [`hosts.sessions:${HOST_B}`]: JSON.stringify({
        sessions: [{ id: 'colliding-id', parentId: null, projectPath: onHost(HOST_B, '/b') }],
        projects: [],
      }),
      'view:v1': JSON.stringify({
        lastSessionId: 'shared-unopened',
        expandedParents: ['remote-only-a', 'shared-unopened'],
        familyFinishedExpanded: ['remote-only-a', 'shared-unopened'],
        panelOrder: ['remote-only-a', 'shared-unopened', 'new:project:/local'],
        sidePanes: { 'remote-only-a': 'files', 'shared-unopened': 'git' },
        sideDocs: {
          'remote-only-a': [{ id: 'd1', file: { kind: 'agent', sessionId: 'remote-only-a' } }],
          'shared-unopened': [{ id: 'd2', file: { kind: 'agent', sessionId: 'shared-unopened' } }],
        },
        layout: {
          focus: 'p1',
          root: {
            kind: 'split',
            id: 's1',
            share: 1,
            direction: 'row',
            children: [
              {
                kind: 'pane',
                id: 'p1',
                share: 0.5,
                view: {
                  kind: 'session',
                  sessionId: 'colliding-id',
                  projectPath: onHost(HOST_A, '/a'),
                },
              },
              {
                kind: 'pane',
                id: 'p2',
                share: 0.5,
                view: {
                  kind: 'session',
                  sessionId: 'colliding-id',
                  projectPath: onHost(HOST_B, '/b'),
                },
              },
            ],
          },
        },
      }),
      'draft:remote-only-a': JSON.stringify({ text: 'remote draft', attachments: [] }),
      'draft:new:sub:remote-only-a': JSON.stringify({ text: 'sub draft', attachments: [] }),
      'draft:shared-unopened': JSON.stringify({ text: 'local draft must stay', attachments: [] }),
      'draft:archived-local-dup': JSON.stringify({ text: 'archived local draft', attachments: [] }),
      'side-draft:remote-only-a': JSON.stringify({ text: 'remote side', quote: null }),
      'side-draft:shared-unopened': JSON.stringify({ text: 'local side must stay', quote: null }),
      'browser-pages:v1': JSON.stringify({
        'remote-only-a': { pages: [{ id: 'tab-1', url: 'http://localhost:3000' }], selected: 0 },
        'shared-unopened': { pages: [{ id: 'tab-2', url: 'http://localhost:4000' }], selected: 0 },
      }),
      'kettu.prompt-stash.v1': JSON.stringify({
        version: 1,
        items: [
          { id: 'st-1', scopeKey: 'remote-only-a', text: 'stashed remote', createdAt: 10 },
          { id: 'st-2', scopeKey: 'new:sub:remote-only-a', text: 'stashed sub', createdAt: 20 },
          { id: 'st-3', scopeKey: 'shared-unopened', text: 'stashed local', createdAt: 30 },
        ],
      }),
    })

    const scopedA = `kettu-host:${HOST_A}:remote-only-a`
    const scopedShared = `kettu-host:${HOST_A}:shared-unopened`

    // Phase 1: direct rewrite ONLY explicit remote layout panes; copy inferred keys while keeping
    // all original bare keys and bare lastSessionId; do NOT write migrated='1' yet.
    expect(migrateSessionStorage(storage)).toBe(true)
    expect(storage.getItem(SESSION_STORAGE_MIGRATION_KEY)).toBeNull()
    expect(hasPendingSessionStorageMigration(storage)).toBe(true)

    const viewAfterPhase1 = JSON.parse(storage.getItem('view:v1') ?? '{}') as {
      lastSessionId: string
      layout: { root: { children: Array<{ view: { sessionId: string } }> } }
    }
    expect(viewAfterPhase1.lastSessionId).toBe('shared-unopened')
    expect(viewAfterPhase1.layout.root.children.map((c) => c.view.sessionId)).toEqual([
      `kettu-host:${HOST_A}:colliding-id`,
      `kettu-host:${HOST_B}:colliding-id`,
    ])
    expect(storage.getItem('draft:shared-unopened')).toContain('local draft must stay')
    expect(storage.getItem('draft:remote-only-a')).toContain('remote draft')
    expect(storage.getItem(`draft:${scopedA}`)).toContain('remote draft')

    // Mid-exit before Phase 2 and restart: Phase 1 is 100% idempotent with zero duplicate stash items.
    const afterFirstPhase1 = snapshot(storage)
    expect(migrateSessionStorage(storage)).toBe(true)
    expect(snapshot(storage)).toEqual(afterFirstPhase1)

    // Phase 2: local session list reports `shared-unopened`, archived probe confirms `archived-local-dup`,
    // and `remote-only-a` does NOT exist locally.
    const finalized = await finalizeSessionStorageMigration(
      storage,
      new Set(['shared-unopened']),
      async (bareId) => bareId === 'archived-local-dup',
    )
    expect(finalized.finalized).toBe(true)
    expect(finalized.changedPromptStash).toBe(true)
    expect(finalized.migratedLastSessionId).toBeNull()
    expect(storage.getItem(SESSION_STORAGE_MIGRATION_KEY)).toBe('1')
    expect(storage.getItem(SESSION_STORAGE_MIGRATION_PENDING_KEY)).toBeNull()

    // Unopened local colliding session kept 100% of its saved data untouched!
    expect(storage.getItem('draft:shared-unopened')).toContain('local draft must stay')
    expect(storage.getItem('draft:archived-local-dup')).toContain('archived local draft')
    expect(storage.getItem('side-draft:shared-unopened')).toContain('local side must stay')
    const pagesAfter = JSON.parse(storage.getItem('browser-pages:v1') ?? '{}') as Record<
      string,
      unknown
    >
    expect(pagesAfter['shared-unopened']).toBeDefined()
    expect(pagesAfter[scopedA]).toBeDefined()
    expect(pagesAfter['remote-only-a']).toBeUndefined()

    const stashAfter = JSON.parse(storage.getItem('kettu.prompt-stash.v1') ?? '{}') as {
      items: Array<{ id: string; scopeKey: string; text: string }>
    }
    expect(
      stashAfter.items.some((i) => i.scopeKey === 'shared-unopened' && i.text === 'stashed local'),
    ).toBe(true)
    expect(
      stashAfter.items.some((i) => i.scopeKey === scopedA && i.text === 'stashed remote'),
    ).toBe(true)
    expect(
      stashAfter.items.some((i) => i.scopeKey === `new:sub:${scopedA}` && i.text === 'stashed sub'),
    ).toBe(true)
    expect(stashAfter.items.some((i) => i.scopeKey === 'remote-only-a')).toBe(false)
    expect(stashAfter.items.some((i) => i.scopeKey === 'new:sub:remote-only-a')).toBe(false)

    // Confirmed remote-only session's obsolete bare keys were cleaned up cleanly.
    expect(storage.getItem(`draft:${scopedA}`)).toContain('remote draft')
    expect(storage.getItem('draft:remote-only-a')).toBeNull()
    expect(storage.getItem(`draft:new:sub:${scopedA}`)).toContain('sub draft')
    expect(storage.getItem('draft:new:sub:remote-only-a')).toBeNull()
    expect(storage.getItem(`side-draft:${scopedA}`)).toContain('remote side')
    expect(storage.getItem('side-draft:remote-only-a')).toBeNull()

    const viewAfterPhase2 = JSON.parse(storage.getItem('view:v1') ?? '{}') as {
      lastSessionId: string
      expandedParents: string[]
      familyFinishedExpanded: string[]
      panelOrder: string[]
      sidePanes: Record<string, string>
      sideDocs: Record<string, Array<{ file: { sessionId: string } }>>
    }
    // Bare `lastSessionId` for local `shared-unopened` was NOT rewritten to remote!
    expect(viewAfterPhase2.lastSessionId).toBe('shared-unopened')
    expect(viewAfterPhase2.sidePanes['shared-unopened']).toBe('git')
    expect(viewAfterPhase2.sidePanes[scopedA]).toBe('files')
    expect(viewAfterPhase2.sidePanes['remote-only-a']).toBeUndefined()
    expect(viewAfterPhase2.sideDocs['shared-unopened']?.[0]?.file.sessionId).toBe('shared-unopened')
    expect(viewAfterPhase2.sideDocs[scopedA]?.[0]?.file.sessionId).toBe(scopedA)
    expect(viewAfterPhase2.sideDocs['remote-only-a']).toBeUndefined()
    expect(viewAfterPhase2.expandedParents).toContain('shared-unopened')
    expect(viewAfterPhase2.expandedParents).toContain(scopedA)
    expect(viewAfterPhase2.expandedParents).not.toContain('remote-only-a')
    expect(viewAfterPhase2.expandedParents).toContain(scopedShared)

    // Running again after Phase 2 is a complete no-op.
    expect(migrateSessionStorage(storage)).toBe(false)

    // 3. When `lastSessionId` truly belongs ONLY to a remote host, Phase 2 rewrites it and reports the change.
    const remoteLastStore = createStore({
      'hosts.sessions.hosts': JSON.stringify([HOST_A]),
      [`hosts.sessions:${HOST_A}`]: JSON.stringify({
        sessions: [{ id: 'remote-last-1', parentId: null, projectPath: onHost(HOST_A, '/a') }],
        projects: [],
      }),
      'view:v1': JSON.stringify({ lastSessionId: 'remote-last-1' }),
    })
    expect(migrateSessionStorage(remoteLastStore)).toBe(true)
    expect(JSON.parse(remoteLastStore.getItem('view:v1')!).lastSessionId).toBe('remote-last-1')
    const lastRes = await finalizeSessionStorageMigration(
      remoteLastStore,
      new Set(),
      async () => false,
    )
    expect(lastRes.finalized).toBe(true)
    expect(lastRes.migratedLastSessionId).toEqual({
      from: 'remote-last-1',
      to: `kettu-host:${HOST_A}:remote-last-1`,
    })
    expect(JSON.parse(remoteLastStore.getItem('view:v1')!).lastSessionId).toBe(
      `kettu-host:${HOST_A}:remote-last-1`,
    )
  })
})
