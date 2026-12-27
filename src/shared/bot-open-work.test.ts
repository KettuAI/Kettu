import { describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from './agent-host'
import {
  botOpenWork,
  botWorkInActivity,
  isBotWorkListedInProject,
  type BotWorkNode,
} from './bot-open-work'
import type { BotRequest } from './bots'

function node(
  id: string,
  summary: Partial<SessionSummary> = {},
  children: Partial<SessionSummary>[] = [],
): BotWorkNode {
  const base = {
    id,
    title: id,
    projectPath: '/repo/app',
    status: 'ready',
    createdAt: 100,
    updatedAt: 200,
    parentId: null,
    origin: 'bot_work',
    permissionCount: 0,
    archivedAt: null,
    attention: 'none',
    bot: { botId: 'bot-pm', role: 'work' },
  } as unknown as SessionSummary
  const at = (changes: Partial<SessionSummary>) => ({ ...base, ...changes }) as SessionSummary
  return {
    summary: at(summary),
    children: children.map((child, index) => ({
      summary: at({ id: `${id}-${index}`, origin: 'agent', ...child } as Partial<SessionSummary>),
    })),
    subagents: [],
  }
}

function request(sessionId: string, changes: Partial<BotRequest> = {}): BotRequest {
  return {
    id: `r-${sessionId}`,
    botId: 'bot-pm',
    sessionId,
    title: sessionId,
    status: 'running',
    source: { kind: 'main' },
    archivedAt: null,
    createdAt: 100,
    updatedAt: 200,
    ...changes,
  } as unknown as BotRequest
}

const states = (nodes: BotWorkNode[], requests: BotRequest[] = [], offline: string[] = []) =>
  botOpenWork({
    nodes,
    requests,
    reachable: (summary) => !offline.includes(summary.id),
  }).map((work) => [work.id, work.state])

describe('botOpenWork', () => {
  it('lists work in progress or waiting for the user, the waiting first', () => {
    const work = [
      node('running', { status: 'running', createdAt: 300 }),
      node('background', { workPending: true, createdAt: 200 }),
      node('waiting', { status: 'running' }),
    ]
    expect(states(work, [request('waiting', { status: 'waiting_user' })])).toEqual([
      ['waiting', 'waiting'],
      ['running', 'running'],
      ['background', 'background'],
    ])
  })

  it('lets finished work leave, and keeps a change that waits for a choice', () => {
    const delivery = {
      summary: 'Done',
      checks: [],
      checksMs: null,
      rule: null,
      steps: [],
      base: null,
      added: 1,
      removed: 0,
      files: 1,
      reportedAt: 100,
    }
    expect(
      states(
        [node('done'), node('failed', { status: 'failed' }), node('ready')],
        [
          request('done', { status: 'delivered' }),
          request('failed', { status: 'failed' }),
          request('ready', { status: 'delivered', delivery } as Partial<BotRequest>),
        ],
      ),
    ).toEqual([['ready', 'waiting']])
  })

  it('leaves out archived work and work on a computer out of reach', () => {
    expect(
      states(
        [
          node('here', { status: 'running' }),
          node('archived', { status: 'running', archivedAt: 5 }),
          node('away', { status: 'running' }),
        ],
        [],
        ['away'],
      ),
    ).toEqual([['here', 'running']])
  })

  it("counts a permission the Bot reviews as running, and the user's own as waiting", () => {
    expect(
      states([
        node('reviewed', { status: 'awaiting_permission', permissionCount: 1, createdAt: 3 }),
        node('direct', {
          status: 'awaiting_permission',
          permissionCount: 1,
          directPermissionCount: 1,
        }),
        node('child', {}, [{ status: 'awaiting_permission', permissionCount: 1 }]),
      ]),
    ).toEqual([
      ['child', 'waiting'],
      ['direct', 'waiting'],
      ['reviewed', 'running'],
    ])
  })

  it('keeps its order while messages arrive', () => {
    const older = node('older', { status: 'running', createdAt: 1, updatedAt: 900 })
    const newer = node('newer', { status: 'running', createdAt: 2, updatedAt: 3 })
    expect(states([older, newer]).map(([id]) => id)).toEqual(['newer', 'older'])
  })

  it('respects an optional include filter so callers can omit project-listed work', () => {
    const listed = node('listed', {
      status: 'running',
      bot: { botId: 'bot-pm', role: 'work', visibility: 'project' },
    })
    const priv = node('priv', {
      status: 'running',
      bot: { botId: 'bot-pm', role: 'work', visibility: 'bot_private' },
    })
    const open = botOpenWork({
      nodes: [listed, priv],
      requests: [],
      reachable: () => true,
      include: (summary) => summary.bot?.visibility !== 'project',
    })
    expect(open.map((item) => item.id)).toEqual(['priv'])
  })
})

describe('isBotWorkListedInProject', () => {
  const activeProject = {
    path: '/repo/app',
    folders: ['/repo/app'],
    archivedAt: null,
  } as unknown as Project
  const archivedProject = {
    path: '/repo/archived',
    folders: ['/repo/archived'],
    archivedAt: 100,
  } as unknown as Project

  it('matches project-visible work owned by an active project on a shown host', () => {
    const projectWork = node('w1', {
      projectPath: '/repo/app',
      bot: { botId: 'bot-pm', role: 'work', visibility: 'project' },
    }).summary
    expect(
      isBotWorkListedInProject({
        summary: projectWork,
        bot: { showWorkInProjects: false },
        projects: [activeProject, archivedProject],
      }),
    ).toBe(true)

    // Default visibility inherits bot.showWorkInProjects when explicit visibility is absent.
    const inherited = node('w2', { projectPath: '/repo/app' }).summary
    expect(
      isBotWorkListedInProject({
        summary: inherited,
        bot: { showWorkInProjects: true },
        projects: [activeProject],
      }),
    ).toBe(true)
    expect(
      isBotWorkListedInProject({
        summary: inherited,
        bot: { showWorkInProjects: false },
        projects: [activeProject],
      }),
    ).toBe(false)
  })

  it('returns false for bot_private, workspace, archived-project, scratch, or host-filtered work', () => {
    const priv = node('priv', {
      projectPath: '/repo/app',
      bot: { botId: 'bot-pm', role: 'work', visibility: 'bot_private' },
    }).summary
    const workspace = node('ws', {
      projectPath: '/Users/me/.kettu/bots/bot-pm/workspace',
      bot: { botId: 'bot-pm', role: 'work', visibility: 'project' },
    }).summary
    const archived = node('arch', {
      projectPath: '/repo/archived',
      bot: { botId: 'bot-pm', role: 'work', visibility: 'project' },
    }).summary
    const scratch = node('scratch', {
      projectPath: '/repo/app',
      scratch: true,
      bot: { botId: 'bot-pm', role: 'work', visibility: 'project' },
    }).summary
    const projectWork = node('proj', {
      projectPath: '/repo/app',
      bot: { botId: 'bot-pm', role: 'work', visibility: 'project' },
    }).summary

    for (const summary of [priv, workspace, archived, scratch]) {
      expect(
        isBotWorkListedInProject({
          summary,
          bot: { showWorkInProjects: true },
          projects: [activeProject, archivedProject],
        }),
      ).toBe(false)
    }
    expect(
      isBotWorkListedInProject({
        summary: projectWork,
        bot: { showWorkInProjects: true },
        projects: [activeProject],
        hostShown: false,
      }),
    ).toBe(false)
  })
})

describe('botWorkInActivity', () => {
  it("lists a Bot's private work while it goes on, and nothing of it afterwards", () => {
    const work = node('w').summary
    expect(botWorkInActivity('waiting', work, undefined)).toBe(true)
    expect(botWorkInActivity('running', work, undefined)).toBe(true)
    expect(botWorkInActivity('background', work, undefined)).toBe(true)
    expect(botWorkInActivity('interrupted', work, undefined)).toBe(false)
    expect(botWorkInActivity('interrupted', work, { showWorkInProjects: true })).toBe(true)
  })
})
