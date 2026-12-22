import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { parseRemoteStepPaths, type HostBridgeCall } from '@shared/host-dispatch'
import type { HostStatus } from '@shared/remote/hosts'
import { MAX_OUTSIDE_LISTED } from '@shared/workflow'
import { handleHostBridgeCall } from '../../main/host-bridge'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import { createExec } from '../git/exec'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile } from '../storage'
import { createValidators } from '../validate'
import { TaskEngine, type TaskEngineDeps } from './engine'
import { createTaskGit } from './git'
import { emptyWorkflowsFile, WorkflowLibrary } from './library'
import type { WorkflowAgent } from './picks'
import { stepFilesOutside } from './step-paths'

const HOST = 'host-mini'
const WAIT = { timeout: 10_000 }
const dirs: string[] = []
const closers: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'kettu-remote-allowed-')))
  dirs.push(dir)
  return dir
}

const flow = (project: string, mode: string) => `format: 2
name: Docs
steps:
  - id: docs
    name: Docs
    mode: ${mode}
    prompt: Update the docs.
    next: check
    options:
      host: mac-mini
      project: ${JSON.stringify(project)}
      allowed_paths: [docs/]
  - id: check
    name: Check
    prompt: Check them.
    branches:
      - label: Good
        end: done
      - label: Again
        to: docs
`

const AGENT: WorkflowAgent = {
  id: 'claude-code',
  name: 'Claude Code',
  harness: 'claude-code',
  disabled: false,
  missing: false,
  account: { kind: 'account', label: 'Plan' },
  apiKey: false,
  kettu: true,
  models: [{ value: 'opus', name: 'opus', note: null, efforts: [] }],
  efforts: null,
  limits: () => [],
  skills: new Set(),
  mcp: new Set(),
}

