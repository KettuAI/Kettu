import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { HostBridgeTarget } from '@shared/host-dispatch'
import { effectiveModeOf } from '@shared/permission-modes'
import { pluginToolName } from '@shared/plugins'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { afterEach, expect, it, vi } from 'vitest'
import type { PluginHostClient } from '../../plugin-runtime/client'
import type { PluginKettuToolResult } from '../../plugin-runtime/kettu-tools'
import type { PluginTools } from '../../plugin-runtime/tools'
import { startTestHost, type TestHost, type TestHostOptions } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const host of hosts.splice(0)) await host.stop()
})

function initGitRepo(repo: string): void {
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: repo, stdio: 'ignore' })
}

async function install(control = false, hostOptions: TestHostOptions = {}) {
  const host = await startTestHost({ pluginHost: true, ...hostOptions })
  hosts.push(host)
  const window = host.connect()
  await window.request('projects.add', { path: host.project })
  const dir = await tempFolder('kettu-child-plugin-')
  await writeFile(
    path.join(dir, 'main.js'),
    [
      "exports.run = (input, options) => kettu.call('tools.call', 'start_session', input, options)",
      "exports.limits = () => kettu.call('sessions.limits')",
      "exports.work = async (input, { session }) => JSON.stringify(await kettu.call('tools.call', 'start_session', { agent: input.agent || 'fake-agent', prompt: 'From tool', ...(input.mode ? { mode: input.mode } : {}) }, { session, asChild: true }))",
    ].join('\n'),
  )
  await writeFile(
    path.join(dir, 'plugin.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
      name: 'child-tools',
      displayName: 'Child tools',
      version: '1.0.0',
      extensions: {
        'sh.kettu': {
          format: 1,
          api: 1,
          script: './main.js',
          permissions: ['sessions.start', 'tools', ...(control ? ['sessions.control'] : [])],
          actions: [{ id: 'go', title: { en: 'Go' } }],
          tools: [
            {
              name: 'work',
              description: 'Starts a child for the calling session.',
              inputSchema: {
                type: 'object',
                properties: { agent: { type: 'string' }, mode: { type: 'string' } },
              },
            },
          ],
        },
      },
    }),
  )
  const plan = await window.request('plugins.inspect', { source: { kind: 'local', path: dir } })
  const { id } = await window.request('plugins.install', { token: plan.token })
  const inside = host.host as unknown as {
    pluginHost: PluginHostClient
    pluginTools: PluginTools
  }
  await inside.pluginHost.activate(id, 'action:go')
  const run = async (options: unknown, input: object = {}) =>
    (await inside.pluginHost.call(id, 'run', [
      { agent: 'fake-agent', prompt: 'Say hello', ...input },
      options,
    ])) as PluginKettuToolResult
  const limits = async () =>
    (await inside.pluginHost.call(id, 'limits', [])) as {
      atOnce: number | null
      perDay: number | null
      working: number
      startedToday: number
    }
  const start = async (session?: string) => {
    const result = await run(session ? { session, asChild: true } : { project: host.project })
    expect(result.failed, result.text).toBe(false)
    const { id: started } = result.data as { id: string }
    await window.untilStatus(started, 'ready')
    return started
  }
  const owned = () => host.host.sessions.startedBy(`plugin:${id}`)
  return { host, window, id, inside, run, limits, start, owned }
}

it('keeps plugin provenance, rejects grandchildren and archives a child independently', async () => {
  const { host, window, id, start, owned, run } = await install()
  const parent = await start()
  const create = vi.spyOn(host.host.sessions, 'create')
  const child = await start(parent)
  expect(create.mock.calls[0]?.[0]).toMatchObject({ parentId: parent, from: { report: false } })
  expect(owned().find((s) => s.id === child)).toMatchObject({
    parentId: parent,
    origin: 'user',
    startedBy: `plugin:${id}`,
  })
  const grand = await run({ session: child, asChild: true })
  expect(grand.failed).toBe(true)
  expect(grand.text).toMatch(/top-level/i)
  await window.request('sessions.archive', { sessionId: child })
  expect(owned().find((s) => s.id === child)?.archived).toBe(true)
  expect(owned().find((s) => s.id === parent)).toMatchObject({
    parentId: null,
    archived: false,
    status: 'ready',
  })
  await window.request('sessions.archive', { sessionId: parent })
  const archived = await run({ session: parent, asChild: true })
  expect(archived.failed).toBe(true)
  expect(archived.text).toMatch(/archived/i)
  expect(owned()).toHaveLength(2)
})

