import { describe, expect, it } from 'vitest'
import type { BotGrant } from './bots'
import { resolveBotEmptyComposerTarget, resolvePromptBoxBotId } from './sidebar-drafts'
import {
  filterGrantedBotSessions,
  findSessionMentionTokens,
  isSessionMentionRef,
  referencedSessionMentions,
  serializeSessionMentionsPrompt,
  sessionMentionToken,
  splitSessionMentionsPrompt,
  toBotPerspectiveHostId,
  type BotSessionMentionCandidate,
  type SessionMentionRef,
} from './bot-session-mentions'

function makeCandidate(
  overrides: Partial<BotSessionMentionCandidate> = {},
): BotSessionMentionCandidate {
  return {
    sessionId: 'sess_1',
    title: 'Fix OAuth redirect',
    origin: 'user',
    status: 'ready',
    archivedAt: null,
    scratch: false,
    updatedAt: 1_700_000_000_000,
    clientHostId: null,
    projectPath: '/Users/dev/kettu',
    projectName: 'kettu',
    platform: 'darwin',
    ...overrides,
  }
}

describe('filterGrantedBotSessions', () => {
  it('includes only unarchived user sessions inside granted projects, sorted by updatedAt desc', () => {
    const grants: BotGrant[] = [
      { kind: 'project', hostId: null, path: '/Users/dev/kettu', level: 'commands' },
    ]
    const candidates: BotSessionMentionCandidate[] = [
      makeCandidate({ sessionId: 'sess_old', title: 'Older work', updatedAt: 100 }),
      makeCandidate({
        sessionId: 'sess_new',
        title: 'Active work',
        status: 'running',
        updatedAt: 300,
      }),
      makeCandidate({
        sessionId: 'sess_other_project',
        projectPath: '/Users/dev/secret',
        projectName: 'secret',
        updatedAt: 400,
      }),
      makeCandidate({ sessionId: 'sess_archived', archivedAt: 200, updatedAt: 500 }),
      makeCandidate({ sessionId: 'sess_subagent', origin: 'subagent', updatedAt: 600 }),
      makeCandidate({ sessionId: 'sess_bot_main', origin: 'bot_main', updatedAt: 700 }),
      makeCandidate({ sessionId: 'sess_bot_work', origin: 'bot_work', updatedAt: 800 }),
      makeCandidate({ sessionId: 'sess_routine', origin: 'routine', updatedAt: 900 }),
      makeCandidate({ sessionId: 'sess_task', origin: 'task', updatedAt: 1000 }),
      makeCandidate({ sessionId: 'sess_scratch', scratch: true, updatedAt: 1100 }),
      makeCandidate({ sessionId: 'sess_prepared', prepared: true, updatedAt: 1200 }),
      makeCandidate({ sessionId: 'sess_missing', missing: true, updatedAt: 1300 }),
    ]

    const rows = filterGrantedBotSessions(candidates, {
      grants,
      botHomeHostId: null,
      excludeSessionId: null,
    })

    expect(rows.map((r) => r.sessionId)).toEqual(['sess_new', 'sess_old'])
    expect(rows[0]).toMatchObject({
      sessionId: 'sess_new',
      title: 'Active work',
      hostId: null,
      clientHostId: null,
      projectPath: '/Users/dev/kettu',
      projectName: 'kettu',
      running: true,
      needsApproval: false,
      grantLevel: 'commands',
    })
    expect(rows[1]?.running).toBe(false)
  })

  it('respects computer grants, extra-folder grants, and multi-folder projectOwnerPath', () => {
    const grants: BotGrant[] = [
      { kind: 'computer', hostId: 'host_remote_a', level: 'read' },
      { kind: 'project', hostId: null, path: '/Users/dev/workspace', level: 'write' },
      { kind: 'folder', hostId: null, path: '/Users/dev/notes', level: 'read' },
    ]
    const candidates: BotSessionMentionCandidate[] = [
      makeCandidate({
        sessionId: 'sess_remote',
        clientHostId: 'host_remote_a',
        hostName: 'Linux Box',
        projectPath: '/srv/api',
        projectName: 'api',
        platform: 'linux',
        updatedAt: 300,
      }),
      makeCandidate({
        sessionId: 'sess_multi_root',
        projectPath: '/Users/dev/workspace-extra',
        projectOwnerPath: '/Users/dev/workspace',
        projectName: 'workspace',
        updatedAt: 200,
      }),
      makeCandidate({
        sessionId: 'sess_folder',
        projectPath: '/Users/dev/notes',
        projectName: 'notes',
        updatedAt: 100,
      }),
      makeCandidate({
        sessionId: 'sess_remote_scratch',
        clientHostId: 'host_remote_a',
        scratch: true,
        projectPath: '/tmp/scratch',
        platform: 'linux',
        updatedAt: 500,
      }),
    ]

    const rows = filterGrantedBotSessions(candidates, { grants, botHomeHostId: null })
    expect(rows.map((r) => r.sessionId)).toEqual(['sess_remote', 'sess_multi_root', 'sess_folder'])
    expect(rows[0]).toMatchObject({
      hostId: 'host_remote_a',
      clientHostId: 'host_remote_a',
      hostName: 'Linux Box',
      grantLevel: 'read',
    })
    expect(rows[1]?.grantLevel).toBe('write')
    expect(rows[2]?.grantLevel).toBe('read')
  })

  it('translates host perspectives accurately for remote Bots', () => {
    // Remote Bot lives on `host_b`. From `host_b`'s view:
    // - grant.hostId === null refers to `host_b`
    // - grant.hostId === 'host_local_mac' refers to this client computer (clientHostId === null)
    const grants: BotGrant[] = [
      { kind: 'project', hostId: null, path: '/srv/bot-host-repo', level: 'full' },
      { kind: 'project', hostId: 'host_local_mac', path: '/Users/dev/kettu', level: 'read' },
    ]
    expect(toBotPerspectiveHostId('host_b', 'host_b', 'host_local_mac')).toBeNull()
    expect(toBotPerspectiveHostId(null, 'host_b', 'host_local_mac')).toBe('host_local_mac')
    expect(toBotPerspectiveHostId(null, 'host_b', null)).toBeUndefined()
    expect(toBotPerspectiveHostId('host_c', 'host_b', 'host_local_mac')).toBe('host_c')

    const candidates: BotSessionMentionCandidate[] = [
      makeCandidate({
        sessionId: 'sess_on_bot_host',
        clientHostId: 'host_b',
        hostName: 'Server B',
        projectPath: '/srv/bot-host-repo',
        projectName: 'bot-host-repo',
        platform: 'linux',
        updatedAt: 200,
      }),
      makeCandidate({
        sessionId: 'sess_on_mac',
        clientHostId: null,
        hostName: 'This Mac',
        projectPath: '/Users/dev/kettu',
        projectName: 'kettu',
        platform: 'darwin',
        updatedAt: 100,
      }),
    ]

    const rows = filterGrantedBotSessions(candidates, {
      grants,
      botHomeHostId: 'host_b',
      selfHostId: 'host_local_mac',
    })

    expect(rows.map((r) => [r.sessionId, r.hostId, r.clientHostId])).toEqual([
      ['sess_on_bot_host', null, 'host_b'],
      ['sess_on_mac', 'host_local_mac', null],
    ])
  })

  it('filters by query across title, project, path, host name, and sessionId, and flags needsApproval', () => {
    const grants: BotGrant[] = [{ kind: 'computer', hostId: null, level: 'commands' }]
    const candidates: BotSessionMentionCandidate[] = [
      makeCandidate({
        sessionId: 'sess_alpha',
        title: 'Refactor auth middleware',
        projectPath: '/Users/dev/backend',
        projectName: 'backend',
        permissionCount: 1,
        updatedAt: 200,
      }),
      makeCandidate({
        sessionId: 'sess_beta',
        title: null,
        projectPath: '/Users/dev/frontend',
        projectName: 'frontend',
        updatedAt: 100,
      }),
    ]

    const byTitle = filterGrantedBotSessions(candidates, {
      grants,
      botHomeHostId: null,
      query: 'auth',
    })
    expect(byTitle).toHaveLength(1)
    expect(byTitle[0]).toMatchObject({
      sessionId: 'sess_alpha',
      needsApproval: true,
    })

    const byProject = filterGrantedBotSessions(candidates, {
      grants,
      botHomeHostId: null,
      query: 'frontend',
      untitledLabel: 'Untitled',
    })
    expect(byProject).toHaveLength(1)
    expect(byProject[0]?.title).toBe('Untitled')

    const byId = filterGrantedBotSessions(candidates, {
      grants,
      botHomeHostId: null,
      query: 'sess_beta',
    })
    expect(byId.map((r) => r.sessionId)).toEqual(['sess_beta'])
  })

  it('returns empty list when the Bot has no grants', () => {
    const rows = filterGrantedBotSessions([makeCandidate()], {
      grants: [],
      botHomeHostId: null,
    })
    expect(rows).toEqual([])
  })
})

