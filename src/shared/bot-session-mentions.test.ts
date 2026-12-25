import { describe, expect, it } from 'vitest'
import type { BotGrant } from './bots'
import { resolveBotEmptyComposerTarget, resolvePromptBoxBotId } from './sidebar-drafts'
import {
  appendSessionMentionTokens,
  botGrantForSessionCandidate,
  filterGrantedBotSessions,
  filterMentionableSessions,
  findSessionMentionTokens,
  isMentionableRegularCandidate,
  isSessionMentionRef,
  rebaseSessionMentions,
  referencedSessionMentions,
  resolveParentSession,
  restoreSessionMentionTokens,
  restoreWithheldSessionMentions,
  serializeSessionMentionsPrompt,
  sessionMentionToken,
  splitSessionMentionsPrompt,
  toClientHostId,
  toComposerHostId,
  withholdSessionMentions,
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
    const onHostB = { composerHostId: 'host_b', selfHostId: 'host_local_mac' }
    expect(toComposerHostId('host_b', onHostB)).toBeNull()
    expect(toComposerHostId(null, onHostB)).toBe('host_local_mac')
    expect(toComposerHostId(null, { ...onHostB, selfHostId: null })).toBeUndefined()
    expect(toComposerHostId('host_c', onHostB)).toBe('host_c')
    for (const clientHostId of [null, 'host_b', 'host_c']) {
      expect(toClientHostId(toComposerHostId(clientHostId, onHostB)!, onHostB)).toBe(clientHostId)
    }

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

    expect(serialized).toContain(
      'Referenced sessions (the user picked these; read them with get_session / read_session_history and message them with send_message, using the exact id):',
    )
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

  it('serializes status, omits deleted sessions, parses legacy headers, and restores inline tokens', () => {
    const withStatus: SessionMentionRef = {
      ...localRef,
      status: 'running',
    }
    const deletedRef: SessionMentionRef = {
      ...remoteRef,
      id: 's_del',
      sessionId: 'sess_deleted',
      title: 'Gone session',
    }
    const draft = `Review ${sessionMentionToken('s1')} and ${sessionMentionToken('s_del')}`
    const serialized = serializeSessionMentionsPrompt(draft, [withStatus, deletedRef], {
      omitSessionIds: new Set(['sess_deleted']),
    })

    expect(serialized).toContain('`status`: `running`')
    expect(serialized).not.toContain('sess_deleted')
    expect(serialized).not.toContain('Gone session')

    const parsed = splitSessionMentionsPrompt(serialized)
    expect(parsed?.sessions).toEqual([
      {
        kind: 'session',
        sessionId: 'sess_01abc',
        hostId: null,
        projectPath: '/Users/dev/kettu',
        projectName: 'kettu',
        title: 'Fix [OAuth] redirect',
        status: 'running',
      },
    ])

    const restored = restoreSessionMentionTokens(
      parsed!.text,
      parsed!.sessions,
      { composerHostId: null, selfHostId: null },
      'r',
    )
    expect(restored.text).toBe('Review [[session:r0]] and')
    expect(restored.unplaced).toEqual([])
    expect(restored.refs[0]).toMatchObject({
      id: 'r0',
      sessionId: 'sess_01abc',
      status: 'running',
    })

    // Backwards-compatible parsing of legacy single & plural headers without status.
    const legacySingle = [
      'Check "Legacy one"',
      '',
      'Referenced project session (use `get_session`, `read_session_history`, or `send_message` with exact `id`):',
      '- [Legacy one](kettu://session/sess_leg1) (`sessionId`: `sess_leg1`, `project`: `/Users/dev/kettu`)',
    ].join('\n')
    expect(splitSessionMentionsPrompt(legacySingle)).toEqual({
      text: 'Check "Legacy one"',
      sessions: [
        {
          kind: 'session',
          sessionId: 'sess_leg1',
          hostId: null,
          projectPath: '/Users/dev/kettu',
          projectName: 'kettu',
          title: 'Legacy one',
        },
      ],
    })

    const legacyPlural = [
      'Check "Legacy one" and "Legacy two"',
      '',
      'Referenced project sessions (use `get_session`, `read_session_history`, or `send_message` with exact `id`):',
      '- [Legacy one](kettu://session/sess_leg1) (`sessionId`: `sess_leg1`, `project`: `/Users/dev/kettu`)',
      '- [Legacy two](kettu://session/sess_leg2) (`sessionId`: `sess_leg2`, `project`: `/srv/app`, `host`: `h1`, `hostName`: `Box`)',
    ].join('\n')
    expect(splitSessionMentionsPrompt(legacyPlural)?.sessions.map((s) => s.sessionId)).toEqual([
      'sess_leg1',
      'sess_leg2',
    ])
  })
})