it('rejects another project, explicit foreign options.project and scratch starts', async () => {
  const { window, start, run, owned } = await install()
  const session = await start()
  const other = await tempFolder('kettu-other-project-')
  await window.request('projects.add', { path: other })
  for (const project of [other, null]) {
    const result = await run({ session, asChild: true }, { project })
    expect(result.failed, result.text).toBe(true)
    expect(result.text).toMatch(/project/i)
  }
  const foreignOpt = await run({ session, asChild: true, project: other })
  expect(foreignOpt.failed, foreignOpt.text).toBe(true)
  expect(foreignOpt.text).toMatch(/project/i)
  const scratch = await run({ session, asChild: true, project: null })
  expect(scratch.failed, scratch.text).toBe(true)
  expect(owned()).toHaveLength(1)
})

it('nests under a scratch parent and a git worktree parent', async () => {
  const repo = await tempFolder('kettu-child-wt-repo-')
  initGitRepo(repo)
  const { host, window, start, run, owned } = await install(true, { projectDir: repo })
  const scratchParent = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: null,
  })
  const scratchChild = await start(scratchParent.id)
  expect(owned().find((s) => s.id === scratchChild)).toMatchObject({
    parentId: scratchParent.id,
    scratch: true,
  })
  const badScratch = await run(
    { session: scratchParent.id, asChild: true },
    { project: host.project },
  )
  expect(badScratch.failed).toBe(true)

  const wtParent = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
    worktree: { base: 'HEAD' },
  })
  expect(wtParent.worktree?.path).toBeTruthy()
  const wtChild = await start(wtParent.id)
  expect(owned().find((s) => s.id === wtChild)).toMatchObject({ parentId: wtParent.id })
  expect(host.host.sessions.sessionFolder(wtChild)).toBe(wtParent.worktree?.path)
})

it('allows real worksFor child creation on user sessions and rejects non-user routine parents', async () => {
  const { host, window, id, inside, owned } = await install(false)
  const userParent = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  const okTool = await inside.pluginTools.call(
    pluginToolName('child-tools', 'work'),
    {},
    userParent.id,
  )
  const okText = (okTool.content[0] as { text: string }).text
  const okResult = JSON.parse(okText) as PluginKettuToolResult
  expect(okResult.failed, okResult.text).toBe(false)
  const childId = (okResult.data as { id: string }).id
  await window.untilStatus(childId, 'ready')
  expect(owned().find((s) => s.id === childId)).toMatchObject({
    parentId: userParent.id,
    startedBy: `plugin:${id}`,
  })

  const routine = await window.request('routines.create', {
    name: 'Daily',
    prompt: 'Check status',
    agentId: 'fake-agent',
    projectPath: host.project,
    options: [],
    trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '03:00' } },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 15,
    keptRunSessions: 10,
  })
  await window.request('routines.runNow', { routineId: routine.id })
  const routineSessionId = await vi.waitFor(async () => {
    const { runs } = await window.request('routines.runs', { routineId: routine.id })
    const sid = runs[0]?.sessionId
    if (!sid) throw new Error('Routine session not started yet')
    return sid
  })
  await window.untilStatus(routineSessionId, 'ready')
  const nonUserTool = await inside.pluginTools.call(
    pluginToolName('child-tools', 'work'),
    {},
    routineSessionId,
  )
  const nonUserText = (nonUserTool.content[0] as { text: string }).text
  const nonUserResult = JSON.parse(nonUserText) as PluginKettuToolResult
  expect(nonUserResult.failed).toBe(true)
  expect(nonUserResult.text).toMatch(/user session/i)
})

