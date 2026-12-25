import { cleanup, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChat, BotView } from '@shared/bots'
import type { BackgroundTaskView, ThreadState } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { TaskLive } from '@renderer/features/board/live-rows'
import { BotProfileColumn } from '@renderer/features/bots/bot-panel'
import { BackgroundRow } from '@renderer/features/session/background-dock'
import { selectScheduleHint, type BackgroundWork } from '@renderer/features/session/live-dock-model'
import { SessionCard } from '@renderer/features/sidebar/session-card'
import { SessionIndicator } from '@renderer/features/sidebar/session-indicator'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { mountGuard, seedStores, settle } from './fixtures'

const BOT_ID = 'release-bot'
const SESSION_ID = 'bot-main'
const NEXT_FIRE_AT = Date.now() + 2 * 60 * 60_000

function makeChat(id: string, sessionId: string | null, kind: BotChat['kind']): BotChat {
  return { id, kind, title: id, sessionId, createdAt: 1, updatedAt: 1, archived: false }
}

function makeScheduledTask(overrides: Partial<BackgroundTaskView> = {}): BackgroundTaskView {
  return {
    id: 'sched-1',
    kind: 'monitor',
    title: 'Evening deploy check',
    command: 'Once: 0 18 * * *',
    status: 'running',
    startedAt: Date.now() - 60_000,
    endedAt: null,
    summary: null,
    stopCapability: 'ask_agent',
    outputReadable: false,
    schedule: { mode: 'cron', cron: '0 18 * * *', fireAt: NEXT_FIRE_AT, recurring: false },
    ...overrides,
  }
}

function seedThreadBackground(sessionId: string, tasks: BackgroundTaskView[]): void {
  const existing = useThreadsStore.getState().replicas[sessionId]?.state
  const state: ThreadState = existing
    ? { ...existing, session: { ...existing.session, background: tasks } }
    : ({
        order: [],
        byId: {},
        session: {
          id: sessionId,
          agentId: 'claude-code',
          projectPath: '/repo',
          status: 'ready',
          config: [],
          background: tasks,
        },
      } as unknown as ThreadState)
  useThreadsStore.setState((s) => ({
    replicas: {
      ...s.replicas,
      [sessionId]: { ...(s.replicas[sessionId] ?? { rev: 1 }), state } as never,
    },
  }))
}

async function mount(view: ReactNode) {
  const guard = mountGuard()
  const { container } = render(<TooltipProvider>{view}</TooltipProvider>, guard.rootOptions)
  await settle()
  guard.expectNoCrash('Scheduled tasks UI')
  guard.restore()
  return container
}

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  useBotsStore.setState((s) => ({
    byId: {
      ...s.byId,
      [BOT_ID]: {
        ...s.byId[BOT_ID]!,
        status: 'idle',
        chats: [makeChat('main', SESSION_ID, 'main')],
      } as BotView,
    },
  }))
  useSessionsStore.setState((s) => ({
    byId: {
      ...s.byId,
      [SESSION_ID]: {
        ...s.byId[SESSION_ID],
        id: SESSION_ID,
        agentId: 'claude-code',
        projectPath: '/repo',
        title: 'Main',
        createdAt: 1,
        updatedAt: 2,
        parentId: null,
        origin: 'bot_main',
        permissionCount: 0,
        archivedAt: null,
        pinnedAt: null,
        status: 'ready',
        stillRunning: {
          commands: 0,
          subagents: 0,
          scheduled: 1,
          nextScheduledAt: NEXT_FIRE_AT,
          reportsBack: false,
        },
      } as SessionSummary,
    },
  }))
})

afterEach(() => {
  cleanup()
  useThreadsStore.setState({ replicas: {} })
})

