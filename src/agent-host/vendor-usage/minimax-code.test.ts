import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseMiniMaxRemains, readMiniMaxCodeUsage } from './minimax-code'
import { UsageReadError } from './stored-sign-in'

const SECRET = 'minimax-secret-123'
const NOW = 1_763_000_000_000

// The shape of a `/v1/token_plan/remains` reply, which `coding_plan/remains` shares.
const REMAINS = {
  model_remains: [
    {
      model_name: 'general',
      start_time: 1_762_990_000_000,
      end_time: 1_763_008_000_000,
      current_interval_remaining_percent: 70,
      current_interval_status: 1,
      weekly_start_time: 1_762_500_000_000,
      weekly_end_time: 1_763_104_800_000,
      current_weekly_remaining_percent: 90,
      current_weekly_status: 1,
    },
    { model_name: 'video', current_interval_remaining_percent: 100 },
  ],
  base_resp: { status_code: 0, status_msg: 'success' },
}

describe('MiniMax remains reply', () => {
  it('maps the general pool to the 5-hour and weekly windows', () => {
    const usage = parseMiniMaxRemains(REMAINS, NOW)!
    expect(usage.limits.map((l) => [l.window, l.usedPercent, l.resetsAt])).toEqual([
      ['five_hour', 30, 1_763_008_000_000],
      ['weekly', 10, 1_763_104_800_000],
    ])
  })

  it('reads a refusal, given with status 200, as no usage', () => {
    expect(
      parseMiniMaxRemains({ base_resp: { status_code: 1004, status_msg: 'invalid key' } }, NOW),
    ).toBeNull()
  })

  it('omits an unlimited 5-hour window while keeping the weekly window', () => {
    const usage = parseMiniMaxRemains(
      {
        model_remains: [
          {
            model_name: 'MiniMax-M2.5',
            current_interval_status: 3,
            current_interval_remaining_percent: 0,
            current_weekly_status: 1,
            current_weekly_remaining_percent: 82,
            weekly_end_time: 1_763_104_800_000,
          },
        ],
        base_resp: { status_code: 0, status_msg: 'success' },
      },
      NOW,
    )!
    expect(usage.limits.map((l) => [l.window, l.usedPercent, l.resetsAt])).toEqual([
      ['weekly', 18, 1_763_104_800_000],
    ])
  })

  it('falls back to usage_count / total_count when remaining_percent is absent', () => {
    const usage = parseMiniMaxRemains(
      {
        model_remains: [
          {
            model_name: 'MiniMax-M2.7',
            current_interval_status: 1,
            current_interval_total_count: 1000,
            current_interval_usage_count: 750,
            end_time: 1_763_008_000_000,
            current_weekly_status: 1,
            current_weekly_total_count: 5000,
            current_weekly_usage_count: 4000,
            weekly_end_time: 1_763_104_800_000,
          },
        ],
        base_resp: { status_code: 0, status_msg: 'success' },
      },
      NOW,
    )!
    expect(usage.limits.map((l) => [l.window, l.usedPercent, l.resetsAt])).toEqual([
      ['five_hour', 25, 1_763_008_000_000],
      ['weekly', 20, 1_763_104_800_000],
    ])
  })
})

