import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId, SessionView } from '@shared/thread'
import { newSession } from '@renderer/app/actions'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Composer } from '@renderer/features/session/composer/composer'
import {
  addDraftQuote,
  draftQuotes,
  quoteToken,
  setDraftQuotes,
} from '@renderer/features/session/composer/draft-quotes'
import { clearDraft, readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { NewSessionView } from '@renderer/features/session/new-session'
import { focusedPane } from '@renderer/features/split/layout'
import { emitAppEvent } from '@renderer/app/events'
import { onHost } from '@renderer/lib/host-paths'
import { applyLanguage } from '@renderer/lib/i18n'
import { setPendingSwitch } from '@renderer/stores/agent-switch'
import { useAgentsStore } from '@renderer/stores/agents'
import {
  draftAttachments,
  setDraftAttachments,
  type DraftAttachment,
} from '@renderer/stores/attachments'
import { useThreadsStore } from '@renderer/stores/threads'
import { applyDefaultPaneAgent, useViewStore } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

// The accounts here are made up: every request of the page ends in `request` below.
const SESSION = 'finished'
const OTHER_SESSION = 'pinned'
const HOST = '0123456789abcdef0123456789abcdef'
const AGENT = 'antigravity' as AgentId
const TEXT = 'Fix the build'
const ACCOUNT = 'other@example.com'

// happy-dom tells of a selection change at once, in the middle of the editor's own update, where a
// browser waits for it to end; first on the document, this keeps the editor from hearing it.
document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())

// happy-dom rejects a promise nobody waits for when an animation is cancelled.
MotionGlobalConfig.skipAnimations = true

interface Call {
  method: string
  params: Record<string, unknown>
  answer: (value: unknown) => void
}

let calls: Call[] = []
const of = (method: string) => calls.filter((call) => call.method === method)
const checks = () => of('agents.checkSharedAccount')

/** Answers the nth account check: null lets the message go. */
async function answerCheck(index: number, account: string | null = null): Promise<void> {
  await act(async () => checks()[index]!.answer({ account }))
}

function request(method: string, params: unknown): Promise<unknown> {
  if (method === 'sessions.runningWork') return Promise.resolve({ sessions: [] })
  return new Promise((answer) => {
    calls.push({ method, params: params as Record<string, unknown>, answer })
  })
}

const FILE: DraftAttachment = {
  key: 'file',
  name: 'log.txt',
  kind: 'file',
  status: 'ready',
  attachment: {
    id: 'att-1',
    type: 'file',
    name: 'log.txt',
    uri: 'file:///tmp/log.txt',
    mimeType: 'text/plain',
    size: 4,
    sent: null,
    thumb: null,
    blob: null,
  },
  thumb: null,
  size: 4,
  pixels: null,
  scaled: null,
  error: null,
}

function setSession(id: string, changes: Partial<SessionView> = {}): void {
  useThreadsStore.setState((s) => ({
    replicas: {
      ...s.replicas,
      [id]: {
        state: {
          order: [],
          byId: {},
          session: {
            id,
            agentId: AGENT,
            projectPath: '/Users/me/code/app',
            status: 'ready',
            origin: 'user',
            parentId: null,
            title: id,
            commands: [],
            config: [],
            queue: [],
            ...changes,
          },
        },
      },
    } as never,
  }))
}

function page(sessionId: string) {
  return (
    <TooltipProvider>
      <Composer
        key={sessionId}
        sessionId={sessionId}
        agentName="Antigravity"
        trayAgentId={AGENT}
        trayHostId={null}
      />
    </TooltipProvider>
  )
}

function press(name: string): void {
  act(() => screen.getByRole('button', { name }).click())
}

function pressSend(): void {
  act(() => document.querySelector<HTMLButtonElement>('[data-kettu-slot="composer-send"]')!.click())
}

let draft = ''

function expectKept(): void {
  expect(of('sessions.queue')).toHaveLength(0)
  expect(of('sessions.switchAgent')).toHaveLength(0)
  expect(readDraft(SESSION)).toBe(draft)
  expect(draftQuotes(SESSION)).toHaveLength(1)
  expect(draftAttachments(SESSION)).toHaveLength(1)
}

