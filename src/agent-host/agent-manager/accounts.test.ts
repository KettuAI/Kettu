import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { CODEX } from '../agents/codex'
import { AgentManager } from '../agents'
import { CODEBUDDY } from '../agents/codebuddy'
import { codebuddyCredentialFile } from '../codebuddy/credentials'
import type { AgentConnection, AgentInit } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { EnvironmentService } from '../shell-env'
import { parseAgentsFile } from '../storage'
import { tempFolder } from '../testing/temp'
import { parseCodebuddyPersonalSummary } from '../vendor-usage/codebuddy'
import type { VendorUsage } from '../vendor-usage/common'
import { accountIdentityChanged, accountModelsMayHaveChanged, accountSnapshot } from './accounts'
import type { Slot } from './slot'

type AccountSnapshot = ReturnType<typeof accountSnapshot>

const BASE_CAPS: AgentInit['capabilities'] = {
  loadSession: true,
  listSessions: false,
  resumeSession: false,
  closeSession: true,
  deleteSession: false,
  forkSession: false,
  forkAtMessage: false,
  ownTitles: null,
  logout: false,
  steering: false,
  mcpHttp: false,
  mcpSse: false,
  mcpStdio: false,
  prompt: { image: false, audio: false, embeddedContext: false },
}

function makeSnapshot(overrides: Partial<AccountSnapshot>): AccountSnapshot {
  return {
    signIn: 'signed-in',
    kind: 'account',
    email: null,
    id: null,
    label: null,
    signInMethod: null,
    openCodeProviders: null,
    isOpenCode: false,
    modelProvidersKey: null,
    ...overrides,
  }
}

function makeSettings(agents: HostSettings['agents']): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents,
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
}

async function createCodebuddyHarness(userNickname: string) {
  const root = await tempFolder('kettu-codebuddy-account-label-')
  const platform: Platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const env = new EnvironmentService({
    platform,
    nodeRuntime,
    baseEnv: { PATH: '', HOME: root, USERPROFILE: root },
    resolve: async ({ baseEnv }) => ({
      env: baseEnv,
      source: 'inherited',
      shell: null,
      durationMs: 0,
      warning: null,
    }),
    probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
  })

  const writeCreds = async (uid: string) => {
    const authFile = codebuddyCredentialFile({}, root, platform)
    await mkdir(path.dirname(authFile), { recursive: true })
    await writeFile(
      authFile,
      JSON.stringify({
        auth: {
          accessToken: 'fake-access-token',
          domain: 'www.codebuddy.cn',
        },
        account: { uid },
      }),
      'utf8',
    )
    return createHash('sha256')
      .update(['codebuddy', 'https://www.codebuddy.cn', '', uid].join('\0'))
      .digest('hex')
  }

  const driver: ProcessDriver = {
    kind: 'process',
    connect: () =>
      ({
        closed: new Promise<void>(() => {}),
        isClosed: false,
        initialize: async () => ({
          name: 'Codebuddy Code',
          version: '2.192.0',
          capabilities: BASE_CAPS,
          authMethods: [],
          raw: {},
        }),
        authenticate: async () => {},
        logout: async () => {},
        close: () => {},
        request: async <T>(method: string): Promise<T> => {
          if (method === '_codebuddy.ai/getUserInfo') {
            return { userInfo: { userId: 'u-123', userNickname } } as T
          }
          throw new Error(`unexpected ${method}`)
        },
      }) as unknown as AgentConnection,
  }

  const agents = new AgentManager({
    catalog: [CODEBUDDY, CODEX],
    platform,
    nodeRuntime,
    appVersion: '0.2.1',
    homeDir: root,
    env,
    diagnostics: new Diagnostics(),
    detect: async () => ({
      state: 'available',
      spec: {
        command: '/usr/local/bin/codebuddy',
        args: ['--acp'],
        env: {},
        shell: false,
        display: { command: '/usr/local/bin/codebuddy', args: ['--acp'], env: {} },
      },
      adapter: null,
      cli: {
        path: '/usr/local/bin/codebuddy',
        version: '2.192.0',
        variable: null,
        problem: null,
      },
    }),
    launcher: {
      launch: () => {
        const exit = Promise.withResolvers<{ code: number; signal: null; closed: boolean }>()
        let stopped = false
        return {
          stdin: null as never,
          stdout: null as never,
          stderr: null as never,
          exited: exit.promise,
          get hasExited() {
            return stopped
          },
          stop: async () => {
            stopped = true
            const info = { code: 0, signal: null, closed: true }
            exit.resolve(info)
            return info
          },
        }
      },
    } as never,
    drivers: { 'acp-providers': driver },
    settings: () => makeSettings({ codebuddy: { enabled: true } }),
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    isDesktopApp: async () => false,
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  managers.push(agents)
  const accountChanged = vi.fn()
  agents.hooks = {
    liveSessions: () => 1,
    activeSessions: () => 0,
    busySessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged,
    optionsKnown: () => true,
    optionsMeta: () => null,
    optionsFingerprintSeen: () => {},
    optionsSeen: () => {},
    configChanged: () => {},
  }

  const internal = agents as unknown as {
    slots: Map<string, Slot>
    setAccount(slot: Slot, account: AgentAccount, options: { skipAutoLimitsRefresh: true }): void
    scheduleOptionsRefresh(slot: Slot): void
    usageLimits: { applyVendorUsage(slot: Slot, usage: VendorUsage, now: number): void }
  }

  return {
    agents,
    slot: internal.slots.get('codebuddy')!,
    accountChanged,
    writeCreds,
    schedule: vi.spyOn(internal, 'scheduleOptionsRefresh').mockImplementation(() => {}),
    setAccount: (account: AgentAccount, slot = internal.slots.get('codebuddy')!) =>
      internal.setAccount(slot, account, { skipAutoLimitsRefresh: true }),
    codex: internal.slots.get('codex')!,
    applyVendorUsage: (usage: VendorUsage) =>
      internal.usageLimits.applyVendorUsage(internal.slots.get('codebuddy')!, usage, Date.now()),
  }
}

const managers: AgentManager[] = []

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    await manager.stopAll()
  }
})