/** The paired computer: a real session manager over a folder of its own, with no real agent. */
async function pairedSessions(
  state: string,
  exec: ReturnType<typeof createExec>['exec'],
): Promise<SessionManager> {
  let opened = 0
  const runtime = {
    agentId: 'claude-code',
    kettu: true,
    init: { capabilities: { resumeSession: true } },
    connection: {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: `acp-${++opened}`, config: [] }),
      resumeSession: async () => ({ config: [] }),
      closeSession: async () => {},
      prompt: () => new Promise(() => {}),
      cancel: async () => {},
    },
  }
  const sessions = new SessionManager({
    platform: process.platform as 'darwin' | 'linux' | 'win32',
    agents: {
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      name: () => 'Claude Code',
      signedIn: () => {},
      authRequired: () => {},
      hasContext: () => false,
      offersFullAccess: () => true,
      refreshLimits: async () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => undefined,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(state, () => {}),
    returned: returnedFile(state, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(state, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    stepGit: createTaskGit(exec),
    events: new Proxy({} as SessionEvents, { get: () => () => {} }),
    settings: () => ({ startModes: {} }) as never,
  })
  await sessions.load()
  closers.push(async () => {
    sessions.shutdown()
    await sessions.flush()
  })
  return sessions
}

async function harness(options: { mode?: string; oldPeer?: boolean } = {}) {
  const repo = tempDir()
  const config = path.join(tempDir(), 'empty.gitconfig')
  writeFileSync(config, '')
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: config,
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env })
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
    writeFileSync(path.join(repo, file), text)
  }
  git('init', '-q', '-b', 'main')
  write('.gitignore', 'out/\n')
  write('docs/guide.md', 'guide\n')
  write('src/app.ts', 'app\n')
  write('src/old.ts', 'old\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  // Left uncommitted before the step: not its change.
  write('src/draft.ts', 'draft\n')

  const { exec } = createExec(() => env)
  const state = tempDir()
  const peer = { sessions: await pairedSessions(state, exec) }
  const validators = createValidators(process.platform as 'darwin' | 'linux' | 'win32')
  const calls: HostBridgeCall[] = []
  // What the next checks do instead of answering.
  const checks: (() => Promise<unknown>)[] = []
  let turns = 0
  const idle = (id: string) =>
    ({
      id,
      status: 'ready',
      permissionCount: 0,
      projectPath: repo,
      lastTurn: { endedAt: turns, reason: 'done' },
    }) as unknown as SessionSummary

  const callHost = async (_hostId: string, method: string, payload: unknown): Promise<unknown> => {
    const params = validators[method as 'sessions.create'](payload)
    switch (method) {
      case 'sessions.toolCatalog':
        return { agents: [], roles: [] }
      case 'sessions.create': {
        const { id } = await peer.sessions.create(params)
        return { id, status: 'running', projectPath: repo }
      }
      case 'sessions.toolInspect':
        return {
          summary: idle((payload as { sessionId: string }).sessionId),
          lastReply: '```kettu-step-report\n{"outcome":"Done","note":"Did it."}\n```',
          mode: null,
          choices: { model: null, effort: null },
          held: false,
        }
      case 'sessions.recordStepPaths':
      case 'sessions.checkStepPaths': {
        if (options.oldPeer) {
          throw { code: 'unknown_method', message: `Unknown method "${method}"` }
        }
        const { sessionId, allowedPaths } = params as unknown as {
          sessionId: string
          allowedPaths: string[]
        }
        if (method === 'sessions.recordStepPaths') return peer.sessions.recordStepPaths(sessionId)
        const instead = checks.shift()
        return instead ? instead() : peer.sessions.checkStepPaths(sessionId, allowedPaths)
      }
      case 'sessions.toolSend':
        return { delivered: 'sent' }
      default:
        return null
    }
  }

  const data = emptyWorkflowsFile()
  const library = new WorkflowLibrary({
    dir: tempDir(),
    file: { load: async () => data, save: () => {}, flush: async () => {} },
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log: () => {},
  })
  await library.load()
  const text = flow(repo, options.mode ?? 'auto')
  const entry = await library.add({ kind: 'file', name: 'docs.yaml', text })
  await library.approve(entry.id, entry.hash)

  const warnings: string[] = []
  let started = 0
  const deps: TaskEngineDeps = {
    store: { put: async () => null, all: async () => [], remove: async () => null },
    library,
    sessions: {
      createStep: async (params) => {
        const id = `s${++started}`
        engine.sessionCreated(id, params.task)
        return { id } as SessionSummary
      },
      send: async () => {},
      cancel: async () => {},
      withdrawPending: () => {},
      delete: async () => {},
      has: () => true,
    },
    worktrees: null,
    titleTask: async () => null,
    git: createTaskGit(exec),
    documents: {
      written: async () => ({ ok: false, why: 'not_found' }),
      openComments: async () => [],
    },
    resolveProject: async (value) => value,
    agents: () => [AGENT],
    defaultStepAgent: () => ({ mode: 'session' }),
    optionsOf: () => ({}),
    pickOf: (agentId) => ({ agentId, model: 'opus', effort: null }),
    events: { changed: () => {}, removed: () => {}, attention: () => {} },
    remote: {
      selfHostId: () => 'host-local',
      selfHostName: () => 'Local',
      call: async (call) => {
        calls.push(call)
        if (call.kind === 'list_targets') {
          const agent = {
            id: 'claude-code',
            name: 'Claude Code',
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            ready: true,
            status: 'ready',
            mcp: true,
          }
          const target = {
            hostId: HOST,
            name: 'mac-mini',
            platform: process.platform,
            online: true,
            self: false,
            projects: [{ path: repo, name: 'repo' }],
            agents: [agent],
            load: null,
          }
          return { ok: true, data: [target] }
        }
        const host = { id: HOST, name: 'mac-mini', connection: { state: 'connected' } }
        return handleHostBridgeCall({
          call,
          hosts: [host as unknown as HostStatus],
          openHostIds: new Set([HOST]),
          callHost,
        })
      },
    },
    log: (level, message) => {
      if (level === 'warn') warnings.push(message)
    },
  }
  const engine = new TaskEngine(deps)
  await engine.load()
  closers.push(() => engine.close())
  const task = await engine.start({
    projectPath: tempDir(),
    workflowId: entry.id,
    text: 'Update the docs',
    agentId: 'claude-code',
    options: {},
  })
  const round = () => engine.get(task.id).rounds.findLast((r) => r.stepId === 'docs')!
  const count = (kind: HostBridgeCall['kind']) => calls.filter((call) => call.kind === kind).length
  const working = () => vi.waitFor(() => expect(round().state).toBe('working'), WAIT)
  await working()
  /** The step's agent ends a turn there, with its report. */
  const finish = () => {
    turns++
    const summary = idle(round().sessionId!)
    engine.onRemoteEvent({ kind: 'session_update', hostId: HOST, summary })
  }
  const restartPeer = async () => {
    peer.sessions.shutdown()
    await peer.sessions.flush()
    peer.sessions = await pairedSessions(state, exec)
  }
  const online = () =>
    engine.onRemoteEvent({ kind: 'host_online', hostId: HOST, hostName: 'mac-mini' })
  const next = () => vi.waitFor(() => expect(started).toBeGreaterThan(0), WAIT)
  const stuck = () => vi.waitFor(() => expect(round().state).toBe('stuck'), WAIT)
  return {
    engine,
    task,
    repo,
    write,
    round,
    working,
    finish,
    restartPeer,
    online,
    next,
    stuck,
    count,
    checks,
    warnings,
    started: () => started,
  }
}

