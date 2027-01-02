import { act, cleanup, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChat, BotView } from '@shared/bots'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BotProfileColumn } from '@renderer/features/bots/bot-panel'
import { BotList } from '@renderer/features/sidebar/bot-group'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const BOT_ID = 'release-bot'

function chat(id: string, sessionId: string | null, kind: BotChat['kind']): BotChat {
  return { id, kind, title: id, sessionId, createdAt: 1, updatedAt: 1, archived: false }
}

function patchBot(patch: Partial<BotView>): void {
  useBotsStore.setState((s) => ({ byId: { [BOT_ID]: { ...s.byId[BOT_ID]!, ...patch } } }))
}

function patchSession(id: string, patch: Partial<SessionSummary>): void {
  useSessionsStore.setState((s) => ({ byId: { ...s.byId, [id]: { ...s.byId[id]!, ...patch } } }))
}

function Profile({ offlineHost }: { offlineHost: string | null }) {
  const bot = useBotsStore((s) => s.byId[BOT_ID]!)
  return (
    <BotProfileColumn
      bot={bot}
      hostName="This Mac"
      offlineHost={offlineHost}
      floating={false}
      iconsOnly={false}
      onClose={() => {}}
    />
  )
}

async function mount(view: ReactNode) {
  const guard = mountGuard()
  const { container } = render(<TooltipProvider>{view}</TooltipProvider>, guard.rootOptions)
  await settle()
  guard.expectNoCrash('Bot icons')
  guard.restore()
  return container
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
})

afterEach(() => {
  cleanup()
  useBotsStore.setState({ pendingMain: {}, pendingChat: {} })
})

// Each render of a mark names its gradients anew.
const drawing = (node: Element | null) => node?.innerHTML.replace(/_r_\w+?_/g, '')
const drawnMarkPath = (agent: string) =>
  /<path[^>]* d="([^"]+)"/.exec(drawnMark(agent, 12) ?? '')?.[1] ?? `no mark of ${agent}`
const drawnMark = (agent: string, size: number) =>
  drawing(render(<AgentMark agent={agent as AgentId} size={size} />).container)

describe('Bot row icon', () => {
  it("shows the main chat's own agent and model, and the Bot's before it has a session", async () => {
    patchBot({ chats: [chat('main', 'bot-main', 'main')] })
    patchSession('bot-main', { agentId: 'claude-code' as AgentId, model: 'claude-opus' })
    const list = await mount(<BotList hostId={null} away={false} />)
    const agent = () => list.querySelector('.kettu-bot-row__agent')
    expect(agent()?.getAttribute('title')).toBe('opus')
    expect(agent()?.innerHTML).toContain(drawnMarkPath('claude-code'))
    // Archived, and with no session yet: both show the Bot's own.
    act(() => patchSession('bot-main', { archivedAt: 1 }))
    expect(agent()?.innerHTML).toContain(drawnMarkPath('codex'))
    act(() => patchSession('bot-main', { archivedAt: null }))
    expect(agent()?.innerHTML).not.toContain(drawnMarkPath('codex'))
    act(() => patchBot({ chats: [chat('main', null, 'main')], mainSessionId: null }))
    expect(agent()?.innerHTML).toContain(drawnMarkPath('codex'))
    expect(agent()?.getAttribute('title')).not.toBe('opus')
  })
})

describe('Bot sub-chat icon', () => {
  it("shows the chat's own agent, and the Bot's before the chat has a session (#8630)", async () => {
    patchBot({
      chats: [
        chat('main', 'bot-main', 'main'),
        chat('other', 'other-session', 'user'),
        chat('unsent', null, 'user'),
      ],
    })
    useSessionsStore.setState((s) => ({
      byId: {
        ...s.byId,
        'other-session': {
          ...s.byId['bot-main']!,
          id: 'other-session',
          agentId: 'claude-code' as AgentId,
        },
      },
    }))
    useViewStore.setState({ expandedBots: { [BOT_ID]: true } })
    const mark = (agent: string) => drawnMark(agent, 13)
    const list = await mount(<BotList hostId={null} away={false} />)
    const icon = (title: string) =>
      drawing(list.querySelector(`.kettu-bot-subchat[title="${title}"] .kettu-bot-subchat__icon`))

    expect(mark('codex')).not.toBe(mark('claude-code'))
    expect(icon('other')).toBe(mark('claude-code'))
    expect(icon('unsent')).toBe(mark('codex'))
  })
})

describe('Bot profile avatar', () => {
  it("follows the Bot's live status in the header and the compact bar (#8581)", async () => {
    patchBot({ chats: [chat('main', 'bot-main', 'main')] })
    const panel = await mount(<Profile offlineHost={null} />)
    const states = () =>
      ['.kbp-id', '.kbp-mini'].map((at) =>
        panel.querySelector(`${at} .kbf`)?.getAttribute('data-state'),
      )
    expect(states()).toEqual(['idle', 'idle'])

    act(() => patchSession('bot-main', { status: 'running' }))
    expect(states()).toEqual(['working', 'working'])

    act(() => patchSession('bot-main', { status: 'awaiting_permission', permissionCount: 1 }))
    expect(states()).toEqual(['needs', 'needs'])

    act(() => patchBot({ paused: true }))
    expect(states()).toEqual(['paused', 'paused'])

    act(() => {
      patchBot({ paused: false })
      patchSession('bot-main', { status: 'running', permissionCount: 0 })
    })
    act(() => patchSession('bot-main', { status: 'ready' }))
    expect(states()).toEqual(['done', 'done'])
  })

  it('rests while the computer of the Bot is offline', async () => {
    patchBot({ chats: [chat('main', 'bot-main', 'main')], status: 'running' })
    patchSession('bot-main', { status: 'running' })
    const panel = await mount(<Profile offlineHost="Build box" />)
    expect(panel.querySelector('.kbp-id .kbf')?.getAttribute('data-state')).toBe('idle')
  })
})