describe('session mentions across hosts and equal titles', () => {
  const onHostA = { composerHostId: 'host_a', selfHostId: 'host_self' }
  const candidates = [
    makeCandidate({ sessionId: 'sess_local', clientHostId: null, updatedAt: 3 }),
    makeCandidate({ sessionId: 'sess_a', clientHostId: 'host_a', updatedAt: 2 }),
    makeCandidate({ sessionId: 'sess_c', clientHostId: 'host_c', updatedAt: 1 }),
  ]
  const asRef = (
    id: string,
    sessionId: string,
    hostId: string | null,
    clientHostId: string | null,
    title = sessionId,
  ): SessionMentionRef => ({
    kind: 'session',
    id,
    sessionId,
    hostId,
    clientHostId,
    projectPath: '/srv/app',
    projectName: 'app',
    title,
  })

  it('names hosts as the remote composer host does and restores them as this window does', () => {
    const { all } = filterMentionableSessions(candidates, {
      currentHostId: 'host_a',
      selfHostId: 'host_self',
    })
    expect(all.map((row) => [row.sessionId, row.hostId, row.clientHostId])).toEqual([
      ['sess_local', 'host_self', null],
      ['sess_a', null, 'host_a'],
      ['sess_c', 'host_c', 'host_c'],
    ])

    const refs = all.map((row, i) => asRef(`s${i}`, row.sessionId, row.hostId, row.clientHostId))
    const sent = serializeSessionMentionsPrompt(
      refs.map((ref) => sessionMentionToken(ref.id)).join(' '),
      refs,
    )
    const parsed = splitSessionMentionsPrompt(sent)!
    const restored = restoreSessionMentionTokens(parsed.text, parsed.sessions, onHostA)
    expect(restored.refs.map((ref) => [ref.sessionId, ref.hostId, ref.clientHostId])).toEqual([
      ['sess_local', 'host_self', null],
      ['sess_a', null, 'host_a'],
      ['sess_c', 'host_c', 'host_c'],
    ])
  })

  it('leaves this computer out of a remote composer while its identity is unknown', () => {
    const { all } = filterMentionableSessions(candidates, { currentHostId: 'host_a' })
    expect(all.map((row) => row.sessionId)).toEqual(['sess_a', 'sess_c'])
  })

  it('rebases a draft moved to another host and turns unaddressable references into text', () => {
    const local = { composerHostId: null, selfHostId: 'host_self' }
    const refs = [asRef('s1', 'sess_local', null, null), asRef('s2', 'sess_a', 'host_a', 'host_a')]
    const text = '[[session:s1]] and [[session:s2]]'
    expect(rebaseSessionMentions(text, refs, local, onHostA)).toEqual({
      text,
      refs: [
        { ...refs[0], hostId: 'host_self' },
        { ...refs[1], hostId: null },
      ],
    })
    expect(
      rebaseSessionMentions(text, refs, local, { composerHostId: 'host_a', selfHostId: null }),
    ).toEqual({
      text: '"sess_local" and [[session:s2]]',
      refs: [{ ...refs[1], hostId: null }],
    })
  })

  it('gives each session of an equal title its own chip and keeps the ones without a place', () => {
    const here = { composerHostId: null, selfHostId: null }
    const refs = [
      asRef('s1', 'sess_1', null, null, 'Fix build'),
      asRef('s2', 'sess_2', null, null, 'Fix build'),
    ]
    const sent = serializeSessionMentionsPrompt(
      '[[session:s1]] then [[session:s2]], not "Fix build"',
      refs,
    )
    const parsed = splitSessionMentionsPrompt(sent)!
    const restored = restoreSessionMentionTokens(parsed.text, parsed.sessions, here, 'r')
    expect(restored.text).toBe('[[session:r0]] then [[session:r1]], not "Fix build"')
    expect(restored.unplaced).toEqual([])
    expect(serializeSessionMentionsPrompt(restored.text, restored.refs)).toBe(sent)

    const edited = restoreSessionMentionTokens('see "Fix build"', parsed.sessions, here, 'r')
    expect(edited.unplaced.map((ref) => ref.sessionId)).toEqual(['sess_2'])
    const text = appendSessionMentionTokens(edited.text, edited.unplaced)
    expect(referencedSessionMentions(text, edited.refs).map((ref) => ref.sessionId)).toEqual([
      'sess_1',
      'sess_2',
    ])
  })

  it('strips kettu-host session scope when serializing mentioned sessions for wire prompts (#11158)', () => {
    const hostA = 'a'.repeat(32)
    const ref = asRef('s1', `kettu-host:${hostA}:raw-uuid-1`, hostA, hostA, 'Remote Bug')
    const sent = serializeSessionMentionsPrompt('Check [[session:s1]]', [ref])
    expect(sent).not.toContain(`kettu-host:${hostA}:`)
    expect(sent).toContain('(kettu://session/raw-uuid-1)')
    expect(sent).toContain('`sessionId`: `raw-uuid-1`')
    expect(sent).toContain(`\`host\`: \`${hostA}\``)
  })
})

