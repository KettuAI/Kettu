import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { serializeSessionMentionsPrompt, sessionMentionToken } from '@shared/bot-session-mentions'
import type { BotRequest } from '@shared/bots'
import type { ThreadRefTarget } from '@shared/thread-refs'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { UserContentView } from '@renderer/features/session/entries/user-content'
import { SessionRef } from '@renderer/features/session/markdown/session-ref'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { botKey } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostsStore } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { focusedPane } from '@renderer/features/split/layout'
import { openOverview, useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const SELF = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const HOST = '0123456789abcdef0123456789abcdef'
const REQUEST = 'req-fb4e94798588'
const REMOTE_THREAD = 'remote-thread'

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  useHostsStore.setState((s) => ({
    status: s.status && { ...s.status, self: { ...s.status.self, hostId: SELF } },
  }))
  const { byId } = useSessionsStore.getState()
  useSessionsStore.setState({
    byId: {
      ...byId,
      [REMOTE_THREAD]: {
        ...byId['running']!,
        id: REMOTE_THREAD,
        projectPath: onHost(HOST, '/srv/app'),
      },
    },
  })
  act(() => openOverview())
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
  useBotsStore.setState({ requestsById: {} })
  vi.restoreAllMocks()
})

const work = (changes: Partial<BotRequest>): BotRequest =>
  ({
    id: REQUEST,
    botId: 'release-bot',
    title: 'Work',
    status: 'running',
    sessionId: null,
    targetHostId: null,
    targetHostName: '',
    projectPath: '/Users/dev/app',
    projectName: 'app',
    agentId: 'codex',
    model: null,
    archivedAt: null,
    updatedAt: 1,
    ...changes,
  }) as BotRequest

const list = (request: BotRequest): void =>
  useBotsStore.setState({ requestsById: { [request.id]: request } })

const ref = (kind: ThreadRefTarget['kind'], id: string, hostId: string | null = null) => (
  <SessionRef target={{ kind, id, hostId }} fallback={<i data-fallback />} />
)

async function show(view: ReactNode, threadId = 'running'): Promise<HTMLElement> {
  const { container } = render(
    <TooltipProvider>
      <SessionIdContext value={threadId}>{view}</SessionIdContext>
    </TooltipProvider>,
    guard.rootOptions,
  )
  await settle()
  return container
}

const shownView = () => focusedPane(useViewStore.getState().layout).view

async function copiedLink(view: ReactNode, threadId?: string): Promise<unknown> {
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const container = await show(view, threadId)
  fireEvent.contextMenu(container.querySelector('[data-session-ref]')!)
  await settle()
  fireEvent.click(document.querySelectorAll('[role="menuitem"]')[2]!)
  await settle()
  cleanup()
  return write.mock.lastCall?.[0]
}

describe('A reference in a reply', () => {
  it('follows both the session list and the work requests', async () => {
    list(work({ sessionId: 'finished' }))
    const bySession = await show(ref('session', 'finished'))
    act(() => {
      const byId = { ...useSessionsStore.getState().byId }
      delete byId['finished']
      useSessionsStore.setState({ byId })
    })
    expect(bySession.querySelector('[data-session-ref="running"]')).not.toBeNull()
    cleanup()

    list(work({}))
    const byRequest = await show(ref('request', REQUEST))
    act(() => list(work({ sessionId: 'pinned' })))
    fireEvent.click(byRequest.querySelector('[data-session-ref]')!)
    await settle()
    expect(shownView()).toMatchObject({ kind: 'session', sessionId: 'pinned' })
  })

  it('keeps the computer in the copied link', async () => {
    expect(await copiedLink(ref('session', 'running'))).toBe('kettu://session/running')
    expect(await copiedLink(ref('session', REMOTE_THREAD))).toBe(
      `kettu://session/${HOST}/${REMOTE_THREAD}`,
    )
    expect(await copiedLink(ref('session', 'running', SELF), REMOTE_THREAD)).toBe(
      `kettu://session/${SELF}/running`,
    )
  })

  it('opens work that a Bot on another computer runs here', async () => {
    // As the store keeps it: null is this computer, whichever computer the Bot is on.
    // An open pane keeps its view, so each case has a session of its own.
    for (const [sessionId, target] of [
      ['by-request', ref('request', REQUEST, SELF)],
      ['by-session', ref('session', 'by-session', SELF)],
    ] as const) {
      act(() => openOverview())
      list(work({ botId: botKey(HOST, 'far-bot'), sessionId, targetHostId: null }))
      const container = await show(target, REMOTE_THREAD)
      fireEvent.click(container.querySelector('[data-session-ref]')!)
      await settle()
      expect(shownView()).toEqual({
        kind: 'session',
        sessionId,
        projectPath: '/Users/dev/app',
      })
      cleanup()
    }
  })

  it('opens an archived Bot chat itself', async () => {
    useSessionsStore.setState((s) => ({
      byId: { ...s.byId, 'bot-main': { ...s.byId['bot-main']!, archivedAt: 1 } },
    }))
    const container = await show(ref('session', 'bot-main'))
    fireEvent.click(container.querySelector('[data-session-ref]')!)
    await settle()
    expect(shownView()).toMatchObject({ kind: 'session', sessionId: 'bot-main' })
  })
})

it('opens a sent session chip on the computer this window knows it by', async () => {
  for (const [sessionId, hostId, projectPath, expectedSessionId] of [
    ['unlisted-there', null, onHost(HOST, '/srv/app'), `kettu-host:${HOST}:unlisted-there`],
    ['unlisted-here', SELF, '/srv/app', 'unlisted-here'],
  ] as const) {
    act(() => openOverview())
    const text = serializeSessionMentionsPrompt(`See ${sessionMentionToken('m1')} first`, [
      {
        kind: 'session',
        id: 'm1',
        sessionId,
        hostId,
        projectPath: '/srv/app',
        projectName: 'app',
        title: 'Archived work',
      },
    ])
    const container = await show(
      <UserContentView content={[{ type: 'text', text }]} sessionId={REMOTE_THREAD} />,
      REMOTE_THREAD,
    )
    const chip = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Archived work'),
    )
    fireEvent.click(chip!)
    await settle()
    expect(shownView()).toEqual({ kind: 'session', sessionId: expectedSessionId, projectPath })
    cleanup()
  }
})
