import { describe, expect, it } from 'vitest'
import type { PluginHostParts } from '../../host/plugin-domains'
import { workspaceDomain } from './workspace'

const FOLDER = '/home/me/private/app'
/** Stands wherever a real one holds what the user or an agent wrote, a secret or a path. */
const SECRET = 'top-secret'

function setup(permissions: string[] = ['workspace.read']) {
  const task = (id: string, extra = {}) => ({
    id,
    projectPath: FOLDER,
    title: `Task ${id}`,
    workflowId: 'w1',
    workflowName: 'Review',
    status: 'running',
    end: null,
    at: 'build',
    steps: [
      { id: 'build', name: 'Build', state: 'running', agentId: 'codex', sessionId: 's1' },
      { id: 'check', name: 'Check', state: 'pending', agentId: null, sessionId: 'hidden' },
    ],
    needsYou: false,
    error: false,
    branch: 'feat/x',
    archivedAt: null,
    createdAt: 1,
    updatedAt: 2,
    input: SECRET,
    spec: SECRET,
    worktree: `${FOLDER}/.worktrees/1`,
    ...extra,
  })
  const tasks = [task('t1'), task('t2'), task('old', { archivedAt: 9 }), task('t3')]
  const parts = {
    projectRefs: {
      of: async (folders: (string | null)[]) =>
        folders.map((folder) => ({
          projectKey: folder && 'key-app',
          projectName: folder && 'app',
        })),
    },
    sessions: { pluginSessions: { knows: (id: string) => id === 's1' } },
    projects: {
      list: () => [
        { path: FOLDER, name: 'App', missing: false, pinnedAt: 1, folders: [FOLDER] },
        { path: '/home/me/private/old', name: 'Old', missing: true, archivedAt: 5 },
      ],
    },
    tasks: { list: () => tasks },
    workflows: {
      list: async () => [
        {
          id: 'w1',
          name: 'Review',
          source: 'user',
          approval: 'approved',
          problems: [],
          workflow: { steps: [{ prompt: SECRET }] },
          text: SECRET,
          file: `${FOLDER}/w.md`,
        },
      ],
    },
    routines: {
      list: async () => ({
        routines: [
          {
            id: 'r1',
            name: 'Morning',
            prompt: SECRET,
            projectPath: FOLDER,
            state: 'active',
            agentId: 'codex',
            nextRunAt: 7,
            activeRun: null,
            lastRun: { id: 'x', status: 'done', startedAt: 1, endedAt: 2, sessionId: 'hidden' },
            trigger: { kind: 'webhook', secret: SECRET },
          },
        ],
      }),
    },
    artifacts: {
      list: async () => [
        {
          id: 'a1',
          title: 'Report',
          type: 'document',
          version: 2,
          pages: 1,
          files: 3,
          size: 10,
          sessionId: 's1',
          project: null,
          createdAt: 1,
          updatedAt: 2,
          entry: `${FOLDER}/index.html`,
        },
      ],
    },
    agents: {
      statuses: () => [
        {
          id: 'codex',
          name: 'Codex',
          harnessName: 'Codex',
          harnessId: 'codex',
          state: 'ready',
          version: '1',
          path: `${FOLDER}/bin`,
          email: SECRET,
        },
        {
          id: 'codex~two',
          name: 'me@example.com',
          harnessName: 'Codex',
          harnessId: 'codex',
          state: 'ready',
          version: '1',
        },
      ],
    },
    settings: {
      defaultAgent: 'codex',
      marketplace: {
        mcp: [
          {
            id: 'm1',
            name: 'files',
            title: 'Files',
            source: 'custom',
            version: null,
            on: true,
            agents: 'all',
            config: { command: SECRET, env: { TOKEN: SECRET }, cwd: FOLDER },
            url: `https://${SECRET}`,
          },
        ],
      },
    },
    commands: {
      listDetailed: async () => [
        { name: 'fix', origin: 'user', description: SECRET, body: SECRET, path: FOLDER },
      ],
    },
    roles: {
      listDetailed: async () => [
        { name: 'tester', title: 'Tester', origin: 'plugin', pluginId: 'p1', prompt: SECRET },
      ],
    },
    plugins: { titleOf: () => 'Team roles' },
    bots: {
      list: async () => ({
        bots: [
          {
            id: 'b1',
            name: 'Reviewer',
            handle: 'reviewer',
            agentId: 'codex',
            status: 'idle',
            unread: true,
            activeCount: 1,
            needsYouCount: 0,
            mainSessionId: 'hidden',
            roleMarkdown: SECRET,
            channels: { token: SECRET },
          },
        ],
      }),
    },
  } as unknown as PluginHostParts
  const { calls } = workspaceDomain(() => parts)
  const run = async (name: string, input?: unknown) =>
    (await calls[name]!.run({ pluginId: 'p', permissions }, [input])) as Record<string, unknown>
  return { calls, run }
}

describe('the lists of what Kettu holds', () => {
  it('say names, states and ids: no content, no secret, and no path without its permission', async () => {
    const { calls, run } = setup()
    const paths = setup(['workspace.read', 'projects.paths'])
    for (const name of Object.keys(calls)) {
      expect(calls[name]!.permission).toBe('workspace.read')
      const answer = await run(name)
      expect(Object.values(answer)[0], name).not.toEqual([])
      const text = JSON.stringify(answer)
      expect(text, name).not.toContain(SECRET)
      expect(text, name).not.toContain('/home')
      expect(text, name).not.toContain('@')
      // A session plugins may not know of is not named either.
      expect(text, name).not.toContain('hidden')
      const wider = JSON.stringify(await paths.run(name))
      expect(wider, name).not.toContain(SECRET)
      expect(wider.replaceAll(`"projectPath":"${FOLDER}"`, ''), name).not.toContain('/home')
    }
    expect(await run('workspace.tasks')).toMatchObject({
      tasks: [
        {
          id: 't1',
          projectKey: 'key-app',
          steps: [{ sessionId: 's1' }, { sessionId: null }],
        },
        { id: 't2' },
        { id: 't3' },
      ],
    })
    expect(await paths.run('workspace.routines')).toMatchObject({
      routines: [{ projectPath: FOLDER }],
    })
    expect(await run('workspace.routines')).not.toHaveProperty('routines.0.projectPath')
  })

  it('give a long list in pages, and refuse a place that is gone', async () => {
    const { run } = setup()
    const ids = (answer: Record<string, unknown>) =>
      (answer.tasks as { id: string }[]).map((task) => task.id)
    const first = await run('workspace.tasks', { limit: 2, includeArchived: true })
    expect(ids(first)).toEqual(['t1', 't2'])
    expect(first.nextCursor).toBe('t2')
    const rest = await run('workspace.tasks', { limit: 2, includeArchived: true, cursor: 't2' })
    expect(ids(rest)).toEqual(['old', 't3'])
    expect(rest.nextCursor).toBeNull()
    await expect(run('workspace.tasks', { cursor: 'gone' })).rejects.toThrow('read it again')
  })

  it('take no option they do not have', async () => {
    const { calls, run } = setup()
    for (const name of Object.keys(calls)) {
      await expect(run(name, { everything: true }), name).rejects.toThrow('everything')
      await expect(run(name, 'all'), name).rejects.toThrow()
    }
    await expect(run('workspace.tasks', { limit: 0 })).rejects.toThrow()
    await expect(run('workspace.projects', { includeArchived: 'yes' })).rejects.toThrow()
  })
})