describe('session mention tokens, serialization, and parsing', () => {
  const localRef: SessionMentionRef = {
    kind: 'session',
    id: 's1',
    sessionId: 'sess_01abc',
    hostId: null,
    projectPath: '/Users/dev/kettu',
    projectName: 'kettu',
    title: 'Fix [OAuth] redirect',
  }
  const remoteRef: SessionMentionRef = {
    kind: 'session',
    id: 's2',
    sessionId: 'sess_02xyz',
    hostId: 'deadbeef00112233445566778899aabb',
    hostName: 'Linux Server',
    projectPath: '/srv/app',
    projectName: 'app',
    title: 'Run CI checks',
  }

  it('validates SessionMentionRef records strictly', () => {
    expect(isSessionMentionRef(localRef)).toBe(true)
    expect(isSessionMentionRef(remoteRef)).toBe(true)
    expect(isSessionMentionRef({ ...localRef, kind: 'file' })).toBe(false)
    expect(isSessionMentionRef({ ...localRef, id: 'bad id!' })).toBe(false)
    expect(isSessionMentionRef({ ...localRef, sessionId: '  ' })).toBe(false)
  })

  it('finds inline tokens and deduplicates referenced sessions in order', () => {
    const text = `Check ${sessionMentionToken('s1')} then sync ${sessionMentionToken('s2')} and ${sessionMentionToken('s1')}`
    const byId = new Map([
      ['s1', localRef],
      ['s2', remoteRef],
    ])
    const tokens = findSessionMentionTokens(text, (id) => byId.get(id) ?? null)
    expect(tokens).toHaveLength(3)
    expect(tokens[0]?.label).toBe('Fix [OAuth] redirect')

    const referenced = referencedSessionMentions(text, [localRef, remoteRef])
    expect(referenced.map((r) => r.sessionId)).toEqual(['sess_01abc', 'sess_02xyz'])
  })

  it('round-trips a single local session reference cleanly', () => {
    const draft = `请帮我跟进 ${sessionMentionToken('s1')} 的修复进度`
    const serialized = serializeSessionMentionsPrompt(draft, [localRef])

    expect(serialized).toContain('请帮我跟进 "Fix [OAuth] redirect" 的修复进度')
    expect(serialized).toContain('`sessionId`: `sess_01abc`')
    expect(serialized).toContain('`project`: `/Users/dev/kettu`')
    expect(serialized).not.toContain('`host`:')

    const parsed = splitSessionMentionsPrompt(serialized)
    expect(parsed).toEqual({
      text: '请帮我跟进 "Fix [OAuth] redirect" 的修复进度',
      sessions: [
        {
          kind: 'session',
          sessionId: 'sess_01abc',
          hostId: null,
          projectPath: '/Users/dev/kettu',
          projectName: 'kettu',
          title: 'Fix [OAuth] redirect',
        },
      ],
    })
  })

  it('round-trips multiple sessions including remote host metadata and deduplicates repeats', () => {
    const draft = `Compare ${sessionMentionToken('s1')}, ${sessionMentionToken('s2')}, and ${sessionMentionToken('s1')}`
    const serialized = serializeSessionMentionsPrompt(draft, [localRef, remoteRef])

    expect(serialized).toContain('Referenced project sessions (use `get_session`')
    expect(serialized).toContain('`host`: `deadbeef00112233445566778899aabb`')
    expect(serialized).toContain('`hostName`: `Linux Server`')

    const parsed = splitSessionMentionsPrompt(serialized)
    expect(parsed).not.toBeNull()
    expect(parsed?.text).toBe(
      'Compare "Fix [OAuth] redirect", "Run CI checks", and "Fix [OAuth] redirect"',
    )
    expect(parsed?.sessions).toEqual([
      {
        kind: 'session',
        sessionId: 'sess_01abc',
        hostId: null,
        projectPath: '/Users/dev/kettu',
        projectName: 'kettu',
        title: 'Fix [OAuth] redirect',
      },
      {
        kind: 'session',
        sessionId: 'sess_02xyz',
        hostId: 'deadbeef00112233445566778899aabb',
        hostName: 'Linux Server',
        projectPath: '/srv/app',
        projectName: 'app',
        title: 'Run CI checks',
      },
    ])
  })

  it('leaves text verbatim without tokens and returns null for malformed blocks', () => {
    expect(serializeSessionMentionsPrompt('plain message', [localRef])).toBe('plain message')
    expect(splitSessionMentionsPrompt('plain message')).toBeNull()
    expect(
      splitSessionMentionsPrompt(
        'hello\n\nReferenced project session (use `get_session`, `read_session_history`, or `send_message` with exact `id`):\n- malformed',
      ),
    ).toBeNull()
  })

  it('resolves granted remote project sessions in remote Bot blank main and sub-chat composers', () => {
    const HOST_REMOTE = '11223344556677889900aabbccddeeff'
    const remoteBotKey = `kettu-host:${HOST_REMOTE}:bot-alpha1`
    const botsById: Record<string, { id: string; grants: BotGrant[] }> = {
      [remoteBotKey]: {
        id: remoteBotKey,
        grants: [{ kind: 'project', hostId: null, path: '/srv/remote-app', level: 'commands' }],
      },
    }
    const candidates: BotSessionMentionCandidate[] = [
      makeCandidate({
        sessionId: 'sess_remote_granted',
        title: 'Deploy staging',
        clientHostId: HOST_REMOTE,
        hostName: 'Remote Linux',
        projectPath: '/srv/remote-app',
        projectName: 'remote-app',
        platform: 'linux',
        updatedAt: 500,
      }),
      makeCandidate({
        sessionId: 'sess_local_ungranted',
        title: 'Local scratch',
        clientHostId: null,
        projectPath: '/Users/dev/kettu',
        projectName: 'kettu',
        platform: 'darwin',
        updatedAt: 900,
      }),
    ]

    const mainTarget = resolveBotEmptyComposerTarget({
      botId: remoteBotKey,
      chatId: 'chat-main',
      isMain: true,
      hostId: HOST_REMOTE,
    })
    const subTarget = resolveBotEmptyComposerTarget({
      botId: remoteBotKey,
      chatId: 'chat-sub7',
      isMain: false,
      hostId: HOST_REMOTE,
    })

    for (const activeBotId of [
      resolvePromptBoxBotId({ botId: mainTarget.botId, draft: mainTarget.draft }),
      resolvePromptBoxBotId({ draft: mainTarget.draft }),
      resolvePromptBoxBotId({ botId: subTarget.botId, draft: subTarget.draft }),
      resolvePromptBoxBotId({ draft: subTarget.draft }),
    ]) {
      const bot = activeBotId ? (botsById[activeBotId] ?? null) : null
      expect(bot?.id).toBe(remoteBotKey)
      const rows = filterGrantedBotSessions(candidates, {
        grants: bot!.grants,
        botHomeHostId: HOST_REMOTE,
        excludeSessionId: null,
      })
      expect(rows.map((r) => r.sessionId)).toEqual(['sess_remote_granted'])
      expect(rows[0]).toMatchObject({
        sessionId: 'sess_remote_granted',
        hostId: null,
        clientHostId: HOST_REMOTE,
        projectPath: '/srv/remote-app',
      })
    }
  })
})
