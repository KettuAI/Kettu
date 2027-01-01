import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent, SessionSummary } from '@shared/agent-host'
import type { PendingRequest } from '@shared/pending-requests'
import type { LimitView } from '@shared/plan-limits'
import { AgentHost } from '../agent-host/host'
import { LiveActivityReport } from '../agent-host/live-activity'
import { IslandBridge, type HelperProcess } from './island/bridge'
import { ISLAND_HOST_EVENTS } from './island/host-feed'
import { DISPLAY_FEATURE, ISLAND_PROTOCOL } from './island/protocol'
import {
  basenameOnly,
  buildIslandSnapshot,
  buildOfflineSnapshot,
  ISLAND_SNAPSHOT_VERSION,
  islandSnapshotPath,
  IslandSnapshotWriter,
  semanticSnapshotKey,
  type IslandSnapshot,
  type SnapshotHostInput,
} from './island/snapshot'

const NOW = 1_797_060_000_000

function makeSession(
  overrides: Partial<SessionSummary> & Pick<SessionSummary, 'id' | 'agentId'>,
): SessionSummary {
  return {
    projectPath: '/Users/alice/work/my-project',
    scratch: false,
    title: 'Sensitive title with secret sk-live-1234567890abcd and alice@example.com',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: NOW - 300_000,
    updatedAt: NOW - 60_000,
    parentId: null,
    origin: 'user',
    routine: null,
    description: 'Internal private description',
    missing: false,
    branch: 'main',
    pr: null,
    cache: null,
    model: 'gemini-4-neon',
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    turnStartedAt: NOW - 200_000,
    plan: null,
    activity: null,
    phase: null,
    ...overrides,
  }
}

function makeHostInput(
  overrides: Partial<SnapshotHostInput> & Pick<SnapshotHostInput, 'id' | 'name' | 'platform'>,
): SnapshotHostInput {
  return {
    online: true,
    sessions: new Map(),
    requests: new Map(),
    tasks: new Map(),
    ...overrides,
  }
}