beforeEach(() => {
  applyLanguage('en')
  calls = []
  const api = window.kettu as unknown as Record<string, unknown>
  const noop = () => () => {}
  const served = (value: unknown) =>
    new Proxy({} as Record<PropertyKey, unknown>, {
      get: (_target, key) => (key === 'request' ? value : noop),
    })
  api.agents = served(request)
  api.hosts = served((_host: string, method: string, params: unknown) => request(method, params))
  seedStores()
  useAgentsStore.setState((s) => {
    const base = s.byId['codex' as AgentId]!
    const shared: AgentStatus = {
      ...base,
      id: AGENT,
      harnessId: 'antigravity',
      name: 'Antigravity',
      sharesSignIn: true,
    }
    const byId = { ...s.byId, [AGENT]: shared }
    const order = [...s.order, AGENT]
    return { byId, order, hosts: { [HOST]: { ...s, byId, order } } } as never
  })
  setSession(SESSION)
  setSession(OTHER_SESSION)
  const quote = addDraftQuote(SESSION, '', { text: 'A quoted line' })!
  draft = `${TEXT} ${quoteToken(quote.id)}`
  writeDraft(SESSION, draft)
  setDraftAttachments(SESSION, [FILE])
})

afterEach(() => {
  cleanup()
  setPendingSwitch(SESSION, null)
  for (const id of [SESSION, OTHER_SESSION]) {
    setDraftAttachments(id, [])
    setDraftQuotes(id, [])
    clearDraft(id)
  }
})

describe('a message held for the account check (#9101)', () => {
  it('goes once when nothing changed, also when Send is pressed again', async () => {
    render(page(SESSION))
    await settle()
    pressSend()
    pressSend()
    expect(checks()).toHaveLength(1)
    expect(of('sessions.queue')).toHaveLength(0)
    await answerCheck(0)
    expect(of('sessions.queue')).toHaveLength(1)
    expect(JSON.stringify(of('sessions.queue')[0]!.params)).toContain(TEXT)
    expect(readDraft(SESSION)).toBe('')
  })

  it('goes with the text as it is once the check ends', async () => {
    render(page(SESSION))
    await settle()
    pressSend()
    act(() => {
      writeDraft(SESSION, 'Newer text')
      emitAppEvent({ kind: 'draft-written', draft: SESSION })
    })
    await answerCheck(0)
    expect(of('sessions.queue')).toHaveLength(1)
    const sent = JSON.stringify(of('sessions.queue')[0]!.params)
    expect(sent).toContain('Newer text')
    expect(sent).not.toContain(TEXT)
  })

  it('stays when the user turns to another session', async () => {
    const view = render(page(SESSION))
    await settle()
    pressSend()
    view.rerender(page(OTHER_SESSION))
    await answerCheck(0)
    expectKept()
    expect(readDraft(OTHER_SESSION)).toBe('')
  })

  it('stays when the composer closes', async () => {
    const view = render(page(SESSION))
    await settle()
    pressSend()
    view.unmount()
    await answerCheck(0)
    expectKept()
  })

  it('stays when another agent is picked', async () => {
    render(page(SESSION))
    await settle()
    pressSend()
    act(() =>
      setPendingSwitch(SESSION, { agentId: 'codex' as AgentId, values: {}, summarize: false }),
    )
    await answerCheck(0)
    await settle()
    expectKept()
  })

  it('stays when the computer changes, and is checked again there', async () => {
    render(page(SESSION))
    await settle()
    pressSend()
    act(() => setSession(SESSION, { projectPath: onHost(HOST, '/srv/app') }))
    pressSend()
    expect(checks()).toHaveLength(2)
    await answerCheck(0)
    expectKept()
    await answerCheck(1)
    expect(of('sessions.queue')).toHaveLength(1)
  })

  it('goes after Continue without another check in New session', async () => {
    act(() => newSession(null, true, null))
    const paneId = focusedPane(useViewStore.getState().layout).id
    act(() => applyDefaultPaneAgent(paneId, AGENT))
    render(
      <TooltipProvider>
        <NewSessionView paneId={paneId} project={null} noProject />
      </TooltipProvider>,
    )
    await settle()
    const draftId =
      document.querySelector<HTMLElement>('[data-composer-session]')!.dataset.composerSession!
    act(() => {
      writeDraft(draftId, TEXT)
      emitAppEvent({ kind: 'draft-written', draft: draftId })
    })
    pressSend()
    await answerCheck(0, ACCOUNT)
    expect(of('sessions.create')).toHaveLength(0)
    press('Continue')
    expect(checks()[1]!.params.accept).toBe(ACCOUNT)
    await answerCheck(1)
    await waitFor(() => expect(of('sessions.create')).toHaveLength(1))
    expect(checks()).toHaveLength(2)
  })
})
