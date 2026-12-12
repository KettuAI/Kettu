import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AnyMessage, Stream } from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentRequestError } from '../connection'
import { AcpConnection, type AcpHooks, type AcpTransport } from './connection'
import { inspectGeminiSavedAuth, isGeminiOAuthPromptStderr } from './gemini-auth'
import { DualAcpConnection } from './negotiate'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-gemini-auth-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function hangingTransport(): { transport: AcpTransport; sent: AnyMessage[] } {
  const sent: AnyMessage[] = []
  const readable = new ReadableStream<AnyMessage>({
    start() {
      // Simulates a Gemini CLI process that blocks forever on `initialize`.
    },
  })
  const writable = new WritableStream<AnyMessage>({
    write(chunk) {
      sent.push(chunk)
    },
  })
  return {
    transport: { stream: { readable, writable } as Stream, close: () => {} },
    sent,
  }
}

function respondingInitTransport(): { transport: AcpTransport; sent: AnyMessage[] } {
  const sent: AnyMessage[] = []
  let enqueue!: (msg: AnyMessage) => void
  const readable = new ReadableStream<AnyMessage>({
    start(controller) {
      enqueue = (msg) => controller.enqueue(msg)
    },
  })
  const writable = new WritableStream<AnyMessage>({
    write(chunk) {
      sent.push(chunk)
      const msg = chunk as { id?: string | number; method?: string }
      if (msg.method === 'initialize' && msg.id !== undefined) {
        enqueue({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'gemini', version: '0.73.0' },
            agentCapabilities: {},
            authMethods: [],
          },
        } as AnyMessage)
      }
    },
  })
  return {
    transport: { stream: { readable, writable } as Stream, close: () => {} },
    sent,
  }
}

function baseHooks(env: Record<string, string>): AcpHooks {
  return {
    agentId: 'gemini',
    name: 'Gemini CLI',
    env,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    traffic: () => {},
    account: () => {},
    signInEnds: () => {},
    ignored: () => {},
    log: () => {},
  }
}

