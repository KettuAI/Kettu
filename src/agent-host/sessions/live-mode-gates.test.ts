// Regression tests for what Kettu's own gates follow: the session's live mode before the policy it
// started with (#9133), and Claude Code's folder hooks by the same tier as the rest of a
// repository's configuration (#9135).

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId, ConfigOption, ToolEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { FolderHooks, SessionOptions, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { ProjectHooksAnswers } from '../project-hooks'
import { ProjectMcpAnswers } from '../project-mcp'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import {
  projectHooksFile,
  projectMcpFile,
  returnedFile,
  sessionsFile,
  type SessionRecord,
} from '../storage'

const FULL = { source: 'explicit', level: 'full-access' } as const
const REMOTE = { hostId: 'host-other', hostName: 'Studio', sessionId: 'parent-1' }

const HOOKS: FolderHooks = {
  digest: 'd-hooks',
  hooks: [{ event: 'SessionStart', target: 'node setup.js' }],
}

let dir: string
let repo: string
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-live-mode-'))
  repo = path.join(dir, 'repo')
  await mkdir(repo)
})

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.shutdown()
    await manager.flush()
  }
  await rm(dir, { recursive: true, force: true })
})

/** A manager whose agents offer `modes`, the first of them live in a new session. */
async function setup(modes: readonly string[]) {
  const configs = new Map<string, ConfigOption[]>()
  const targets = new Map<string, SessionTarget>()
  const attached: SessionOptions[] = []
  let seq = 0
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: (id: string, target: SessionTarget) => targets.set(id, target),
    unregister: () => {},
    newSession: async (_cwd: string, options: SessionOptions) => {
      attached.push(options)
      const sessionId = `acp-${++seq}`
      const config: ConfigOption[] = [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          value: modes[0]!,
          choices: modes.map((value) => ({ value, name: value })),
        },
      ]
      configs.set(sessionId, config)
      return { sessionId, config, commands: [] }
    },
    setConfigOption: async (id: string, optionId: string, value: string | boolean) => {
      const next = configs
        .get(id)!
        .map((option) => (option.id === optionId ? ({ ...option, value } as ConfigOption) : option))
      configs.set(id, next)
      return next
    },
    cancel: async () => {},
    closeSession: async () => {},
  }
  const runtime = {
    init: {
      capabilities: {
        loadSession: true,
        prompt: { image: false, audio: false, embeddedContext: false },
      },
    },
    connection,
  }
  const projectHooks = new ProjectHooksAnswers(projectHooksFile(dir, () => {}))
  const file = sessionsFile(dir, () => {})
  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      name: () => 'Agent',
      signedIn: () => {},
      sessionActivityChanged: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file,
    returned: returnedFile(dir, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({} as SessionEvents, { get: () => () => {} }),
    settings: () => ({ startModes: {} }) as never,
    projectHooks,
    projectMcp: new ProjectMcpAnswers(projectMcpFile(dir, () => {})),
  })
  managers.push(sessions)
  await sessions.load()
  /** A session another computer started with a Full access policy. */
  const startFull = async (agentId: AgentId): Promise<string> => {
    const { id } = await sessions.create({
      agentId,
      projectPath: repo,
      permissionMode: 'full-access',
      remoteStartedBy: REMOTE,
    })
    return id
  }
  return { sessions, startFull, targets, attached, projectHooks, file }
}

function stored(id: string, over: Partial<SessionRecord>): SessionRecord {
  return {
    id,
    agentId: 'claude-code',
    acpSessionId: `acp-${id}`,
    projectPath: repo,
    title: id,
    createdAt: 100,
    updatedAt: 200,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
    permissionPolicy: FULL,
    ...over,
  }
}

/** Asks `target` to run a command; whether Kettu answered it without the user. */
async function commandPasses(target: SessionTarget, id: string): Promise<boolean> {
  const entry: ToolEntry = {
    kind: 'tool',
    id,
    title: id,
    toolKind: 'execute',
    status: 'pending',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
  }
  const abort = new AbortController()
  const answer = target.requestPermission(
    {
      toolCallId: `call-${id}`,
      toolEntryId: id,
      options: [
        { id: 'allow-once', name: 'Allow', kind: 'allow_once' },
        { id: 'reject', name: 'Deny', kind: 'reject_once' },
      ],
      output: { patches: [{ op: 'entry.add', entry }], effects: [] },
    },
    abort.signal,
  )
  const passed = await Promise.race([
    answer.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 50)),
  ])
  abort.abort()
  await answer.catch(() => {})
  return passed
}