describe('filterMentionableSessions (regular chats)', () => {
  it('lists what a host found for the query without matching it again (#9508)', () => {
    const candidates = [
      makeCandidate({ sessionId: 'by_branch', title: 'Old chat', archivedAt: 1 }),
      makeCandidate({ sessionId: 'unmatched', title: 'Other chat', archivedAt: 1 }),
      makeCandidate({ sessionId: 'by_title', title: 'Payments', archivedAt: 1 }),
      makeCandidate({ sessionId: 'hidden', origin: 'bot_main', archivedAt: 1 }),
    ]
    const { all } = filterMentionableSessions(candidates, {
      includeArchived: true,
      query: 'payments',
      matchedIds: new Set(['by_branch', 'hidden']),
    })
    expect(all.map((row) => row.sessionId).sort()).toEqual(['by_branch', 'by_title'])
  })

  it('filters candidates, includes no-project and project-visible bot_work, and enforces exclusions', () => {
    const candidates: BotSessionMentionCandidate[] = [
      makeCandidate({ sessionId: 'current', title: 'Current chat', updatedAt: 900 }),
      makeCandidate({ sessionId: 'proj_recent', title: 'Idle in project', updatedAt: 500 }),
      makeCandidate({
        sessionId: 'proj_running',
        title: 'Running in project',
        status: 'running',
        updatedAt: 200,
      }),
      makeCandidate({
        sessionId: 'proj_approval',
        title: 'Waiting approval',
        permissionCount: 1,
        updatedAt: 100,
      }),
      makeCandidate({
        sessionId: 'proj_bot_work_visible',
        title: 'Bot PR check',
        origin: 'bot_work',
        botWorkVisibility: 'project',
        updatedAt: 300,
      }),
      makeCandidate({
        sessionId: 'proj_bot_work_private',
        title: 'Bot private task',
        origin: 'bot_work',
        botWorkVisibility: 'bot_private',
        updatedAt: 950,
      }),
      makeCandidate({
        sessionId: 'child_session',
        title: 'Child session',
        parentId: 'proj_recent',
        parent: { title: 'Idle in  project', private: false },
        updatedAt: 450,
      }),
      makeCandidate({
        sessionId: 'bot_child',
        title: 'Child of private Bot work',
        parentId: 'proj_bot_work_private',
        parent: { title: 'Bot private task', private: true },
        updatedAt: 965,
      }),
      makeCandidate({ sessionId: 'subagent', origin: 'subagent', updatedAt: 970 }),
      makeCandidate({ sessionId: 'bot_main', origin: 'bot_main', updatedAt: 980 }),
      makeCandidate({ sessionId: 'routine', origin: 'routine', updatedAt: 990 }),
      makeCandidate({ sessionId: 'task', origin: 'task', updatedAt: 995 }),
      makeCandidate({
        sessionId: 'scratch_sess',
        title: 'Quick question',
        scratch: true,
        projectPath: '/tmp/scratch-1',
        projectName: null,
        updatedAt: 400,
      }),
      makeCandidate({
        sessionId: 'other_proj_offline',
        title: 'Build server job',
        clientHostId: 'host_build',
        hostName: 'Build Mac',
        offline: true,
        status: 'running',
        projectPath: '/srv/relay',
        projectName: 'relay',
        updatedAt: 800,
      }),
      makeCandidate({
        sessionId: 'proj_archived',
        title: 'Old archived chat',
        archivedAt: 150,
        updatedAt: 150,
      }),
    ]

    const withoutArchived = filterMentionableSessions(candidates, {
      excludeSessionId: 'current',
      currentHostId: null,
      currentProjectPath: '/Users/dev/kettu',
      currentProjectPlatform: 'darwin',
      includeArchived: false,
    })

    // Within thisProject: needs approval -> running -> most recent.
    expect(withoutArchived.thisProject.map((r) => r.sessionId)).toEqual([
      'proj_approval',
      'proj_running',
      'proj_recent',
      'child_session',
      'proj_bot_work_visible',
    ])
    expect(withoutArchived.thisProject.map((r) => r.parentTitle)).toEqual([
      undefined,
      undefined,
      undefined,
      'Idle in project',
      undefined,
    ])
    // Within other: offline session kept with offline=true (not running), scratch included.
    expect(withoutArchived.other.map((r) => r.sessionId)).toEqual([
      'other_proj_offline',
      'scratch_sess',
    ])
    expect(withoutArchived.other[0]).toMatchObject({
      sessionId: 'other_proj_offline',
      offline: true,
      running: false,
      needsApproval: false,
      hostName: 'Build Mac',
    })
    expect(withoutArchived.other[1]).toMatchObject({
      sessionId: 'scratch_sess',
      scratch: true,
      projectPath: '',
      projectName: 'No project',
    })

    // Toggling includeArchived surfaces archived sessions with archived: true.
    const withArchived = filterMentionableSessions(candidates, {
      excludeSessionId: 'current',
      currentHostId: null,
      currentProjectPath: '/Users/dev/kettu',
      currentProjectPlatform: 'darwin',
      includeArchived: true,
    })
    expect(withArchived.thisProject.map((r) => r.sessionId)).toContain('proj_archived')
    expect(withArchived.thisProject.find((r) => r.sessionId === 'proj_archived')?.archived).toBe(
      true,
    )

    // Typing filters by title and project name, keeping thisProject first.
    const queried = filterMentionableSessions(candidates, {
      excludeSessionId: 'current',
      currentHostId: null,
      currentProjectPath: '/Users/dev/kettu',
      currentProjectPlatform: 'darwin',
      query: 'relay',
    })
    expect(queried.all.map((r) => r.sessionId)).toEqual(['other_proj_offline'])

    // No project selected (New session without project) places everything in `other`.
    const noProj = filterMentionableSessions(candidates, {
      excludeSessionId: null,
      currentHostId: null,
      currentProjectPath: null,
    })
    expect(noProj.thisProject).toEqual([])
    expect(noProj.other.length).toBeGreaterThan(0)
  })

  it('checks single-candidate eligibility for regular and Bot grant helpers', () => {
    expect(isMentionableRegularCandidate(makeCandidate({ origin: 'user', parentId: null }))).toBe(
      true,
    )
    expect(
      isMentionableRegularCandidate(makeCandidate({ origin: 'user', parentId: 'parent_1' })),
    ).toBe(false)
    const child = (overrides: Partial<BotSessionMentionCandidate>) =>
      makeCandidate({
        parentId: 'parent_1',
        parent: { title: 'Parent', private: false },
        ...overrides,
      })
    expect(isMentionableRegularCandidate(child({}))).toBe(true)
    expect(isMentionableRegularCandidate(child({}), { excludeSessionId: 'sess_1' })).toBe(false)
    expect(isMentionableRegularCandidate(child({ archivedAt: 1 }))).toBe(false)
    expect(isMentionableRegularCandidate(child({ archivedAt: 1 }), { includeArchived: true })).toBe(
      true,
    )
    expect(isMentionableRegularCandidate(child({ origin: 'subagent' }))).toBe(false)
    expect(
      isMentionableRegularCandidate(
        makeCandidate({ origin: 'bot_work', botWorkVisibility: 'project' }),
      ),
    ).toBe(true)
    expect(
      isMentionableRegularCandidate(
        makeCandidate({ origin: 'bot_work', botWorkVisibility: 'bot_private' }),
      ),
    ).toBe(false)

    const grants: BotGrant[] = [
      { kind: 'project', hostId: null, path: '/Users/dev/kettu', level: 'read' },
    ]
    expect(
      botGrantForSessionCandidate(makeCandidate({ projectPath: '/Users/dev/kettu' }), {
        grants,
        botHomeHostId: null,
      }),
    ).toEqual({ hostId: null, grantLevel: 'read' })
    expect(
      botGrantForSessionCandidate(makeCandidate({ projectPath: '/Users/dev/cloud' }), {
        grants,
        botHomeHostId: null,
      }),
    ).toBeNull()
  })
})