it('caps plugin child mode by plugin widestMode and worksFor caller hold', async () => {
  const modeSettings: HostSettings = {
    locale: 'en',
    agents: { 'fake-agent': { enabled: true }, 'claude-code': { enabled: true } },
    addedAgents: DEFAULT_SETTINGS.addedAgents,
    disabledAgents: DEFAULT_SETTINGS.disabledAgents,
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: { 'claude-code': 'bypassPermissions' },
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    localizeUpstreamTitles: true,
    sessionTitleConstraints: '',
    thinkingTranslationModel: { mode: 'follow' },
    initialSetupDone: true,
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
  const { host, window, id, inside, run } = await install(true, {
    fakeAs: ['claude-code'],
    agentEnv: { FAKE_AGENT_EXTRA_MODES: 'default,acceptEdits,auto,bypassPermissions' },
    settings: modeSettings,
  })
  const parent = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(parent.id)
  await window.untilStatus(parent.id, 'ready')
  expect(effectiveModeOf('claude-code', window.thread(parent.id).session.config)?.value).toBe(
    'bypassPermissions',
  )

  await window.request('plugins.setControls', {
    pluginId: id,
    controls: { widestMode: 'accept-edits' },
  })
  for (const extra of [{}, { mode: 'full-access' }]) {
    const res = await run({ session: parent.id, asChild: true }, { agent: 'claude-code', ...extra })
    expect(res.failed, res.text).toBe(false)
    const childId = (res.data as { id: string }).id
    await window.open(childId)
    await window.untilStatus(childId, 'ready')
    expect(effectiveModeOf('claude-code', window.thread(childId).session.config)?.value).toBe(
      'acceptEdits',
    )
  }

  // Narrower worksFor caller hold caps child even when plugin widestMode is full-access.
  await window.request('plugins.setControls', {
    pluginId: id,
    controls: { widestMode: 'full-access' },
  })
  const pluginTools = inside.pluginTools as unknown as {
    deps: { holdOf?: (sid: string) => unknown }
  }
  const origHoldOf = pluginTools.deps.holdOf
  pluginTools.deps.holdOf = (sid) =>
    sid === parent.id ? { outside: true, level: 'read' } : (origHoldOf?.(sid) ?? null)
  try {
    const narrowed = await inside.pluginTools.call(
      pluginToolName('child-tools', 'work'),
      { agent: 'claude-code', mode: 'full-access' },
      parent.id,
    )
    const parsed = JSON.parse(
      (narrowed.content[0] as { text: string }).text,
    ) as PluginKettuToolResult
    expect(parsed.failed, parsed.text).toBe(false)
    const narrowedId = (parsed.data as { id: string }).id
    await window.open(narrowedId)
    await window.untilStatus(narrowedId, 'ready')
    expect(effectiveModeOf('claude-code', window.thread(narrowedId).session.config)?.value).toBe(
      'default',
    )
  } finally {
    pluginTools.deps.holdOf = origHoldOf
  }
})

it('rejects bot_main, bot_work, subagent, and archived-project parents even with sessions.control', async () => {
  const { host, window, run } = await install(true)
  const bot = await window.request('bots.create', {
    name: 'Ops',
    handle: 'ops',
    agentId: 'fake-agent',
    grants: [{ kind: 'project', hostId: null, path: host.project, level: 'read' }],
  })
  const botWork = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Check',
    prompt: 'Check',
    agentId: 'fake-agent',
  })
  const botWorkId = botWork.sessionId!
  await window.untilStatus(botWorkId, 'ready')
  const botMain = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  const records = (host.host.sessions as unknown as { records: Map<string, { origin: string }> })
    .records
  const botMainRecord = records.get(botMain.id)
  if (botMainRecord) botMainRecord.origin = 'bot_main'
  const subParent = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  const subRecord = records.get(subParent.id)
  if (subRecord) subRecord.origin = 'subagent'

  for (const sid of [botWorkId, botMain.id, subParent.id]) {
    await expect(run({ session: sid, asChild: true }), sid).rejects.toThrow('With asChild')
  }

  const archivedProjParent = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.request('projects.archive', { path: host.project })
  const resArchived = await run({ session: archivedProjParent.id, asChild: true })
  expect(resArchived.failed).toBe(true)
  expect(resArchived.text).toMatch(/archived/i)
})

it('accounts SessionStarts quota and releases slots on failed asChild starts', async () => {
  const { window, id, start, run, limits } = await install()
  const parent = await start()
  await window.request('plugins.setControls', { pluginId: id, controls: { sessionsPerDay: 2 } })
  const other = await tempFolder('kettu-quota-other-')
  await window.request('projects.add', { path: other })
  const failed = await run({ session: parent, asChild: true }, { project: other })
  expect(failed.failed).toBe(true)
  expect(await limits()).toMatchObject({ perDay: 2, startedToday: 1 })

  const child = await start(parent)
  expect(child).toBeTruthy()
  expect(await limits()).toMatchObject({ perDay: 2, startedToday: 2 })
  await expect(run({ session: parent, asChild: true })).rejects.toThrow(/2 sessions/i)
})

