// Every page of a Bot's settings, and a channel's page and its connect dialog with the roles a
// plugin lists, the ones an update added, a plugin that lists none, and a host from before roles.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PluginBotChannelRole } from '@shared/bot-channel-roles'
import { BOT_SETTINGS_PAGES } from '@shared/bot-settings-sections'
import type {
  BotChannelBinding,
  BotChannelConnectionView,
  BotChannelGroupView,
  BotChannelView,
  BotHostTarget,
  BotView,
  BotWebhook,
} from '@shared/bots'
import type { ConfigSyncState } from '@shared/config-sync'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import BotSettings from '@renderer/features/bots/bot-settings'
import { applyLanguage } from '@renderer/lib/i18n'
import { INITIAL_BOT_TARGETS_STATE } from '@renderer/stores/bot-targets'
import { useBotsStore } from '@renderer/stores/bots'
import { useConfigSyncStore } from '@renderer/stores/config-sync'
import { useRoutinesStore } from '@renderer/stores/routines'
import type { BotManagePage } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const BOT_ID = 'release-bot'
const KEY = 'plugin:acme-chat:main'
const NOW = 1_770_000_000_000

const ROLES: PluginBotChannelRole[] = [
  { id: 'owner', default: 'act', choices: ['ask', 'act'] },
  { id: 'same-team', title: { en: 'Same team' }, default: 'act' },
  { id: 'colleague', title: { en: 'Colleagues' }, default: 'ask' },
]

function group(chatId: string, state: BotChannelGroupView['state']): BotChannelGroupView {
  const ask = state === 'asking' ? { senderLabel: 'Alex', text: 'Hello', at: NOW } : null
  return { chatId, title: chatId, state, at: NOW, lastAt: NOW, ask }
}

function connection(): BotChannelConnectionView {
  return {
    id: 'bcc_acme0001',
    botId: BOT_ID,
    identity: { id: 'acme', label: 'acme-bridge' },
    fields: { endpoint: 'https://chat.example.com' },
    set: ['endpoint'],
    active: true,
    state: 'connected',
    detail: null,
    conflict: false,
    connectedAt: NOW,
    owners: [],
    pairingCode: null,
    groups: [
      ...Array.from({ length: 12 }, (_, i) => group(`group-${i}`, 'joined')),
      group('new', 'asking'),
      group('no', 'declined'),
    ],
  }
}

function channel(overrides: Partial<BotChannelView>): BotChannelView {
  return {
    channelKey: KEY,
    pluginId: 'acme-chat',
    pluginName: 'acme-chat',
    pluginTitle: 'Acme Chat',
    pluginIcon: null,
    channelId: 'main',
    title: { en: 'Acme Chat' },
    shortLabel: 'AC',
    capabilities: { direct: true, group: true, pairing: false },
    howToAsk: '@{{handle}} <task>',
    missingRequiredSettings: [],
    config: {
      enabled: true,
      defaultBotId: null,
      ownerIds: [],
      allowGroupMention: false,
      allowedChatIds: [],
    },
    state: 'connected',
    detail: null,
    connectedAt: NOW,
    pairingCode: null,
    mode: 'connections',
    connection: {
      fields: [{ key: 'endpoint', type: 'url', title: 'Address', required: true }],
      ownerIdentity: 'connection',
    },
    connections: [connection()],
    roles: ROLES,
    replyReview: true,
    ...overrides,
  }
}

function seedChannel(
  view: Partial<BotChannelView>,
  binding: Partial<BotChannelBinding>,
  bot: Partial<BotView> = {},
): void {
  useBotsStore.setState((s) => ({
    channels: [channel(view)],
    byId: {
      [BOT_ID]: { ...s.byId[BOT_ID]!, channels: { [KEY]: { enabled: true, ...binding } }, ...bot },
    },
  }))
}

async function check(name: string, page: BotManagePage, act?: () => Promise<void>) {
  const guard = mountGuard()
  try {
    render(
      <TooltipProvider>
        <BotSettings botId={BOT_ID} page={page} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    await act?.()
    guard.expectNoCrash(name)
  } finally {
    guard.restore()
  }
}

async function press(name: string | RegExp) {
  fireEvent.click(screen.getAllByRole('button', { name })[0]!)
  await settle()
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
})

afterEach(() => {
  cleanup()
  useBotsStore.setState({
    channels: [],
    targets: [],
    targetsHome: null,
    targetsState: INITIAL_BOT_TARGETS_STATE,
    homes: {},
  })
  useConfigSyncStore.setState({ state: null, loaded: false })
})

describe('Bot settings', () => {
  it.each(BOT_SETTINGS_PAGES)('opens %s', async (page) => {
    seedChannel({}, { access: { owner: 'act' } })
    await check(page, page)
  })
})