describe('scheduled tasks distinction and controls (#11660, #11666)', () => {
  it('shows waiting Scheduled state without running dots across composer dock, Bot panel, and sidebar', async () => {
    const task = makeScheduledTask()
    seedThreadBackground(SESSION_ID, [task])

    const work: BackgroundWork = {
      commands: 0,
      subagents: 0,
      monitors: 0,
      workflows: 0,
      scheduled: 1,
      nextScheduledAt: NEXT_FIRE_AT,
      reportsBack: false,
      unnamed: false,
    }
    const dock = await mount(
      <BackgroundRow
        sessionId={SESSION_ID}
        entry={{
          key: 'background',
          kind: 'background',
          priority: 5,
          tone: 'neutral',
          work,
          items: [],
        }}
        scheduleHint={selectScheduleHint([task])}
        onOpenBoard={() => {}}
      />,
    )
    expect(dock.textContent).toContain('1 scheduled task')
    expect(dock.textContent).not.toContain('running')
    expect(dock.querySelector('.kettu-dots')).toBeNull()

    const bot = useBotsStore.getState().byId[BOT_ID]!
    const panel = await mount(
      <BotProfileColumn
        bot={bot}
        hostName="This Mac"
        offlineHost={null}
        floating={false}
        iconsOnly={false}
        onClose={() => {}}
      />,
    )
    expect(panel.textContent).toContain('1 scheduled')
    expect(panel.textContent).toContain('Evening deploy check')
    expect(panel.textContent).not.toContain('Nothing waiting or running')
    expect(panel.querySelector('[data-bot-scheduled]')).not.toBeNull()

    const summary = useSessionsStore.getState().byId[SESSION_ID]!
    const status = {
      waiting: 0,
      failed: false,
      running: false,
      interrupted: false,
      background: summary.stillRunning ?? null,
      starting: false,
      unread: false,
    }
    const indicator = await mount(<SessionIndicator status={status} expiring={null} />)
    expect(indicator.querySelector('[data-status="scheduled"]')).not.toBeNull()
    expect(indicator.querySelector('.kettu-dots')).toBeNull()

    const card = await mount(<SessionCard summary={summary} cache={null} status={status} />)
    expect(card.textContent).toContain('Scheduled')
    expect(card.textContent).toContain('1 scheduled task')
    expect(card.querySelector('.kettu-dots')).toBeNull()
  })

  it('withholds Restart session for quota-limited Claude tasks (survivesRestart), offers it for Antigravity timers, and shows Open chat on summary-only Bot rows', async () => {
    const resetsAt = Date.now() + 3_600_000
    useSessionsStore.setState((s) => ({
      byId: {
        ...s.byId,
        [SESSION_ID]: {
          ...s.byId[SESSION_ID]!,
          lastTurn: { reason: 'limit', limit: { resetsAt } },
        } as SessionSummary,
      },
    }))

    // Claude scheduled jobs survive `--resume`, so a quota-limited Claude session must NOT offer
    // "Restart session" (which would hide the task without cancelling it); it renders reset guidance.
    const claudeTask = makeScheduledTask({
      id: 'sched-claude-quota',
      stopCapability: 'ask_agent',
      schedule: {
        mode: 'cron',
        cron: '0 18 * * *',
        fireAt: NEXT_FIRE_AT,
        recurring: false,
        survivesRestart: true,
      },
    })
    const claudeBoard = await mount(<TaskLive sessionId={SESSION_ID} task={claudeTask} />)
    expect(claudeBoard.textContent).toContain('Scheduled')
    expect(claudeBoard.textContent).not.toContain('Restart session')
    expect(claudeBoard.textContent).toContain('Cancel after')
    expect(claudeBoard.querySelector('button[disabled]')).toBeNull()

    // Antigravity runs per-session worker processes whose timers stop on server restart, so
    // non-persisted scheduled tasks offer a working "Restart session" control when quota-limited.
    const agyTask = makeScheduledTask({
      id: 'sched-agy-quota',
      stopCapability: 'ask_agent',
      schedule: {
        mode: 'timer',
        durationSeconds: 3600,
        fireAt: NEXT_FIRE_AT,
        recurring: false,
      },
    })
    const agyBoard = await mount(<TaskLive sessionId={SESSION_ID} task={agyTask} />)
    expect(agyBoard.textContent).toContain('Scheduled')
    expect(agyBoard.textContent).toContain('Restart session')
    expect(agyBoard.querySelector('button[disabled]')).toBeNull()

    // Bot panel summary-only row (thread replica not loaded yet): offers "Open chat", never "Restart session".
    useThreadsStore.setState({ replicas: {} })
    const bot = useBotsStore.getState().byId[BOT_ID]!
    const summaryPanel = await mount(
      <BotProfileColumn
        bot={bot}
        hostName="This Mac"
        offlineHost={null}
        floating={false}
        iconsOnly={false}
        onClose={() => {}}
      />,
    )
    expect(summaryPanel.textContent).toContain('1 scheduled task')
    expect(summaryPanel.textContent).toContain('Open chat')
    expect(summaryPanel.textContent).not.toContain('Restart session')

    // Subagent sessions cannot restart: unsupported scheduled tasks render guidance, not a disabled button.
    const subId = 'sub-no-restart'
    useSessionsStore.setState((s) => ({
      byId: {
        ...s.byId,
        [subId]: {
          ...s.byId[SESSION_ID]!,
          id: subId,
          origin: 'subagent',
          lastTurn: undefined,
        } as SessionSummary,
      },
    }))
    const unsupportedTask = makeScheduledTask({ id: 'sched-none', stopCapability: 'none' })
    const guidanceBoard = await mount(<TaskLive sessionId={subId} task={unsupportedTask} />)
    expect(guidanceBoard.textContent).toContain('Cancel in chat or restart')
    expect(guidanceBoard.querySelector('button.kb-stop-btn[disabled]')).toBeNull()
  })
})