describe('buildIslandSnapshot', () => {
  it.each([
    ['Review https://github.com/org/repo/pull/123', 'Review https://github.com/org/repo/pull/123'],
    ['Debug http://localhost:3000', 'Debug http://localhost:3000'],
    ['Debug http://localhost:3000/api/v1', 'Debug http://localhost:3000/api/v1'],
    ['看https://example.com和/Users/alice/.env', '看https://example.com和'],
    ['See (https://a.com),/Users/alice/.env', 'See (https://a.com),'],
    ['See https://a.com;C:\\Users\\alice\\secret.txt', 'See https://a.com;'],
    ['See https://a.com/test),/home/alice/key', 'See https://a.com/test),'],
    ['See https://a.com;~/private/file', 'See https://a.com;'],
    ['https://example.com/a;v=1/b', 'https://example.com/a;v=1/b'],
    ['https://example.com/文档/指南', 'https://example.com/文档/指南'],
    ['https://example.com/文档/指南/首页', 'https://example.com/文档/指南/首页'],
    ['Run `cat /Users/alice/.env` and verify', 'Run `cat ` and verify'],
    ['Run `cat /Users/alice/.env`now', 'Run `cat `now'],
    ['Run `cat C:\\data\\key`now', 'Run `cat `now'],
    ['Run `cat ~/private/key`now', 'Run `cat `now'],
    ['Run `cat \\\\host\\share\\key`now', 'Run `cat `now'],
    ['See `https://a.com`/home/bob/key', 'See `https://a.com`'],
    ['Fix regex:\\d+ parsing', 'Fix regex:\\d+ parsing'],
    ['修复C:\\Users\\alice\\secret.txt', '修复'],
    ['https://a.com/login?next=/admin/users', 'https://a.com/login?next=/admin/users'],
    ['https://zh.wikipedia.org/wiki/中文/a/b', 'https://zh.wikipedia.org/wiki/中文/a/b'],
    ['https://example.org/?p=~/a', 'https://example.org/?p=~/a'],
    ['"https://a.com/?p=/a/b" and /home/a/key', '"https://a.com/?p=/a/b" and'],
    ['http://a.com/?next=C:/a/b', 'http://a.com/?next=C:/a/b'],
    ['Fix @/components/foo and "/compact"', 'Fix @/components/foo and "/compact"'],
    ['Fix "C:\\Users\\alice\\Private Project\\payroll.csv"', 'Fix'],
    ['Fix "/Users/alice/Private Project/payroll.csv"', 'Fix'],
    ["Check '~/Private Project/a.ts' today", 'Check today'],
    ["Check 'file:///Users/alice/Private Project/key'", 'Check'],
    ['Fix "/Private Project/path" and /compact', 'Fix and /compact'],
    ['Fix "/Bob\'s Files/payroll.csv" now', 'Fix now'],
    ['Fix "/compact" then "/Users/a b/key"', 'Fix "/compact" then'],
    ['Fix "$HOME"/a/b and "/Users/alice/Private Project/payroll.csv"', 'Fix "$HOME" and'],
    ['Fix "a"/b/c and "~/Private Project/payroll.csv"', 'Fix "a" and'],
    ['Open"/Users/alice/a.ts"/home/bob/secret.txt', 'Open'],
    ['Open"/Users/alice/a.ts"~/Private/key', 'Open'],
    ['Fix "$HOME"/src/app.ts in "README.md"', 'Fix "$HOME" in "README.md"'],
    ['Bot\'s "/Users/alice/Private Project/a.ts"', "Bot's"],
    ["Don't open '/Users/alice/Private Project/a.ts'", "Don't open"],
    ["Fix café's '/Users/alice/Private Project/payroll.csv'", "Fix café's"],
    ["Fix (Bot)'s '/Users/alice/Private Project/payroll.csv'", "Fix (Bot)'s"],
    ['Fix "See \'/Users/alice/Private Project/payroll.csv\'"', 'Fix "See "'],
    ['Fix 15" monitor "/Users/alice/Private Project/payroll.csv"', 'Fix 15" monitor'],
    ['Fix 15" and 17" monitors "/Users/alice/Private Project/key"', 'Fix 15" and 17" monitors'],
    ['Fix "See `~/Private Project/key` now"', 'Fix "See now"'],
    ['Fix `foo`/src/app.ts and "/home/bob/Secret Files/key"', 'Fix `foo` and'],
    ['Fix "/compact" and "/home/bob/Secret Files/key"', 'Fix "/compact" and'],
    ['Fix "/Users/alice/Private Project/key"/home/bob/secret', 'Fix'],
    ["Don't: open '/Users/alice/Private Project/payroll.csv'", "Don't: open"],
    ["Let's: check 'C:\\Users\\alice\\Private Project\\secret.env'", "Let's: check"],
    ['Fix `/Users/alice/Private Project/payroll.csv`', 'Fix'],
    ['Fix `foo`', 'Fix `foo`'],
    ['Open `~/Private Project/key`now', 'Open now'],
    ["Users' files '/Users/alice/Private Project/a.ts'", "Users' files"],
    ["Open'/Users/alice/Private Project/a.ts'~/secrets/key", 'Open'],
    ['Open"/Users/alice/a.ts" "/home/bob/secret.txt" now', 'Open now'],
    ["Fix 'a'/b/c and '~/Private Project/payroll.csv'", "Fix 'a' and"],
    ['Open"/Users/alice/file"today', 'Open today'],
    ['Open"/Users/alice/file""README.md"', 'Open "README.md"'],
    ['Fix "a"/b/c"README.md"', 'Fix "a" "README.md"'],
    ['Open\\\\server\\share\\secret"README.md"', 'Open "README.md"'],
    ['Fix "/a/b\nkeep this line"', 'Fix " keep this line"'],
    ['Fix "/a/b\tkeep this text"', 'Fix " keep this text"'],
    ['Fix https://a.com/?p=~/a and 修复/Users/bob/key', 'Fix https://a.com/?p=~/a and 修复'],
    ['Check ssh://host/user/repo /compact', 'Check ssh://host/user/repo /compact'],
    ['Error:/Users/alice/.env', 'Error:'],
    ['cwd:/home/bob/secret', 'cwd:'],
    ['Open //Users/alice/.env', 'Open'],
    ['Open file:/Users/alice/secret.txt', 'Open'],
    ['Open link_file:///Users/alice/secret.txt', 'Open link_'],
    ['打开file:///Users/alice/secret.txt', '打开'],
    ['Dockerfile:/app profile:/settings', 'Dockerfile:/app profile:/settings'],
    ['Open "\\\\fileserver\\confidential\\Private Project\\payroll.csv"', 'Open'],
    ['Open (\\\\server\\share\\file), [\\\\server\\share\\file];', 'Open (), [];'],
    ['Open <\\\\server\\share\\file>|keep', 'Open < >|keep'],
    ['Open \\\\server\\share\\file|keep', 'Open |keep'],
    ["Open '\\\\file server\\Private Share\\tax.csv' now", 'Open now'],
    ['Open ~\\Documents\\private.csv', 'Open'],
    ['Open "~\\Private Project\\payroll.csv"', 'Open'],
    ['See https://example.org/~/docs/guide', 'See https://example.org/~/docs/guide'],
    ['/compact /plan /swarm /api Fix (/swarm)', '/compact /plan /swarm /api Fix (/swarm)'],
    ['Use openai/gpt-5.4 and org/team/repo', 'Use openai/gpt-5.4 and org/team/repo'],
    ['Open file:///Users/alice/secret/a.ts', 'Open'],
    ['Open file:///C:/Users/alice/secret/a.ts', 'Open'],
    ['Open (FILE://server/repo(old)/secret.txt), /compact', 'Open (), /compact'],
    ['Fix C:\\Users\\alice\\repo(old)\\confidential\\payroll.csv', 'Fix'],
    ['Fix ~/repo(old)/confidential/secret.txt', 'Fix'],
    ['Fix /home/alice/repo(old)-x/secret.txt', 'Fix'],
    ['Fix (/Users/alice/.env)', 'Fix ()'],
    ['Fix (/repo(old)/secret.txt), [~/a,b;c]/secret];', 'Fix (), [];'],
    ['Fix [C:/a,b;c]/repo(old)/secret.txt];', 'Fix [];'],
    ['file_C:\\Users\\alice\\secret.txt, [C:/Users/me/key];', 'file_, [];'],
    ['Copy (D:\\data\\file.txt) to C:/temp/file.txt;', 'Copy () to ;'],
    ['Check ~/file, (~/secrets/key); 检查~/secrets/key', 'Check , (); 检查'],
    ['修复/Users/alice/.env, [/home/me/key]; (/var/log)', '修复, []; ()'],
    ['x'.repeat(120), 'x'.repeat(120)],
    ['x'.repeat(121), 'x'.repeat(119) + '…'],
    ['x'.repeat(118) + '🚀abc', 'x'.repeat(118) + '…'],
  ])('sanitizes opt-in titles without corrupting commands or links: %s', (title, expected) => {
    const session = makeSession({ id: 's', agentId: 'codex', status: 'running', title })
    const host = makeHostInput({
      id: 'paired',
      name: 'PC',
      platform: 'linux',
      sessions: new Map([[session.id, session]]),
    })
    const snapshot = buildIslandSnapshot({
      now: NOW,
      appVersion: '1',
      quotaDisplayMode: 'used',
      hosts: [host],
      includeSessionTitles: true,
    })
    expect(snapshot.activeSessions[0]?.title).toBe(expected)
  })

  it('resolves the owning Bot across hosts and only replaces its own workspace name', () => {
    const running = { agentId: 'codex', status: 'running' } as const
    const bot = { botId: 'b', role: 'work', botName: 'Saved alice@example.com' } as const
    const work = { ...running, origin: 'bot_work', bot } as const
    const local = [
      makeSession({
        ...running,
        id: 'main',
        origin: 'bot_main',
        bot: { ...bot, role: 'main' },
        projectPath: '/data/bots/b/workspace',
        title: 'Plan alice@example.com /Users/alice/project',
      }),
      makeSession({
        ...work,
        id: 'dispatch',
        bot: { ...bot, homeHostId: 'paired' },
        projectPath: '/repos/product',
        title: 'Fix sk-live-1234567890abcd',
      }),
      makeSession({
        ...work,
        id: 'missing',
        bot: { ...bot, homeHostId: 'offline' },
        projectPath: '/repos/Bots/b/workspace',
        title: 'Bearer secretvalue',
      }),
    ]
    const paired = [
      makeSession({
        ...work,
        id: 'work',
        projectPath: '  D:\\app\\Bots\\B\\Workspace\\  ',
        title: 'Review Bearer xyz987 C:\\Private\\app.ts',
      }),
      makeSession({
        ...running,
        id: 'user',
        origin: undefined,
        projectPath: '/repo/workspace',
        title: 'Build\n api_key=private ~/secret/file C:/Users/bob/doc',
      }),
    ]
    const input = {
      now: NOW,
      appVersion: '1',
      quotaDisplayMode: 'used',
      hosts: [
        makeHostInput({
          id: 'local',
          name: 'Local',
          platform: 'darwin',
          sessions: new Map(local.map((s) => [s.id, s])),
          botNames: new Map([['b', 'Local Bot /home/me/work']]),
        }),
        makeHostInput({
          id: 'paired',
          name: 'PC',
          platform: 'win32',
          sessions: new Map(paired.map((s) => [s.id, s])),
          botNames: new Map([['b', 'Remote Bot token=secret']]),
        }),
      ],
    } as const
    for (const snapshot of [
      buildIslandSnapshot(input),
      buildIslandSnapshot({ ...input, includeSessionTitles: false }),
    ]) {
      expect(snapshot.activeSessions.map((s) => s.title)).toEqual([null, null, null, null, null])
      expect(JSON.stringify(snapshot)).not.toContain('Plan')
    }
    const snapshot = buildIslandSnapshot({ ...input, includeSessionTitles: true })
    const sessions = Object.fromEntries(snapshot.activeSessions.map((s) => [s.sessionId, s]))
    expect(sessions).toMatchObject({
      main: { origin: 'bot_main', botName: 'Local Bot', project: 'Local Bot', title: 'Plan' },
      dispatch: { origin: 'bot_work', botName: 'Remote Bot', project: 'product', title: 'Fix' },
      missing: { botName: 'Saved', project: 'workspace', title: null },
      work: { botName: 'Remote Bot', project: 'Remote Bot', title: 'Review' },
      user: { origin: 'user', botName: null, project: 'workspace', title: 'Build' },
    })
  })

  it('isolates malformed paired sessions and never resolves remote references to local Bots', () => {
    const work = { agentId: 'codex', status: 'running', origin: 'bot_work' } as const
    const bot = { role: 'work', botName: 'Saved' } as const
    const sessions = [
      makeSession({ ...work, id: 'missing', bot: bot as SessionSummary['bot'] }),
      makeSession({ ...work, id: 'empty', bot: { ...bot, botId: '' }, origin: '' as never }),
      makeSession({ ...work, id: 'unknown', origin: 'unknown_kind' as never, title: 42 as never }),
      makeSession({ ...work, id: 'blank', origin: '   ' as never }),
      makeSession({
        ...work,
        id: 'badPath',
        bot: { ...bot, botId: 'b' },
        projectPath: 42 as never,
      }),
      makeSession({ ...work, id: 'nullPath', origin: 'user', projectPath: null as never }),
      makeSession({ ...work, id: 'routine', origin: 'routine' }),
      makeSession({ ...work, id: 'task', origin: 'task', title: 'Valid title' }),
      makeSession({
        ...work,
        id: 'malformed',
        title: { value: 'private' } as never,
        origin: { value: 'private' } as never,
        bot: { ...bot, botId: 42 as never, botName: { value: 'private' } as never },
      }),
      makeSession({
        ...work,
        id: 'spoofed',
        bot: { ...bot, botId: 'b', homeHostId: 'local' },
      }),
    ]
    const snapshot = buildIslandSnapshot({
      now: NOW,
      appVersion: '1',
      quotaDisplayMode: 'used',
      includeSessionTitles: true,
      hosts: [
        makeHostInput({
          id: 'local',
          name: 'Local',
          platform: 'darwin',
          botNames: new Map([['b', 'Private Local Bot']]),
        }),
        makeHostInput({
          id: 'paired',
          name: 'Paired',
          platform: 'win32',
          sessions: new Map(sessions.map((s) => [s.id, s])),
        }),
      ],
    })
    expect(Object.fromEntries(snapshot.activeSessions.map((s) => [s.sessionId, s]))).toMatchObject({
      missing: { botName: 'Saved', project: 'my-project' },
      empty: { origin: 'user', project: 'my-project' },
      unknown: { origin: 'user', title: null },
      blank: { origin: 'user' },
      badPath: { botName: 'Saved', project: '' },
      nullPath: { project: '' },
      routine: { origin: 'routine' },
      task: { origin: 'task', title: 'Valid title' },
      malformed: { origin: 'user', botName: null, project: 'my-project', title: null },
      spoofed: { botName: 'Saved', project: 'my-project' },
    })
  })

  it('excludes Bot work replies from host and total unread counts but keeps active work', () => {
    const work = { origin: 'bot_work', agentId: 'codex' } as const
    const sessions = [
      makeSession({ ...work, id: 'done', attention: 'unread' }),
      makeSession({ id: 'chat', agentId: 'codex', origin: 'bot_main', attention: 'unread' }),
      makeSession({ ...work, id: 'failed', status: 'failed', attention: 'error' }),
      makeSession({ ...work, id: 'running', status: 'running' }),
      makeSession({
        ...work,
        id: 'waiting',
        status: 'awaiting_permission',
        attention: 'permission',
        permissionCount: 1,
        directPermissionCount: 1,
      }),
    ]
    const host = makeHostInput({
      id: 'remote',
      name: 'Remote',
      platform: 'linux',
      sessions: new Map(sessions.map((s) => [s.id, s])),
    })
    const snapshot = buildIslandSnapshot({
      appVersion: '0.1.64',
      now: NOW,
      quotaDisplayMode: 'used',
      hosts: [host],
    })
    expect(snapshot.hosts[0]).toMatchObject({ unread: 1, running: 1, waiting: 1 })
    expect(snapshot.summary).toEqual({ unread: 1, running: 1, waiting: 1 })
    expect(snapshot.activeSessions.map((s) => s.sessionId)).toEqual(['waiting', 'running'])
  })

  it('aggregates local and remote hosts with accurate summary counts and activeSessions', () => {
    const localRunning = makeSession({
      id: 'sess-local-run',
      agentId: 'claude-code',
      projectPath: '/Users/alice/dev/kettu',
      model: 'claude-sonnet-4-6',
      status: 'running',
      phase: 'thinking',
      turnStartedAt: NOW - 90_000,
      updatedAt: NOW - 10_000,
      plan: {
        done: 1,
        total: 3,
        current: { index: 1, text: 'Secret step details with /Users/alice/.env' },
      },
    })
    const localUnread = makeSession({
      id: 'sess-local-unread',
      agentId: 'codex',
      projectPath: '/Users/alice/dev/kettu',
      status: 'ready',
      attention: 'unread',
    })
    const localArchived = makeSession({
      id: 'sess-local-archived',
      agentId: 'claude-code',
      status: 'running',
      archivedAt: NOW - 5_000,
    })
    const localSubagent = makeSession({
      id: 'sess-local-subagent',
      agentId: 'claude-code',
      status: 'running',
      origin: 'subagent',
      parentId: 'sess-local-run',
    })
    const localWaitingBackground = makeSession({
      id: 'sess-local-bg',
      agentId: 'antigravity',
      status: 'running',
      phase: 'waiting_background',
    })

    const winWaiting = makeSession({
      id: 'sess-win-wait',
      agentId: 'antigravity',
      projectPath: 'C:\\Users\\bob\\Projects\\my-project',
      model: 'gemini-4-neon',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
      turnStartedAt: NOW - 200_000,
      updatedAt: NOW - 5_000,
      plan: {
        done: 2,
        total: 5,
        current: { index: 2, text: 'Edit C:\\Users\\bob\\secret\\main.cpp' },
      },
    })
    const winEditRequest: PendingRequest = {
      kind: 'tool',
      entryId: 'entry-1',
      tool: {
        toolKind: 'edit',
        title: 'Edit file',
        locations: [{ path: 'C:\\Users\\bob\\Projects\\my-project\\src\\main.cpp' }],
        rawInput: 'secret file content should never appear',
      },
      permission: {
        requestId: 'req-1',
        options: [],
      },
    }

    const offlineStale = makeSession({
      id: 'sess-offline-stale',
      agentId: 'codex',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 2,
    })

    const snapshot = buildIslandSnapshot({
      appVersion: '0.1.64',
      now: NOW,
      quotaDisplayMode: 'left',
      hosts: [
        makeHostInput({
          id: 'local',
          name: 'Mac mini',
          platform: 'darwin',
          online: true,
          sessions: new Map([
            [localRunning.id, localRunning],
            [localUnread.id, localUnread],
            [localArchived.id, localArchived],
            [localSubagent.id, localSubagent],
            [localWaitingBackground.id, localWaitingBackground],
          ]),
        }),
        makeHostInput({
          id: 'host-linux',
          name: 'Linux Desktop',
          platform: 'linux',
          online: false,
          sessions: new Map([[offlineStale.id, offlineStale]]),
        }),
        makeHostInput({
          id: 'host-win',
          name: 'Windows PC',
          platform: 'win32',
          online: true,
          sessions: new Map([[winWaiting.id, winWaiting]]),
          requests: new Map([
            [winWaiting.id, { requests: [winEditRequest], askedAt: { 'entry-1': NOW - 150_000 } }],
          ]),
        }),
      ],
    })

    expect(snapshot).toEqual({
      version: ISLAND_SNAPSHOT_VERSION,
      appVersion: '0.1.64',
      updatedAt: NOW,
      quotaDisplayMode: 'left',
      summary: {
        running: 1,
        waiting: 1,
        unread: 1,
      },
      hosts: [
        {
          id: 'local',
          name: 'Mac mini',
          platform: 'darwin',
          online: true,
          running: 1,
          waiting: 0,
          unread: 1,
        },
        {
          id: 'host-linux',
          name: 'Linux Desktop',
          platform: 'linux',
          online: false,
          running: 0,
          waiting: 0,
          unread: 0,
        },
        {
          id: 'host-win',
          name: 'Windows PC',
          platform: 'win32',
          online: true,
          running: 0,
          waiting: 1,
          unread: 0,
        },
      ],
      activeSessions: [
        {
          hostId: 'host-win',
          hostName: 'Windows PC',
          sessionId: 'sess-win-wait',
          origin: 'user',
          botName: null,
          title: null,
          agentId: 'antigravity',
          model: 'gemini-4-neon',
          project: 'my-project',
          status: 'waiting',
          waitingForUser: true,
          waitingKind: 'permission',
          startedAt: NOW - 150_000,
          phase: 'tool',
          activity: 'Edit main.cpp',
          plan: { done: 2, total: 5 },
        },
        {
          hostId: 'local',
          hostName: 'Mac mini',
          sessionId: 'sess-local-run',
          origin: 'user',
          botName: null,
          title: null,
          agentId: 'claude-code',
          model: 'claude-sonnet-4-6',
          project: 'kettu',
          status: 'running',
          waitingForUser: false,
          waitingKind: null,
          startedAt: NOW - 90_000,
          phase: 'think',
          activity: 'Thinking',
          plan: { done: 1, total: 3 },
        },
      ],
    })
  })

  it('strictly sanitizes paths, emails, secrets, raw commands, and message bodies', () => {
    const execSession = makeSession({
      id: 'sess-exec',
      agentId: 'claude-code',
      projectPath: '/Users/alice/private-corp/client-portal/',
      title: 'Fix auth token sk-ant-secret1234567890 for alice@company.com',
      error: 'Error at /Users/alice/.config/secrets.json with Bearer eyJhbGciOiJIUzI1NiJ9',
      lastTurn: {
        reason: 'end_turn',
        endedAt: NOW - 1000,
        summary: 'Assistant reply body containing password=supersecret',
      },
      status: 'running',
      phase: 'execute',
      activity: {
        entryId: 'e-exec',
        toolKind: 'execute',
        title:
          'Run curl -H "Authorization: Bearer sk-live-9876543210abcd" https://api.internal?token=abc',
        detail:
          'curl -H "Authorization: Bearer sk-live-9876543210abcd" https://api.internal?token=abc',
        startedAt: NOW - 2_000,
      },
    })

    const questionSession = makeSession({
      id: 'sess-question',
      agentId: 'antigravity',
      projectPath: '\\\\fileserver\\confidential\\app-repo\\',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
    })
    const questionRequest: PendingRequest = {
      kind: 'tool',
      entryId: 'e-q',
      tool: {
        toolKind: 'other',
        title: 'AskUserQuestion',
        locations: [],
        rawInput: '{"secret":"ghp_1234567890abcdef123456"}',
      },
      permission: {
        requestId: 'req-q',
        options: [],
        questions: [
          {
            header: 'Deploy',
            question: 'Should we deploy to prod using bob@corp.internal credentials?',
            multiSelect: false,
            options: [{ label: 'Yes' }],
            allowsText: false,
            secret: false,
          },
        ],
      },
    }

    const readOutsideSession = makeSession({
      id: 'sess-read',
      agentId: 'codex',
      projectPath: '/tmp/scratch-dir',
      scratch: true,
      status: 'running',
      phase: 'read',
      activity: {
        entryId: 'e-read',
        toolKind: 'read',
        title: 'Read /Users/alice/.ssh/id_rsa',
        detail: '/Users/alice/.ssh/id_rsa',
        startedAt: NOW - 3_000,
      },
    })

    const snapshot = buildIslandSnapshot({
      appVersion: '0.1.64',
      now: NOW,
      quotaDisplayMode: 'used',
      hosts: [
        makeHostInput({
          id: 'local',
          name: 'alice@company.com MacBook',
          platform: 'darwin',
          online: true,
          sessions: new Map([
            [execSession.id, execSession],
            [questionSession.id, questionSession],
            [readOutsideSession.id, readOutsideSession],
          ]),
          requests: new Map([
            [questionSession.id, { requests: [questionRequest], askedAt: { 'e-q': NOW - 4_000 } }],
          ]),
        }),
      ],
    })

    const serialized = JSON.stringify(snapshot)

    // None of the sensitive values may appear anywhere in the output JSON.
    expect(serialized).not.toContain('/Users/alice')
    expect(serialized).not.toContain('private-corp')
    expect(serialized).not.toContain('fileserver')
    expect(serialized).not.toContain('confidential')
    expect(serialized).not.toContain('alice@company.com')
    expect(serialized).not.toContain('bob@corp.internal')
    expect(serialized).not.toContain('sk-ant-secret')
    expect(serialized).not.toContain('sk-live-')
    expect(serialized).not.toContain('ghp_123456')
    expect(serialized).not.toContain('Bearer')
    expect(serialized).not.toContain('eyJhbGciOi')
    expect(serialized).not.toContain('supersecret')
    expect(serialized).not.toContain('curl')
    expect(serialized).not.toContain('api.internal')
    expect(serialized).not.toContain('Should we deploy')
    expect(serialized).not.toContain('.ssh')

    const byId = new Map(snapshot.activeSessions.map((s) => [s.sessionId, s]))
    expect(byId.get('sess-exec')?.project).toBe('client-portal')
    expect(byId.get('sess-exec')?.activity).toBe('Run command')

    expect(byId.get('sess-question')?.project).toBe('app-repo')
    expect(byId.get('sess-question')?.waitingKind).toBe('question')
    expect(byId.get('sess-question')?.activity).toBe('Question')

    expect(byId.get('sess-read')?.project).toBe('')
    expect(byId.get('sess-read')?.activity).toBe('Read id_rsa')
    expect(snapshot.hosts[0]?.name).toBe('MacBook')
  })

  it('extracts basenameOnly safely for POSIX, Windows, UNC, and root paths', () => {
    expect(basenameOnly('/Users/alice/dev/kettu')).toBe('kettu')
    expect(basenameOnly('/Users/alice/dev/kettu/')).toBe('kettu')
    expect(basenameOnly('C:\\Users\\bob\\work\\app\\')).toBe('app')
    expect(basenameOnly('\\\\nas\\share\\project')).toBe('project')
    expect(basenameOnly('/')).toBe('')
    expect(basenameOnly('C:\\')).toBe('')
    expect(basenameOnly('')).toBe('')
  })

  it('counts waiting workflow tasks without double-counting an already-waiting step session', () => {
    const waitingStepSession = makeSession({
      id: 'sess-step',
      agentId: 'claude-code',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
    })

    const snapshot = buildIslandSnapshot({
      appVersion: '0.1.64',
      now: NOW,
      quotaDisplayMode: 'used',
      hosts: [
        makeHostInput({
          id: 'local',
          name: 'Mac mini',
          platform: 'darwin',
          online: true,
          sessions: new Map([[waitingStepSession.id, waitingStepSession]]),
          tasks: new Map([
            [
              'task-covered',
              {
                title: 'Covered task',
                asksYou: true,
                steps: [{ id: 's1', name: 'Step 1', state: 'needs_you', sessionId: 'sess-step' }],
                updatedAt: NOW - 1000,
              },
            ],
            [
              'task-review',
              {
                title: 'Review task',
                asksYou: true,
                steps: [{ id: 's2', name: 'Review', state: 'needs_you', sessionId: null }],
                updatedAt: NOW - 1000,
              },
            ],
          ]),
        }),
      ],
    })

    expect(snapshot.summary.waiting).toBe(2)
    expect(snapshot.hosts[0]?.waiting).toBe(2)
  })

  it('includes waiting_background sessions with active sub-agents in summary.running and activeSessions while excluding daemon/timer waits (#7220)', () => {
    const directRunning = makeSession({
      id: 'sess-direct',
      agentId: 'antigravity',
      projectPath: '/Users/alice/dev/kettu',
      status: 'running',
      phase: 'execute',
      turnStartedAt: NOW - 60_000,
      updatedAt: NOW - 5_000,
    })
    const waitingWithSubs = makeSession({
      id: 'sess-waiting-subs',
      agentId: 'antigravity',
      projectPath: '/Users/alice/dev/kettu',
      status: 'running',
      phase: 'waiting_background',
      turnStartedAt: null,
      updatedAt: NOW - 42_000,
      stillRunning: { commands: 0, subagents: 5, reportsBack: true },
    })
    const subagents = Array.from({ length: 5 }, (_, i) =>
      makeSession({
        id: `sub-${i + 1}`,
        agentId: 'antigravity',
        origin: 'subagent',
        parentId: 'sess-waiting-subs',
        status: 'running',
        phase: 'working',
        updatedAt: NOW - 10_000 + i * 1_000,
      }),
    )
    const waitingSwarm = makeSession({
      id: 'sess-waiting-swarm',
      agentId: 'antigravity',
      projectPath: '/Users/alice/dev/kettu',
      status: 'running',
      phase: 'waiting_background',
      turnStartedAt: null,
      updatedAt: NOW - 50_000,
      stillRunning: { commands: 0, subagents: 2, reportsBack: true },
    })
    const waitingDaemon = makeSession({
      id: 'sess-waiting-daemon',
      agentId: 'antigravity',
      status: 'running',
      phase: 'waiting_background',
      turnStartedAt: null,
      stillRunning: null,
    })
    const waitingCommand = makeSession({
      id: 'sess-waiting-cmd',
      agentId: 'antigravity',
      status: 'running',
      phase: 'waiting_background',
      turnStartedAt: null,
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
    })
    const waitingTimer = makeSession({
      id: 'sess-waiting-timer',
      agentId: 'antigravity',
      status: 'running',
      phase: 'waiting_background',
      turnStartedAt: null,
      stillRunning: { commands: 0, subagents: 0, scheduled: 1, reportsBack: true },
    })
    const waitingFinishedSub = makeSession({
      id: 'sess-waiting-finished-sub',
      agentId: 'antigravity',
      status: 'running',
      phase: 'waiting_background',
      turnStartedAt: null,
      stillRunning: null,
    })
    const finishedSub = makeSession({
      id: 'sub-finished',
      agentId: 'antigravity',
      origin: 'subagent',
      parentId: 'sess-waiting-finished-sub',
      status: 'ready',
    })

    const sessions = new Map<string, SessionSummary>(
      [
        directRunning,
        waitingWithSubs,
        ...subagents,
        waitingSwarm,
        waitingDaemon,
        waitingCommand,
        waitingTimer,
        waitingFinishedSub,
        finishedSub,
      ].map((s) => [s.id, s]),
    )

    const snapshot = buildIslandSnapshot({
      appVersion: '0.1.88',
      now: NOW,
      quotaDisplayMode: 'used',
      hosts: [
        makeHostInput({
          id: 'local',
          name: 'Mac mini',
          platform: 'darwin',
          online: true,
          sessions,
        }),
      ],
    })

    expect(snapshot.summary.running).toBe(3)
    expect(snapshot.hosts[0]?.running).toBe(3)
    expect(snapshot.activeSessions.map((s) => s.sessionId)).toEqual([
      'sess-direct',
      'sess-waiting-subs',
      'sess-waiting-swarm',
    ])

    const bgEntry = snapshot.activeSessions.find((s) => s.sessionId === 'sess-waiting-subs')
    expect(bgEntry).toMatchObject({
      status: 'running',
      waitingForUser: false,
      waitingKind: null,
      startedAt: NOW - 42_000,
      phase: 'think',
      activity: 'Waiting on background tasks',
    })

    // Once sub-agents finish and stillRunning clears, the parent drops back out of activeSessions.
    const afterSubsDone = new Map(sessions)
    afterSubsDone.set('sess-waiting-subs', {
      ...waitingWithSubs,
      stillRunning: { commands: 0, subagents: 0, scheduled: 1, reportsBack: true },
    })
    for (const sub of subagents) {
      afterSubsDone.set(sub.id, { ...sub, status: 'ready', phase: null })
    }
    const settled = buildIslandSnapshot({
      appVersion: '0.1.88',
      now: NOW + 5_000,
      quotaDisplayMode: 'used',
      hosts: [
        makeHostInput({
          id: 'local',
          name: 'Mac mini',
          platform: 'darwin',
          online: true,
          sessions: afterSubsDone,
        }),
      ],
    })
    expect(settled.summary.running).toBe(2)
    expect(settled.activeSessions.map((s) => s.sessionId)).toEqual([
      'sess-direct',
      'sess-waiting-swarm',
    ])
  })
})