describe('the skills and MCP page', () => {
  const own: BotView['ownTools'] = [
    { kind: 'skill', id: 'local:pdf', name: 'pdf', source: 'local' },
    { kind: 'mcp', id: 'exa', name: 'exa', title: 'Exa', source: 'registry' },
  ]
  const cases: [string, Partial<BotView>][] = [
    ['with nothing of its own', { ownTools: [] }],
    ['with items the computer lacks', { ownTools: own, installedTools: false }],
  ]
  it.each(cases)('opens the add dialog %s', async (name, bot) => {
    seedChannel({}, {}, bot)
    await check(name, 'tools', async () => {
      await press('Add')
      expect(screen.getByRole('dialog')).toBeTruthy()
    })
  })
})

describe("a channel's page", () => {
  const cases: [string, Partial<BotChannelView>, Partial<BotChannelBinding>, Partial<BotView>][] = [
    ['with roles', {}, { access: { owner: 'act', 'same-team': 'act', colleague: 'ask' } }, {}],
    ['with a role to agree to', {}, { access: { owner: 'act' } }, {}],
    [
      'on hold',
      { capabilities: { direct: true, group: true } },
      { maxLevel: 'full' },
      { grantHolds: [{ kind: 'channel', channelKey: KEY, was: 'read' }] },
    ],
    ['of a plugin without roles', { roles: [ROLES[0]!] }, { maxLevel: 'full' }, {}],
    ['on a host from before roles', { roles: undefined, replyReview: undefined }, {}, {}],
  ]
  it.each(cases)('opens %s', async (name, view, binding, bot) => {
    seedChannel(view, binding, bot)
    await check(name, 'channels', async () => {
      await press('Open Acme Chat')
      expect(screen.getByRole('heading', { name: 'Acme Chat' })).toBeTruthy()
      if (view.roles !== undefined || !('roles' in view)) await press('Who can call it in group-0')
    })
  })

  it('opens the connect dialog', async () => {
    seedChannel({ connections: [] }, { enabled: true })
    await check('connect', 'channels', async () => {
      await press('Connect')
      await press('Connect…')
    })
  })
})

function makeSyncState(overrides: Partial<ConfigSyncState> = {}): ConfigSyncState {
  return {
    enabled: true,
    keyInitialized: true,
    keyFingerprint: 'kt-1234…5678',
    syncing: false,
    lastSyncAt: NOW,
    lastError: null,
    deviceId: 'dev-1',
    deviceName: 'This Mac',
    backend: 'official',
    backends: [],
    optionalDomains: {
      routines: false,
      botPersonas: true,
      modelProviders: false,
      sshBookmarks: false,
    },
    botPersonasBackupOnly: false,
    relayPushEnabled: false,
    autoTrustKeyHandoff: false,
    requireExecutableGate: true,
    pendingApprovals: [],
    conflicts: [],
    snapshots: [],
    handoff: null,
    quota: null,
    ...overrides,
  } as ConfigSyncState
}

function makeWebhook(id: string, name: string): BotWebhook {
  return {
    id,
    name,
    enabled: true,
    instruction: 'Inspect failed deploy',
    maxLevel: 'read',
    callbackUrl: null,
    authMode: 'signature',
    createdAt: NOW,
    secretAt: NOW,
  }
}

const MOVE_TARGETS: BotHostTarget[] = [
  {
    hostId: null,
    name: 'This Mac',
    platform: 'darwin',
    online: true,
    self: true,
    projects: [],
    agents: [],
    load: null,
  },
  {
    hostId: 'studio',
    name: 'Studio',
    platform: 'darwin',
    online: true,
    self: false,
    projects: [],
    agents: [],
    load: null,
  },
]