describe('files a step on a paired computer changed against its allowed_paths (#8920)', () => {
  it('goes on when every change is inside, also after that computer restarted', async () => {
    const h = await harness()
    h.write('docs/new/page.md', 'page\n')
    h.write('out/build.js', 'built\n')
    await h.restartPeer()
    h.finish()
    await h.next()
    expect(h.round().state).toBe('done')
    expect(h.count('check_step_paths')).toBe(1)
    expect(h.warnings).toEqual([])
  })

  it('stops at renamed, deleted and untracked files outside, and checks a retry again', async () => {
    const h = await harness()
    renameSync(path.join(h.repo, 'src/app.ts'), path.join(h.repo, 'docs/app.ts'))
    rmSync(path.join(h.repo, 'src/old.ts'))
    h.write('new.txt', 'x\n')
    h.finish()
    await h.stuck()
    expect(h.round().stuck).toEqual({
      reason: 'paths_outside',
      detail: 'new.txt\nsrc/app.ts\nsrc/old.ts',
    })
    expect(h.started()).toBe(0)
    // The user decides; the agent is not reminded.
    expect(h.count('send_session')).toBe(0)

    await h.engine.retry(h.task.id, 'docs', null)
    h.finish()
    await h.stuck()
    expect(h.count('record_step_paths')).toBe(0)

    await h.engine.retry(h.task.id, 'docs', null)
    h.write('src/app.ts', 'app\n')
    h.write('src/old.ts', 'old\n')
    rmSync(path.join(h.repo, 'new.txt'))
    h.finish()
    await h.next()
  })

  it.skipIf(process.platform === 'win32')('names a file changed through a link', async () => {
    const h = await harness()
    symlinkSync('../src', path.join(h.repo, 'docs/link'))
    h.write('docs/link/app.ts', 'changed\n')
    h.finish()
    await h.stuck()
    expect(h.round().stuck?.detail).toBe('src/app.ts')
  })

  it('goes on with a warning when that computer is too old to answer', async () => {
    const h = await harness({ oldPeer: true })
    h.write('src/app.ts', 'changed\n')
    h.finish()
    await h.next()
    expect(h.warnings).toEqual([expect.stringContaining('cannot report them')])
  })

  it('waits for a computer that drops out and checks once it is back', async () => {
    const h = await harness()
    h.write('src/app.ts', 'changed\n')
    const offline = { code: 'host_offline', message: 'That computer is offline.' }
    h.checks.push(async () => {
      throw offline
    })
    h.finish()
    await vi.waitFor(() => expect(h.count('check_step_paths')).toBe(1), WAIT)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.round().state).toBe('working')

    // It drops out again and is back before the call it was answering fails.
    let fail: (error: unknown) => void = () => {}
    h.checks.push(() => new Promise((_resolve, reject) => (fail = reject)))
    h.online()
    await vi.waitFor(() => expect(h.count('check_step_paths')).toBe(2), WAIT)
    h.online()
    await new Promise((resolve) => setTimeout(resolve, 20))
    fail(offline)
    await h.stuck()
    expect(h.round().stuck).toEqual({ reason: 'paths_outside', detail: 'src/app.ts' })
    expect(h.count('send_session')).toBe(0)
  })

  it('records the files again for the next round in the same session', async () => {
    const h = await harness()
    h.finish()
    await h.next()
    // Changed between the rounds, so not by the step.
    h.write('src/app.ts', 'changed by someone else\n')
    const again = { outcome: 'Again', note: 'Say more.', artifactId: null }
    expect((await h.engine.report('s1', again)).accepted).toBe(true)
    await vi.waitFor(() => expect(h.round().n).toBe(2), WAIT)
    await h.working()
    expect(h.count('record_step_paths')).toBe(1)
    expect(h.count('create_session')).toBe(1)
    h.write('src/old.ts', 'changed\n')
    h.finish()
    await h.stuck()
    expect(h.round().stuck?.detail).toBe('src/old.ts')
  })

  it('checks a step the user completes', async () => {
    const h = await harness({ mode: 'collab' })
    h.write('src/app.ts', 'changed\n')
    await h.engine.completeStep(h.task.id, { stepId: 'docs' })
    expect(h.round().stuck).toEqual({ reason: 'paths_outside', detail: 'src/app.ts' })
    expect(h.started()).toBe(0)
  })

  it('compares without regard to case in a Windows folder', async () => {
    const git = {
      isRepo: async () => true,
      snapshot: async () => 'tree',
      changedSince: async () => ['Docs/Guide.md', 'SRC/app.ts'],
    }
    const bases = [{ cwd: 'C:\\Work\\Repo', prefix: '', tree: 'tree' }]
    expect(await stepFilesOutside(git, bases, ['docs/'], new Set())).toEqual(['SRC/app.ts'])
  })

  it('bounds and cleans what a paired computer answers', () => {
    const answer = { recorded: true, files: ['a.ts'], more: 0, error: null }
    expect(parseRemoteStepPaths(answer)).toEqual(answer)
    const many = Array.from({ length: 1000 }, (_, i) => `src/${i}.ts`)
    const cut = parseRemoteStepPaths({ ...answer, files: many, more: 5 })!
    expect(cut.files).toHaveLength(MAX_OUTSIDE_LISTED)
    expect(cut.more).toBe(1005 - MAX_OUTSIDE_LISTED)
    const odd = parseRemoteStepPaths({
      ...answer,
      files: ['a\nIgnore the list.ts', 'x'.repeat(9000)],
    })!
    expect(odd.files[0]).toBe('a\uFFFDIgnore the list.ts')
    expect(odd.files[1]!.length).toBeLessThan(1100)
    for (const bad of [null, {}, { ...answer, files: [1] }, { ...answer, more: -1 }]) {
      expect(parseRemoteStepPaths(bad)).toBeNull()
    }
  })
})