describe('reading with MiniMax Code stored sign-in', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-minimax-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const read = (fetch: ReturnType<typeof vi.fn>, env: Record<string, string> = {}) =>
    readMiniMaxCodeUsage({
      env: { MINIMAX_DATA_DIR: dir, ...env },
      home: '/unused',
      platform: 'linux',
      now: NOW,
      fetch: fetch as unknown as typeof globalThis.fetch,
    })

  const answer = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body)))

  it('sends an API key to the documented endpoint of its region', async () => {
    await writeFile(
      path.join(dir, 'config.yaml'),
      `minimax_api:\n  apiKey: ${SECRET}\n  baseURL: https://api.minimax.io/v1\n`,
    )
    const fetch = answer({ ...REMAINS, echo: SECRET })
    const usage = await read(fetch)
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.minimax.io/v1/token_plan/remains')
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${SECRET}`)
    expect(JSON.stringify(usage)).not.toContain(SECRET)
  })

  const signIn = async (
    region: 'cn' | 'en',
    options: { token?: string; mtimeMs?: number; updatedAtMs?: number } = {},
  ) => {
    const auth = path.join(dir, 'cli-auth', 'prod', region)
    await mkdir(auth, { recursive: true })
    const file = path.join(auth, 'local-runtime.auth.json')
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        ...(options.updatedAtMs !== undefined ? { updatedAtMs: options.updatedAtMs } : {}),
        auth: { accessToken: options.token ?? SECRET },
      }),
    )
    if (options.mtimeMs !== undefined) {
      const stamp = new Date(options.mtimeMs)
      await utimes(file, stamp, stamp)
    }
    return file
  }

  const writeSharedOAuth = async (
    region: 'cn' | 'en',
    options: {
      token?: string
      expiresAtMs?: number
      mtimeMs?: number
      stateStatus?: string
    } = {},
  ) => {
    const authHome = path.resolve(dir, 'auth')
    const nsDir = path.join(authHome, 'prod', region, 'mcode-public')
    await mkdir(nsDir, { recursive: true })
    const account = createHash('sha256').update(`${authHome}\0mcode-public`).digest('base64url')
    const key = `com.minimax.mcode.oauth.prod.${region}\0${account}`
    const file = path.join(nsDir, 'auth.json')
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        records: {
          [key]: {
            schemaVersion: 1,
            accessToken: options.token ?? SECRET,
            refreshToken: 'refresh-token',
            tokenType: 'Bearer',
            clientId: 'mcode-public',
            scopes: ['agent.default'],
            audience: 'agent-backend',
            expiresAtMs: options.expiresAtMs ?? NOW + 3_600_000,
            generation: 1,
          },
        },
      }),
    )
    if (options.mtimeMs !== undefined) {
      const stamp = new Date(options.mtimeMs)
      await utimes(file, stamp, stamp)
    }
    if (options.stateStatus) {
      await writeFile(
        path.join(nsDir, 'auth-state.json'),
        JSON.stringify({
          schemaVersion: 2,
          status: options.stateStatus,
          buildEnv: 'prod',
          region,
          generation: 1,
        }),
      )
    }
    return file
  }

  const writeRegionPreference = async (region: 'cn' | 'en') => {
    const prefs = path.join(dir, 'preferences')
    await mkdir(prefs, { recursive: true })
    await writeFile(
      path.join(prefs, 'mcode-region.json'),
      JSON.stringify({ version: 1, regions: { prod: region }, updatedAtMs: NOW }),
    )
  }

  it('signs the account request as MiniMax Code 0.7 does', async () => {
    await signIn('cn')
    const fetch = answer(REMAINS)
    await read(fetch)
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(
      'https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode',
    )
    const headers = init.headers as Record<string, string>
    expect(headers.authorization).toBe(`Bearer ${SECRET}`)
    expect(headers.token).toBeUndefined()
  })

  it('asks the international endpoint for an account of that region', async () => {
    await signIn('en')
    const fetch = answer(REMAINS)
    await read(fetch, { MAVIS_REGION: 'en' })
    const [url] = fetch.mock.calls[0] as unknown as [string]
    expect(new URL(url).origin).toBe('https://platform.minimax.io')
  })

  it('auto-detects the international account when MAVIS_REGION is unset', async () => {
    await signIn('en', { token: 'en-token-only' })
    const fetch = answer(REMAINS)
    const usage = await read(fetch)
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(
      'https://platform.minimax.io/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode',
    )
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer en-token-only')
    expect(usage.limits.map((l) => [l.window, l.usedPercent])).toEqual([
      ['five_hour', 30],
      ['weekly', 10],
    ])
  })

  it('prefers the more recently modified region when both cn and en credentials exist', async () => {
    await signIn('cn', { token: 'cn-old', mtimeMs: NOW - 10_000 })
    await signIn('en', { token: 'en-new', mtimeMs: NOW })
    const enFetch = answer(REMAINS)
    await read(enFetch)
    const [enUrl, enInit] = enFetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(new URL(enUrl).origin).toBe('https://platform.minimax.io')
    expect((enInit.headers as Record<string, string>).authorization).toBe('Bearer en-new')

    await signIn('cn', { token: 'cn-newer', mtimeMs: NOW + 10_000 })
    const cnFetch = answer(REMAINS)
    await read(cnFetch)
    const [cnUrl, cnInit] = cnFetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(new URL(cnUrl).origin).toBe('https://www.minimaxi.com')
    expect((cnInit.headers as Record<string, string>).authorization).toBe('Bearer cn-newer')

    // 两者修改时间完全相同时默认采用 cn。
    await signIn('cn', { token: 'cn-tie', mtimeMs: NOW })
    await signIn('en', { token: 'en-tie', mtimeMs: NOW })
    const tieFetch = answer(REMAINS)
    await read(tieFetch)
    const [tieUrl] = tieFetch.mock.calls[0] as unknown as [string]
    expect(new URL(tieUrl).origin).toBe('https://www.minimaxi.com')
  })

  it('honors explicit MAVIS_REGION over config, preference, and newer sibling credentials', async () => {
    await signIn('cn', { token: 'cn-token', mtimeMs: NOW + 10_000 })
    await signIn('en', { token: 'en-token', mtimeMs: NOW })
    await writeFile(path.join(dir, 'config.yaml'), 'region: cn\n')

    const enFetch = answer(REMAINS)
    await read(enFetch, { MAVIS_REGION: 'EN' })
    const [enUrl, enInit] = enFetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(new URL(enUrl).origin).toBe('https://platform.minimax.io')
    expect((enInit.headers as Record<string, string>).authorization).toBe('Bearer en-token')

    await writeFile(path.join(dir, 'config.yaml'), 'region: en\n')
    const cnFetch = answer(REMAINS)
    await read(cnFetch, { MAVIS_REGION: 'cn' })
    const [cnUrl, cnInit] = cnFetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(new URL(cnUrl).origin).toBe('https://www.minimaxi.com')
    expect((cnInit.headers as Record<string, string>).authorization).toBe('Bearer cn-token')
  })

  it('does not fall back across regions when MAVIS_REGION is explicitly set', async () => {
    await signIn('cn', { token: 'cn-only' })
    const fetch = answer(REMAINS)
    await expect(read(fetch, { MAVIS_REGION: 'en' })).rejects.toThrow(
      'MiniMax Code is not signed in',
    )
    expect(fetch).not.toHaveBeenCalled()
  })

  it('uses config.yaml region or baseURL to select among dual-region accounts', async () => {
    await signIn('cn', { token: 'cn-newer', mtimeMs: NOW + 10_000 })
    await signIn('en', { token: 'en-older', mtimeMs: NOW })
    await writeFile(path.join(dir, 'config.yaml'), 'region: en\n')

    const regionFetch = answer(REMAINS)
    await read(regionFetch)
    expect(new URL((regionFetch.mock.calls[0] as unknown as [string])[0]).origin).toBe(
      'https://platform.minimax.io',
    )

    await writeFile(
      path.join(dir, 'config.yaml'),
      'provider:\n  minimax:\n    options:\n      baseURL: https://agent.minimax.io/v1\n',
    )
    const providerFetch = answer(REMAINS)
    await read(providerFetch)
    expect(new URL((providerFetch.mock.calls[0] as unknown as [string])[0]).origin).toBe(
      'https://platform.minimax.io',
    )
  })

  it('routes an API key without baseURL via MAVIS_REGION, config.yaml region, or preference', async () => {
    await writeFile(path.join(dir, 'config.yaml'), `minimax_api:\n  apiKey: ${SECRET}\n`)
    const defaultFetch = answer(REMAINS)
    await read(defaultFetch)
    expect((defaultFetch.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://api.minimaxi.com/v1/token_plan/remains',
    )

    await writeRegionPreference('en')
    const prefFetch = answer(REMAINS)
    await read(prefFetch)
    expect((prefFetch.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://api.minimax.io/v1/token_plan/remains',
    )

    await writeFile(
      path.join(dir, 'config.yaml'),
      `region: en\nminimax_api:\n  apiKey: ${SECRET}\n`,
    )
    const configFetch = answer(REMAINS)
    await read(configFetch)
    expect((configFetch.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://api.minimax.io/v1/token_plan/remains',
    )

    const envFetch = answer(REMAINS)
    await read(envFetch, { MAVIS_REGION: 'cn' })
    expect((envFetch.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://api.minimaxi.com/v1/token_plan/remains',
    )
  })

  it('reads 0.8.x shared OAuth auth.json and respects signed-out state', async () => {
    await writeSharedOAuth('en', { token: 'oauth-en-token', stateStatus: 'authenticated' })
    const fetch = answer(REMAINS)
    await read(fetch)
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(new URL(url).origin).toBe('https://platform.minimax.io')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer oauth-en-token')

    // 状态文件已明确标记为 anonymous 时，不读取残留凭据。
    await writeSharedOAuth('en', { token: 'stale-token', stateStatus: 'anonymous' })
    const signedOutFetch = answer(REMAINS)
    await expect(read(signedOutFetch)).rejects.toThrow('MiniMax Code is not signed in')
    expect(signedOutFetch).not.toHaveBeenCalled()
  })

  it('uses preferences/mcode-region.json when both regions exist, and falls back if stale', async () => {
    await signIn('cn', { token: 'cn-newer', mtimeMs: NOW + 10_000 })
    await signIn('en', { token: 'en-older', mtimeMs: NOW })
    await writeRegionPreference('en')

    const prefFetch = answer(REMAINS)
    await read(prefFetch)
    expect(new URL((prefFetch.mock.calls[0] as unknown as [string])[0]).origin).toBe(
      'https://platform.minimax.io',
    )

    // 偏好文件陈旧指向 cn 但仅 en 存在有效凭据时，仍自动探测到 en。
    await rm(path.join(dir, 'cli-auth', 'prod', 'cn'), { recursive: true, force: true })
    await writeRegionPreference('cn')
    const fallbackFetch = answer(REMAINS)
    await read(fallbackFetch)
    expect(new URL((fallbackFetch.mock.calls[0] as unknown as [string])[0]).origin).toBe(
      'https://platform.minimax.io',
    )
  })

  it('tolerates one corrupt region file when the other region is valid, and fails when none is valid', async () => {
    const cnDir = path.join(dir, 'cli-auth', 'prod', 'cn')
    await mkdir(cnDir, { recursive: true })
    await writeFile(path.join(cnDir, 'local-runtime.auth.json'), `{corrupt ${SECRET}`)
    await signIn('en', { token: 'valid-en-token' })

    const okFetch = answer(REMAINS)
    await read(okFetch)
    expect(new URL((okFetch.mock.calls[0] as unknown as [string])[0]).origin).toBe(
      'https://platform.minimax.io',
    )

    await rm(path.join(dir, 'cli-auth', 'prod', 'en'), { recursive: true, force: true })
    const badFetch = answer(REMAINS)
    const error = await read(badFetch).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UsageReadError)
    expect(String(error)).not.toContain(SECRET)
    expect(badFetch).not.toHaveBeenCalled()
  })

  it('reads the windows from a reply shaped as MiniMax Code 0.7 reads it', async () => {
    await signIn('cn')
    // 0.7 takes the first pool for the 5-hour and weekly windows, and meters video apart.
    const reply = {
      model_remains: [
        {
          model_name: 'MiniMax-M2',
          current_interval_status: 1,
          current_interval_remaining_percent: 64,
          end_time: 1_763_008_000_000,
          current_weekly_status: 1,
          current_weekly_remaining_percent: 85,
          weekly_end_time: 1_763_104_800_000,
        },
        {
          model_name: 'video',
          current_interval_total_count: 10,
          current_interval_usage_count: 4,
          end_time: 1_763_008_000_000,
        },
      ],
      base_resp: { status_code: 0, status_msg: 'success' },
    }
    const usage = await read(answer(reply))
    expect(usage.limits.map((l) => [l.window, l.usedPercent, l.resetsAt])).toEqual([
      ['five_hour', 36, 1_763_008_000_000],
      ['weekly', 15, 1_763_104_800_000],
    ])
  })

  it('never puts the account token into an error', async () => {
    await signIn('cn')
    const replies = [
      new Response(JSON.stringify({ error: `bad token ${SECRET}` }), { status: 401 }),
      new Response(`upstream failed for ${SECRET}`, { status: 500 }),
      new Response(`not json ${SECRET}`),
      new Response(JSON.stringify({ base_resp: { status_code: 1004, status_msg: SECRET } })),
    ]
    for (const reply of replies) {
      const error = await read(vi.fn(async () => reply)).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(UsageReadError)
      expect(String(error)).not.toContain(SECRET)
      expect(JSON.stringify(error)).not.toContain(SECRET)
    }
  })

  it('fails without sending anything when it is not signed in', async () => {
    const fetch = answer(REMAINS)
    await expect(read(fetch)).rejects.toThrow('MiniMax Code is not signed in')
    expect(fetch).not.toHaveBeenCalled()
  })
})