describe('resolveParentSession', () => {
  type Known = { title: string; parentId: string | null; origin: 'user' | 'bot_main' | 'bot_work' }
  const known: Record<string, Known> = {
    top: { title: 'Top', parentId: null, origin: 'user' },
    nested: { title: 'Nested', parentId: 'top', origin: 'user' },
    chat: { title: 'Bot chat', parentId: null, origin: 'bot_main' },
    shownWork: { title: 'Shown work', parentId: 'chat', origin: 'bot_work' },
    privateWork: { title: 'Private work', parentId: 'chat', origin: 'bot_work' },
    underPrivate: { title: 'Under private', parentId: 'privateWork', origin: 'user' },
    orphan: { title: 'Orphan', parentId: 'gone', origin: 'user' },
    loop: { title: 'Loop', parentId: 'loop', origin: 'user' },
  }
  const parentOf = (parentId: string | null) =>
    resolveParentSession(
      { parentId },
      (id) => known[id],
      (work) => work.title === 'Shown work',
    )

  it('keeps sub-sessions of what a Bot holds private, at any depth, out of reach', () => {
    expect(parentOf(null)).toBeNull()
    expect(parentOf('top')).toEqual({ title: 'Top', private: false })
    expect(parentOf('nested')).toEqual({ title: 'Nested', private: false })
    expect(parentOf('shownWork')).toEqual({ title: 'Shown work', private: false })
    expect(parentOf('chat')?.private).toBe(true)
    expect(parentOf('privateWork')?.private).toBe(true)
    expect(parentOf('underPrivate')?.private).toBe(true)
  })

  it('counts an ancestor it cannot find as private', () => {
    expect(parentOf('gone')).toEqual({ title: null, private: true })
    expect(parentOf('orphan')?.private).toBe(true)
    expect(parentOf('loop')?.private).toBe(true)
  })
})

