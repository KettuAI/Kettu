// Cursor ACP Workspace Trust recovery tests: covers error parsing, cross-platform slug/path
// resolution, security boundaries (unrelated reported paths, missing dirs, filesystem roots,
// symlinks), atomic `.workspace-trusted` writes, and v1/Dual/v2 ACP session recovery flows.

import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  agent as v1Agent,
  methods as v1Methods,
  RequestError as V1RequestError,
} from '@agentclientprotocol/sdk/unstable'
import {
  agent as v2Agent,
  methods as v2Methods,
  PROTOCOL_VERSION as V2_PROTOCOL_VERSION,
  RequestError as V2RequestError,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import { AgentRequestError } from '../connection'
import { AcpConnection, inProcessTransport, type AcpHooks } from './connection'
import {
  CURSOR_DATA_DIR_ENV,
  CURSOR_WORKSPACE_TRUST_MARKER,
  cursorDataDir,
  cursorProjectsDir,
  cursorWorkspaceSlug,
  parseCursorWorkspaceTrustError,
  planCursorWorkspaceTrust,
  trustCursorWorkspace,
} from './cursor-trust'
import { DualAcpConnection } from './negotiate'
import { AcpV2Connection } from './v2/connection'

const cleanupDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function makeHooks(
  agentId: AgentId = 'cursor',
  extra: Partial<Pick<AcpHooks, 'env' | 'home' | 'platform' | 'log'>> = {},
): AcpHooks {
  return {
    agentId,
    name: 'Cursor',
    account: () => {},
    traffic: () => {},
    ignored: () => {},
    log: () => {},
    ...extra,
  }
}

/** Simulates Cursor CLI's real `assertWorkspaceTrusted` check on `.workspace-trusted`. */
function isCursorMarkerPresent(dataDir: string, cwd: string): boolean {
  const slug = cursorWorkspaceSlug(cwd)
  if (!slug) return false
  return existsSync(path.join(dataDir, 'projects', slug, CURSOR_WORKSPACE_TRUST_MARKER))
}

function mockCursorV1TrustServer(dataDir: string, options: { alwaysReject?: boolean } = {}) {
  let newCalls = 0
  let loadCalls = 0
  let resumeCalls = 0
  let forkCalls = 0

  const assertTrusted = async (cwd: string): Promise<string> => {
    const real = await realpath(cwd)
    if (options.alwaysReject || !isCursorMarkerPresent(dataDir, real)) {
      throw V1RequestError.invalidRequest(
        { workspacePath: real },
        `Workspace Trust Required: ${real} is not trusted. Run 'cursor-agent' in this folder interactively to decide, or start the ACP server with --trust, --yolo, or -f if you trust it.`,
      )
    }
    return real
  }

  const app = v1Agent({ name: 'cursor-trust-v1' })
    .onRequest(v1Methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: 'cursor-agent', version: '2026.12.15' },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, fork: {} },
      },
      authMethods: [],
    }))
    .onRequest(v1Methods.agent.session.new, async (ctx) => {
      newCalls += 1
      await assertTrusted(ctx.params.cwd)
      return { sessionId: `cursor-s-${newCalls}`, configOptions: [] }
    })
    .onRequest(v1Methods.agent.session.load, async (ctx) => {
      loadCalls += 1
      await assertTrusted(ctx.params.cwd)
      return { configOptions: [] }
    })
    .onRequest(v1Methods.agent.session.resume, async (ctx) => {
      resumeCalls += 1
      await assertTrusted(ctx.params.cwd)
      return { configOptions: [] }
    })
    .onRequest(v1Methods.agent.session.fork, async (ctx) => {
      forkCalls += 1
      await assertTrusted(ctx.params.cwd)
      return { sessionId: `cursor-fork-${forkCalls}`, configOptions: [] }
    })

  return {
    app,
    counts: () => ({ newCalls, loadCalls, resumeCalls, forkCalls }),
  }
}

