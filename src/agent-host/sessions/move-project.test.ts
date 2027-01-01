import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConfigOption, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptBlock, PromptResult } from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostError } from '../errors'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

interface Prompt {
  acpSessionId: string
  text: string
  done: (result: PromptResult) => void
}

const ENDED: PromptResult = { stopReason: 'end_turn', tokens: null, models: [] }

/** `betaLinked`: Beta is stored under a link to its folder, as macOS stores `/tmp`. */
async function harness({ betaLinked = false } = {}) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-move-project-')))
  tempDirs.push(dir)
  const repoA = path.join(dir, 'repo-a')
  const repoB = path.join(dir, 'repo-b')
  const unlisted = path.join(dir, 'unlisted')
  const scratchRoot = path.join(dir, 'scratch')
  for (const folder of [repoA, repoB, unlisted, scratchRoot])
    await mkdir(folder, { recursive: true })
  const linkB = path.join(dir, 'link-b')
  if (betaLinked) await symlink(repoB, linkB, 'dir')
  const projectList: { path: string; name: string; archivedAt?: number }[] = [
    { path: repoA, name: 'Alpha' },
    { path: betaLinked ? linkB : repoB, name: 'Beta' },
  ]
  // Projects match folders by what they are, as the host's do.
  const folderOf = (folder: string): string => {
    try {
      return realpathSync(folder)
    } catch {
      return folder
    }
  }
  const findProject = (folder: string) =>
    projectList.find((project) => folderOf(project.path) === folderOf(folder))
  /** While set, closing a native session waits for it. */
  const closing: { hold: Promise<void> | null } = { hold: null }

  let seq = 0
  const prompts: Prompt[] = []
  const opened: { cwd: string; acpSessionId: string }[] = []
  const resumed: string[] = []
  const closed: string[] = []
  const scratchMade: string[] = []
  const config: ConfigOption[] = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'm',
      choices: [{ value: 'm', name: 'M' }],
    },
  ]
  const connection: Partial<AgentConnection> = {
    isClosed: false,
    newSession: async (cwd) => {
      const sessionId = `native-${++seq}`
      opened.push({ cwd, acpSessionId: sessionId })
      return { sessionId, config }
    },
    resumeSession: async (acpSessionId) => {
      resumed.push(acpSessionId)
      return { sessionId: acpSessionId, config }
    },
    setConfigOption: async () => config,
    prompt: (acpSessionId, blocks: readonly PromptBlock[]) => {
      const text = blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
      return new Promise<PromptResult>((done) => prompts.push({ acpSessionId, text, done }))
    },
    cancel: async () => {},
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    closeSession: async (acpSessionId) => {
      closed.push(acpSessionId)
      await closing.hold
    },
  }
  const runtime = {
    init: { capabilities: { resumeSession: true, closeSession: true } },
    connection,
  }
  const inside = (folder: string, root: string) =>
    folder === root || folder.startsWith(`${root}${path.sep}`)
  const sessions = new SessionManager({
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    agents: {
      has: () => true,
      name: (id: string) => id,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, value: unknown[]) => value,
      status: () => ({ capabilities: { steering: false }, signIn: 'signed-in' }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => projectList,
      find: findProject,
      findPrimary: findProject,
      resolveDirectory: (folder: string) => realpath(folder),
      spellingOf: (folder: string, owner?: string) => {
        const project = owner === undefined ? findProject(folder) : findProject(owner)
        return project && folderOf(project.path) === folderOf(folder) ? project.path : undefined
      },
      add: async () => {},
    } as unknown as Projects,
    scratch: {
      contains: (folder: string) => inside(folder, scratchRoot),
      create: async () => {
        const folder = path.join(scratchRoot, `scratch-${scratchMade.length + 1}`)
        await mkdir(folder, { recursive: true })
        scratchMade.push(folder)
        return folder
      },
      remember: () => {},
      removeIfEmpty: async () => {},
    } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  /** A session in Alpha whose first turn ended. */
  const talked = async (): Promise<string> => {
    const created = await sessions.create(
      { agentId: 'claude-code', projectPath: repoA, prompt: [{ type: 'text', text: 'Plan in A' }] },
      'win-1',
    )
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    prompts[0]!.done(ENDED)
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))
    return created.id
  }

  const entries = async (sessionId: string): Promise<ThreadEntry[]> =>
    (await sessions.open(sessionId)).entries

  return {
    sessions,
    projectList,
    closing,
    linkB,
    repoA,
    repoB,
    unlisted,
    prompts,
    opened,
    resumed,
    closed,
    scratchMade,
    talked,
    entries,
  }
}