describe('accountIdentityChanged', () => {
  it('ignores label differences when both accounts share the same non-empty id', () => {
    const before = makeSnapshot({ id: 'same-id', label: 'Codebuddy Standard', email: null })
    const after = makeSnapshot({ id: 'same-id', label: 'Alice', email: null })
    expect(accountIdentityChanged(before, after)).toBe(false)
  })

  it('detects conflicting emails despite matching ids', () => {
    const before = makeSnapshot({ id: 'one', email: 'a@example.com' })
    expect(accountIdentityChanged(before, { ...before, email: 'b@example.com' })).toBe(true)
  })

  it('detects switches when ids differ or when id is missing/empty and label differs', () => {
    expect(
      accountIdentityChanged(
        makeSnapshot({ id: 'id-a', label: 'Alice', email: null }),
        makeSnapshot({ id: 'id-b', label: 'Alice', email: null }),
      ),
    ).toBe(true)
    expect(
      accountIdentityChanged(
        makeSnapshot({ id: null, label: 'Alice', email: null }),
        makeSnapshot({ id: null, label: 'Bob', email: null }),
      ),
    ).toBe(true)
    expect(
      accountIdentityChanged(
        makeSnapshot({ id: '', label: 'Alice', email: null }),
        makeSnapshot({ id: '', label: 'Bob', email: null }),
      ),
    ).toBe(true)
    expect(
      accountIdentityChanged(
        makeSnapshot({ id: 'id-a', label: 'Alice', email: null }),
        makeSnapshot({ id: null, label: 'Bob', email: null }),
      ),
    ).toBe(true)
  })
})

