import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChat, BotRequest, BotView } from '@shared/bots'
import type { AgentId } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { clearDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { BotList } from '@renderer/features/sidebar/bot-group'
import { applyLanguage } from '@renderer/lib/i18n'
import {
  moveListedBotChat,
  sortBotChatsByActivity,
  useBotChatListStore,
} from '@renderer/stores/bot-chat-list'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const BOT_ID = 'release-bot'
MotionGlobalConfig.skipAnimations = true

const chat = (id: string, sessionId: string | null, kind: BotChat['kind'] = 'user'): BotChat => ({
  id,
  kind,
  title: id,
  sessionId,
  createdAt: 1,
  updatedAt: 1,
  archived: false,
})

const patchBot = (patch: Partial<BotView>) =>
  useBotsStore.setState((s) => ({ byId: { [BOT_ID]: { ...s.byId[BOT_ID]!, ...patch } } }))

const setSession = (id: string, patch: Partial<SessionSummary>) =>
  useSessionsStore.setState((s) => ({
    byId: { ...s.byId, [id]: { ...(s.byId[id] ?? s.byId['bot-main']!), id, ...patch } },
  }))

const setWork = (id: string, patch: Partial<SessionSummary>) =>
  setSession(id, {
    title: id,
    origin: 'bot_work',
    projectPath: '/Users/me/code/app',
    bot: { botId: BOT_ID, role: 'work', botName: 'Release Bot', botHandle: 'release-bot' },
    ...patch,
  })

async function mount() {
  const guard = mountGuard()
  const { container } = render(
    <TooltipProvider>
      <BotList hostId={null} away={false} />
    </TooltipProvider>,
    guard.rootOptions,
  )
  await settle()
  guard.expectNoCrash('Bot chat rows')
  guard.restore()
  const row = (title: string) =>
    container.querySelector<HTMLElement>(`.kettu-bot-subchat[data-row-title="${title}"]`)
  const botRow = () => container.querySelector<HTMLElement>('.kettu-bot-row__item')!
  return { container, row, botRow }
}

const badge = (at: HTMLElement | null) => at?.querySelector('[data-subagent-badge]') ?? null
const draftTag = (at: HTMLElement | null) => at?.querySelector('.kettu-draft-tag') ?? null
const titles = (at: HTMLElement) =>
  [...at.querySelectorAll('.kettu-bot-subchat')].map((row) => row.getAttribute('data-row-title'))
const expand = (open: boolean) =>
  act(() => useViewStore.setState({ expandedBots: { [BOT_ID]: open } }))

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  // The sessions go into their store after a tick.
  await settle()
  patchBot({
    chats: [chat('main', 'bot-main', 'main'), chat('second', 'other'), chat('new', null)],
  })
  setSession('other', { agentId: 'claude-code' as AgentId })
  useViewStore.setState({
    expandedBots: { [BOT_ID]: true },
    main: { kind: 'new-session' } as never,
  })
})

afterEach(() => {
  cleanup()
  useViewStore.setState({ hidePausedBots: false })
  useBotChatListStore.setState({ all: {}, order: {} })
  useBotsStore.setState({ requestsById: {} })
  for (const id of ['other', 'bot-main', `bot:${BOT_ID}:new`]) clearDraft(id)
})

const botListOf = (chats: readonly BotChat[]) => [...chats].reverse()

/** The rows are told of a draft only once the box it is written in has drawn, 100 ms later at most. */
const changeDraft = (change: () => void) =>
  act(async () => {
    change()
    await new Promise((resolve) => setTimeout(resolve, 120))
  })
const write = (id: string, text: string) => changeDraft(() => writeDraft(id, text))

