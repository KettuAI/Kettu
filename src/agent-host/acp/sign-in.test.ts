import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  agent as v2Agent,
  methods as v2Methods,
  RequestError as V2RequestError,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import {
  agent,
  methods,
  RequestError,
  type AgentContext,
  type AuthenticateRequest,
  type ClientCapabilities,
  type CreateElicitationResponse,
} from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import { writeAgyTokenFile } from '../antigravity-token'
import type { ConnectionHooks } from '../connection'
import { tempFolder } from '../testing/temp'
import { AcpConnection, inProcessTransport } from './connection'
import { delegatedSignInStart, requestUrlElicitation } from './sign-in'
import { AcpV2Connection } from './v2/connection'

// Mistral Vibe 3.0.1's answer to `authenticate` with `action: "start"`.
const VIBE_START = {
  _meta: {
    'browser-auth-delegated': {
      attemptId: 'proc_8f2c',
      expiresAt: '2026-11-15T12:10:00Z',
      signInUrl: 'https://console.mistral.ai/cli-auth?process=proc_8f2c',
    },
  },
}

// Factory Droid 0.251.0's elicitation for its `device-pairing` sign-in.
const DROID_ELICITATION = {
  mode: 'url',
  requestId: 3,
  elicitationId: 'el_42',
  message: 'Sign in to Factory to continue this Droid thread.',
  url: 'https://app.factory.ai/device?code=ABCD-EFGH',
}

describe('sign-in pages from agents', () => {
  it('reads the page and attempt of a delegated start', () => {
    expect(delegatedSignInStart(VIBE_START)).toEqual({
      url: 'https://console.mistral.ai/cli-auth?process=proc_8f2c',
      attemptId: 'proc_8f2c',
    })
    const page = (value: Record<string, unknown>) => ({
      _meta: { 'browser-auth-delegated': value },
    })
    expect(delegatedSignInStart(page({ attemptId: 'a', signInUrl: 'file:///etc/passwd' }))).toBe(
      null,
    )
    expect(delegatedSignInStart(page({ signInUrl: 'https://example.com' }))).toBe(null)
    expect(delegatedSignInStart({})).toBe(null)
    expect(delegatedSignInStart(null)).toBe(null)
  })

  it('takes only a URL elicitation tied to a request, and only a web page', () => {
    expect(requestUrlElicitation(DROID_ELICITATION)).toEqual({
      requestId: '3',
      url: 'https://app.factory.ai/device?code=ABCD-EFGH',
    })
    expect(requestUrlElicitation({ ...DROID_ELICITATION, requestId: 'r-1' })?.requestId).toBe('r-1')
    expect(
      requestUrlElicitation({ ...DROID_ELICITATION, requestId: undefined, sessionId: 's-1' }),
    ).toBe(null)
    expect(requestUrlElicitation({ ...DROID_ELICITATION, url: 'javascript:alert(1)' })).toBe(null)
    expect(
      requestUrlElicitation({ mode: 'form', requestId: 3, message: 'Key?', requestedSchema: {} }),
    ).toBe(null)
  })
})

interface Recorded {
  capabilities: ClientCapabilities
  authenticate: AuthenticateRequest[]
  elicitations: CreateElicitationResponse[]
  cancelled: boolean
}

/** An agent whose `authenticate` runs `signIn`, recording what the client sent it. */
function connect(
  signIn: (ctx: {
    params: AuthenticateRequest
    requestId: string | number | null
    signal: AbortSignal
    client: AgentContext
  }) => Promise<Record<string, unknown>>,
): { connection: AcpConnection; recorded: Recorded } {
  const recorded: Recorded = {
    capabilities: {},
    authenticate: [],
    elicitations: [],
    cancelled: false,
  }
  const app = agent({ name: 'sign-in-test' })
    .onRequest(methods.agent.initialize, (ctx) => {
      recorded.capabilities = ctx.params.clientCapabilities ?? {}
      return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
    })
    .onRequest(methods.agent.authenticate, async (ctx) => {
      recorded.authenticate.push(ctx.params)
      ctx.signal.addEventListener('abort', () => (recorded.cancelled = true), { once: true })
      return signIn({ ...ctx, client: ctx.client })
    })
  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
  }
  return { connection: AcpConnection.connect(inProcessTransport(app), hooks), recorded }
}