describe('accountModelsMayHaveChanged', () => {
  const codebuddySlot = { def: CODEBUDDY } as Slot

  it('detects Codex switches by email or id', () => {
    const slot = { def: CODEX } as Slot
    const a: AgentAccount = {
      kind: 'account',
      label: 'ChatGPT Plus',
      email: 'a@example.com',
      id: 'one',
    }
    expect(accountModelsMayHaveChanged(slot, a, { ...a, id: 'two' })).toBe(true)
    expect(accountModelsMayHaveChanged(slot, a, { ...a, email: 'b@example.com' })).toBe(true)
    expect(accountModelsMayHaveChanged(slot, a, a)).toBe(false)
  })

  it('detects CodeBuddy plan label upgrades and id switches', () => {
    const base: AgentAccount = {
      kind: 'account',
      id: 'same-id',
      label: 'Codebuddy Standard',
      email: null,
    }
    expect(
      accountModelsMayHaveChanged(codebuddySlot, base, { ...base, label: 'Codebuddy Pro' }),
    ).toBe(true)
    expect(accountModelsMayHaveChanged(codebuddySlot, base, { ...base, id: 'other-id' })).toBe(true)
    expect(accountModelsMayHaveChanged(codebuddySlot, base, base)).toBe(false)
  })
})