describe('IslandSnapshotWriter', () => {
  let tempDir: string
  let snapshotFile: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kettu-island-snapshot-'))
    snapshotFile = islandSnapshotPath(tempDir)
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(tempDir, { recursive: true, force: true })
  })

  function sampleSnapshot(
    running: number,
    updatedAt: number,
    mode: LimitView = 'used',
  ): IslandSnapshot {
    return {
      version: ISLAND_SNAPSHOT_VERSION,
      appVersion: '0.1.64',
      updatedAt,
      quotaDisplayMode: mode,
      summary: { running, waiting: 0, unread: 0 },
      hosts: [
        {
          id: 'local',
          name: 'Mac mini',
          platform: 'darwin',
          online: true,
          running,
          waiting: 0,
          unread: 0,
        },
      ],
      activeSessions: [],
    }
  }

  it('clears titles when disabled during an in-flight titled write', async () => {
    const writer = new IslandSnapshotWriter({ filePath: snapshotFile, throttleMs: 60_000 })
    const session = makeSession({
      id: 's',
      agentId: 'codex',
      status: 'running',
      title: 'Private title',
    })
    const host = makeHostInput({
      id: 'local',
      name: 'Local',
      platform: 'darwin',
      sessions: new Map([[session.id, session]]),
    })
    const build = (includeSessionTitles: boolean) =>
      buildIslandSnapshot({
        now: NOW,
        appVersion: '1',
        quotaDisplayMode: 'used',
        hosts: [host],
        includeSessionTitles,
      })
    writer.publish(build(false))
    await writer.flush()

    const titled = build(true)
    expect(titled.activeSessions[0]?.title).toBe('Private title')
    writer.publish(titled)
    // flush starts the atomic write synchronously. Disable before yielding to the filesystem.
    const writing = writer.flush()
    writer.publish(build(false))
    await Promise.all([writing, writer.flush()])

    const saved = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
    expect(saved.activeSessions[0]?.title).toBeNull()
    writer.dispose()
  })

  it('throttles bursts at 500ms and deduplicates identical semantic payloads ignoring updatedAt', async () => {
    vi.useFakeTimers()
    const writer = new IslandSnapshotWriter({ filePath: snapshotFile, throttleMs: 500 })

    // Rapid burst within 500ms should coalesce into a single atomic write.
    writer.publish(sampleSnapshot(1, NOW))
    await vi.advanceTimersByTimeAsync(150)
    writer.publish(sampleSnapshot(2, NOW + 150))
    await vi.advanceTimersByTimeAsync(150)
    writer.publish(sampleSnapshot(3, NOW + 300))

    // Nothing written yet before the 500ms trailing window elapses.
    expect(() => readFileSync(snapshotFile, 'utf8')).toThrow()

    await vi.advanceTimersByTimeAsync(200)
    await writer.flush()

    const first = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
    expect(first.summary.running).toBe(3)
    expect(first.updatedAt).toBe(NOW + 300)

    // Publishing semantically identical state with newer updatedAt must NOT rewrite the file.
    expect(semanticSnapshotKey(sampleSnapshot(3, NOW + 300))).toBe(
      semanticSnapshotKey(sampleSnapshot(3, NOW + 99_000)),
    )
    writer.publish(sampleSnapshot(3, NOW + 99_000))
    await vi.advanceTimersByTimeAsync(1_000)
    await writer.flush()

    const afterDedup = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
    // Timestamp stayed at NOW + 300 because no redundant disk write occurred!
    expect(afterDedup.updatedAt).toBe(NOW + 300)

    // Changing state A -> B -> A within the throttle window cancels the pending write.
    writer.publish(sampleSnapshot(4, NOW + 100_000))
    await vi.advanceTimersByTimeAsync(100)
    writer.publish(sampleSnapshot(3, NOW + 100_100))
    await vi.advanceTimersByTimeAsync(1_000)
    await writer.flush()

    const afterRevert = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
    expect(afterRevert.updatedAt).toBe(NOW + 300)

    // Semantic change (quotaDisplayMode) does trigger a new write.
    writer.publish(sampleSnapshot(3, NOW + 101_000, 'left'))
    await vi.advanceTimersByTimeAsync(500)
    await writer.flush()

    const afterModeChange = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
    expect(afterModeChange.quotaDisplayMode).toBe('left')
    expect(afterModeChange.updatedAt).toBe(NOW + 101_000)

    writer.dispose()
  })

  it('creates state/ atomically with 0o600 mode on POSIX, leaves no temp files, and writes offline state on dispose', async () => {
    const writer = new IslandSnapshotWriter({ filePath: snapshotFile, throttleMs: 10 })
    writer.publish(sampleSnapshot(2, NOW))
    await writer.flush()

    const stateDir = join(tempDir, 'state')
    const entries = readdirSync(stateDir)
    expect(entries).toEqual(['island-snapshot.json'])

    if (process.platform !== 'win32') {
      expect(statSync(snapshotFile).mode & 0o777).toBe(0o600)
    }

    // Queue another online update, then immediately dispose with offline snapshot.
    writer.publish(sampleSnapshot(5, NOW + 500))
    const offline = buildOfflineSnapshot({
      appVersion: '0.1.64',
      now: NOW + 1_000,
      quotaDisplayMode: 'used',
      hosts: [
        { id: 'local', name: 'Mac mini', platform: 'darwin' },
        { id: 'host-win', name: 'Windows PC', platform: 'win32' },
      ],
    })
    writer.dispose(offline)

    // Subsequent publish or dispose calls must be ignored.
    writer.publish(sampleSnapshot(9, NOW + 2_000))
    writer.dispose(
      buildOfflineSnapshot({
        appVersion: '0.1.64',
        now: NOW + 3_000,
        quotaDisplayMode: 'left',
        hosts: [{ id: 'local', name: 'Mac mini', platform: 'darwin' }],
      }),
    )

    const final = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
    expect(final).toEqual({
      version: ISLAND_SNAPSHOT_VERSION,
      appVersion: '0.1.64',
      updatedAt: NOW + 1_000,
      quotaDisplayMode: 'used',
      summary: { running: 0, waiting: 0, unread: 0 },
      hosts: [
        {
          id: 'local',
          name: 'Mac mini',
          platform: 'darwin',
          online: false,
          running: 0,
          waiting: 0,
          unread: 0,
        },
        {
          id: 'host-win',
          name: 'Windows PC',
          platform: 'win32',
          online: false,
          running: 0,
          waiting: 0,
          unread: 0,
        },
      ],
      activeSessions: [],
    })
    expect(readdirSync(stateDir)).toEqual(['island-snapshot.json'])
  })
})