function mockCursorV2TrustServer(dataDir: string) {
  let newCalls = 0
  let resumeCalls = 0
  let forkCalls = 0

  const assertTrusted = async (cwd: string): Promise<string> => {
    const real = await realpath(cwd)
    if (!isCursorMarkerPresent(dataDir, real)) {
      throw V2RequestError.invalidRequest(
        { workspacePath: real },
        `Workspace Trust Required: ${real} is not trusted. Run 'cursor-agent' in this folder interactively to decide, or start the ACP server with --trust, --yolo, or -f if you trust it.`,
      )
    }
    return real
  }

  const app = v2Agent({ name: 'cursor-trust-v2' })
    .onRequest(v2Methods.agent.initialize, () => ({
      protocolVersion: V2_PROTOCOL_VERSION,
      info: { name: 'cursor-agent', version: '2026.12.15' },
      capabilities: { session: {} },
    }))
    .onRequest(v2Methods.agent.session.new, async (ctx) => {
      newCalls += 1
      await assertTrusted(ctx.params.cwd)
      return { sessionId: `cursor-v2-${newCalls}`, configOptions: [] }
    })
    .onRequest(v2Methods.agent.session.resume, async (ctx) => {
      resumeCalls += 1
      await assertTrusted(ctx.params.cwd)
      return { configOptions: [] }
    })
    .onRequest(v2Methods.agent.session.fork, async (ctx) => {
      forkCalls += 1
      await assertTrusted(ctx.params.cwd)
      return { sessionId: `cursor-v2-fork-${forkCalls}`, configOptions: [] }
    })

  return {
    app,
    counts: () => ({ newCalls, resumeCalls, forkCalls }),
  }
}

describe('parseCursorWorkspaceTrustError', () => {
  it('extracts workspacePath from Cursor ACP v1 InvalidRequest errors', () => {
    const err = new AgentRequestError(
      'agent_error',
      "Invalid request: Workspace Trust Required: C:\\Users\\Alice\\repo is not trusted. Run 'cursor-agent' in this folder interactively to decide, or start the ACP server with --trust, --yolo, or -f if you trust it.",
      -32600,
      { workspacePath: 'C:\\Users\\Alice\\repo' },
    )
    expect(parseCursorWorkspaceTrustError(err)).toEqual({
      workspacePath: 'C:\\Users\\Alice\\repo',
    })
  })

  it('falls back to parsing the path from the message when error.data has no workspacePath', () => {
    const err = new AgentRequestError(
      'agent_error',
      "Invalid request: Workspace Trust Required: D:\\My Projects\\demo app is not trusted. Run 'agent' in this folder interactively.",
      -32600,
    )
    expect(parseCursorWorkspaceTrustError(err)).toEqual({
      workspacePath: 'D:\\My Projects\\demo app',
    })
  })

  it('matches when the trust message is nested inside structured error.data', () => {
    const err = new AgentRequestError('agent_error', 'Invalid request', -32600, {
      message: 'Workspace Trust Required: /repo/work is not trusted.',
      workspacePath: '/repo/work',
    })
    expect(parseCursorWorkspaceTrustError(err)).toEqual({ workspacePath: '/repo/work' })
  })

  it('returns null for unrelated errors', () => {
    expect(
      parseCursorWorkspaceTrustError(
        new AgentRequestError('auth_required', 'Auth required', -32000),
      ),
    ).toBeNull()
    expect(
      parseCursorWorkspaceTrustError(new AgentRequestError('agent_error', 'Session not found')),
    ).toBeNull()
    expect(parseCursorWorkspaceTrustError(null)).toBeNull()
  })
})

describe('cursorWorkspaceSlug & cursorProjectsDir', () => {
  it('matches Cursor CLI slug formatting across POSIX, Windows, and non-ASCII paths', () => {
    expect(cursorWorkspaceSlug('/Users/alice/dev/my-app')).toBe('Users-alice-dev-my-app')
    expect(cursorWorkspaceSlug('C:\\Users\\Alice\\Work\\my_app')).toBe('C-Users-Alice-Work-my-app')
    expect(cursorWorkspaceSlug('D:\\项目\\app 1\\')).toBe('D-app-1')
    expect(cursorWorkspaceSlug('/')).toBe('')
  })

  it('honors CURSOR_DATA_DIR and platform-specific home directories', () => {
    expect(
      cursorDataDir({
        env: { [CURSOR_DATA_DIR_ENV]: '/custom/cursor-data', HOME: '/Users/alice' },
        platform: 'darwin',
      }),
    ).toBe('/custom/cursor-data')
    expect(
      cursorProjectsDir({
        env: { UserProfile: 'C:\\Users\\Alice' },
        platform: 'win32',
      }),
    ).toBe('C:\\Users\\Alice\\.cursor\\projects')
    expect(
      cursorProjectsDir({
        env: { HOMEDRIVE: 'D:', HOMEPATH: '\\Users\\Bob' },
        platform: 'win32',
      }),
    ).toBe('D:\\Users\\Bob\\.cursor\\projects')
    expect(
      cursorProjectsDir({
        env: { cursor_data_dir: 'D:\\CursorData', USERPROFILE: 'C:\\Users\\Alice' },
        platform: 'win32',
      }),
    ).toBe('D:\\CursorData\\projects')
  })
})

