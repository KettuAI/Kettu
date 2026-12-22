import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { BotRequest, BotWebhook, BotWebhookDelivery } from '@shared/bots'
import BotSettings from '@renderer/features/bots/bot-settings'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { mountGuard, seedStores, settle } from './fixtures'

const BOT_ID = 'release-bot'
const HOOK_ID = 'bwh_0123456789abcdef'

const hook: BotWebhook = {
  id: HOOK_ID,
  name: 'Deploy failed',
  instruction: 'Find out why.',
  maxLevel: 'full',
  callbackUrl: null,
  enabled: true,
  authMode: 'signature',
  sessionIdleMinutes: 30,
  createdAt: 1,
  secretAt: 1,
}

const deliveries: BotWebhookDelivery[] = [
  { id: 'wh_1', webhookId: HOOK_ID, at: 5, status: 'accepted', outcome: 'opened', requestId: 'r1' },
  { id: 'wh_2', webhookId: HOOK_ID, at: 4, status: 'accepted', outcome: 'repeat', requestId: 'r1' },
  { id: 'wh_3', webhookId: HOOK_ID, at: 3, status: 'rate_limited', cause: 'too_many' },
  { id: 'wh_4', webhookId: HOOK_ID, at: 2, status: 'rejected', cause: 'agent_unusable' },
  { id: 'wh_5', webhookId: HOOK_ID, at: 1, status: 'invalid_signature' },
]

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  const request = {
    id: 'r1',
    botId: BOT_ID,
    title: '#12 Deploy failed',
    status: 'delivered',
    error: null,
    sessionId: 'work',
    targetHostId: null,
    projectPath: '/work',
    delivery: null,
    source: { kind: 'webhook', webhookId: HOOK_ID, deliveryId: 'wh_1' },
  } as unknown as BotRequest
  useBotsStore.setState((s) => ({
    byId: {
      [BOT_ID]: {
        ...s.byId[BOT_ID]!,
        webhooks: [hook],
        webhookBaseUrl: 'https://hooks.example.com/w/',
        webhookDeliveries: deliveries,
        webhookBursts: [{ webhookId: HOOK_ID, at: Date.now(), calls: 1_200 }],
      },
    },
    requestsById: { r1: request },
  }))
})

afterEach(cleanup)

it('opens a webhook, its calls, its settings and the page to add one', async () => {
  const guard = mountGuard()
  const view = render(<BotSettings botId={BOT_ID} page="webhooks" />, guard.rootOptions)
  const click = async (element: HTMLElement) => {
    act(() => void fireEvent.click(element))
    await settle()
    guard.expectNoCrash('Bot webhook')
  }
  try {
    await settle()
    await click(view.getByRole('button', { name: 'Open Deploy failed' }))
    for (const text of ['Done', 'Repeated', 'Too many', '1,200 requests in one minute']) {
      expect(view.getByText(text)).toBeTruthy()
    }
    await click(view.getByRole('tab', { name: 'Settings' }))
    expect(view.getByRole('radio', { name: /Act right away/ }).getAttribute('aria-checked')).toBe(
      'true',
    )
    await click(view.getByRole('button', { name: 'Webhooks' }))
    await click(view.getByRole('button', { name: 'New webhook' }))
    expect(view.getAllByRole('textbox')).toHaveLength(2)
  } finally {
    guard.restore()
  }
})