describe('CodeBuddy cold-start account reconciliation (#14552)', () => {
  it.each(['Bob', 'Codebuddy Dev'])(
    'migrates an unmarked nickname to %s without probing',
    async (name) => {
      const h = await createCodebuddyHarness(name)
      const id = await h.writeCreds('u-123')
      const restore = (entry: unknown) => {
        const file = parseAgentsFile({ agents: { codebuddy: entry } })
        if (typeof file === 'string') throw new Error(file)
        return file.agents.codebuddy!.account
      }
      h.slot.signIn = 'signed-in'
      h.slot.account = restore({
        account: { kind: 'account', label: 'Alice', email: null, id },
        limits: [],
      })
      expect(h.slot.account?.nicknameLabel).toBeUndefined()
      await h.agents.ensureReady('codebuddy')
      h.slot.account = restore(JSON.parse(h.slot.remembered))
      expect(h.slot.account).toMatchObject({ id, label: name, nicknameLabel: true })
      h.setAccount({ kind: 'account', id, label: 'Carol', email: null, nicknameLabel: true })
      expect(restore(JSON.parse(h.slot.remembered))).toMatchObject({
        id,
        label: 'Carol',
        nicknameLabel: true,
      })
      expect(h.accountChanged).not.toHaveBeenCalled()
      expect(h.schedule.mock.calls).toHaveLength(0)
    },
  )

  it.each([
    ['Alice', false],
    ['Codebuddy Dev', true],
  ] as const)('preserves the cached plan for %s on launch', async (name, pending) => {
    const h = await createCodebuddyHarness(name)
    h.slot.optionsRefreshPending = pending
    const accountId = await h.writeCreds('u-123')

    h.slot.signIn = 'signed-in'
    // Legacy persisted state has plan label with no separate `tier`.
    const billing = parseCodebuddyPersonalSummary({ data: { SubscriptionPackageName: 'Standard' } })
    if (billing.kind !== 'ok') throw new Error('Missing CodeBuddy plan')
    h.slot.account = {
      kind: 'account',
      label: billing.summary.tier!,
      email: null,
      id: accountId,
    }

    await h.agents.ensureReady('codebuddy')
    expect(h.accountChanged).not.toHaveBeenCalled()
    expect(h.schedule).toHaveBeenCalledTimes(pending ? 1 : 0)
    h.schedule.mockClear()
    expect(h.slot.account?.email).toBeNull()
    expect(h.slot.account?.tier).toBeUndefined()
    expect(h.slot.account?.label).toBe('Codebuddy Standard')
    expect(h.slot.account?.nicknameLabel).toBeUndefined()
    expect(h.slot.account?.id).toBe(accountId)

    // Plan upgrade via applyVendorUsage updates label cleanly and triggers model refresh detection.
    const beforeUpgrade = h.slot.account
    h.applyVendorUsage({
      tier: 'Codebuddy Pro',
      accountId,
      limits: [],
      balances: [],
    })
    expect(h.slot.account?.label).toBe('Codebuddy Pro')
    expect(h.schedule).toHaveBeenCalledExactlyOnceWith(h.slot)
    expect(accountModelsMayHaveChanged(h.slot, beforeUpgrade, h.slot.account)).toBe(true)
  })

  it.each(['Codebuddy Dev', 'Ann'])('allows a nickname change from %s', async (name) => {
    const h = await createCodebuddyHarness(name)
    const id = await h.writeCreds('u-123')
    h.slot.signIn = 'signed-in'
    await h.agents.ensureReady('codebuddy')
    expect(h.slot.account?.label).toBe(name)
    expect(h.slot.account?.nicknameLabel).toBe(true)
    h.schedule.mockClear()
    h.setAccount({ nicknameLabel: true, kind: 'account', id, email: null, label: 'Alice' })
    expect(h.schedule).not.toHaveBeenCalled()
    expect(h.slot.account?.label).toBe('Alice')
    expect(h.accountChanged).not.toHaveBeenCalled()
    h.applyVendorUsage({ tier: 'Codebuddy Standard', accountId: id, limits: [], balances: [] })
    expect(h.slot.account?.nicknameLabel).toBeUndefined()
    h.setAccount({ nicknameLabel: true, kind: 'account', id, label: 'Codebuddy Dev', email: null })
    expect(h.slot.account?.label).toBe('Codebuddy Standard')
  })

  it('does not inherit a label or tier across Codex ids', async () => {
    const h = await createCodebuddyHarness('Alice')
    h.codex.signIn = 'signed-in'
    h.codex.account = { kind: 'account', label: 'ChatGPT Plus', email: null, id: 'one', tier: '5x' }
    h.setAccount({ kind: 'account', label: '', email: null, id: 'two' }, h.codex)
    expect(h.codex.account?.label).toBe('')
    expect(h.codex.account?.tier).toBeUndefined()
  })

  it('retains tier on same-id update and never carries label or tier to a different id', async () => {
    const h = await createCodebuddyHarness('Alice')

    h.slot.signIn = 'signed-in'
    h.slot.account = {
      kind: 'account',
      label: 'Codebuddy Standard',
      email: null,
      id: 'id-1',
      tier: 'Standard',
    }

    // Same id with nickname update preserves both plan label and tier without accountChanged.
    h.setAccount({ nicknameLabel: true, kind: 'account', label: 'Alice', email: null, id: 'id-1' })
    expect(h.accountChanged).not.toHaveBeenCalled()
    expect(h.slot.account?.label).toBe('Codebuddy Standard')
    expect(h.slot.account?.tier).toBe('Standard')

    // Different id with empty label must not inherit the previous account's label or tier.
    h.setAccount({ kind: 'account', label: '', email: null, id: 'id-2' })
    expect(h.accountChanged).toHaveBeenCalledWith('codebuddy')
    expect(h.slot.account?.id).toBe('id-2')
    expect(h.slot.account?.label).toBe('')
    expect(h.slot.account?.tier).toBeUndefined()
  })

  it('drops stale tier when a same-id sign-in changes the plan label or email', async () => {
    const h = await createCodebuddyHarness('Alice')

    h.slot.signIn = 'signed-in'
    h.slot.account = {
      kind: 'account',
      label: 'Codebuddy Standard',
      email: 'a@example.com',
      id: 'id-1',
      tier: 'Standard',
    }

    // Plan label changes for the same id: the previous tier must not survive.
    h.setAccount({
      kind: 'account',
      label: 'Codebuddy Pro',
      email: 'a@example.com',
      id: 'id-1',
    })
    expect(h.slot.account?.label).toBe('Codebuddy Pro')
    expect(h.slot.account?.tier).toBeUndefined()

    // A different known email must not inherit the previous plan label or tier.
    h.slot.account = {
      kind: 'account',
      label: 'Codebuddy Pro',
      email: 'a@example.com',
      id: 'id-1',
      tier: 'Pro',
    }
    h.setAccount({ nicknameLabel: true, kind: 'account', label: 'Alice', email: null, id: 'id-1' })
    expect(h.slot.account).toMatchObject({
      label: 'Codebuddy Pro',
      email: 'a@example.com',
      tier: 'Pro',
      id: 'id-1',
    })
    expect(h.accountChanged).not.toHaveBeenCalled()
    h.setAccount({
      kind: 'account',
      nicknameLabel: true,
      label: 'Bob',
      email: 'b@example.com',
      id: 'id-1',
    })
    expect(h.accountChanged).toHaveBeenCalledExactlyOnceWith('codebuddy')
    expect(h.slot.account?.email).toBe('b@example.com')
    expect(h.slot.account?.label).toBe('Bob')
    expect(h.slot.account?.tier).toBeUndefined()
  })
})