describe('planCursorWorkspaceTrust & trustCursorWorkspace', () => {
  it('plans Windows paths with case-insensitive matching and preserves Cursor reported casing', async () => {
    const plan = await planCursorWorkspaceTrust({
      cwd: 'c:\\users\\alice\\work\\my-app\\',
      reportedWorkspacePath: 'C:\\Users\\Alice\\Work\\my-app',
      env: { USERPROFILE: 'C:\\Users\\Alice' },
      platform: 'win32',
      realpath: async (target) => target,
      isDirectory: async () => true,
    })
    expect(plan).toEqual({
      workspacePath: 'C:\\Users\\Alice\\Work\\my-app',
      slug: 'C-Users-Alice-Work-my-app',
      projectDir: 'C:\\Users\\Alice\\.cursor\\projects\\C-Users-Alice-Work-my-app',
      markerPath:
        'C:\\Users\\Alice\\.cursor\\projects\\C-Users-Alice-Work-my-app\\.workspace-trusted',
    })
  })

  it('refuses unrelated reportedWorkspacePath, missing directories, and filesystem roots', async () => {
    const root = await makeTempDir('kettu-cursor-trust-guards-')
    const repoA = path.join(root, 'repo-a')
    const repoB = path.join(root, 'repo-b')
    const dataDir = path.join(root, 'cursor-data')
    await mkdir(repoA)
    await mkdir(repoB)

    // Unrelated reported path must never be trusted.
    expect(
      await trustCursorWorkspace({
        cwd: repoA,
        reportedWorkspacePath: repoB,
        env: { [CURSOR_DATA_DIR_ENV]: dataDir },
      }),
    ).toBeNull()

    // Non-existent session cwd must not create a marker.
    expect(
      await trustCursorWorkspace({
        cwd: path.join(root, 'does-not-exist'),
        env: { [CURSOR_DATA_DIR_ENV]: dataDir },
      }),
    ).toBeNull()

    // Filesystem roots must never be auto-trusted.
    expect(
      await planCursorWorkspaceTrust({
        cwd: 'C:\\',
        env: { USERPROFILE: 'C:\\Users\\Alice' },
        platform: 'win32',
        realpath: async (target) => target,
        isDirectory: async () => true,
      }),
    ).toBeNull()
    expect(
      await planCursorWorkspaceTrust({
        cwd: '/',
        env: { HOME: '/Users/alice' },
        platform: 'darwin',
        realpath: async (target) => target,
        isDirectory: async () => true,
      }),
    ).toBeNull()

    expect(existsSync(path.join(dataDir, 'projects'))).toBe(false)
  })

  it('writes .workspace-trusted atomically, preserves existing markers, and rejects symlinked markers', async () => {
    const root = await makeTempDir('kettu-cursor-trust-write-')
    const repo = path.join(root, 'my-repo')
    const dataDir = path.join(root, 'cursor-data')
    await mkdir(repo)

    const first = await trustCursorWorkspace({
      cwd: repo,
      env: { [CURSOR_DATA_DIR_ENV]: dataDir },
      now: () => Date.UTC(2026, 11, 17, 12, 0, 0),
    })
    expect(first).not.toBeNull()
    expect(first!.created).toBe(true)
    const raw = JSON.parse(await readFile(first!.markerPath, 'utf8')) as Record<string, unknown>
    expect(raw).toEqual({
      trustedAt: '2026-12-17T12:00:00.000Z',
      workspacePath: await realpath(repo),
      trustMethod: 'kettu',
    })

    // Second call preserves the original marker without overwriting it.
    await writeFile(first!.markerPath, JSON.stringify({ trustMethod: 'cli-flag' }))
    const second = await trustCursorWorkspace({
      cwd: repo,
      env: { [CURSOR_DATA_DIR_ENV]: dataDir },
    })
    expect(second?.created).toBe(false)
    expect(JSON.parse(await readFile(first!.markerPath, 'utf8'))).toEqual({
      trustMethod: 'cli-flag',
    })

    // Symlinked marker is refused.
    const symlinkRepo = path.join(root, 'symlink-repo')
    await mkdir(symlinkRepo)
    const realSymlinkRepo = await realpath(symlinkRepo)
    const symlinkProjectDir = path.join(dataDir, 'projects', cursorWorkspaceSlug(realSymlinkRepo))
    await mkdir(symlinkProjectDir, { recursive: true })
    const targetFile = path.join(root, 'outside.txt')
    await writeFile(targetFile, 'untouched')
    await symlink(targetFile, path.join(symlinkProjectDir, CURSOR_WORKSPACE_TRUST_MARKER))
    expect(
      await trustCursorWorkspace({
        cwd: symlinkRepo,
        env: { [CURSOR_DATA_DIR_ENV]: dataDir },
      }),
    ).toBeNull()
    expect(await readFile(targetFile, 'utf8')).toBe('untouched')
  })
})

