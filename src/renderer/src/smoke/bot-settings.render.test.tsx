// Every page of a Bot's settings, and a channel's page and its connect dialog with the roles a
// plugin lists, the ones an update added, a plugin that lists none, and a host from before roles.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PluginBotChannelRole } from '@shared/bot-channel-roles'
import { BOT_SETTINGS_PAGES } from '@shared/bot-settings-sections'
import type {
  BotChannelBinding,
  BotChannelConnectionView,
  BotChannelGroupView,
  BotChannelView,
  BotView,
} from '@shared/bots'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import BotSettings from '@renderer/features/bots/bot-settings'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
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
  useBotsStore.setState({ channels: [] })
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