describe('withheld session references', () => {
  const ref = (id: string): SessionMentionRef => ({
    kind: 'session',
    id,
    sessionId: `sess_${id}`,
    hostId: null,
    projectPath: '/Users/dev/kettu',
    projectName: 'kettu',
    title: `Title ${id}`,
  })
  const refs = [ref('a'), ref('b')]
  const text = 'Compare [[session:a]] with [[session:b]] today'
  const withholdB = () => withholdSessionMentions(text, refs, (item) => item.id === 'b')

  it('removes only the withheld tokens and puts them back exactly', () => {
    const out = withholdB()
    expect(out.text).toBe('Compare [[session:a]] with  today')
    expect(out.refs).toEqual([refs[0]])
    expect(restoreWithheldSessionMentions(out.text, out.refs, out.withheld!)).toEqual({
      text,
      refs,
    })
    expect(withholdSessionMentions(text, refs, () => false)).toEqual({ text, refs, withheld: null })
  })

  it('keeps edits made around the withheld places', () => {
    const { refs: kept, withheld } = withholdB()
    const restore = (edited: string) => restoreWithheldSessionMentions(edited, kept, withheld!).text
    expect(restore('Please compare [[session:a]] with  today')).toBe(
      'Please compare [[session:a]] with [[session:b]] today',
    )
    expect(restore('Compare [[session:a]] with  today and tomorrow')).toBe(
      'Compare [[session:a]] with [[session:b]] today and tomorrow',
    )
    expect(restore('')).toBe('')
  })

  it('restores a draft that held nothing but references', () => {
    const out = withholdSessionMentions('[[session:a]] [[session:b]]', refs, () => true)
    expect(out.text).toBe(' ')
    expect(restoreWithheldSessionMentions('', [], out.withheld!).text).toBe(
      '[[session:a]][[session:b]]',
    )
  })
})
