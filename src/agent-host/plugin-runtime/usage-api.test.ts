// Unit tests for the read-only `usage.limits.list` plugin API (`usage.read` permission):
// covers permission enforcement (including inside QuickJS sandbox), option validation,
// cached snapshot reading without upstream requests, multi-account stability, strict PII
// redaction, and `null` handling for missing/unknown metrics.

import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentToPluginHost, PluginHostToAgent } from '@shared/plugin-host'
import type { PortChannel } from '@shared/port-channel'
import type { AgentId } from '@shared/agents'
import { loadEngine, type Engine } from '../../plugin-host/engine'
import { createPluginService } from '../../plugin-host/start'
import type { CachedAgentUsageSnapshot } from '../agent-manager/deps'
import { missingPermission } from './call'
import { PluginHostClient } from './client'
import {
  containsSensitivePii,
  stableAccountKey,
  stableHostId,
  usageCalls,
  type PluginUsageLimitsListResult,
} from './usage-api'

let engine: Engine

beforeAll(async () => {
  const wasm = createRequire(import.meta.url).resolve('@jitl/quickjs-wasmfile-release-sync/wasm')
  engine = await loadEngine(new Uint8Array(await readFile(wasm)))
})

function pair(): [PortChannel<AgentToPluginHost>, PortChannel<PluginHostToAgent>] {
  const make = <Out>() => {
    let listener: ((data: unknown) => void) | null = null
    const queued: unknown[] = []
    const closers: (() => void)[] = []
    let open = true
    const self = {
      peer: null as { deliver(data: unknown): void; closed(): void } | null,
      deliver: (data: unknown) => (listener ? listener(data) : queued.push(data)),
      send: (message: Out) => {
        if (!open) return
        const copy: unknown = JSON.parse(JSON.stringify(message))
        queueMicrotask(() => self.peer?.deliver(copy))
      },
      onMessage: (next: (data: unknown) => void) => {
        listener = next
        for (const data of queued.splice(0)) next(data)
      },
      onClose: (next: () => void) => closers.push(next),
      close: () => {
        if (!open) return
        open = false
        queueMicrotask(() => self.peer?.closed())
      },
      closed: () => {
        open = false
        for (const closer of closers) closer()
      },
    }
    return self
  }
  const a = make<AgentToPluginHost>()
  const b = make<PluginHostToAgent>()
  a.peer = b
  b.peer = a
  return [a, b]
}

function makeSnapshot(overrides: Partial<CachedAgentUsageSnapshot> = {}): CachedAgentUsageSnapshot {
  return {
    agentId: 'codex',
    harnessId: 'codex',
    agentName: 'Codex',
    harnessName: 'Codex',
    registered: true,
    disabled: false,
    hasLimits: true,
    limitsUnsupported: false,
    limitsReason: null,
    signIn: 'signed-in',
    account: {
      kind: 'account',
      label: 'ChatGPT Plus',
      email: 'alice@example.com',
    },
    accountIdentity: 'alice@example.com',
    limits: [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 42.5,
        resetsAt: 1_770_003_600_000,
        state: 'ok',
        observedAt: 1_770_000_000_000,
      },
      {
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 18,
        resetsAt: 1_770_500_000_000,
        state: 'ok',
        observedAt: 1_770_000_000_000,
      },
    ],
    limitsReadAt: 1_770_000_050_000,
    ...overrides,
  }
}

const CONTEXT = { pluginId: 'p0123456789ab', permissions: ['usage.read'] }