describe('inspectGeminiSavedAuth', () => {
  it('returns ok when settings.json is absent or selects non-OAuth auth', async () => {
    const home = await tempDir()
    expect(await inspectGeminiSavedAuth({ env: { HOME: home }, platform: 'darwin' })).toEqual({
      ok: true,
      selectedType: null,
    })

    const geminiDir = path.join(home, '.gemini')
    await mkdir(geminiDir, { recursive: true })
    await writeFile(
      path.join(geminiDir, 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'gateway' } } }),
    )
    expect(await inspectGeminiSavedAuth({ env: { HOME: home }, platform: 'darwin' })).toEqual({
      ok: true,
      selectedType: 'gateway',
    })

    await writeFile(
      path.join(geminiDir, 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } }),
    )
    expect(await inspectGeminiSavedAuth({ env: { HOME: home }, platform: 'darwin' })).toEqual({
      ok: true,
      selectedType: 'gemini-api-key',
    })
  })

  it('fails fast with missing when oauth-personal has no credentials on disk', async () => {
    const home = await tempDir()
    const geminiDir = path.join(home, '.gemini')
    await mkdir(geminiDir, { recursive: true })
    await writeFile(
      path.join(geminiDir, 'settings.json'),
      '// comment\n{"security":{"auth":{"selectedType":"oauth-personal"}}}\n',
    )

    const result = await inspectGeminiSavedAuth({ env: { HOME: home }, platform: 'darwin' })
    expect(result).toMatchObject({ ok: false, reason: 'missing' })
  })

  it('fails fast with expired when oauth_creds.json has an expired access token and no refresh token', async () => {
    const home = await tempDir()
    const geminiDir = path.join(home, '.gemini')
    await mkdir(geminiDir, { recursive: true })
    await writeFile(
      path.join(geminiDir, 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }),
    )
    await writeFile(
      path.join(geminiDir, 'oauth_creds.json'),
      JSON.stringify({ access_token: 'tok', expiry_date: 1_000 }),
    )

    const result = await inspectGeminiSavedAuth({
      env: { HOME: home },
      platform: 'darwin',
      now: 2_000,
    })
    expect(result).toMatchObject({ ok: false, reason: 'expired' })
  })

  it('allows valid oauth_creds.json with refresh_token or non-expired access_token', async () => {
    const home = await tempDir()
    const geminiDir = path.join(home, '.gemini')
    await mkdir(geminiDir, { recursive: true })
    await writeFile(
      path.join(geminiDir, 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }),
    )
    await writeFile(
      path.join(geminiDir, 'oauth_creds.json'),
      JSON.stringify({ refresh_token: 'rt-valid', expiry_date: 1_000 }),
    )
    expect(
      await inspectGeminiSavedAuth({ env: { HOME: home }, platform: 'darwin', now: 9_000 }),
    ).toEqual({ ok: true, selectedType: 'oauth-personal' })

    await writeFile(
      path.join(geminiDir, 'oauth_creds.json'),
      JSON.stringify({ access_token: 'at-valid', expiry_date: 10_000 }),
    )
    expect(
      await inspectGeminiSavedAuth({ env: { HOME: home }, platform: 'darwin', now: 5_000 }),
    ).toEqual({ ok: true, selectedType: 'oauth-personal' })
  })

  it('does not block API key, Vertex AI, or provider-home sessions', async () => {
    const home = await tempDir()
    const geminiDir = path.join(home, '.gemini')
    await mkdir(geminiDir, { recursive: true })
    await writeFile(
      path.join(geminiDir, 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }),
    )

    expect(
      await inspectGeminiSavedAuth({
        env: { HOME: home, GEMINI_API_KEY: 'key-123' },
        platform: 'darwin',
      }),
    ).toEqual({ ok: true, selectedType: 'oauth-personal' })

    expect(
      await inspectGeminiSavedAuth({
        env: { HOME: home, GOOGLE_GENAI_USE_VERTEXAI: 'true' },
        platform: 'darwin',
      }),
    ).toEqual({ ok: true, selectedType: 'oauth-personal' })

    const providerHome = await tempDir()
    await mkdir(path.join(providerHome, '.gemini'), { recursive: true })
    await writeFile(
      path.join(providerHome, '.gemini', 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'gateway' } } }),
    )
    expect(
      await inspectGeminiSavedAuth({
        env: { HOME: home, GEMINI_CLI_HOME: providerHome },
        platform: 'darwin',
      }),
    ).toEqual({ ok: true, selectedType: 'gateway' })
  })

  it('marks keychain-possible active account as unverified unless file storage is forced', async () => {
    const home = await tempDir()
    const geminiDir = path.join(home, '.gemini')
    await mkdir(geminiDir, { recursive: true })
    await writeFile(
      path.join(geminiDir, 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }),
    )
    await writeFile(
      path.join(geminiDir, 'google_accounts.json'),
      JSON.stringify({ active: 'alice@example.com' }),
    )

    expect(await inspectGeminiSavedAuth({ env: { HOME: home }, platform: 'darwin' })).toEqual({
      ok: true,
      selectedType: 'oauth-personal',
      localOAuthUnverified: true,
    })

    expect(
      await inspectGeminiSavedAuth({
        env: { HOME: home, GEMINI_FORCE_FILE_STORAGE: 'true' },
        platform: 'darwin',
      }),
    ).toMatchObject({ ok: false, reason: 'missing' })
  })

  it('detects interactive OAuth prompts on stderr', () => {
    expect(
      isGeminiOAuthPromptStderr(
        'Please visit the following URL to authorize: https://accounts.google.com/o/oauth2/v2/auth',
      ),
    ).toBe(true)
    expect(isGeminiOAuthPromptStderr('Opening authentication page in your browser...')).toBe(true)
    expect(isGeminiOAuthPromptStderr('Starting Gemini CLI ACP server')).toBe(false)
  })
})

