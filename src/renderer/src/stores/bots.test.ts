// Unit tests for BotsStore RPC forwarding, including structured attachment content on sendMain (#3221).

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS, type BotView } from '@shared/bots'
import type { UserContent } from '@shared/thread'

const { hostMock } = vi.hoisted(() => ({
  hostMock: vi.fn<(method: string, params: unknown) => Promise<unknown>>(),
}))

vi.mock('@renderer/lib/host', () => ({
  host: (method: string, params: unknown) => hostMock(method, params),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

import { useBotsStore } from './bots'

function makeBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-store-1',
    name: 'Release Bot',
    handle: 'release',
    description: 'Handles releases',
    avatar: { kind: 'preset', preset: 'architect', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    authorizedHosts: [{ hostId: null, projectMode: 'all_projects', projects: [] }],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'edit', web: true },
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: null,
    createdAt: 1,
    updatedAt: 1,
    roleMarkdown: '',
    status: 'idle',
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    ...overrides,
  }
}

describe('useBotsStore.sendMain (#3221)', () => {
  beforeEach(() => {
    hostMock.mockReset()
    useBotsStore.setState({ byId: {}, requestsById: {}, channels: [], targets: [], avatars: {} })
  })

  it('forwards structured UserContent attachments to bots.sendMain and stores the updated BotView', async () => {
    const updatedBot = makeBot({ mainSessionId: 'sess-main-1' })
    hostMock.mockResolvedValueOnce({ sessionId: 'sess-main-1', bot: updatedBot })

    const content: UserContent[] = [
      { type: 'text', text: 'Check this screenshot' },
      {
        type: 'ref',
        ref: {
          kind: 'attachment',
          attachment: {
            id: 'att-1',
            type: 'image',
            name: 'Image 1',
            uri: null,
            mimeType: 'image/png',
            size: 1024,
            sent: null,
            thumb: 'data:image/png;base64,AAAA',
            blob: null,
          },
        },
      },
    ]

    const result = await useBotsStore
      .getState()
      .sendMain('bot-store-1', 'Check this screenshot', { content })

    expect(hostMock).toHaveBeenCalledWith('bots.sendMain', {
      botId: 'bot-store-1',
      text: 'Check this screenshot',
      content,
    })
    expect(result).toEqual({ sessionId: 'sess-main-1', bot: updatedBot })
    expect(useBotsStore.getState().byId['bot-store-1']?.mainSessionId).toBe('sess-main-1')
  })

  it('omits content when not provided for plain-text sendMain callers', async () => {
    const updatedBot = makeBot({ mainSessionId: 'sess-main-2' })
    hostMock.mockResolvedValueOnce({ sessionId: 'sess-main-2', bot: updatedBot })

    await useBotsStore.getState().sendMain('bot-store-1', 'Hello')

    expect(hostMock).toHaveBeenCalledWith('bots.sendMain', {
      botId: 'bot-store-1',
      text: 'Hello',
    })
  })
})