describe("a Bot's chat rows", () => {
  it('show the sub-agent badge, which the folded Bot adds up (#10150)', async () => {
    const helper = { origin: 'subagent', status: 'running' } as const
    setSession('a1', { ...helper, parentId: 'other', bot: undefined })
    setSession('a2', { ...helper, parentId: 'other', bot: undefined })
    setSession('a3', { ...helper, parentId: 'bot-main', bot: undefined })
    const { row, botRow } = await mount()
    expect(badge(row('second'))?.textContent).toBe('2')
    expect(badge(row('Main chat'))?.textContent).toBe('1')
    expect(badge(row('new'))).toBeNull()
    expect(badge(botRow())).toBeNull()
    expand(false)
    expect(badge(botRow())?.textContent).toBe('3')
  })

  it('show a draft until it is sent or cleared, but not in the chat open now (#10261)', async () => {
    const { row, botRow } = await mount()
    await write(`bot:${BOT_ID}:new`, 'half a question')
    expect(draftTag(row('new'))).not.toBeNull()
    expect(draftTag(row('second'))).toBeNull()
    expect(draftTag(botRow())).toBeNull()
    expand(false)
    expect(draftTag(botRow())).not.toBeNull()
    await changeDraft(() => clearDraft(`bot:${BOT_ID}:new`))
    expect(draftTag(botRow())).toBeNull()

    await write('other', 'more')
    expect(draftTag(botRow())).not.toBeNull()
    act(() => {
      useBotsStore.setState({ chatShown: { [BOT_ID]: 'second' } })
      useViewStore.setState({ main: { kind: 'bot', botId: BOT_ID } as never })
    })
    expect(draftTag(botRow())).toBeNull()
  })

  it('list the unlisted work under way of a Bot with one chat below its main chat (#9679, #12797)', async () => {
    patchBot({ chats: [chat('main', 'bot-main', 'main')] })
    const { container, row } = await mount()
    const toggle = () => container.querySelector('.kettu-bot-row__expand')
    expect(toggle()).toBeNull()

    // Project-visible work already listed under an active project stays off the Bot row.
    act(() =>
      setWork('Fix project issue', {
        status: 'running',
        projectPath: '/Users/me/code/app',
        bot: {
          botId: BOT_ID,
          role: 'work',
          botName: 'Release Bot',
          botHandle: 'release-bot',
          visibility: 'project',
        },
      }),
    )
    await settle()
    expect(toggle()).toBeNull()
    expect(row('Fix project issue')).toBeNull()

    // Private or Bot-workspace work stays reachable under the Bot row, with the main chat first.
    act(() => setWork('Fix the build', { status: 'running' }))
    expect(toggle()?.textContent).toBe('1')
    expect(toggle()?.getAttribute('aria-label')).toContain('1 task')
    expect(titles(container)).toEqual(['Main chat', 'Fix the build'])
    expect(row('Main chat')?.querySelector('[role="img"][aria-label="Running"]')).toBeNull()
    expect(row('Fix the build')?.querySelector('[role="img"][aria-label="Running"]')).not.toBeNull()
    fireEvent.click(row('Fix the build')!)
    await settle()
    expect(useViewStore.getState().main).toMatchObject({
      kind: 'session',
      sessionId: 'Fix the build',
    })

    act(() => setWork('Fix the build', { status: 'ready' }))
    await settle()
    expect(toggle()).toBeNull()
  })

  it('keeps the main chat label and idle status distinct from dispatched work sessions (#12797)', async () => {
    patchBot({
      chats: [
        { ...chat('main', 'bot-main', 'main'), title: 'Fix ios#1099+#1100' },
        chat('second', 'other'),
      ],
    })
    useBotsStore.setState((s) => ({
      requestsById: {
        ...s.requestsById,
        'req-running': {
          id: 'req-running',
          botId: BOT_ID,
          sessionId: 'Fix ios#1099+#1100',
          title: 'Fix ios#1099+#1100',
          status: 'running',
          targetHostId: null,
          targetHostName: 'This Mac',
          targetPlatform: 'darwin',
          source: { kind: 'main', sessionId: 'bot-main', hostId: null },
          archivedAt: null,
          createdAt: 100,
          updatedAt: 200,
        } as unknown as BotRequest,
      },
    }))
    setWork('Fix ios#1099+#1100', { status: 'running' })
    const { row } = await mount()

    // Unrenamed main chat shows its role label rather than the dispatched task title, and stays idle.
    const mainRow = row('Main chat')
    expect(mainRow).not.toBeNull()
    expect(row('Fix ios#1099+#1100')).not.toBeNull()
    expect(mainRow?.querySelector('[role="img"][aria-label="Running"]')).toBeNull()
    expect(
      row('Fix ios#1099+#1100')?.querySelector('[role="img"][aria-label="Running"]'),
    ).not.toBeNull()

    // An escalated approval still surfaces the waiting dot on the owning chat row.
    act(() =>
      useBotsStore.setState((s) => ({
        requestsById: {
          ...s.requestsById,
          'req-running': {
            ...s.requestsById['req-running']!,
            status: 'waiting_user',
          },
        },
      })),
    )
    expect(row('Main chat')?.querySelector('[data-status="waiting"]')).not.toBeNull()

    // A manual rename on the main chat is still honored.
    act(() =>
      patchBot({
        chats: [
          {
            ...chat('main', 'bot-main', 'main'),
            title: 'Triage desk',
            titleManuallySet: true,
          },
          chat('second', 'other'),
        ],
      }),
    )
    expect(row('Triage desk')).not.toBeNull()
  })

  it('mark the chat that sent open work, also work a project lists (#11437)', async () => {
    const send = (source: object, status = 'running') => {
      const ids = { id: 'r', botId: BOT_ID, sessionId: 'Job', title: 'Job' }
      const target = { targetHostId: null, targetPlatform: 'darwin' }
      const request = { ...ids, ...target, status, source, archivedAt: null }
      useBotsStore.setState({ requestsById: { r: request as unknown as BotRequest } })
    }
    setWork('Job', { status: 'running' })
    const { container, row } = await mount()
    const marked = () =>
      [...container.querySelectorAll('[data-open-work]')].map((r) => r.getAttribute('title'))
    act(() => send({ kind: 'main' }))
    expect(marked()).toEqual(['Main chat'])
    act(() => send({ kind: 'routine' }))
    expect(marked()).toEqual([])
    act(() => send({ kind: 'main', sessionId: 'other' }))
    expect(marked()).toEqual(['second'])
    const { bot } = useSessionsStore.getState().byId['Job']!
    act(() => setWork('Job', { status: 'running', bot: { ...bot!, visibility: 'project' } }))
    expect(row('Job')).toBeNull()
    expect(marked()).toEqual(['second'])
    act(() => {
      send({ kind: 'main', sessionId: 'other' }, 'delivered')
      setWork('Job', { status: 'ready' })
    })
    expect(marked()).toEqual([])
  })

  const many = Array.from({ length: 9 }, (_, at) => ({ ...chat(`c${at}`, null), updatedAt: at }))

  it('list every chat in place, which the Bot remembers until it is deleted (#10224)', async () => {
    patchBot({ chats: [chat('main', 'bot-main', 'main'), ...many] })
    const { container } = await mount()
    const more = () => container.querySelector<HTMLElement>('.kettu-bot-subchat--more')!
    expect(titles(container)).toHaveLength(7)
    expect(more().textContent).toBe('4 more')
    fireEvent.click(more())
    expect(titles(container)).toHaveLength(11)
    expect(more().textContent).toBe('Show less')
    expect(useViewStore.getState().main.kind).toBe('new-session')
    expand(false)
    expand(true)
    expect(more().textContent).toBe('Show less')
    fireEvent.click(more())
    expect(titles(container)).toHaveLength(7)

    fireEvent.click(more())
    act(() => useBotsStore.getState().receiveRemoved(BOT_ID, null))
    expect(useBotChatListStore.getState().all).toEqual({})
  })

  it('lists running work before MoreChatsRow and puts the tree-line last flag on the final row (#11110)', async () => {
    patchBot({ chats: [chat('main', 'bot-main', 'main'), ...many] })
    setWork('Run nightly build', { status: 'running' })
    const { container } = await mount()

    const rowEntries = () =>
      [...container.querySelectorAll<HTMLElement>('.kettu-bot-subchat-row')].map((rowEl) => {
        const btn = rowEl.querySelector<HTMLElement>('.kettu-bot-subchat')
        const line = rowEl.querySelector<HTMLElement>('.kettu-tree-line')
        return {
          title: btn?.getAttribute('data-row-title') ?? btn?.textContent ?? '',
          more: btn?.classList.contains('kettu-bot-subchat--more') ?? false,
          last: line?.hasAttribute('data-last') ?? false,
        }
      })

    // With hidden chats ("4 more"): running work appears BEFORE "4 more", and only "4 more" is last.
    const collapsed = rowEntries()
    const workIdx = collapsed.findIndex((entry) => entry.title === 'Run nightly build')
    const moreIdx = collapsed.findIndex((entry) => entry.more)
    expect(workIdx).toBeGreaterThan(0)
    expect(moreIdx).toBe(collapsed.length - 1)
    expect(workIdx).toBeLessThan(moreIdx)
    expect(collapsed[workIdx]!.last).toBe(false)
    expect(collapsed[moreIdx]!.last).toBe(true)
    expect(collapsed.filter((entry) => entry.last)).toHaveLength(1)

    // After expanding ("Show less"): running work still appears BEFORE "Show less", and only "Show less" is last.
    fireEvent.click(container.querySelector<HTMLElement>('.kettu-bot-subchat--more')!)
    const expanded = rowEntries()
    const expandedWorkIdx = expanded.findIndex((entry) => entry.title === 'Run nightly build')
    const fewerIdx = expanded.findIndex((entry) => entry.more)
    expect(fewerIdx).toBe(expanded.length - 1)
    expect(expandedWorkIdx).toBeLessThan(fewerIdx)
    expect(expanded[expandedWorkIdx]!.last).toBe(false)
    expect(expanded[fewerIdx]!.last).toBe(true)
    expect(expanded.filter((entry) => entry.last)).toHaveLength(1)

    // Without a MoreChatsRow: the final work row owns the tree-line last flag.
    act(() => {
      patchBot({ chats: [chat('main', 'bot-main', 'main'), chat('second', 'other')] })
      setWork('Second work item', { status: 'running' })
    })
    const noMore = rowEntries()
    expect(noMore.some((entry) => entry.more)).toBe(false)
    expect(noMore[noMore.length - 1]!.last).toBe(true)
    expect(noMore.filter((entry) => entry.last)).toHaveLength(1)
  })

  it('keep the order they were moved into, the main chat first (#9962)', async () => {
    const three = many.slice(0, 3)
    patchBot({ chats: [chat('main', 'bot-main', 'main'), ...three] })
    const { container } = await mount()
    expect(titles(container)).toEqual(['Main chat', 'c2', 'c1', 'c0'])
    act(() => moveListedBotChat(BOT_ID, botListOf(three), 'c0', 'c2'))
    expect(titles(container)).toEqual(['Main chat', 'c0', 'c2', 'c1'])
    patchBot({
      chats: [chat('main', 'bot-main', 'main'), ...three.map((c) => ({ ...c, updatedAt: 99 }))],
    })
    expect(titles(container)).toEqual(['Main chat', 'c0', 'c2', 'c1'])
    act(() => sortBotChatsByActivity(BOT_ID))
    expect(titles(container)).toEqual(['Main chat', 'c0', 'c1', 'c2'])
  })

  it('hides idle paused Bots with a quiet restore row, keeps waiting/finishing paused Bots, and preserves open selection (#9787)', async () => {
    const base = useBotsStore.getState().byId[BOT_ID]!
    useBotsStore.setState({
      byId: {
        [BOT_ID]: { ...base, id: BOT_ID, name: 'Active Bot', paused: false, status: 'idle' },
        'paused-idle': {
          ...base,
          id: 'paused-idle',
          name: 'Paused Idle',
          handle: 'paused-idle',
          paused: true,
          status: 'paused',
          needsYouCount: 0,
          activeCount: 0,
          chats: [],
        },
        'paused-needs': {
          ...base,
          id: 'paused-needs',
          name: 'Paused Waiting',
          handle: 'paused-waiting',
          paused: true,
          status: 'needs_you',
          needsYouCount: 1,
          activeCount: 0,
          chats: [],
        },
      },
      homes: { [BOT_ID]: null, 'paused-idle': null, 'paused-needs': null },
    })
    useViewStore.setState({
      hidePausedBots: true,
      main: { kind: 'bot', botId: 'paused-idle' } as never,
    })

    const { container } = await mount()
    const botNames = () =>
      [...container.querySelectorAll('.kettu-bot-row__name')].map((el) => el.textContent)
    const footer = () => container.querySelector<HTMLElement>('[data-hidden-paused-bots]')

    expect(botNames()).toEqual(['Active Bot', 'Paused Waiting'])
    expect(footer()?.textContent).toBe('1 paused Bot hidden')
    expect(footer()?.hasAttribute('data-holds-current')).toBe(true)
    expect(useViewStore.getState().main).toEqual({ kind: 'bot', botId: 'paused-idle' })

    // Clicking the quiet footer row restores paused Bots and returns selection highlight in place.
    fireEvent.click(footer()!)
    await settle()
    expect(useViewStore.getState().hidePausedBots).toBe(false)
    expect(botNames()).toEqual(['Active Bot', 'Paused Idle', 'Paused Waiting'])
    expect(footer()).toBeNull()
    expect(
      container
        .querySelector<HTMLElement>('.kettu-bot-row__item[aria-current="page"]')
        ?.querySelector('.kettu-bot-row__name')?.textContent,
    ).toBe('Paused Idle')
  })

  it('keeps @handle on line 1 across active and empty states and marks external Bots (#13042)', async () => {
    patchBot({
      name: 'Release Bot',
      handle: 'release-bot',
      description: '',
      roleMarkdown: '',
      chats: [chat('main', null, 'main')],
    })
    const { botRow } = await mount()
    expect(botRow().querySelector('.kettu-bot-row__handle')?.textContent).toBe('@release-bot')
    expect(botRow().querySelector('.kettu-bot-row__sub')?.textContent).toBe('Ready to chat')
    expect(botRow().querySelector('.kettu-bot-row__agent')).not.toBeNull()
    expect(botRow().querySelector('.kettu-bot-row__external')).toBeNull()

    // Once a Bot has a reply summary, @handle still remains visible on line 1.
    act(() => {
      patchBot({ chats: [chat('main', 'bot-main', 'main')] })
      setSession('bot-main', {
        lastTurn: {
          endedAt: 100,
          summary: 'Published v0.1.111 Beta',
        } as SessionSummary['lastTurn'],
      })
    })
    expect(botRow().querySelector('.kettu-bot-row__handle')?.textContent).toBe('@release-bot')
    expect(botRow().querySelector('.kettu-bot-row__sub')?.textContent).toBe(
      'Published v0.1.111 Beta',
    )

    // External Bots show a subtle External badge instead of an internal Agent mark.
    act(() => {
      patchBot({
        name: 'Muse',
        handle: 'muse',
        external: { provider: 'muse' },
      })
    })
    expect(botRow().querySelector('.kettu-bot-row__handle')?.textContent).toBe('@muse')
    expect(botRow().querySelector('.kettu-bot-row__agent')).toBeNull()
    expect(botRow().querySelector('.kettu-bot-row__external')?.textContent).toBe('External')
  })
})