describe('move Bot confirmation dialog (#11059)', () => {
  it.each([
    {
      lang: 'en' as const,
      moveButton: 'Move…',
      stopsLabel: 'Stops',
      webhookRe: /Webhook “Deploy”.*deleted.*URL stops working.*Studio/,
      routineRe: /Routine “Draft the weekly release notes.*turned off on This Mac.*not moved/,
    },
    {
      lang: 'zh-CN' as const,
      moveButton: '换一台…',
      stopsLabel: '会停掉',
      webhookRe: /Webhook「Deploy」.*删除.*地址立刻失效.*Studio/,
      routineRe: /定时任务「Draft the weekly release notes.*This Mac.*停用.*不会搬过去/,
    },
  ])(
    'lists stopped routines and deleted webhooks in $lang',
    async ({ lang, moveButton, stopsLabel, webhookRe, routineRe }) => {
      applyLanguage(lang)
      useBotsStore.setState((s) => ({
        targets: MOVE_TARGETS,
        targetsHome: null,
        byId: {
          ...s.byId,
          [BOT_ID]: { ...s.byId[BOT_ID]!, webhooks: [makeWebhook('wh-1', 'Deploy')] },
        },
      }))

      await check(`move-${lang}`, 'computer', async () => {
        await press(moveButton)
        fireEvent.click(screen.getByRole('menuitem', { name: 'Studio' }))
        await settle()
        const dialog = screen.getByRole('alertdialog')
        expect(within(dialog).getByText(stopsLabel)).toBeTruthy()
        expect(dialog.textContent).toMatch(webhookRe)
        expect(dialog.textContent).toMatch(routineRe)
      })
    },
  )

  it('omits the stops row when the Bot has no webhooks or routines', async () => {
    useRoutinesStore.setState({ byId: {}, order: [], loaded: true })
    useBotsStore.setState((s) => ({
      targets: MOVE_TARGETS,
      targetsHome: null,
      byId: {
        ...s.byId,
        [BOT_ID]: { ...s.byId[BOT_ID]!, webhooks: [] },
      },
    }))

    await check('move-clean', 'computer', async () => {
      await press('Move…')
      fireEvent.click(screen.getByRole('menuitem', { name: 'Studio' }))
      await settle()
      const dialog = screen.getByRole('alertdialog')
      expect(within(dialog).queryByText('Stops')).toBeNull()
    })
  })

  it('uses plural wording when the Bot has multiple webhooks and routines', async () => {
    const existing = useRoutinesStore.getState().byId['r-000000000002']!
    useRoutinesStore.setState((s) => ({
      byId: {
        ...s.byId,
        'r-000000000004': { ...existing, id: 'r-000000000004', name: 'Nightly triage' },
      },
      order: [...s.order, 'r-000000000004'],
    }))
    useBotsStore.setState((s) => ({
      targets: MOVE_TARGETS,
      targetsHome: null,
      byId: {
        ...s.byId,
        [BOT_ID]: {
          ...s.byId[BOT_ID]!,
          webhooks: [makeWebhook('wh-1', 'Deploy'), makeWebhook('wh-2', 'Alerts')],
        },
      },
    }))

    await check('move-plural-en', 'computer', async () => {
      await press('Move…')
      fireEvent.click(screen.getByRole('menuitem', { name: 'Studio' }))
      await settle()
      const dialog = screen.getByRole('alertdialog')
      expect(dialog.textContent).toMatch(
        /Webhook “Deploy”, Webhook “Alerts” are deleted and their URLs stop working immediately; recreate them on Studio/,
      )
      expect(dialog.textContent).toMatch(/2 Routines are turned off on This Mac and are not moved/)
    })
  })
})

describe('delete Bot confirmation dialog for replica Bots (#11108)', () => {
  it.each([
    {
      lang: 'en' as const,
      deleteButton: 'Delete…',
      warningRe: /Copies on other synced computers.*chats, memory and workspace/,
    },
    {
      lang: 'zh-CN' as const,
      deleteButton: '删除…',
      warningRe: /其他开启云同步的电脑上的副本.*对话、记忆和工作区/,
    },
  ])(
    'warns in $lang when deleting a synced replica Bot',
    async ({ lang, deleteButton, warningRe }) => {
      applyLanguage(lang)
      useConfigSyncStore.setState({ state: makeSyncState(), loaded: true })
      useBotsStore.setState((s) => ({
        byId: {
          ...s.byId,
          [BOT_ID]: { ...s.byId[BOT_ID]!, syncMode: 'replica' },
        },
      }))

      await check(`delete-replica-${lang}`, 'lifecycle', async () => {
        await press(deleteButton)
        const dialog = screen.getByRole('alertdialog')
        expect(dialog.textContent).toMatch(warningRe)
      })
    },
  )

  it('does not show the replica warning for a single-host Bot or when Bot sync is off locally', async () => {
    useConfigSyncStore.setState({ state: makeSyncState(), loaded: true })
    useBotsStore.setState((s) => ({
      byId: {
        ...s.byId,
        [BOT_ID]: { ...s.byId[BOT_ID]!, syncMode: 'single_host' },
      },
    }))

    await check('delete-single-host', 'lifecycle', async () => {
      await press('Delete…')
      const dialog = screen.getByRole('alertdialog')
      expect(dialog.textContent).not.toMatch(/other synced computers/i)
    })

    cleanup()
    useConfigSyncStore.setState({
      state: makeSyncState({
        optionalDomains: {
          routines: false,
          botPersonas: false,
          modelProviders: false,
          sshBookmarks: false,
        },
      }),
      loaded: true,
    })
    useBotsStore.setState((s) => ({
      byId: {
        ...s.byId,
        [BOT_ID]: { ...s.byId[BOT_ID]!, syncMode: 'replica' },
      },
    }))

    await check('delete-replica-sync-off', 'lifecycle', async () => {
      await press('Delete…')
      const dialog = screen.getByRole('alertdialog')
      expect(dialog.textContent).not.toMatch(/other synced computers/i)
    })
  })

  it('still warns for a remote replica Bot even when local Bot sync is off', async () => {
    useConfigSyncStore.setState({
      state: makeSyncState({
        enabled: false,
        optionalDomains: {
          routines: false,
          botPersonas: false,
          modelProviders: false,
          sshBookmarks: false,
        },
      }),
      loaded: true,
    })
    useBotsStore.setState((s) => ({
      homes: { [BOT_ID]: 'studio' },
      byId: {
        ...s.byId,
        [BOT_ID]: { ...s.byId[BOT_ID]!, syncMode: 'replica' },
      },
    }))

    await check('delete-remote-replica', 'lifecycle', async () => {
      await press('Delete…')
      const dialog = screen.getByRole('alertdialog')
      expect(dialog.textContent).toMatch(
        /Copies on other synced computers.*chats, memory and workspace/,
      )
    })
  })
})