describe('moving a session to another project (#2884)', () => {
  it('lets the agent go and starts it again in the new folder with the conversation', async () => {
    const h = await harness()
    const id = await h.talked()
    const before = h.opened[0]!
    expect(before.cwd).toBe(h.repoA)

    await h.sessions.moveToProject({
      sessionId: id,
      projectPath: h.repoB,
      expectedProjectPath: h.repoA,
    })

    const summary = h.sessions.summary(id)
    expect(summary.projectPath).toBe(h.repoB)
    expect(summary.scratch).toBe(false)
    expect(summary.status).toBe('closed')
    expect(summary.acpSessionId).toBeNull()
    expect(h.closed).toContain(before.acpSessionId)
    const takeover = (await h.entries(id)).find((entry) => entry.kind === 'takeover')
    expect(takeover).toMatchObject({ kind: 'takeover', movedTo: { project: 'Beta' } })

    await h.sessions.prompt(id, [{ type: 'text', text: 'Go on in B' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    // A new session of its own in the new folder; the old one, bound to the old folder, never resumes.
    expect(h.opened.at(-1)!.cwd).toBe(h.repoB)
    expect(h.resumed).not.toContain(before.acpSessionId)
    const sent = h.prompts[1]!
    expect(sent.acpSessionId).toBe(h.opened.at(-1)!.acpSessionId)
    expect(sent.text).toContain('Plan in A')
    expect(sent.text).toContain('Go on in B')
    sent.done(ENDED)
    await vi.waitFor(() => expect(h.sessions.summary(id).status).toBe('ready'))
  })

  it('never resumes a native session of a folder it left, also when it comes back', async () => {
    const h = await harness()
    const id = await h.talked()
    await h.sessions.moveToProject({
      sessionId: id,
      projectPath: h.repoB,
      expectedProjectPath: h.repoA,
    })
    await h.sessions.prompt(id, [{ type: 'text', text: 'In B' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    h.prompts[1]!.done(ENDED)
    await vi.waitFor(() => expect(h.sessions.summary(id).status).toBe('ready'))

    await h.sessions.moveToProject({
      sessionId: id,
      projectPath: h.repoA,
      expectedProjectPath: h.repoB,
    })
    await h.sessions.prompt(id, [{ type: 'text', text: 'Back in A' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(3))
    expect(h.opened.map((item) => item.cwd)).toEqual([h.repoA, h.repoB, h.repoA])
    expect(h.resumed).toEqual([])
    h.prompts[2]!.done(ENDED)
  })

  it('moves to a folder of its own under No project', async () => {
    const h = await harness()
    const id = await h.talked()
    await h.sessions.moveToProject({
      sessionId: id,
      projectPath: null,
      expectedProjectPath: h.repoA,
    })
    const summary = h.sessions.summary(id)
    expect(h.scratchMade).toHaveLength(1)
    expect(summary.projectPath).toBe(h.scratchMade[0])
    expect(summary.scratch).toBe(true)
    const takeover = (await h.entries(id)).find((entry) => entry.kind === 'takeover')
    expect(takeover).toMatchObject({ movedTo: { project: null } })

    // Out of No project again, into a project.
    await h.sessions.moveToProject({
      sessionId: id,
      projectPath: h.repoB,
      expectedProjectPath: h.scratchMade[0]!,
    })
    expect(h.sessions.summary(id)).toMatchObject({ projectPath: h.repoB, scratch: false })
  })

  it('only changes the folder of a session nobody wrote in', async () => {
    const h = await harness()
    const created = await h.sessions.create(
      { agentId: 'claude-code', projectPath: h.repoA },
      'win-1',
    )
    await h.sessions.moveToProject({
      sessionId: created.id,
      projectPath: h.repoB,
      expectedProjectPath: h.repoA,
    })
    expect(h.sessions.summary(created.id).projectPath).toBe(h.repoB)
    expect((await h.entries(created.id)).some((entry) => entry.kind === 'takeover')).toBe(false)
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'First in B' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    expect(h.opened.at(-1)!.cwd).toBe(h.repoB)
    expect(h.prompts[0]!.text).toContain('First in B')
    h.prompts[0]!.done(ENDED)
  })

  it('refuses a move from a list that no longer shows where the session is', async () => {
    const h = await harness()
    const id = await h.talked()
    await expect(
      h.sessions.moveToProject({
        sessionId: id,
        projectPath: h.repoB,
        expectedProjectPath: h.repoB,
      }),
    ).rejects.toThrow(HostError)
    expect(h.sessions.summary(id).projectPath).toBe(h.repoA)
  })

  it('refuses a folder that is no project', async () => {
    const h = await harness()
    const id = await h.talked()
    await expect(
      h.sessions.moveToProject({
        sessionId: id,
        projectPath: h.unlisted,
        expectedProjectPath: h.repoA,
      }),
    ).rejects.toThrow(HostError)
    expect(h.sessions.summary(id).projectPath).toBe(h.repoA)
    expect(h.closed).toEqual([])
  })

  it('refuses a session whose turn is running, and leaves its agent alone', async () => {
    const h = await harness()
    const id = await h.talked()
    await h.sessions.prompt(id, [{ type: 'text', text: 'Still working' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    await expect(
      h.sessions.moveToProject({
        sessionId: id,
        projectPath: h.repoB,
        expectedProjectPath: h.repoA,
      }),
    ).rejects.toThrow(HostError)
    expect(h.sessions.summary(id).projectPath).toBe(h.repoA)
    expect(h.closed).toEqual([])
    h.prompts[1]!.done(ENDED)
  })

  it('refuses a sub-session and a session with sub-sessions', async () => {
    const h = await harness()
    const id = await h.talked()
    const child = await h.sessions.create(
      { agentId: 'claude-code', projectPath: h.repoA, parentId: id },
      'win-1',
    )
    await expect(
      h.sessions.moveToProject({
        sessionId: child.id,
        projectPath: h.repoB,
        expectedProjectPath: h.repoA,
      }),
    ).rejects.toThrow(HostError)
    await expect(
      h.sessions.moveToProject({
        sessionId: id,
        projectPath: h.repoB,
        expectedProjectPath: h.repoA,
      }),
    ).rejects.toThrow(HostError)
    expect(h.sessions.summary(id).projectPath).toBe(h.repoA)
  })

  it('lets one of two moves at once through', async () => {
    const h = await harness()
    const id = await h.talked()
    const results = await Promise.allSettled([
      h.sessions.moveToProject({
        sessionId: id,
        projectPath: h.repoB,
        expectedProjectPath: h.repoA,
      }),
      h.sessions.moveToProject({ sessionId: id, projectPath: null, expectedProjectPath: h.repoA }),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const takeovers = (await h.entries(id)).filter((entry) => entry.kind === 'takeover')
    expect(takeovers).toHaveLength(1)
  })

  it('refuses a project archived since the list was shown', async () => {
    const h = await harness()
    const id = await h.talked()
    h.projectList[1]!.archivedAt = Date.now()
    await expect(
      h.sessions.moveToProject({
        sessionId: id,
        projectPath: h.repoB,
        expectedProjectPath: h.repoA,
      }),
    ).rejects.toThrow(HostError)
    expect(h.sessions.summary(id).projectPath).toBe(h.repoA)
    expect(h.closed).toEqual([])
  })

  it('starts no sub-session in the old folder while the session moves', async () => {
    const h = await harness()
    const id = await h.talked()
    let release = (): void => {}
    h.closing.hold = new Promise<void>((done) => (release = done))
    const moving = h.sessions.moveToProject({
      sessionId: id,
      projectPath: h.repoB,
      expectedProjectPath: h.repoA,
    })
    await vi.waitFor(() => expect(h.closed).toHaveLength(1))
    await expect(
      h.sessions.create({ agentId: 'claude-code', projectPath: h.repoA, parentId: id }, 'win-1'),
    ).rejects.toThrow(HostError)
    release()
    await moving
    expect(h.sessions.summary(id).projectPath).toBe(h.repoB)
  })

  it('moves to a project stored under a link, into the folder as that project names it', async () => {
    const h = await harness({ betaLinked: true })
    const id = await h.talked()
    const result = await h.sessions.moveToProject({
      sessionId: id,
      projectPath: h.repoB,
      expectedProjectPath: h.repoA,
    })
    expect(result).toEqual({ moved: true, projectName: 'Beta' })
    expect(h.sessions.summary(id).projectPath).toBe(h.linkB)
    const takeover = (await h.entries(id)).find((entry) => entry.kind === 'takeover')
    expect(takeover).toMatchObject({ movedTo: { project: result.projectName } })
    await h.sessions.prompt(id, [{ type: 'text', text: 'Go on in B' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    expect(h.opened.at(-1)!.cwd).toBe(h.linkB)
    h.prompts[1]!.done(ENDED)
  })

  it('names the project as it is called when the move is made', async () => {
    const h = await harness({ betaLinked: true })
    const created = await h.sessions.create(
      { agentId: 'claude-code', projectPath: h.repoA },
      'win-1',
    )
    h.projectList[1]!.name = 'Beta renamed'
    const result = await h.sessions.moveToProject({
      sessionId: created.id,
      projectPath: h.linkB,
      expectedProjectPath: h.repoA,
    })
    expect(result).toEqual({ moved: true, projectName: 'Beta renamed' })
    expect(h.sessions.summary(created.id).projectPath).toBe(h.linkB)
  })

  it('tells that a session already in the project did not move', async () => {
    const h = await harness()
    const id = await h.talked()
    const result = await h.sessions.moveToProject({
      sessionId: id,
      projectPath: h.repoA,
      expectedProjectPath: h.repoA,
    })
    expect(result).toEqual({ moved: false, projectName: 'Alpha' })
    expect(h.closed).toEqual([])
  })

  it('follows the spelling a merged project kept, leaving its agent as it was', async () => {
    const h = await harness()
    const id = await h.talked()
    const before = h.sessions.summary(id)
    const kept = path.join(path.dirname(h.repoA), 'kept-spelling')
    expect(await h.sessions.moves.followSpellings(new Map([[h.repoA, kept]]))).toBe(true)
    const after = h.sessions.summary(id)
    expect(after.projectPath).toBe(kept)
    expect(after.acpSessionId).toBe(before.acpSessionId)
    expect(after.status).toBe(before.status)
    expect((await h.entries(id)).some((entry) => entry.kind === 'takeover')).toBe(false)
  })
})