describe('usage.limits.list permission enforcement', () => {
  it('declares usage.read permission and is blocked by missingPermission when absent', () => {
    const calls = usageCalls()
    const entry = calls['usage.limits.list']!
    expect(entry.permission).toBe('usage.read')
    expect(missingPermission(entry.permission, [])).toBe('usage.read')
    expect(missingPermission(entry.permission, ['sessions.summary', 'remote.hosts'])).toBe(
      'usage.read',
    )
    expect(missingPermission(entry.permission, ['usage.read'])).toBeNull()
  })

  it('rejects calls without usage.read inside QuickJS sandbox and succeeds once granted', async () => {
    const cachedLimits = vi.fn(() => [makeSnapshot()])
    const scripts = new Map<string, string>()
    let service: ReturnType<typeof createPluginService> | null = null
    const startHost = (): void => {
      const [agentEnd, pluginEnd] = pair()
      service = createPluginService({
        engine,
        readScript: async (file) => scripts.get(file)!,
        log: () => {},
        limits: { callMs: 200, answerMs: 2_000 },
      })
      service.connect(pluginEnd)
      client.attach(agentEnd)
    }
    const client = new PluginHostClient({
      want: (run) => {
        if (run) queueMicrotask(startHost)
        else service?.stop()
      },
      functions: usageCalls({ hostId: () => 'studio.local', cachedLimits }),
      log: () => {},
      timings: { startMs: 2_000, idleStopMs: 50, crashWindowMs: 200 },
    })

    const source = `
      exports.readUsage = async (opts) => {
        try {
          const result = opts === undefined
            ? await kettu.call('usage.limits.list')
            : await kettu.call('usage.limits.list', opts)
          return { ok: true, result }
        } catch (err) {
          return { ok: false, message: String((err && err.message) || err) }
        }
      }
    `
    scripts.set('/p-denied.js', source)
    scripts.set('/p-other.js', source)
    scripts.set('/p-allowed.js', source)

    client.register(
      { id: 'p-denied', scriptPath: '/p-denied.js', activation: ['tool:readUsage'] },
      [],
    )
    client.register({ id: 'p-other', scriptPath: '/p-other.js', activation: ['tool:readUsage'] }, [
      'sessions.summary',
    ])
    client.register(
      { id: 'p-allowed', scriptPath: '/p-allowed.js', activation: ['tool:readUsage'] },
      ['usage.read'],
    )

    await client.activate('p-denied', 'tool:readUsage')
    const denied = (await client.call('p-denied', 'readUsage', [])) as {
      ok: boolean
      message?: string
    }
    expect(denied.ok).toBe(false)
    expect(denied.message).toContain('usage.read')

    await client.activate('p-other', 'tool:readUsage')
    const other = (await client.call('p-other', 'readUsage', [])) as {
      ok: boolean
      message?: string
    }
    expect(other.ok).toBe(false)
    expect(other.message).toContain('usage.read')
    expect(cachedLimits).not.toHaveBeenCalled()

    await client.activate('p-allowed', 'tool:readUsage')
    const allowed = (await client.call('p-allowed', 'readUsage', [])) as {
      ok: boolean
      result?: PluginUsageLimitsListResult
    }
    expect(allowed.ok).toBe(true)
    expect(cachedLimits).toHaveBeenCalledTimes(1)
    expect(allowed.result?.accounts).toHaveLength(1)
    expect(allowed.result?.accounts[0]?.agentId).toBe('codex')
    expect(allowed.result?.accounts[0]?.windows[0]).toMatchObject({
      window: 'five_hour',
      usedPercent: 42.5,
      remainingPercent: 57.5,
    })

    client.stop()
  })
})

