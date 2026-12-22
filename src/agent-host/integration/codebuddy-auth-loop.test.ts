// End-to-end integration test for CodeBuddy Code's 401 auth_required death-loop fix (#4906):
// local session/new and cached _codebuddy.ai/getUserInfo must not falsely restore signed-in
// after a 401 prompt failure; explicit clearCredentials removes only the expired local auth file;
// and real authenticate() or a verified prompt completion cleanly restores signed-in.

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  agent,
  methods,
  RequestError,
  type AgentContext,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { inProcessTransport } from '../acp/connection'
import type { ExitInfo } from '../agent-process'
import type { AgentLauncher } from '../agent-manager/deps'
import { codebuddyCredentialFile } from '../codebuddy/credentials'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 30_000 })

const USAGE = { inputTokens: 10, outputTokens: 2, totalTokens: 12 }
const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

interface CodebuddyFixture {
  /** Whether the cloud backend currently rejects prompts with HTTP 401 auth_required. */
  tokenExpired: boolean
  /** Cached local user returned by `_codebuddy.ai/getUserInfo`. */
  cachedUser: Record<string, unknown> | null
  readonly authCalls: string[]
  readonly newSessionCalls: number[]
  readonly promptCalls: string[]
  readonly getUserInfoCalls: number[]
}

function buildCodebuddyApp(fixture: CodebuddyFixture) {
  let seq = 0

  const notify = (sessionId: string, client: AgentContext, value: object) =>
    client.notify(methods.client.session.update, {
      sessionId,
      update: value as SessionUpdate,
    })

  return agent({ name: 'scripted-codebuddy' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {} },
      },
      agentInfo: { name: 'CodeBuddy', version: '2.189.0' },
      authMethods: [
        { id: 'external', name: 'Login with Google/Github' },
        { id: 'internal', name: 'Login with WeChat' },
      ],
    }))
    .onRequest(
      '_codebuddy.ai/getUserInfo',
      (params) => params,
      () => {
        fixture.getUserInfoCalls.push(Date.now())
        return fixture.cachedUser ? { userInfo: fixture.cachedUser } : {}
      },
    )
    .onRequest(methods.agent.authenticate, (ctx) => {
      fixture.authCalls.push(ctx.params.methodId)
      fixture.tokenExpired = false
      fixture.cachedUser = {
        userId: 'u-fresh',
        userName: 'fresh@example.com',
        userNickname: 'Fresh User',
      }
      return {}
    })
    .onRequest(methods.agent.session.new, () => {
      // Mirrors real CodeBuddy CLI: session/new succeeds locally using cached credentials without
      // validating the cloud token.
      fixture.newSessionCalls.push(Date.now())
      return { sessionId: `cb-s-${++seq}` }
    })
    .onRequest(methods.agent.session.resume, () => ({}))
    .onRequest(methods.agent.session.load, () => ({}))
    .onRequest(methods.agent.session.close, () => ({}))
    .onRequest(methods.agent.session.prompt, (ctx) => {
      const text = ctx.params.prompt
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('')
      fixture.promptCalls.push(text)
      if (fixture.tokenExpired) {
        throw RequestError.authRequired({
          statusCode: 401,
          details: '401 Authentication required. Please run /login',
        })
      }
      notify(ctx.params.sessionId, ctx.client, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `ok: ${text}` },
      })
      return { stopReason: 'end_turn' as const, usage: USAGE }
    })
}

async function startCodebuddyHost(fixture: CodebuddyFixture) {
  const app = buildCodebuddyApp(fixture)

  const launcher: AgentLauncher = {
    launch: () => {
      const transport = inProcessTransport(app)
      let resolveExit!: (info: ExitInfo) => void
      const exited = new Promise<ExitInfo>((resolve) => (resolveExit = resolve))
      let done = false
      const finish = (info: ExitInfo) => {
        if (done) return
        done = true
        transport.close()
        resolveExit(info)
      }
      return {
        pid: null,
        startedAt: Date.now(),
        transport,
        exited,
        get hasExited() {
          return done
        },
        stop: async () => {
          finish({ code: 0, signal: null })
          return exited
        },
        kill: async () => finish({ code: null, signal: 'SIGKILL' }),
      }
    },
  }

  const settings: HostSettings = {
    locale: 'en',
    initialSetupDone: true,
    agents: { codebuddy: { enabled: true } },
    addedAgents: [],
    disabledAgents: [],
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }

  const host = await startTestHost({
    fakeAs: ['codebuddy'],
    settings,
    launcher,
    sessionTimings: {
      flushMs: 5,
      releaseHiddenMs: 600_000,
      releaseShownMs: 600_000,
      releaseUnusedMs: 600_000,
    },
  })
  hosts.push(host)
  return { host }
}

async function codebuddyStatus(window: ReturnType<TestHost['connect']>): Promise<AgentStatus> {
  const list = await window.request('agents.list', undefined)
  const found = list.find((item) => item.id === 'codebuddy')
  if (!found) throw new Error('codebuddy status missing')
  return found
}