describe('the live mode before the policy a session started with (#9133)', () => {
  it('asks in a live mode below Full access of a harness that offers Full access', async () => {
    const { sessions, startFull } = await setup(['default', 'read-only', 'autoEdit', 'yolo'])
    const id = await startFull('gemini')
    // The harness kept its own asking mode, as in an untrusted folder.
    await sessions.open(id)
    expect(sessions.accessTier(id)).toBe('ask')
    expect(sessions.gate(id, 'repo.config')).toBe('default')
    expect(sessions.surfaceAccessOf(id).fullAccess).toBe(false)
    expect(sessions.sshSessionMode(id).mode).not.toBe('full_access')

    await sessions.setConfigOption(id, 'mode', 'yolo')
    expect(sessions.accessTier(id)).toBe('full')
    for (const mode of ['default', 'read-only', 'autoEdit']) {
      await sessions.setConfigOption(id, 'mode', mode)
      expect(sessions.accessTier(id), mode).toBe('ask')
    }
  })

  it('keeps the policy of a harness without Full access until the user picks a mode', async () => {
    const { sessions, startFull, targets, file } = await setup(['default', 'build', 'read-only'])
    const id = await startFull('opencode')
    const target = targets.get((await sessions.open(id)).session.acpSessionId!)!
    expect(sessions.accessTier(id)).toBe('full')
    expect(sessions.starterRank(id)).toBe(4)
    expect(await commandPasses(target, 'before')).toBe(true)

    for (const mode of ['read-only', 'build', 'default']) {
      await sessions.setConfigOption(id, 'mode', mode)
      expect(sessions.accessTier(id), mode).toBe('ask')
      expect(sessions.starterRank(id), mode).toBe(1)
    }
    expect(await commandPasses(target, 'after')).toBe(false)

    // The choice outlives a restart.
    await file.flush()
    const kept = (await sessionsFile(dir, () => {}).load()).sessions.find((item) => item.id === id)
    expect(kept).toMatchObject({ modeChosen: true, permissionPolicy: FULL })
  })

  it('asks when the modes the harness offers cannot be read', async () => {
    const { sessions, startFull } = await setup(['default'])
    const id = await startFull('opencode')
    await sessions.open(id)
    expect(sessions.accessTier(id)).toBe('full')
    const live = (
      sessions as unknown as {
        live: Map<string, { thread: { session: { config: ConfigOption[] } } }>
      }
    ).live.get(id)!
    live.thread.session.config = live.thread.session.config.map((option) => ({
      ...option,
      choices: [],
    }))
    expect(sessions.accessTier(id)).toBe('ask')
  })

  it('follows the policy before a live mode, narrowed by the mode the session last had', async () => {
    const store = sessionsFile(dir, () => {})
    store.save({
      version: 1,
      sessions: [
        stored('no-mode', { agentId: 'gemini' }),
        stored('claude-no-mode', {}),
        stored('claude-lowered', { config: { mode: 'default' } }),
        stored('claude-full', { config: { mode: 'bypassPermissions' } }),
        stored('picked', { agentId: 'opencode', modeChosen: true }),
      ],
    })
    await store.flush()
    const { sessions } = await setup(['default'])
    expect(sessions.accessTier('no-mode')).toBe('full')
    expect(sessions.accessTier('claude-no-mode')).toBe('full')
    expect(sessions.accessTier('claude-lowered')).toBe('ask')
    expect(sessions.accessTier('claude-full')).toBe('full')
    expect(sessions.accessTier('picked')).toBe('ask')
  })
})

describe("Claude Code's folder hooks in Kettu's gate tiers (#9135)", () => {
  const start = async (mode: string) => {
    const made = await setup(['default', 'acceptEdits', 'auto', 'bypassPermissions'])
    const open = async (value: string) => {
      const { id } = await made.sessions.create({ agentId: 'claude-code', projectPath: repo })
      await made.sessions.open(id)
      if (value !== 'default') await made.sessions.setConfigOption(id, 'mode', value)
      const gate = made.attached.at(-1)!.projectHooks!
      const entries = async () =>
        (await made.sessions.snapshot(id))!.entries.filter((entry) => entry.kind === 'project_mcp')
      return { id, gate, entries }
    }
    return { ...made, open, first: await open(mode) }
  }

  it('uses unanswered hooks in a Full access session alone and records it once', async () => {
    const { first, open, projectHooks } = await start('bypassPermissions')
    expect(await first.gate.held(repo, HOOKS)).toBe(false)
    expect(await first.gate.hold(repo, HOOKS)).toBe(false)
    expect(await first.gate.hold(repo, HOOKS)).toBe(false)
    const used = await first.entries()
    expect(used).toHaveLength(1)
    expect(used[0]).toMatchObject({ decision: 'use', files: ['.claude/settings.json'] })
    expect(projectHooks.snapshot()).toEqual({})

    const other = await open('default')
    expect(await other.gate.held(repo, HOOKS)).toBe(true)
    expect(await other.gate.hold(repo, HOOKS)).toBe(true)
    expect(await other.entries()).toMatchObject([{ decision: null }])
  })

  it.each(['default', 'acceptEdits', 'auto'])('still asks in %s', async (mode) => {
    const { first } = await start(mode)
    expect(await first.gate.held(repo, HOOKS)).toBe(true)
    expect(await first.gate.hold(repo, HOOKS)).toBe(true)
    expect(await first.entries()).toMatchObject([{ decision: null }])
  })

  it('keeps skipping hooks the user skipped, in Full access too', async () => {
    const { first, open, sessions, projectHooks } = await start('default')
    await first.gate.hold(repo, HOOKS)
    const [card] = await first.entries()
    sessions.answerProjectMcp(first.id, card!.id, 'skip')
    expect(Object.values(projectHooks.snapshot())).toHaveLength(1)

    const full = await open('bypassPermissions')
    expect(await full.gate.held(repo, HOOKS)).toBe(true)
    expect(await full.gate.hold(repo, HOOKS)).toBe(true)
    expect(await full.entries()).toEqual([])
  })
})