describe('usage.limits.list cached snapshot reading, multi-account stability and PII redaction', () => {
  it('validates options strictly and passes optional agentId filter through', () => {
    const cachedLimits = vi.fn((agentId?: AgentId) => {
      const all = [
        makeSnapshot({
          agentId: 'codex~work',
          agentName: 'Codex Work',
          accountIdentity: 'work@corp.test',
        }),
        makeSnapshot({
          agentId: 'codex',
          agentName: 'Codex',
          accountIdentity: 'personal@example.com',
        }),
        makeSnapshot({
          agentId: 'claude-code',
          harnessId: 'claude-code',
          agentName: 'Claude Code',
          harnessName: 'Claude Code',
          account: { kind: 'account', label: 'Claude Max', email: 'me@example.com', tier: '5x' },
          accountIdentity: 'me@example.com',
        }),
      ]
      return agentId ? all.filter((entry) => entry.agentId === agentId) : all
    })
    const calls = usageCalls({ hostId: () => 'Alice-MacBook-Pro.local', cachedLimits })
    const run = (input?: unknown) =>
      calls['usage.limits.list']!.run(
        CONTEXT,
        input === undefined ? [] : [input],
      ) as PluginUsageLimitsListResult

    const all = run()
    expect(cachedLimits).toHaveBeenLastCalledWith(undefined)
    // Sorted deterministically in catalog order with default agent before added slots.
    expect(all.accounts.map((a) => a.agentId)).toEqual(['claude-code', 'codex', 'codex~work'])
    expect(all.accounts[0]?.planLabel).toBe('Claude Max')
    expect(all.accounts[0]?.planTier).toBe('5x')
    expect(all.hostId).toMatch(/^host_[0-9a-f]{16}$/)
    expect(all.accounts.every((a) => a.hostId === all.hostId)).toBe(true)

    const filtered = run({ agentId: 'codex~work' })
    expect(cachedLimits).toHaveBeenLastCalledWith('codex~work')
    expect(filtered.accounts.map((a) => a.agentId)).toEqual(['codex~work'])

    // Invalid option shapes and unknown keys are rejected before reading cache.
    cachedLimits.mockClear()
    for (const bad of [
      null,
      [],
      'codex',
      42,
      { extra: true },
      { agentId: '' },
      { agentId: 'not-an-agent' },
      { agentId: 123 },
    ]) {
      expect(() => run(bad), JSON.stringify(bad)).toThrow()
    }
    expect(cachedLimits).not.toHaveBeenCalled()
  })

  it('produces stable, opaque, distinct accountKey and hostId across multi-account slots and restarts', () => {
    const keyPersonal = stableAccountKey('codex', 'Alice@Example.COM ')
    const keyPersonalNormalized = stableAccountKey('codex', 'alice@example.com')
    const keyWork = stableAccountKey('codex~work', 'alice@example.com')
    const keyOtherUser = stableAccountKey('codex', 'bob@example.com')
    const keyNoEmailDefault = stableAccountKey('codex', null)
    const keyNoEmailWork = stableAccountKey('codex~work', null)

    expect(keyPersonal).toMatch(/^acct_[0-9a-f]{24}$/)
    expect(keyPersonal).toBe(keyPersonalNormalized)
    expect(keyPersonal).not.toBe(keyWork)
    expect(keyPersonal).not.toBe(keyOtherUser)
    expect(keyNoEmailDefault).not.toBe(keyNoEmailWork)

    // Upgrading plan label/tier while keeping the same account identity preserves accountKey.
    const plusSnapshot = makeSnapshot({
      account: { kind: 'account', label: 'ChatGPT Plus', email: 'alice@example.com' },
      accountIdentity: 'alice@example.com',
    })
    const proSnapshot = makeSnapshot({
      account: { kind: 'account', label: 'ChatGPT Pro', email: 'ALICE@example.com', tier: '20x' },
      accountIdentity: 'ALICE@example.com',
    })
    const plusOut = usageCalls({ hostId: () => 'host-a', cachedLimits: () => [plusSnapshot] })[
      'usage.limits.list'
    ]!.run(CONTEXT, []) as PluginUsageLimitsListResult
    const proOut = usageCalls({ hostId: () => 'host-a', cachedLimits: () => [proSnapshot] })[
      'usage.limits.list'
    ]!.run(CONTEXT, []) as PluginUsageLimitsListResult
    expect(plusOut.accounts[0]?.accountKey).toBe(proOut.accounts[0]?.accountKey)
    expect(plusOut.accounts[0]?.planLabel).toBe('ChatGPT Plus')
    expect(proOut.accounts[0]?.planLabel).toBe('ChatGPT Pro')

    // Distinct hosts produce distinct opaque hostIds and never expose raw hostnames.
    const hostA = stableHostId('Alice-MacBook-Pro.local')
    const hostB = stableHostId('Build-Box-01')
    expect(hostA).toMatch(/^host_[0-9a-f]{16}$/)
    expect(hostA).toBe(stableHostId(' alice-macbook-pro.local '))
    expect(hostA).not.toBe(hostB)
    expect(hostA).not.toContain('Alice')
    expect(hostA).not.toContain('MacBook')
  })

  it('strictly redacts emails, tokens, JWTs, cookies and secrets from every output field', () => {
    const email = 'secret.user+tag@private-corp.example'
    const apiKey = 'sk-ant-api03-secretvalue1234567890'
    const ghToken = 'ghp_1234567890abcdef1234567890'
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    const cookie = 'Cookie: session=abc123456789'
    const rawHost = 'Secret-Owners-MacBook.local'

    const dirtySnapshot = makeSnapshot({
      agentId: 'codex~work',
      agentName: `Work (${email})`,
      harnessName: 'Codex',
      account: {
        kind: 'account',
        label: `Bearer ${apiKey}`,
        email,
        tier: jwt,
      },
      accountIdentity: email,
      limits: [
        {
          window: 'five_hour',
          label: `5-hour ${email}`,
          usedPercent: 33.33,
          resetsAt: 1_770_003_600_000,
          state: 'ok',
          observedAt: 1_770_000_000_000,
          models: ['GPT-5.4', `token=${ghToken}`, cookie],
        },
      ],
    })

    const calls = usageCalls({ hostId: () => rawHost, cachedLimits: () => [dirtySnapshot] })
    const result = calls['usage.limits.list']!.run(CONTEXT, []) as PluginUsageLimitsListResult
    const serialized = JSON.stringify(result)

    for (const forbidden of [
      email,
      apiKey,
      ghToken,
      jwt,
      'session=abc123456789',
      rawHost,
      'Secret-Owners',
    ]) {
      expect(serialized).not.toContain(forbidden)
    }

    const acct = result.accounts[0]!
    expect(acct.agentName).toBe('Codex')
    expect(acct.planLabel).toBeNull()
    expect(acct.planTier).toBeNull()
    expect(acct.windows[0]?.label).toBe('five_hour')
    expect(acct.windows[0]?.models).toEqual(['GPT-5.4'])
    expect(acct.windows[0]?.usedPercent).toBe(33.33)
    expect(acct.windows[0]?.remainingPercent).toBe(66.67)
    expect(containsSensitivePii('ChatGPT Plus')).toBe(false)
    expect(containsSensitivePii('user@example.com')).toBe(true)
    expect(containsSensitivePii(`Bearer ${apiKey}`)).toBe(true)
  })

  it('represents missing or unknown metrics as null and never fakes 0%', () => {
    const unknownWindowSnapshot = makeSnapshot({
      agentId: 'claude-code',
      harnessId: 'claude-code',
      agentName: 'Claude Code',
      harnessName: 'Claude Code',
      account: null,
      accountIdentity: null,
      limits: [
        {
          window: 'five_hour',
          label: '5-hour',
          usedPercent: null,
          resetsAt: null,
          state: 'ok',
          observedAt: 0,
        },
        {
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: Number.NaN,
          resetsAt: 0,
          state: 'warning',
          observedAt: 1_770_000_123_000,
        },
      ],
      limitsReadAt: null,
    })

    const emptySignedInSnapshot = makeSnapshot({
      agentId: 'codex',
      limits: [],
      limitsReadAt: null,
    })

    const unsupportedSnapshot = makeSnapshot({
      agentId: 'antigravity',
      harnessId: 'antigravity',
      agentName: 'Antigravity',
      harnessName: 'Antigravity',
      hasLimits: false,
      limitsUnsupported: true,
      limitsReason: 'console-managed',
      limits: [],
      limitsReadAt: null,
    })

    const extraUsageSnapshot = makeSnapshot({
      agentId: 'codex~work',
      limits: [
        {
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 100,
          resetsAt: 1_770_003_600_000,
          state: 'reached',
          observedAt: 1_770_000_000_000,
          extraUsage: true,
        },
      ],
    })

    const calls = usageCalls({
      hostId: () => 'host-null-test',
      cachedLimits: () => [
        unknownWindowSnapshot,
        emptySignedInSnapshot,
        unsupportedSnapshot,
        extraUsageSnapshot,
      ],
    })
    const result = calls['usage.limits.list']!.run(CONTEXT, []) as PluginUsageLimitsListResult

    const claude = result.accounts.find((a) => a.agentId === 'claude-code')!
    expect(claude.planLabel).toBeNull()
    expect(claude.planTier).toBeNull()
    expect(claude.accountKind).toBeNull()
    expect(claude.windows[0]).toEqual({
      window: 'five_hour',
      label: '5-hour',
      usedPercent: null,
      remainingPercent: null,
      resetsAt: null,
      updatedAt: null,
      state: 'ok',
      extraUsage: false,
      models: null,
    })
    expect(claude.windows[1]).toEqual({
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: null,
      remainingPercent: null,
      resetsAt: null,
      updatedAt: 1_770_000_123_000,
      state: 'warning',
      extraUsage: false,
      models: null,
    })
    expect(claude.updatedAt).toBe(1_770_000_123_000)

    const emptyCodex = result.accounts.find((a) => a.agentId === 'codex')!
    expect(emptyCodex.windows).toEqual([])
    expect(emptyCodex.updatedAt).toBeNull()
    expect(emptyCodex.status).toBe('unknown')

    const unsupported = result.accounts.find((a) => a.agentId === 'antigravity')!
    expect(unsupported.windows).toEqual([])
    expect(unsupported.updatedAt).toBeNull()
    expect(unsupported.status).toBe('unavailable')

    // Extra usage covers the reached window so overall status is not reported as hard 'reached'.
    const extraUsage = result.accounts.find((a) => a.agentId === 'codex~work')!
    expect(extraUsage.windows[0]?.usedPercent).toBe(100)
    expect(extraUsage.windows[0]?.remainingPercent).toBe(0)
    expect(extraUsage.windows[0]?.extraUsage).toBe(true)
    expect(extraUsage.status).toBe('warning')
  })

  it('orders returned accounts by host agentOrder with unlisted agents falling back to default order (#6455)', () => {
    const calls = usageCalls({
      hostId: () => 'host-order-test',
      agentOrder: () => ['antigravity~work', 'codex'],
      cachedLimits: () => [
        makeSnapshot({
          agentId: 'claude-code',
          harnessId: 'claude-code',
          agentName: 'Claude Code',
        }),
        makeSnapshot({ agentId: 'codex', harnessId: 'codex', agentName: 'Codex' }),
        makeSnapshot({
          agentId: 'antigravity',
          harnessId: 'antigravity',
          agentName: 'Google Antigravity',
        }),
        makeSnapshot({
          agentId: 'antigravity~work',
          harnessId: 'antigravity',
          agentName: 'Antigravity Work',
        }),
      ],
    })
    const result = calls['usage.limits.list']!.run(CONTEXT, []) as PluginUsageLimitsListResult
    expect(result.accounts.map((a) => a.agentId)).toEqual([
      'antigravity~work',
      'codex',
      'claude-code',
      'antigravity',
    ])
  })
})