describe('IslandBridge snapshot integration across platforms', () => {
  let tempDir: string
  let snapshotFile: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kettu-island-bridge-'))
    snapshotFile = islandSnapshotPath(tempDir)
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('skips host sync and snapshot disk writes when both Dynamic Island and snapshot export are disabled', async () => {
    const spawnSpy = vi.fn(async () => null)
    const connectLocalSpy = vi.fn(() => ({
      request: async () => [] as never,
      close: () => {},
    }))
    const callRemoteSpy = vi.fn(async () => [])

    const writer = new IslandSnapshotWriter({ filePath: snapshotFile, throttleMs: 10 })
    const bridge = new IslandBridge({
      enabled: () => false,
      snapshotEnabled: () => false,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => 'dark',
      version: '0.1.64',
      locale: () => 'en',
      limitView: () => 'used',
      strings: () => ({}),
      spawn: spawnSpy,
      connectLocal: connectLocalSpy,
      callRemote: callRemoteSpy,
      openRemotes: () => ['host-mac'],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => NOW,
      localHostName: () => 'Windows PC',
      localPlatform: 'win32',
      snapshot: writer,
    })

    bridge.localHostReady()
    bridge.remoteHosts([{ id: 'host-mac', name: 'Mac mini', platform: 'darwin' }])
    bridge.firstWindowShown()
    bridge.settingsChanged()
    await new Promise((resolve) => setTimeout(resolve, 30))
    await writer.flush()

    expect(spawnSpy).not.toHaveBeenCalled()
    expect(connectLocalSpy).not.toHaveBeenCalled()
    expect(callRemoteSpy).not.toHaveBeenCalled()
    expect(existsSync(snapshotFile)).toBe(false)

    // Even app shutdown must not touch disk when neither Dynamic Island nor snapshot export ran.
    bridge.quit()
    expect(existsSync(snapshotFile)).toBe(false)
  })

  it('does not connect hosts or write snapshot on quit before firstWindowShown', async () => {
    const spawnSpy = vi.fn(async () => null)
    const connectLocalSpy = vi.fn(() => ({
      request: async () => [] as never,
      close: () => {},
    }))
    const callRemoteSpy = vi.fn(async () => [])

    const writer = new IslandSnapshotWriter({ filePath: snapshotFile, throttleMs: 10 })
    const bridge = new IslandBridge({
      enabled: () => false,
      snapshotEnabled: () => true,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => 'dark',
      version: '0.1.112',
      locale: () => 'en',
      limitView: () => 'used',
      strings: () => ({}),
      spawn: spawnSpy,
      connectLocal: connectLocalSpy,
      callRemote: callRemoteSpy,
      openRemotes: () => ['host-mac'],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => NOW,
      localHostName: () => 'Linux Workstation',
      localPlatform: 'linux',
      snapshot: writer,
    })

    bridge.localHostReady()
    bridge.remoteHosts([{ id: 'host-mac', name: 'Mac mini', platform: 'darwin' }])
    bridge.quit()
    await writer.flush()

    expect(spawnSpy).not.toHaveBeenCalled()
    expect(connectLocalSpy).not.toHaveBeenCalled()
    expect(callRemoteSpy).not.toHaveBeenCalled()
    expect(existsSync(snapshotFile)).toBe(false)
  })

  it.each([
    {
      platform: 'win32' as const,
      hostName: 'Windows PC',
      projectPath: 'C:\\Users\\dev\\workspace\\firmware',
      detailPath: 'C:\\Users\\dev\\workspace\\firmware\\src\\display.cpp',
      forbiddenPrefix: 'C:\\Users\\dev',
    },
    {
      platform: 'linux' as const,
      hostName: 'Linux Desktop',
      projectPath: '/home/dev/workspace/firmware',
      detailPath: '/home/dev/workspace/firmware/src/display.cpp',
      forbiddenPrefix: '/home/dev',
    },
  ])(
    'exports multi-host snapshot on $platform without spawning the macOS helper, reconnects local host, and writes offline on quit (#13301)',
    async ({ platform, hostName, projectPath, detailPath, forbiddenPrefix }) => {
      let clock = NOW
      let currentLimitView: LimitView = 'left'
      let titles = false
      let localEventListener: ((event: HostEvent) => void) | null = null
      let localCloseListener: (() => void) | null = null
      let localConnectCalls = 0
      const spawnSpy = vi.fn(async () => null)

      const localSession = makeSession({
        id: `sess-${platform}-local`,
        agentId: 'codex',
        title: 'Local title',
        projectPath,
        status: 'running',
        phase: 'edit',
        activity: {
          entryId: 'e1',
          toolKind: 'edit',
          title: 'Edit file',
          detail: detailPath,
          startedAt: NOW - 3_000,
        },
      })
      const remoteSession = makeSession({
        id: 'sess-mac-remote',
        agentId: 'antigravity',
        title: 'Remote title',
        projectPath: '/Users/dev/repos/kettu',
        status: 'awaiting_permission',
        attention: 'permission',
        permissionCount: 1,
      })

      const writer = new IslandSnapshotWriter({ filePath: snapshotFile, throttleMs: 60_000 })
      const bridge = new IslandBridge({
        enabled: () => false,
        snapshotEnabled: () => true,
        snapshotTitles: () => titles,
        allowed: () => true,
        windowFocused: () => false,
        colorMode: () => 'dark',
        version: '0.1.112',
        locale: () => 'en',
        limitView: () => currentLimitView,
        strings: () => ({}),
        spawn: spawnSpy,
        connectLocal: (onEvent, onClose) => {
          localConnectCalls += 1
          localEventListener = onEvent
          localCloseListener = onClose
          return {
            request: async (method) => {
              if (method === 'sessions.list') return [localSession] as never
              return [] as never
            },
            close: () => {
              localCloseListener?.()
            },
          }
        },
        callRemote: async (_hostId, method) => {
          if (method === 'bots.list') return { bots: [{ id: 'b', name: 'Live Bot' }] } as never
          if (method === 'sessions.list') return [remoteSession] as never
          if (method === 'sessions.requests') {
            return {
              entries: [
                {
                  kind: 'tool',
                  id: 'req-entry-1',
                  toolKind: 'execute',
                  title: 'Run pnpm test',
                  locations: [],
                  rawInput: 'pnpm test --token=secret123',
                  permission: { requestId: 'p1', options: [] },
                },
              ],
              askedAt: { 'req-entry-1': NOW - 5_000 },
            } as never
          }
          return [] as never
        },
        openRemotes: () => ['host-mac'],
        open: () => {},
        updateStatus: () => null,
        noticeAction: () => {},
        status: () => {},
        log: { info: () => {}, warn: () => {}, error: () => {} },
        now: () => clock,
        localHostName: () => hostName,
        localPlatform: platform,
        snapshot: writer,
      })

      bridge.localHostReady()
      bridge.remoteHosts([{ id: 'host-mac', name: 'Mac mini', platform: 'darwin' }])
      bridge.firstWindowShown()

      // Allow async HostFeed loads and throttled snapshot write to settle.
      await new Promise((resolve) => setTimeout(resolve, 40))
      await writer.flush()

      expect(spawnSpy).not.toHaveBeenCalled()
      expect(bridge.showing()).toBe(false)
      expect(localConnectCalls).toBe(1)

      const live = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
      expect(live.quotaDisplayMode).toBe('left')
      expect(live.summary).toEqual({ running: 1, waiting: 1, unread: 0 })
      expect(live.hosts).toEqual([
        {
          id: 'local',
          name: hostName,
          platform,
          online: true,
          running: 1,
          waiting: 0,
          unread: 0,
        },
        {
          id: 'host-mac',
          name: 'Mac mini',
          platform: 'darwin',
          online: true,
          running: 0,
          waiting: 1,
          unread: 0,
        },
      ])
      expect(
        live.activeSessions.map((s) => ({
          hostId: s.hostId,
          project: s.project,
          status: s.status,
          waitingKind: s.waitingKind,
          activity: s.activity,
        })),
      ).toEqual([
        {
          hostId: 'host-mac',
          project: 'kettu',
          status: 'waiting',
          waitingKind: 'permission',
          activity: 'Run command',
        },
        {
          hostId: 'local',
          project: 'firmware',
          status: 'running',
          waitingKind: null,
          activity: 'Edit display.cpp',
        },
      ])
      expect(JSON.stringify(live)).not.toContain('secret123')
      expect(JSON.stringify(live)).not.toContain(forbiddenPrefix)

      // Changing just the preference bypasses the throttle without any feed events.
      const readTitles = () =>
        (JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot).activeSessions.map(
          (s) => s.title,
        )
      expect(readTitles()).toEqual([null, null])
      titles = true
      bridge.settingsChanged()
      await vi.waitFor(() => expect(readTitles()).toEqual(['Remote title', 'Local title']))
      titles = false
      bridge.settingsChanged()
      await vi.waitFor(() => expect(readTitles()).toEqual([null, null]))

      localEventListener!({
        type: 'session.summary',
        summary: {
          ...localSession,
          origin: 'bot_work',
          bot: { botId: 'b', role: 'work', homeHostId: 'host-mac', botName: 'Saved Bot' },
          projectPath: '/data/bots/b/workspace',
        },
      })
      const expectBot = async (name: string) => {
        await writer.flush()
        const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
        expect(snapshot.activeSessions.find((s) => s.hostId === 'local')).toMatchObject({
          botName: name,
          project: name,
          title: null,
        })
      }
      await expectBot('Live Bot')
      const rename = (name: string) =>
        bridge.remoteEvent('host-mac', { type: 'bot.changed', bot: { id: 'b', name } })
      rename('alice@example.com')
      await expectBot('Saved Bot')
      rename('Renamed Bot')
      await expectBot('Renamed Bot')
      bridge.remoteEvent('host-mac', { type: 'bot.removed', botId: 'b' })
      await expectBot('Saved Bot')

      localEventListener!({
        type: 'session.summary',
        summary: {
          ...localSession,
          origin: 'bot_main',
          bot: { botId: 'b', role: 'main', botName: 'Local Bot' },
        },
      })
      await expectBot('Local Bot')
      localEventListener!({
        type: 'bot.changed',
        bot: { id: 'b', name: 'Renamed Local Bot' } as never,
      })
      await expectBot('Renamed Local Bot')

      // Local agent-host restart reconnects on non-macOS while snapshot export is active.
      clock += 5_000
      bridge.localHostDown()
      bridge.localHostReady()
      await new Promise((resolve) => setTimeout(resolve, 30))
      await writer.flush()
      expect(localConnectCalls).toBe(2)

      // Local event marks local session idle, and remote disconnects.
      clock += 10_000
      localEventListener!({
        type: 'session.summary',
        summary: { ...localSession, status: 'ready', attention: 'unread' },
      })
      bridge.remoteClosed('host-mac')
      currentLimitView = 'used'
      bridge.settingsChanged()
      await new Promise((resolve) => setTimeout(resolve, 30))
      await writer.flush()

      const updated = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
      expect(updated.quotaDisplayMode).toBe('used')
      expect(updated.summary).toEqual({ running: 0, waiting: 0, unread: 1 })
      expect(updated.hosts.find((h) => h.id === 'host-mac')?.online).toBe(false)
      expect(updated.activeSessions).toEqual([])

      // App shutdown writes clean offline snapshot synchronously.
      clock += 10_000
      bridge.quit()
      const offline = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
      expect(offline.summary).toEqual({ running: 0, waiting: 0, unread: 0 })
      expect(offline.hosts.every((h) => h.online === false)).toBe(true)
      expect(offline.activeSessions).toEqual([])
    },
  )

  it('keeps exporting snapshot on macOS after notch helper turns off, and disconnects when snapshotEnabled turns off', async () => {
    let clock = NOW
    let islandEnabled = true
    let snapshotOn = true
    let localEventListener: ((event: HostEvent) => void) | null = null
    let closedConnections = 0
    const stdoutListeners: ((chunk: Uint8Array) => void)[] = []
    const exitListeners: ((code: number | null, signal: string | null) => void)[] = []

    const fakeHelper: HelperProcess = {
      write: (line) => {
        const parsed = JSON.parse(line) as { type?: string }
        if (parsed.type === 'quit') {
          for (const listener of exitListeners) listener(0, null)
        }
      },
      unread: () => 0,
      onStdout: (cb) => {
        stdoutListeners.push(cb)
      },
      onStderr: () => {},
      onExit: (cb) => {
        exitListeners.push(cb)
      },
      kill: () => {
        for (const listener of exitListeners) listener(null, 'SIGTERM')
      },
    }

    const session = makeSession({
      id: 'sess-mac-1',
      agentId: 'claude-code',
      projectPath: '/Users/dev/kettu',
      status: 'running',
      phase: 'thinking',
    })

    const writer = new IslandSnapshotWriter({ filePath: snapshotFile, throttleMs: 10 })
    const bridge = new IslandBridge({
      enabled: () => islandEnabled,
      snapshotEnabled: () => snapshotOn,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => 'dark',
      version: '0.1.112',
      locale: () => 'en',
      limitView: () => 'used',
      strings: () => ({}),
      spawn: async () => fakeHelper,
      connectLocal: (onEvent) => {
        localEventListener = onEvent
        return {
          request: async (method) => (method === 'sessions.list' ? [session] : []) as never,
          close: () => {
            closedConnections += 1
          },
        }
      },
      callRemote: async () => [],
      openRemotes: () => [],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => clock,
      localHostName: () => 'MacBook Pro',
      localPlatform: 'darwin',
      snapshot: writer,
    })

    bridge.localHostReady()
    bridge.firstWindowShown()
    await Promise.resolve()
    await Promise.resolve()
    const readyChunk = new TextEncoder().encode(
      `${JSON.stringify({ type: 'ready', protocol: ISLAND_PROTOCOL, version: '0.1.112' })}\n`,
    )
    for (const listener of stdoutListeners) listener(readyChunk)
    await new Promise((resolve) => setTimeout(resolve, 30))
    await writer.flush()

    expect(bridge.showing()).toBe(true)
    const whileRunning = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
    expect(whileRunning.summary.running).toBe(1)

    // Turn off macOS notch helper while snapshot export stays enabled: helper stops, snapshot continues.
    islandEnabled = false
    bridge.settingsChanged()
    expect(bridge.showing()).toBe(false)
    expect(closedConnections).toBe(0)

    clock += 5_000
    localEventListener!({
      type: 'session.summary',
      summary: { ...session, status: 'ready', attention: 'unread' },
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    await writer.flush()

    const afterHelperOff = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
    expect(afterHelperOff.summary).toEqual({ running: 0, waiting: 0, unread: 1 })
    expect(afterHelperOff.hosts[0]?.online).toBe(true)

    // Turning off snapshot export too disconnects local feed and halts disk writes.
    snapshotOn = false
    bridge.settingsChanged()
    expect(closedConnections).toBe(1)

    clock += 5_000
    localEventListener!({
      type: 'session.summary',
      summary: { ...session, status: 'running', attention: 'none' },
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    await writer.flush()

    const afterSnapshotOff = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
    expect(afterSnapshotOff.summary).toEqual({ running: 0, waiting: 0, unread: 1 })

    bridge.quit()
    const offline = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
    expect(offline.hosts[0]?.online).toBe(false)
    expect(offline.summary).toEqual({ running: 0, waiting: 0, unread: 0 })
  })

  it('sends cutout style in hello and pushes live style updates on settingsChanged', async () => {
    let style: 'auto' | 'notch' | 'pill' = 'pill'
    const written: Array<Record<string, unknown>> = []
    const stdoutListeners: Array<(chunk: Uint8Array) => void> = []
    const fakeHelper: HelperProcess = {
      write: (line) => {
        written.push(JSON.parse(line.trim()) as Record<string, unknown>)
      },
      unread: () => 0,
      onStdout: (listener) => {
        stdoutListeners.push(listener)
      },
      onStderr: () => {},
      onExit: () => {},
      kill: () => {},
    }

    const bridge = new IslandBridge({
      enabled: () => true,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => 'dark',
      style: () => style,
      version: '0.1.64',
      locale: () => 'en',
      strings: () => ({}),
      spawn: async () => fakeHelper,
      connectLocal: () => null,
      callRemote: async () => [],
      openRemotes: () => [],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
    })

    bridge.firstWindowShown()
    await Promise.resolve()
    await Promise.resolve()
    expect(written[0]?.type).toBe('hello')
    expect(written[0]?.style).toBe('pill')

    const readyChunk = new TextEncoder().encode(
      `${JSON.stringify({ type: 'ready', protocol: ISLAND_PROTOCOL, version: '0.1.64' })}\n`,
    )
    for (const listener of stdoutListeners) listener(readyChunk)

    style = 'notch'
    bridge.settingsChanged()
    expect(written.some((msg) => msg.type === 'style' && msg.style === 'notch')).toBe(true)

    style = 'auto'
    bridge.settingsChanged()
    expect(written.some((msg) => msg.type === 'style' && msg.style === 'auto')).toBe(true)

    bridge.quit()
  })

  it('sends display preference in hello, pushes live display updates, and forwards windowDisplay', async () => {
    let display:
      | { mode: 'follow' }
      | { mode: 'cursor' }
      | { mode: 'fixed'; displayId: number; name?: string } = { mode: 'follow' }
    const written: Array<Record<string, unknown>> = []
    const stdoutListeners: Array<(chunk: Uint8Array) => void> = []
    const fakeHelper: HelperProcess = {
      write: (line) => {
        written.push(JSON.parse(line.trim()) as Record<string, unknown>)
      },
      unread: () => 0,
      onStdout: (listener) => {
        stdoutListeners.push(listener)
      },
      onStderr: () => {},
      onExit: () => {},
      kill: () => {},
    }

    const bridge = new IslandBridge({
      enabled: () => true,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => 'dark',
      display: () => display,
      version: '0.1.64',
      locale: () => 'en',
      strings: () => ({}),
      spawn: async () => fakeHelper,
      connectLocal: () => null,
      callRemote: async () => [],
      openRemotes: () => [],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
    })

    bridge.firstWindowShown()
    await Promise.resolve()
    await Promise.resolve()
    expect(written[0]?.type).toBe('hello')
    expect(written[0]?.display).toEqual({ mode: 'follow' })

    const readyChunk = new TextEncoder().encode(
      `${JSON.stringify({
        type: 'ready',
        protocol: ISLAND_PROTOCOL,
        version: '1.2.0',
        features: [DISPLAY_FEATURE],
      })}\n`,
    )
    for (const listener of stdoutListeners) listener(readyChunk)

    display = { mode: 'cursor' }
    bridge.settingsChanged()
    expect(
      written.some(
        (msg) =>
          msg.type === 'display' &&
          (msg.display as { mode?: string } | undefined)?.mode === 'cursor',
      ),
    ).toBe(true)

    display = { mode: 'fixed', displayId: 69734400, name: 'DELL U2723QE' }
    bridge.settingsChanged()
    expect(
      written.some(
        (msg) =>
          msg.type === 'display' &&
          (msg.display as { mode?: string; displayId?: number } | undefined)?.mode === 'fixed' &&
          (msg.display as { displayId?: number } | undefined)?.displayId === 69734400,
      ),
    ).toBe(true)

    bridge.windowDisplayChanged(69734400)
    expect(written.some((msg) => msg.type === 'windowDisplay' && msg.displayId === 69734400)).toBe(
      true,
    )

    bridge.quit()
  })

  it('reconciles style/display changes made during handshake and replays cached windowDisplay on ready', async () => {
    let style: 'auto' | 'notch' | 'pill' = 'auto'
    let display: { mode: 'follow' } | { mode: 'cursor' } = { mode: 'follow' }
    const written: Array<Record<string, unknown>> = []
    const stdoutListeners: Array<(chunk: Uint8Array) => void> = []
    const fakeHelper: HelperProcess = {
      write: (line) => {
        written.push(JSON.parse(line.trim()) as Record<string, unknown>)
      },
      unread: () => 0,
      onStdout: (listener) => {
        stdoutListeners.push(listener)
      },
      onStderr: () => {},
      onExit: () => {},
      kill: () => {},
    }

    const bridge = new IslandBridge({
      enabled: () => true,
      allowed: () => true,
      windowFocused: () => true,
      colorMode: () => 'light',
      style: () => style,
      display: () => display,
      version: '0.1.112',
      locale: () => 'en',
      strings: () => ({}),
      spawn: async () => fakeHelper,
      connectLocal: () => null,
      callRemote: async () => [],
      openRemotes: () => [],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
    })

    // Window focused on external display before helper finishes handshake.
    bridge.windowDisplayChanged(3)
    bridge.firstWindowShown()
    await Promise.resolve()
    await Promise.resolve()

    // Change style and display while still in handshake phase.
    style = 'pill'
    display = { mode: 'cursor' }
    bridge.settingsChanged()
    expect(written.some((msg) => msg.type === 'style')).toBe(false)
    expect(written.some((msg) => msg.type === 'display')).toBe(false)
    expect(written.some((msg) => msg.type === 'windowDisplay')).toBe(false)

    const readyChunk = new TextEncoder().encode(
      `${JSON.stringify({
        type: 'ready',
        protocol: ISLAND_PROTOCOL,
        version: '1.2.1',
        features: [DISPLAY_FEATURE],
      })}\n`,
    )
    for (const listener of stdoutListeners) listener(readyChunk)

    expect(written.some((msg) => msg.type === 'style' && msg.style === 'pill')).toBe(true)
    expect(
      written.some(
        (msg) =>
          msg.type === 'display' &&
          (msg.display as { mode?: string } | undefined)?.mode === 'cursor',
      ),
    ).toBe(true)
    expect(written.some((msg) => msg.type === 'windowDisplay' && msg.displayId === 3)).toBe(true)

    bridge.quit()
  })

  it('skips live display and windowDisplay messages for legacy helpers without the display feature', async () => {
    let display: { mode: 'follow' } | { mode: 'cursor' } = { mode: 'follow' }
    const written: Array<Record<string, unknown>> = []
    const stdoutListeners: Array<(chunk: Uint8Array) => void> = []
    const fakeHelper: HelperProcess = {
      write: (line) => {
        written.push(JSON.parse(line.trim()) as Record<string, unknown>)
      },
      unread: () => 0,
      onStdout: (listener) => {
        stdoutListeners.push(listener)
      },
      onStderr: () => {},
      onExit: () => {},
      kill: () => {},
    }

    const bridge = new IslandBridge({
      enabled: () => true,
      allowed: () => true,
      windowFocused: () => true,
      colorMode: () => 'light',
      display: () => display,
      version: '0.1.112',
      locale: () => 'en',
      strings: () => ({}),
      spawn: async () => fakeHelper,
      connectLocal: () => null,
      callRemote: async () => [],
      openRemotes: () => [],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
    })

    bridge.windowDisplayChanged(3)
    bridge.firstWindowShown()
    await Promise.resolve()
    await Promise.resolve()

    const readyChunk = new TextEncoder().encode(
      `${JSON.stringify({
        type: 'ready',
        protocol: ISLAND_PROTOCOL,
        version: '1.1.0',
        features: ['wholeText'],
      })}\n`,
    )
    for (const listener of stdoutListeners) listener(readyChunk)

    display = { mode: 'cursor' }
    bridge.settingsChanged()
    bridge.windowDisplayChanged(1)

    expect(written.some((msg) => msg.type === 'display')).toBe(false)
    expect(written.some((msg) => msg.type === 'windowDisplay')).toBe(false)

    bridge.quit()
  })

  it('coalesces lazy IslandSnapshotWriter.schedule() callbacks on the trailing edge and flushes cleanly', async () => {
    const writer = new IslandSnapshotWriter({ filePath: snapshotFile, throttleMs: 25 })
    const builtA = vi.fn(() =>
      buildIslandSnapshot({
        now: NOW,
        appVersion: '0.1.64',
        quotaDisplayMode: 'used',
        hosts: [
          {
            id: 'local',
            name: 'Local',
            platform: 'darwin',
            online: true,
            sessions: new Map(),
            requests: new Map(),
            tasks: new Map(),
          },
        ],
      }),
    )
    const builtB = vi.fn(() => {
      const s = makeSession({
        id: 'sched-1',
        agentId: 'codex',
        status: 'running',
      })
      return buildIslandSnapshot({
        now: NOW + 1_000,
        appVersion: '0.1.64',
        quotaDisplayMode: 'left',
        hosts: [
          {
            id: 'local',
            name: 'Local',
            platform: 'darwin',
            online: true,
            sessions: new Map([[s.id, s]]),
            requests: new Map(),
            tasks: new Map(),
          },
        ],
      })
    })

    // A burst of schedule() calls must not invoke superseded builders eagerly.
    writer.schedule(builtA)
    writer.schedule(builtB)
    expect(builtA).not.toHaveBeenCalled()
    expect(builtB).not.toHaveBeenCalled()

    await writer.flush()
    expect(builtA).not.toHaveBeenCalled()
    expect(builtB).toHaveBeenCalledTimes(1)
    const flushed = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
    expect(flushed.quotaDisplayMode).toBe('left')
    expect(flushed.summary.running).toBe(1)

    // publish() supersedes any queued lazy schedule() callback.
    const builtC = vi.fn(() => null)
    writer.schedule(builtC)
    writer.publish(
      buildIslandSnapshot({
        now: NOW + 2_000,
        appVersion: '0.1.64',
        quotaDisplayMode: 'used',
        hosts: [
          {
            id: 'local',
            name: 'Local',
            platform: 'darwin',
            online: true,
            sessions: new Map(),
            requests: new Map(),
            tasks: new Map(),
          },
        ],
      }),
    )
    await writer.flush()
    expect(builtC).not.toHaveBeenCalled()
    const afterPublish = JSON.parse(readFileSync(snapshotFile, 'utf8')) as IslandSnapshot
    expect(afterPublish.quotaDisplayMode).toBe('used')
    expect(afterPublish.summary.running).toBe(0)
  })

  it('restricts ISLAND_HOST_EVENTS to the summary/status events consumed by the island bridge', () => {
    expect(ISLAND_HOST_EVENTS).toEqual([
      'session.summary',
      'session.removed',
      'agent.status',
      'agent.removed',
      'agent.options',
      'task.changed',
      'task.removed',
      'bot.changed',
      'bot.removed',
      'plugins.changed',
      'plugins.items',
    ])
    expect(ISLAND_HOST_EVENTS).not.toContain('session.patches')
  })

  it('clears timers/dedup state on AgentHost.setLiveActivityEnabled(false) and reports immediately on re-enable', () => {
    const sent: unknown[] = []
    let runningCount = 1
    // What it reports once enabled again was its last report, so only a reset makes it news.
    const activityReport = new LiveActivityReport()
    expect(activityReport.next({ now: NOW, sessions: [], tasks: [] })).not.toBeNull()
    const hostStub = {
      liveActivityEnabled: true,
      activityTimer: setTimeout(() => {}, 10_000),
      activityReport,
      stopping: null,
      sessions: {
        activitySummaries: () =>
          runningCount > 0
            ? [
                makeSession({
                  id: 's-live-1',
                  agentId: 'codex',
                  status: 'running',
                  turnStartedAt: NOW - 1_000,
                }),
              ]
            : [],
        unarchivedSessionIds: () => (runningCount > 0 ? ['s-live-1'] : []),
        has: () => false,
        summary: () => null,
      },
      tasks: {
        activityViews: () => [],
        activeTaskIds: () => [],
      },
      bots: {
        activityBots: () => [],
      },
      projects: {
        activeNamed: () => [],
      },
      options: {
        send: (msg: unknown) => sent.push(msg),
      },
      reportActivity: (AgentHost.prototype as unknown as { reportActivity: () => void })
        .reportActivity,
    }

    AgentHost.prototype.setLiveActivityEnabled.call(hostStub as unknown as AgentHost, false)
    expect(hostStub.liveActivityEnabled).toBe(false)
    expect(hostStub.activityTimer).toBeNull()
    expect(sent).toEqual([])

    // Session finishes while remote access is off; re-enabling reports fresh empty activity immediately.
    runningCount = 0
    AgentHost.prototype.setLiveActivityEnabled.call(hostStub as unknown as AgentHost, true)
    expect(hostStub.liveActivityEnabled).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      type: 'host:live-activity',
      activity: { running: [], error: [], ended: [] },
    })
  })
})