describe('Gemini ACP initialize fail-fast on unusable oauth-personal (#5279)', () => {
  it('fails fast with auth_required before sending initialize on both AcpConnection and DualAcpConnection', async () => {
    const home = await tempDir()
    const geminiDir = path.join(home, '.gemini')
    await mkdir(geminiDir, { recursive: true })
    await writeFile(
      path.join(geminiDir, 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }),
    )

    const env = { HOME: home, USERPROFILE: home }

    const direct = hangingTransport()
    const acpConn = AcpConnection.connect(direct.transport, baseHooks(env))
    await expect(acpConn.initialize('1.0.0')).rejects.toSatisfy(
      (err: unknown) => err instanceof AgentRequestError && err.kind === 'auth_required',
    )
    expect(direct.sent).toHaveLength(0)
    acpConn.close()

    const dual = hangingTransport()
    const dualConn = DualAcpConnection.connect(dual.transport, baseHooks(env))
    await expect(dualConn.initialize('1.0.0')).rejects.toSatisfy(
      (err: unknown) => err instanceof AgentRequestError && err.kind === 'auth_required',
    )
    expect(dual.sent).toHaveLength(0)
    dualConn.close()
  })

  it('proceeds with initialize normally when oauth_creds.json has a refresh token', async () => {
    const home = await tempDir()
    const geminiDir = path.join(home, '.gemini')
    await mkdir(geminiDir, { recursive: true })
    await writeFile(
      path.join(geminiDir, 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }),
    )
    await writeFile(
      path.join(geminiDir, 'oauth_creds.json'),
      JSON.stringify({ refresh_token: 'valid-rt' }),
    )

    const env = { HOME: home, USERPROFILE: home }
    const ok = respondingInitTransport()
    const conn = DualAcpConnection.connect(ok.transport, baseHooks(env))
    const init = await conn.initialize('1.0.0')
    expect(init.version).toBe('0.73.0')
    expect(ok.sent.length).toBeGreaterThan(0)
    conn.close()
  })
})

describe('Gemini ACP provider model enforcement (#5278)', () => {
  it('re-aligns ACP model config option when session/new returns a different default model', async () => {
    const providerHome = await tempDir()
    await mkdir(path.join(providerHome, '.gemini'), { recursive: true })
    await writeFile(
      path.join(providerHome, '.gemini', 'settings.json'),
      JSON.stringify({
        security: { auth: { selectedType: 'gateway' } },
        model: { name: 'gemini-3.5-flash' },
      }),
    )

    const setConfigCalls: Array<{ configId: string; value: unknown }> = []
    let enqueue!: (msg: AnyMessage) => void
    const readable = new ReadableStream<AnyMessage>({
      start(controller) {
        enqueue = (msg) => controller.enqueue(msg)
      },
    })
    const writable = new WritableStream<AnyMessage>({
      write(chunk) {
        const msg = chunk as {
          id?: string | number
          method?: string
          params?: Record<string, unknown>
        }
        if (msg.method === 'initialize' && msg.id !== undefined) {
          enqueue({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'gemini', version: '0.73.0' },
              agentCapabilities: {},
              authMethods: [],
            },
          } as AnyMessage)
        } else if (msg.method === 'session/new' && msg.id !== undefined) {
          enqueue({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'gem-s1',
              configOptions: [
                {
                  id: 'model',
                  name: 'Model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'gemini-3.8-flash',
                  options: [
                    { value: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
                    { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
                  ],
                },
              ],
            },
          } as AnyMessage)
        } else if (msg.method === 'session/set_config_option' && msg.id !== undefined) {
          const configId = String(msg.params?.configId ?? '')
          const value = msg.params?.value
          setConfigCalls.push({ configId, value })
          enqueue({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              configOptions: [
                {
                  id: 'model',
                  name: 'Model',
                  category: 'model',
                  type: 'select',
                  currentValue: String(value),
                  options: [
                    { value: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
                    { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
                  ],
                },
              ],
            },
          } as AnyMessage)
        }
      },
    })

    const conn = AcpConnection.connect(
      { stream: { readable, writable } as Stream, close: () => {} },
      baseHooks({ GEMINI_CLI_HOME: providerHome }),
    )
    await conn.initialize('1.0.0')
    const opened = await conn.newSession('/work', {
      providerLaunch: {
        env: {
          GEMINI_CLI_HOME: providerHome,
          GEMINI_MODEL: 'gemini-3.5-flash',
        },
        args: ['--model', 'gemini-3.5-flash'],
      },
    })

    expect(setConfigCalls).toEqual([{ configId: 'model', value: 'gemini-3.5-flash' }])
    expect(opened.config.find((opt) => opt.id === 'model')).toMatchObject({
      value: 'gemini-3.5-flash',
    })
    conn.close()
  })
})
