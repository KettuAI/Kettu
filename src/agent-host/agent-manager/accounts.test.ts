import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from '../agents'
import { CODEBUDDY } from '../agents/codebuddy'
import { codebuddyCredentialFile } from '../codebuddy/credentials'
import type { AgentConnection, AgentInit } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'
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

const managers: AgentManager[] = []

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    await manager.stopAll()
  }
})

describe('accountIdentityChanged', () => {
  it('ignores label differences when both accounts share the same non-null id', () => {
    const before = makeSnapshot({ id: 'same-id', label: 'Codebuddy Standard', email: null })
    const after = makeSnapshot({ id: 'same-id', label: 'Alice', email: null })
    expect(accountIdentityChanged(before, after)).toBe(false)
  })

  it('detects switches when ids differ or when id is missing and label differs', () => {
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
        makeSnapshot({ id: 'id-a', label: 'Alice', email: null }),
        makeSnapshot({ id: null, label: 'Bob', email: null }),
      ),
    ).toBe(true)
  })
})

describe('accountModelsMayHaveChanged', () => {
  const codebuddySlot = { def: CODEBUDDY } as Slot

  it('treats CodeBuddy same-id label changes without a tier change as unchanged', () => {
    const before: AgentAccount = {
      kind: 'account',
      id: 'same-id',
      label: 'Codebuddy Standard',
      email: null,
    }
    const after: AgentAccount = {
      kind: 'account',
      id: 'same-id',
      label: 'Alice',
      email: null,
    }
    expect(accountModelsMayHaveChanged(codebuddySlot, before, after)).toBe(false)
  })

  it('detects CodeBuddy tier or id changes', () => {
    const base: AgentAccount = {
      kind: 'account',
      id: 'same-id',
      label: 'Alice',
      email: null,
      tier: 'Codebuddy Standard',
    }
    expect(
      accountModelsMayHaveChanged(codebuddySlot, base, { ...base, tier: 'Codebuddy Pro' }),
    ).toBe(true)
    expect(accountModelsMayHaveChanged(codebuddySlot, base, { ...base, id: 'other-id' })).toBe(true)
  })
})

describe('CodeBuddy cold-start account reconciliation (#14552)', () => {
  it('preserves user label on applyVendorUsage and avoids accountChanged on cold start', async () => {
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

    const authFile = codebuddyCredentialFile({}, root, platform)
    await mkdir(path.dirname(authFile), { recursive: true })
    await writeFile(
      authFile,
      JSON.stringify({
        auth: {
          accessToken: 'fake-access-token',
          domain: 'www.codebuddy.cn',
        },
        account: {
          uid: 'u-123',
        },
      }),
      'utf8',
    )
    const expectedAccountId = createHash('sha256')
      .update(['codebuddy', 'https://www.codebuddy.cn', '', 'u-123'].join('\0'))
      .digest('hex')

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
              return { userInfo: { userId: 'u-123', userNickname: 'Alice' } } as T
            }
            throw new Error(`unexpected ${method}`)
          },
        }) as unknown as AgentConnection,
    }

    const agents = new AgentManager({
      catalog: [CODEBUDDY],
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
        launch: () => ({
          stdin: null as never,
          stdout: null as never,
          stderr: null as never,
          exited: new Promise(() => {}),
          hasExited: false,
          stop: async () => ({ code: 0, signal: null, closed: true }),
        }),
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
      usageLimits: { applyVendorUsage(slot: Slot, usage: VendorUsage, now: number): void }
    }
    const slot = internal.slots.get('codebuddy')!
    slot.signIn = 'signed-in'
    // Simulate legacy persisted state where limits refresh overwrote `label` with the plan tier.
    slot.account = {
      kind: 'account',
      label: 'Codebuddy Standard',
      email: null,
      id: expectedAccountId,
    }

    await agents.ensureReady('codebuddy')
    expect(accountChanged).not.toHaveBeenCalled()
    expect(slot.optionsRefreshPending).toBe(false)
    expect(slot.account?.label).toBe('Alice')
    expect(slot.account?.id).toBe(expectedAccountId)

    internal.usageLimits.applyVendorUsage(
      slot,
      {
        tier: 'Codebuddy Standard',
        accountId: expectedAccountId,
        limits: [],
        balances: [],
      },
      Date.now(),
    )
    expect(slot.account?.label).toBe('Alice')
    expect(slot.account?.tier).toBe('Codebuddy Standard')
    expect(accountChanged).not.toHaveBeenCalled()
  })
})
