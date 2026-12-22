import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BotTopBar } from '@renderer/features/bots/bot-workbench'
import { openSessionHome } from '@renderer/features/bots/open-bot-chat'
import { revealSubagent } from '@renderer/features/session/reveal-subagent'
import { ParentLink, SessionHeader } from '@renderer/features/session/session-header'
import { SubagentBar } from '@renderer/features/session/subagent-bar'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openOverview, openSession, useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const BOT_VIEW = { kind: 'bot', botId: 'release-bot' }

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  // The session store takes a whole list a moment later.
  await settle()
  const { byId } = useSessionsStore.getState()
  const child = (id: string, parentId: string): SessionSummary => ({
    ...byId['subagent']!,
    id,
    parentId,
  })
  useSessionsStore.setState({
    byId: {
      ...byId,
      'bot-child': child('bot-child', 'bot-main'),
      'bot-grandchild': child('bot-grandchild', 'bot-child'),
    },
  })
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
})

const summary = (id: string): SessionSummary => useSessionsStore.getState().byId[id]!

async function show(view: ReactNode): Promise<HTMLElement> {
  const { container } = render(<TooltipProvider>{view}</TooltipProvider>, guard.rootOptions)
  await settle()
  return container
}

/** Shows a session as the main view, opened from another page. */
async function openFrom(sessionId: string): Promise<void> {
  act(() => openOverview())
  act(() => openSession(sessionId, summary(sessionId).projectPath))
  await settle()
}

/** Runs `go` and lists each main view shown on the way. */
async function viewsDuring(go: () => void): Promise<unknown[]> {
  const views: unknown[] = []
  const stop = useViewStore.subscribe((state, before) => {
    if (state.main !== before.main) views.push(state.main)
  })
  act(go)
  await settle()
  stop()
  return views
}

async function viewsAfter(from: string, go: () => void): Promise<unknown[]> {
  await openFrom(from)
  return viewsDuring(go)
}

/** Picks the family's root in the header's sub-session menu. */
async function pickRoot(from: string): Promise<unknown[]> {
  await openFrom(from)
  const container = await show(<SessionHeader summary={summary(from)} session={undefined} />)
  fireEvent.click(container.querySelector('[data-testid="session-family-trigger"]')!)
  await settle()
  return viewsDuring(() => fireEvent.click(document.querySelector('.ks-family__row')!))
}

describe('Going back from a sub-agent', () => {
  it('returns to the workbench from the header menu', async () => {
    expect(await pickRoot('bot-child')).toEqual([BOT_VIEW])
    cleanup()
    expect(await pickRoot('bot-grandchild')).toEqual([BOT_VIEW])
    cleanup()
    expect(await pickRoot('subagent')).toEqual([{ kind: 'session', sessionId: 'running' }])
  })

  it('returns to the workbench from the parent link and the bottom bar', async () => {
    const back = async (parent: string, child: string): Promise<unknown[][]> => {
      const link = await show(<ParentLink parent={summary(parent)} />)
      const fromLink = await viewsAfter(child, () => fireEvent.click(link.querySelector('button')!))
      cleanup()
      const bar = await show(<SubagentBar summary={summary(child)} session={undefined} />)
      const fromBar = await viewsAfter(child, () => fireEvent.click(bar.querySelector('button')!))
      cleanup()
      return [fromLink, fromBar]
    }
    expect(await back('bot-main', 'bot-child')).toEqual([[BOT_VIEW], [BOT_VIEW]])
    const running = { kind: 'session', sessionId: 'running' }
    expect(await back('running', 'subagent')).toEqual([[running], [running]])
  })

  it('returns to the workbench when a block is revealed or the parent opens', async () => {
    const running = { kind: 'session', sessionId: 'running' }
    expect(await viewsAfter('bot-child', () => revealSubagent('bot-main', 'bot-child'))).toEqual([
      BOT_VIEW,
    ])
    expect(await viewsAfter('subagent', () => revealSubagent('running', 'subagent'))).toEqual([
      running,
    ])
    expect(await viewsAfter('bot-child', () => openSessionHome(summary('bot-main')))).toEqual([
      BOT_VIEW,
    ])
    // An archived chat has no place in the workbench.
    const archived = { ...summary('bot-main'), archivedAt: 1 }
    expect(await viewsAfter('bot-child', () => openSessionHome(archived))).toEqual([
      { kind: 'session', sessionId: 'bot-main' },
    ])
  })
})

describe('Bot top bar', () => {
  it('has the sub-session menu only while the chat has sub-sessions', async () => {
    const bot = useBotsStore.getState().byId['release-bot']!
    const bar = await show(<BotTopBar bot={bot} chatSessionId="bot-main" />)
    const trigger = () => bar.querySelector('[data-testid="session-family-trigger"]')
    expect(trigger()).not.toBeNull()
    act(() => {
      const byId = { ...useSessionsStore.getState().byId }
      delete byId['bot-child']
      delete byId['bot-grandchild']
      useSessionsStore.setState({ byId })
    })
    await settle()
    expect(trigger()).toBeNull()
    guard.expectNoCrash('Bot top bar')
  })
})