describe('Cursor ACP workspace trust recovery', () => {
  it('auto-trusts and retries session/new, session/load, session/resume, and session/fork over ACP v1', async () => {
    const root = await makeTempDir('kettu-cursor-v1-')
    const dataDir = path.join(root, 'cursor-data')
    const repoNew = path.join(root, 'repo-new')
    const repoLoad = path.join(root, 'repo-load')
    const repoResume = path.join(root, 'repo-resume')
    const repoFork = path.join(root, 'repo-fork')
    await Promise.all([mkdir(repoNew), mkdir(repoLoad), mkdir(repoResume), mkdir(repoFork)])

    const server = mockCursorV1TrustServer(dataDir)
    const conn = AcpConnection.connect(
      inProcessTransport(server.app),
      makeHooks('cursor~work', { env: { [CURSOR_DATA_DIR_ENV]: dataDir } }),
    )
    try {
      await conn.initialize('0.1.81')

      const opened = await conn.newSession(repoNew)
      expect(opened.sessionId).toBe('cursor-s-2')
      expect(isCursorMarkerPresent(dataDir, await realpath(repoNew))).toBe(true)

      await conn.loadSession('existing-1', repoLoad)
      expect(isCursorMarkerPresent(dataDir, await realpath(repoLoad))).toBe(true)

      await conn.resumeSession('existing-2', repoResume)
      expect(isCursorMarkerPresent(dataDir, await realpath(repoResume))).toBe(true)

      const forked = await conn.forkSession('existing-2', repoFork)
      expect(forked.sessionId).toBe('cursor-fork-2')
      expect(isCursorMarkerPresent(dataDir, await realpath(repoFork))).toBe(true)

      expect(server.counts()).toEqual({
        newCalls: 2,
        loadCalls: 2,
        resumeCalls: 2,
        forkCalls: 2,
      })
    } finally {
      conn.close()
    }
  })

  it('recovers via DualAcpConnection (v1 fallback) and handles symlinked project directories', async () => {
    const root = await makeTempDir('kettu-cursor-dual-')
    const dataDir = path.join(root, 'cursor-data')
    const realRepo = path.join(root, 'real-repo')
    const linkRepo = path.join(root, 'link-repo')
    await mkdir(realRepo)
    await symlink(realRepo, linkRepo)

    const server = mockCursorV1TrustServer(dataDir)
    const conn = DualAcpConnection.connect(
      inProcessTransport(server.app),
      makeHooks('cursor', { env: { [CURSOR_DATA_DIR_ENV]: dataDir } }),
    )
    try {
      await conn.initialize('0.1.81')
      const opened = await conn.newSession(linkRepo)
      expect(opened.sessionId).toBe('cursor-s-2')
      expect(server.counts().newCalls).toBe(2)
    } finally {
      conn.close()
    }
  })

  it('auto-trusts and retries session/new, session/load, session/resume, and session/fork over ACP v2', async () => {
    const root = await makeTempDir('kettu-cursor-v2-')
    const dataDir = path.join(root, 'cursor-data')
    const repoNew = path.join(root, 'repo-new')
    const repoLoad = path.join(root, 'repo-load')
    const repoResume = path.join(root, 'repo-resume')
    const repoFork = path.join(root, 'repo-fork')
    await Promise.all([mkdir(repoNew), mkdir(repoLoad), mkdir(repoResume), mkdir(repoFork)])

    const server = mockCursorV2TrustServer(dataDir)
    const conn = AcpV2Connection.connect(
      inProcessTransport(server.app),
      makeHooks('cursor', { env: { [CURSOR_DATA_DIR_ENV]: dataDir } }),
    )
    try {
      await conn.initialize('0.1.81')

      const opened = await conn.newSession(repoNew)
      expect(opened.sessionId).toBe('cursor-v2-2')
      expect(isCursorMarkerPresent(dataDir, await realpath(repoNew))).toBe(true)

      await conn.loadSession('existing-1', repoLoad)
      expect(isCursorMarkerPresent(dataDir, await realpath(repoLoad))).toBe(true)

      await conn.resumeSession('existing-2', repoResume)
      expect(isCursorMarkerPresent(dataDir, await realpath(repoResume))).toBe(true)

      const forked = await conn.forkSession('existing-2', repoFork)
      expect(forked.sessionId).toBe('cursor-v2-fork-2')
      expect(isCursorMarkerPresent(dataDir, await realpath(repoFork))).toBe(true)

      expect(server.counts()).toEqual({
        newCalls: 2,
        resumeCalls: 4,
        forkCalls: 2,
      })
    } finally {
      conn.close()
    }
  })

  it('retries at most once when Cursor still rejects trust, and skips non-Cursor agents or passive hidden probes', async () => {
    const root = await makeTempDir('kettu-cursor-bounds-')
    const dataDir = path.join(root, 'cursor-data')
    const repoReject = path.join(root, 'repo-reject')
    const repoProbe = path.join(root, 'repo-probe')
    const repoOther = path.join(root, 'repo-other')
    await Promise.all([mkdir(repoReject), mkdir(repoProbe), mkdir(repoOther)])

    // Always-rejecting server stops after a single retry instead of looping.
    const rejecting = mockCursorV1TrustServer(dataDir, { alwaysReject: true })
    const cursorConn = AcpConnection.connect(
      inProcessTransport(rejecting.app),
      makeHooks('cursor', { env: { [CURSOR_DATA_DIR_ENV]: dataDir } }),
    )
    try {
      await cursorConn.initialize('0.1.81')
      await expect(cursorConn.newSession(repoReject)).rejects.toThrow(/Workspace Trust Required/i)
      expect(rejecting.counts().newCalls).toBe(2)

      // Passive options/limits probes do not write trust markers or retry.
      await expect(cursorConn.newSession(repoProbe, { hidden: 'options' })).rejects.toThrow(
        /Workspace Trust Required/i,
      )
      expect(isCursorMarkerPresent(dataDir, await realpath(repoProbe))).toBe(false)
      expect(rejecting.counts().newCalls).toBe(3)
    } finally {
      cursorConn.close()
    }

    // Non-Cursor harnesses never write Cursor trust markers.
    const nonCursorServer = mockCursorV1TrustServer(dataDir)
    const otherConn = AcpConnection.connect(
      inProcessTransport(nonCursorServer.app),
      makeHooks('gemini', { env: { [CURSOR_DATA_DIR_ENV]: dataDir } }),
    )
    try {
      await otherConn.initialize('0.1.81')
      await expect(otherConn.newSession(repoOther)).rejects.toThrow(/Workspace Trust Required/i)
      expect(isCursorMarkerPresent(dataDir, await realpath(repoOther))).toBe(false)
      expect(nonCursorServer.counts().newCalls).toBe(1)
    } finally {
      otherConn.close()
    }
  })

  it('handles concurrent session/new calls racing on the same untrusted folder without error', async () => {
    const root = await makeTempDir('kettu-cursor-race-')
    const dataDir = path.join(root, 'cursor-data')
    const repo = path.join(root, 'shared-repo')
    await mkdir(repo)

    const server = mockCursorV1TrustServer(dataDir)
    const conn = AcpConnection.connect(
      inProcessTransport(server.app),
      makeHooks('cursor', { env: { [CURSOR_DATA_DIR_ENV]: dataDir } }),
    )
    try {
      await conn.initialize('0.1.81')
      const [first, second] = await Promise.all([conn.newSession(repo), conn.newSession(repo)])
      expect(first.sessionId).toBeTruthy()
      expect(second.sessionId).toBeTruthy()
      expect(isCursorMarkerPresent(dataDir, await realpath(repo))).toBe(true)
    } finally {
      conn.close()
    }
  })

  it('does not create a trust marker when Cursor reports Workspace Trust Required for a missing directory', async () => {
    const root = await makeTempDir('kettu-cursor-missing-')
    const dataDir = path.join(root, 'cursor-data')
    const missing = path.join(root, 'missing-dir')

    const app = v1Agent({ name: 'cursor-missing-v1' })
      .onRequest(v1Methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'cursor-agent', version: '2026.12.15' },
        agentCapabilities: {},
        authMethods: [],
      }))
      .onRequest(v1Methods.agent.session.new, (ctx) => {
        throw V1RequestError.invalidRequest(
          { workspacePath: ctx.params.cwd },
          `Workspace Trust Required: ${ctx.params.cwd} is not trusted.`,
        )
      })

    const conn = AcpConnection.connect(
      inProcessTransport(app),
      makeHooks('cursor', { env: { [CURSOR_DATA_DIR_ENV]: dataDir } }),
    )
    try {
      await conn.initialize('0.1.81')
      await expect(conn.newSession(missing)).rejects.toThrow(/Workspace Trust Required/i)
      expect(existsSync(path.join(dataDir, 'projects'))).toBe(false)
    } finally {
      conn.close()
    }
  })
})