describe('remote Bot targets isolation and error retry (#11749)', () => {
  const LOCAL_WITH_PROJECT: BotHostTarget[] = [
    {
      hostId: null,
      name: 'This Mac',
      platform: 'darwin',
      online: true,
      self: true,
      projects: [{ path: '/local/secret-app', name: 'Local Secret App' }],
      agents: [],
      load: null,
    },
    {
      hostId: 'studio',
      name: 'Studio',
      platform: 'darwin',
      online: true,
      self: false,
      projects: [],
      agents: [],
      load: null,
    },
  ]

  const REMOTE_TARGETS: BotHostTarget[] = [
    {
      hostId: null,
      name: 'Studio',
      platform: 'darwin',
      online: true,
      self: true,
      projects: [{ path: '/srv/studio-repo', name: 'Studio Repo' }],
      agents: [],
      load: null,
    },
  ]

  const patchRemoteTargets = (
    handler: (hostId: string, method: string) => Promise<unknown> | undefined,
  ) => {
    const originalKettu = window.kettu
    const patch = <T extends object>(target: T, own: Record<string, unknown>): T =>
      new Proxy(target, {
        get: (from, key) => (key in own ? own[key as string] : Reflect.get(from, key)),
      })
    const remote = (hostId: string, method: string, params: unknown) => {
      const handled = handler(hostId, method)
      return handled ?? originalKettu.hosts.request(hostId, method as never, params as never)
    }
    Object.defineProperty(window, 'kettu', {
      configurable: true,
      value: patch(originalKettu, { hosts: patch(originalKettu.hosts, { request: remote }) }),
    })
    return () => {
      Object.defineProperty(window, 'kettu', { configurable: true, value: originalKettu })
    }
  }

  it('hides stale local targets on a remote Bot when fetch fails and recovers on Retry', async () => {
    let failRemote = true
    const restore = patchRemoteTargets((hostId, method) => {
      if (hostId === 'studio' && method === 'bots.listTargets') {
        return failRemote
          ? Promise.reject(new Error('Studio offline'))
          : Promise.resolve({ targets: REMOTE_TARGETS })
      }
      return undefined
    })

    try {
      useBotsStore.setState({
        homes: { [BOT_ID]: 'studio' },
        targets: LOCAL_WITH_PROJECT,
        targetsHome: null,
        targetsState: { home: null, status: 'loaded', error: null },
      })

      await check('remote-projects-error-and-retry', 'projects', async () => {
        fireEvent.click(screen.getByText('Add a project, folder or whole computer'))
        await settle()
        expect(screen.queryByText('Local Secret App')).toBeNull()
        expect(screen.getByText(/Couldn’t read computers and projects/)).toBeTruthy()
        failRemote = false
        await press('Retry')
        expect(screen.getByText('Studio Repo')).toBeTruthy()
      })
    } finally {
      restore()
    }
  })

  it('shows failure hint and Retry on Home computer page instead of stale move destinations', async () => {
    const restore = patchRemoteTargets((hostId, method) => {
      if (hostId === 'studio' && method === 'bots.listTargets') {
        return Promise.reject(new Error('Studio offline'))
      }
      return undefined
    })

    try {
      useBotsStore.setState({
        homes: { [BOT_ID]: 'studio' },
        targets: LOCAL_WITH_PROJECT,
        targetsHome: null,
        targetsState: { home: null, status: 'loaded', error: null },
      })

      await check('remote-computer-error', 'computer', async () => {
        expect(screen.getByText(/Couldn’t load computers for moving/)).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Move…' })).toBeNull()
      })
    } finally {
      restore()
    }
  })
})