describe('CodeBuddy 401 auth_required death-loop prevention (#4906)', () => {
  it('breaks the 401 -> session/new -> getUserInfo false-positive loop and recovers cleanly via clearCredentials + authenticate', async () => {
    const fixture: CodebuddyFixture = {
      tokenExpired: true,
      cachedUser: {
        userId: 'u-stale',
        userName: 'stale@example.com',
        userNickname: 'Stale User',
      },
      authCalls: [],
      newSessionCalls: [],
      promptCalls: [],
      getUserInfoCalls: [],
    }
    const { host } = await startCodebuddyHost(fixture)
    const window = host.connect()
    const platform = process.platform === 'win32' ? 'win32' : process.platform

    // Seed an expired CodeBuddy auth file alongside an unrelated WorkBuddy Desktop file.
    const authFile = codebuddyCredentialFile({}, host.dir, platform)
    const siblingWorkbuddy = path.join(path.dirname(authFile), 'workbuddy-desktop.info')
    await mkdir(path.dirname(authFile), { recursive: true })
    await writeFile(authFile, '{"auth":{"accessToken":"expired"}}', 'utf8')
    await writeFile(siblingWorkbuddy, '{"workbuddy":true}', 'utf8')

    // 1. Create session 1: session/new + getUserInfo succeed locally.
    const s1 = await window.request('sessions.create', {
      agentId: 'codebuddy',
      projectPath: host.project,
    })
    await window.open(s1.id)
    expect((await codebuddyStatus(window)).signIn).toBe('signed-in')

    // 2. Sending a message hits 401 auth_required -> drops to required + credentialExpired.
    await window.request('sessions.prompt', {
      sessionId: s1.id,
      content: [{ type: 'text', text: 'hello with stale token' }],
    })
    await window.until(() => window.thread(s1.id).session.status === 'auth_required')

    const expiredStatus = await codebuddyStatus(window)
    expect(expiredStatus.signIn).toBe('required')
    expect(expiredStatus.credentialExpired).toBe(true)
    expect(expiredStatus.canClearCredentials).toBe(true)

    // 3. Opening a second session (session/new succeeds locally!) and opening Settings
    //    (agents.refreshAccount reads stale getUserInfo!) MUST NOT flip signIn back to signed-in
    //    or falsely settle session 1's sign-in notice.
    const s2 = await window.request('sessions.create', {
      agentId: 'codebuddy',
      projectPath: host.project,
    })
    expect(s2.id).not.toBe(s1.id)
    await window.request('agents.refreshAccount', { agentId: 'codebuddy', force: true })

    const stillExpired = await codebuddyStatus(window)
    expect(stillExpired.signIn).toBe('required')
    expect(stillExpired.credentialExpired).toBe(true)
    expect(stillExpired.canClearCredentials).toBe(true)
    expect(window.thread(s1.id).session.status).toBe('auth_required')
    expect(fixture.promptCalls).toHaveLength(1)
    expect(fixture.promptCalls[0]).toContain('hello with stale token')

    // 4. Explicit user cleanup removes ONLY the expired CLI credential file and keeps signIn required.
    await window.request('agents.clearCredentials', { agentId: 'codebuddy' })
    await expect(stat(authFile)).rejects.toThrow()
    expect(await readFile(siblingWorkbuddy, 'utf8')).toBe('{"workbuddy":true}')
    const afterClear = await codebuddyStatus(window)
    expect(afterClear.signIn).toBe('required')
    expect(afterClear.credentialExpired).toBeUndefined()
    expect(afterClear.canClearCredentials).toBeUndefined()
    expect(afterClear.account).toBeNull()

    // 5. Real authenticate() succeeds, restores signed-in, and automatically retries session 1.
    await window.request('agents.authenticate', {
      agentId: 'codebuddy',
      methodId: 'external',
    })
    await window.until(
      () =>
        window.thread(s1.id).session.status === 'ready' &&
        window
          .entries(s1.id)
          .some((e) => e.kind === 'agent' && e.markdown.includes('ok: hello with stale token')),
    )
    const recovered = await codebuddyStatus(window)
    expect(recovered.signIn).toBe('signed-in')
    expect(recovered.credentialExpired).toBeUndefined()
    expect(recovered.account).toEqual({
      kind: 'account',
      label: 'Fresh User',
      email: 'fresh@example.com',
    })
    expect(fixture.authCalls).toEqual(['external'])
  })

  it('clears credentialExpired and restores signed-in once a real prompt succeeds', async () => {
    const fixture: CodebuddyFixture = {
      tokenExpired: true,
      cachedUser: {
        userId: 'u-1',
        userName: 'alice@example.com',
        userNickname: 'Alice',
      },
      authCalls: [],
      newSessionCalls: [],
      promptCalls: [],
      getUserInfoCalls: [],
    }
    const { host } = await startCodebuddyHost(fixture)
    const window = host.connect()

    const s1 = await window.request('sessions.create', {
      agentId: 'codebuddy',
      projectPath: host.project,
    })
    await window.open(s1.id)

    await window.request('sessions.prompt', {
      sessionId: s1.id,
      content: [{ type: 'text', text: 'first attempt' }],
    })
    await window.until(() => window.thread(s1.id).session.status === 'auth_required')
    expect((await codebuddyStatus(window)).credentialExpired).toBe(true)

    // User refreshes credentials externally, then clicks Retry on the session.
    fixture.tokenExpired = false
    await window.request('sessions.retry', { sessionId: s1.id })

    await window.until(
      () =>
        window.thread(s1.id).session.status === 'ready' &&
        window
          .entries(s1.id)
          .some((e) => e.kind === 'agent' && e.markdown.includes('ok: first attempt')),
    )
    const recovered = await codebuddyStatus(window)
    expect(recovered.signIn).toBe('signed-in')
    expect(recovered.credentialExpired).toBeUndefined()
  })
})