it.each([false, true])('checks sidebar access with sessions.control = %s', async (control) => {
  const { host, window, start, run, owned } = await install(control)
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await expect(run({ session: id, asChild: 'yes' })).rejects.toThrow('true or false')
  await expect(run({ session: id, asChild: false })).rejects.toThrow('session may name only')
  if (control) {
    const child = await start(id)
    expect(owned()).toMatchObject([{ id: child, parentId: id }])
  } else {
    await expect(run({ session: id, asChild: true })).rejects.toThrow('With asChild')
    expect(owned()).toHaveLength(0)
  }
})

it('rejects a remote host via SessionTools and startFromTool', async () => {
  const { host, id, start, run } = await install()
  const parent = await start()
  const remoteHost: HostBridgeTarget = {
    hostId: 'devbox',
    name: 'DevBox',
    platform: 'linux',
    online: true,
    self: false,
    projects: [{ path: host.project, name: 'proj' }],
    agents: [],
    load: { cpuPct: 10, memPct: 20, workingSessions: 0 },
  }
  const dispatcher = (
    host.host as unknown as {
      dispatcher: { resolveTarget: (r: string) => unknown; resolveHost: (r: string) => unknown }
    }
  ).dispatcher
  vi.spyOn(dispatcher, 'resolveTarget').mockResolvedValue(remoteHost as never)
  vi.spyOn(dispatcher, 'resolveHost').mockResolvedValue(remoteHost as never)
  const viaTools = await run({ session: parent, asChild: true }, { host: 'devbox' })
  expect(viaTools.failed).toBe(true)
  expect(viaTools.text).toMatch(/same host/i)

  await expect(
    host.host.sessions.startFromTool(`plugin:${id}`, {
      parentId: parent,
      agentId: 'fake-agent',
      prompt: 'Remote child',
      targetHostId: 'devbox',
      options: {},
      report: false,
    }),
  ).rejects.toThrow(/same host/i)
})

it('rejects child start when parent archives during create awaits', async () => {
  const { host, window, start, run, owned } = await install()
  const parent = await start()
  let entered!: () => void
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve
  })
  let release!: () => void
  const releasePromise = new Promise<void>((resolve) => {
    release = resolve
  })
  const agents = (
    host.host.sessions as unknown as {
      deps: { agents: { syncExternalConfig?: (a: string, p: string) => Promise<boolean> } }
    }
  ).deps.agents
  const orig = agents.syncExternalConfig
  agents.syncExternalConfig = async (agentId, projectPath) => {
    entered()
    await releasePromise
    return (await orig?.call(agents, agentId, projectPath)) ?? false
  }
  try {
    const childRun = run({ session: parent, asChild: true })
    await enteredPromise
    const archiving = window.request('sessions.archive', { sessionId: parent })
    release()
    const [childResult] = await Promise.all([childRun, archiving])
    expect(childResult.failed).toBe(true)
    expect(childResult.text).toMatch(/archived/i)
    expect(owned()).toHaveLength(1)
  } finally {
    agents.syncExternalConfig = orig
  }
})

it('discards newly created worktree when parent is deleted during createWorktree', async () => {
  const repo = await tempFolder('kettu-child-wt-del-')
  initGitRepo(repo)
  const { host, window, start, run } = await install(true, { projectDir: repo })
  const parent = await start()
  const worktrees = (
    host.host.sessions as unknown as {
      worktrees: {
        createWorktree: (...args: unknown[]) => Promise<{ path: string }>
        dropBranchName: (p: string) => void
        discardWorktree: (projectPath: string, wt: { path: string }) => Promise<void>
      }
    }
  ).worktrees
  const origCreate = worktrees.createWorktree.bind(worktrees)
  const dropSpy = vi.spyOn(worktrees, 'dropBranchName')
  const discardSpy = vi.spyOn(worktrees, 'discardWorktree')
  let createdPath = ''
  worktrees.createWorktree = async (...args: unknown[]) => {
    const wt = await origCreate(...args)
    createdPath = wt.path
    await window.request('sessions.delete', { sessionId: parent })
    return wt
  }
  try {
    const res = await run({ session: parent, asChild: true }, { worktree: true })
    expect(res.failed).toBe(true)
    expect(createdPath).toBeTruthy()
    expect(dropSpy).toHaveBeenCalledWith(createdPath)
    expect(discardSpy).toHaveBeenCalledWith(
      host.project,
      expect.objectContaining({ path: createdPath }),
    )
    await Promise.all(discardSpy.mock.results.map((r) => r.value))
    await vi.waitFor(() => expect(existsSync(createdPath)).toBe(false))
  } finally {
    worktrees.createWorktree = origCreate
  }
})