const until = (done: () => boolean): Promise<void> =>
  new Promise((resolve) => {
    const check = () => (done() ? resolve() : setTimeout(check, 1))
    check()
  })

describe('signing in through the client', () => {
  it('declares the delegated sign-in and URL elicitation', async () => {
    const { connection, recorded } = connect(async () => ({}))
    await connection.initialize('1.0.0')
    expect(recorded.capabilities._meta?.['browser-auth-delegated']).toBe(true)
    expect(recorded.capabilities.elicitation?.url).toEqual({})
    expect(recorded.capabilities.elicitation?.form).toBeUndefined()
    connection.close()
  })

  it('starts a delegated sign-in, hands its page over, then completes it', async () => {
    const opened: string[] = []
    const { connection, recorded } = connect(async ({ params }) => {
      const action = (params._meta as { action?: string }).action
      if (action === 'start') return VIBE_START
      expect(opened).toEqual(['https://console.mistral.ai/cli-auth?process=proc_8f2c'])
      return {
        _meta: { 'browser-auth-delegated': { attemptId: 'proc_8f2c', status: 'completed' } },
      }
    })
    await connection.initialize('1.0.0')
    await connection.authenticate('browser-auth-delegated', {
      openLink: (url) => opened.push(url),
      signal: new AbortController().signal,
    })
    expect(recorded.authenticate).toEqual([
      { methodId: 'browser-auth-delegated', _meta: { action: 'start' } },
      {
        methodId: 'browser-auth-delegated',
        _meta: { action: 'complete', attemptId: 'proc_8f2c' },
      },
    ])
    connection.close()
  })

  it('fails a delegated start that names no page, without opening one', async () => {
    const opened: string[] = []
    const { connection, recorded } = connect(async () => ({ _meta: {} }))
    await connection.initialize('1.0.0')
    await expect(
      connection.authenticate('browser-auth-delegated', {
        openLink: (url) => opened.push(url),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('no sign-in page')
    expect(opened).toEqual([])
    expect(recorded.authenticate).toHaveLength(1)
    connection.close()
  })

  it('cancels the sign-in that waits for the browser', async () => {
    const { connection, recorded } = connect(async ({ params, signal }) => {
      if ((params._meta as { action?: string }).action === 'start') return VIBE_START
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      throw RequestError.requestCancelled()
    })
    await connection.initialize('1.0.0')
    const abort = new AbortController()
    const signIn = connection.authenticate('browser-auth-delegated', {
      openLink: () => abort.abort(),
      signal: abort.signal,
    })
    await expect(signIn).rejects.toThrow()
    await until(() => recorded.cancelled)
    expect(recorded.authenticate.at(-1)?._meta).toEqual({
      action: 'complete',
      attemptId: 'proc_8f2c',
    })
    connection.close()
  })

  it("opens a URL elicitation tied to the sign-in's request and accepts it", async () => {
    const opened: string[] = []
    const { connection, recorded } = connect(async ({ requestId, client }) => {
      const answer = await client.request(methods.client.elicitation.create, {
        ...DROID_ELICITATION,
        requestId,
      })
      recorded.elicitations.push(answer)
      return {}
    })
    await connection.initialize('1.0.0')
    await connection.authenticate('device-pairing', {
      openLink: (url) => opened.push(url),
      signal: new AbortController().signal,
    })
    expect(opened).toEqual(['https://app.factory.ai/device?code=ABCD-EFGH'])
    expect(recorded.elicitations).toEqual([{ action: 'accept' }])
    connection.close()
  })

  it('declines a URL elicitation tied to no sign-in', async () => {
    const opened: string[] = []
    const { connection, recorded } = connect(async ({ client }) => {
      const { mode, elicitationId, message, url } = DROID_ELICITATION
      for (const scope of [{ requestId: 'another-request' }, { sessionId: 'session-1' }]) {
        recorded.elicitations.push(
          await client.request(methods.client.elicitation.create, {
            mode,
            elicitationId,
            message,
            url,
            ...scope,
          }),
        )
      }
      return {}
    })
    await connection.initialize('1.0.0')
    await connection.authenticate('device-pairing', {
      openLink: (url) => opened.push(url),
      signal: new AbortController().signal,
    })
    expect(opened).toEqual([])
    expect(recorded.elicitations).toEqual([{ action: 'decline' }, { action: 'decline' }])
    connection.close()
  })

  it('parses ACP env_var auth methods using both vars arrays and legacy env maps', async () => {
    const app = agent({ name: 'glm-test' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {},
      authMethods: [
        {
          id: 'z-ai-api-key',
          name: 'Z.AI API key',
          description: 'Set Z_AI_API_KEY or run glm-acp-agent --setup',
        },
        {
          type: 'env_var',
          id: 'z_ai_api_key',
          name: 'Z.AI API key',
          description: 'API key for Z.AI',
          vars: [
            { name: 'Z_AI_API_KEY', label: 'Z.AI API key', secret: true, optional: false },
            { name: 'ACP_GLM_BASE_URL', optional: true },
          ],
        },
        {
          id: 'legacy-env',
          name: 'Legacy env key',
          _meta: { type: 'env-var', env: { LEGACY_KEY: 'required', OPT_KEY: 'optional' } },
        },
      ] as never,
    }))
    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    }
    const connection = AcpConnection.connect(inProcessTransport(app), hooks)
    const init = await connection.initialize('1.0.0')

    expect(init.authMethods).toEqual([
      {
        id: 'z-ai-api-key',
        name: 'Z.AI API key',
        description: 'Set Z_AI_API_KEY or run glm-acp-agent --setup',
        type: 'agent',
        args: [],
        env: {},
      },
      {
        id: 'z_ai_api_key',
        name: 'Z.AI API key',
        description: 'API key for Z.AI',
        type: 'env',
        envVars: [
          { name: 'Z_AI_API_KEY', optional: false },
          { name: 'ACP_GLM_BASE_URL', optional: true },
        ],
        args: [],
        env: {},
      },
      {
        id: 'legacy-env',
        name: 'Legacy env key',
        type: 'env',
        envVars: [
          { name: 'LEGACY_KEY', optional: false },
          { name: 'OPT_KEY', optional: true },
        ],
        args: [],
        env: {},
      },
    ])
    connection.close()
  })

  it('maps glm-acp-agent missing Z_AI_API_KEY errors to auth_required', async () => {
    const app = agent({ name: 'glm-test' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-1' }))
      .onRequest(methods.agent.session.prompt, () => {
        throw RequestError.internalError({
          details:
            'No API key found. Set the Z_AI_API_KEY environment variable, or run `glm-acp-agent --setup` to store one.',
        })
      })
    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    }
    const connection = AcpConnection.connect(inProcessTransport(app), {
      ...hooks,
      agentId: 'glm',
      name: 'GLM Agent',
    })
    await connection.initialize('1.0.0')
    await connection.newSession('/tmp/glm', { mcpServers: [] })

    await expect(connection.prompt('s-1', [{ type: 'text', text: 'hello' }])).rejects.toMatchObject(
      {
        kind: 'auth_required',
        message: expect.stringContaining('Z_AI_API_KEY'),
      },
    )
    connection.close()
  })

  it('maps Antigravity OAuth refresh token rejection errors to auth_required with client ID guidance', async () => {
    const app = agent({ name: 'agy-refresh-test' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-agy' }))
      .onRequest(methods.agent.session.prompt, () => {
        throw RequestError.internalError({
          details: 'oauth2: "unauthorized_client" Unauthorized',
        })
      })
    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    }
    const connection = AcpConnection.connect(inProcessTransport(app), {
      ...hooks,
      agentId: 'antigravity~work',
      name: 'Work',
    })
    await connection.initialize('1.0.0')
    await connection.newSession('/tmp/agy', { mcpServers: [] })

    await expect(
      connection.prompt('s-agy', [{ type: 'text', text: 'hello' }]),
    ).rejects.toMatchObject({
      kind: 'auth_required',
      message: expect.stringMatching(
        /OAuth Client ID.*unauthorized_client|unauthorized_client.*OAuth Client ID/i,
      ),
    })
    connection.close()
  })

  it('classifies Antigravity ACP v1 transient OAuth network EOF on -32000 as retryable agent_error while preserving real auth rejections (#6327)', async () => {
    const usableToken = JSON.stringify({
      token: {
        access_token: 'ya29.test',
        refresh_token: '1//test-refresh',
        expiry: '2099-01-01T00:00:00Z',
      },
      auth_method: 'oauth-personal',
      id_token_email: 'user@example.com',
    })
    const home = await tempFolder('kettu-acp-v1-eof-')
    await writeAgyTokenFile(home, usableToken)
    const logDir = path.join(home, '.gemini', 'antigravity-cli', 'log')
    await mkdir(logDir, { recursive: true })

    let mode: 'inline-eof' | 'bare-eof' | 'bare-invalid-grant' | 'inline-401' = 'inline-eof'
    const app = agent({ name: 'agy-v1-auth-test' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-agy-v1' }))
      .onRequest(methods.agent.session.resume, async () => {
        if (mode === 'inline-eof') {
          throw new RequestError(-32000, 'Authentication required', {
            details:
              'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF',
          })
        }
        if (mode === 'bare-eof') {
          await writeFile(
            path.join(logDir, 'acp-server-20261215_185352-101.log'),
            'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF\n',
          )
          throw new RequestError(-32000, 'Authentication required')
        }
        if (mode === 'bare-invalid-grant') {
          await writeFile(
            path.join(logDir, 'acp-server-20261215_185352-101.log'),
            'oauth2: "invalid_grant" Token has been expired or revoked\n',
          )
          throw new RequestError(-32000, 'Authentication required')
        }
        throw new RequestError(-32000, 'Authentication required', {
          details: 'HTTP 401 Unauthorized',
        })
      })

    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    }
    const connection = AcpConnection.connect(inProcessTransport(app), {
      ...hooks,
      agentId: 'antigravity~work',
      name: 'Work',
      home,
    })
    await connection.initialize('1.0.0')

    // 1. Inline transient EOF on -32000 maps synchronously to retryable agent_error.
    mode = 'inline-eof'
    await expect(
      connection.resumeSession('s-agy-v1', '/tmp/agy', { mcpServers: [] }),
    ).rejects.toMatchObject({
      kind: 'agent_error',
      code: -32000,
      message: expect.stringContaining('EOF'),
    })

    // 2. Bare -32000 backed by recent acp-server-*.log OAuth EOF + usable local token maps to agent_error.
    mode = 'bare-eof'
    await expect(
      connection.resumeSession('s-agy-v1', '/tmp/agy', { mcpServers: [] }),
    ).rejects.toMatchObject({
      kind: 'agent_error',
      code: -32000,
      message: expect.stringContaining('token refresh failed due to network error'),
    })

    // 3. Bare -32000 with explicit invalid_grant in acp-server-*.log remains auth_required.
    mode = 'bare-invalid-grant'
    await expect(
      connection.resumeSession('s-agy-v1', '/tmp/agy', { mcpServers: [] }),
    ).rejects.toMatchObject({
      kind: 'auth_required',
      code: -32000,
    })

    // 4. Inline HTTP 401 Unauthorized on -32000 remains auth_required.
    mode = 'inline-401'
    await expect(
      connection.resumeSession('s-agy-v1', '/tmp/agy', { mcpServers: [] }),
    ).rejects.toMatchObject({
      kind: 'auth_required',
      code: -32000,
    })
    connection.close()
  })

  it('classifies Antigravity ACP v2 transient OAuth network EOF on -32000 as retryable agent_error across RPC calls and idle state errors (#6327)', async () => {
    const usableToken = JSON.stringify({
      token: {
        access_token: 'ya29.test',
        refresh_token: '1//test-refresh',
        expiry: '2099-01-01T00:00:00Z',
      },
      auth_method: 'oauth-personal',
      id_token_email: 'user@example.com',
    })
    const home = await tempFolder('kettu-acp-v2-eof-')
    await writeAgyTokenFile(home, usableToken)
    const logDir = path.join(home, '.gemini', 'antigravity-cli', 'log')
    await mkdir(logDir, { recursive: true })

    let callMode: 'inline-eof' | 'bare-eof' | 'bare-401' = 'inline-eof'
    let promptMode: 'bare-eof' | 'invalid-grant' = 'bare-eof'
    const app = v2Agent({ name: 'agy-v2-auth-test' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'agy-v2-auth-test', version: '1.5.31' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, async () => {
        if (callMode === 'inline-eof') {
          throw new V2RequestError(-32000, 'Authentication required', {
            details:
              'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF',
          })
        }
        if (callMode === 'bare-eof') {
          await writeFile(
            path.join(logDir, 'acp-server-20261215_185459-202.log'),
            'token refresh failed due to network error: dial tcp: lookup oauth2.googleapis.com: no such host\n',
          )
          throw new V2RequestError(-32000, 'Authentication required')
        }
        if (callMode === 'bare-401') {
          await writeFile(
            path.join(logDir, 'acp-server-20261215_185459-202.log'),
            'HTTP 401 Unauthorized\n',
          )
          throw new V2RequestError(-32000, 'Authentication required')
        }
        return { sessionId: 's-agy-v2' }
      })
      .onRequest(v2Methods.agent.session.resume, () => ({
        sessionId: 's-agy-v2',
        configOptions: [
          {
            configId: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'gemini-3-pro',
            options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
          },
        ],
      }))
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        const messageId = 'msg-1'
        if (promptMode === 'bare-eof') {
          await writeFile(
            path.join(logDir, 'acp-server-20261215_185459-202.log'),
            'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF\n',
          )
        } else {
          await writeFile(
            path.join(logDir, 'acp-server-20261215_185459-202.log'),
            'oauth2: "invalid_grant" Token has been expired or revoked\n',
          )
        }
        queueMicrotask(() => {
          void ctx.client.notify(v2Methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: {
              sessionUpdate: 'state_update',
              state: 'idle',
              stopReason: 'error',
              error: { code: -32000, message: 'Authentication required' },
            },
          })
        })
        return { messageId }
      })

    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    }
    const connection = AcpV2Connection.connect(inProcessTransport(app), {
      ...hooks,
      agentId: 'antigravity~work',
      name: 'Work',
      home,
    })
    await connection.initialize('1.0.0')

    callMode = 'inline-eof'
    await expect(connection.newSession('/tmp/agy', { mcpServers: [] })).rejects.toMatchObject({
      kind: 'agent_error',
      code: -32000,
    })

    callMode = 'bare-eof'
    await expect(connection.newSession('/tmp/agy', { mcpServers: [] })).rejects.toMatchObject({
      kind: 'agent_error',
      code: -32000,
      message: expect.stringContaining('no such host'),
    })

    callMode = 'bare-401'
    await expect(connection.newSession('/tmp/agy', { mcpServers: [] })).rejects.toMatchObject({
      kind: 'auth_required',
      code: -32000,
    })

    await connection.resumeSession('s-agy-v2', '/tmp/agy', { mcpServers: [] })

    promptMode = 'bare-eof'
    await expect(
      connection.prompt('s-agy-v2', [{ type: 'text', text: 'ping' }]),
    ).rejects.toMatchObject({
      kind: 'agent_error',
      code: -32000,
      message: expect.stringContaining('EOF'),
    })

    promptMode = 'invalid-grant'
    await expect(
      connection.prompt('s-agy-v2', [{ type: 'text', text: 'ping' }]),
    ).rejects.toMatchObject({
      kind: 'auth_required',
      code: -32000,
    })
    connection.close()
  })
})
