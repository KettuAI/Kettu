import type * as acp from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackgroundTaskView } from '@shared/thread'
import {
  DEFAULT_OMP_SETTLE_MS,
  OmpBackgroundWait,
  parseOmpAsyncDetails,
  type OmpWaitingExitReason,
} from './omp-background-wait'

const textChunk = (text: string): acp.SessionUpdate => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text },
})

const thoughtChunk = (text: string): acp.SessionUpdate => ({
  sessionUpdate: 'agent_thought_chunk',
  content: { type: 'text', text },
})

const toolCall = (
  toolCallId: string,
  extra: Partial<acp.ToolCall> & { name?: string; _meta?: Record<string, unknown> } = {},
): acp.SessionUpdate =>
  ({
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'tool',
    kind: 'execute',
    status: 'pending',
    ...extra,
  }) as acp.SessionUpdate

const toolUpdate = (
  toolCallId: string,
  extra: Partial<acp.ToolCallUpdate> & { _meta?: Record<string, unknown> } = {},
): acp.SessionUpdate =>
  ({
    sessionUpdate: 'tool_call_update',
    toolCallId,
    ...extra,
  }) as acp.SessionUpdate

const asyncOutput = (
  state: string,
  opts: { jobId?: string; type?: string; text?: string; errorMessage?: string } = {},
) => ({
  content: opts.text ? [{ type: 'text', text: opts.text }] : [],
  ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
  details: {
    async: {
      state,
      ...(opts.jobId !== undefined ? { jobId: opts.jobId } : { jobId: 'bg_1' }),
      ...(opts.type !== undefined ? { type: opts.type } : { type: 'bash' }),
    },
  },
})

const usageUpdate = (used: number, size = 200_000): acp.SessionUpdate => ({
  sessionUpdate: 'usage_update',
  used,
  size,
})

const sessionInfoUpdate = (title = 'Session'): acp.SessionUpdate => ({
  sessionUpdate: 'session_info_update',
  title,
  updatedAt: new Date(1_700_000_000_000).toISOString(),
})

describe('parseOmpAsyncDetails', () => {
  it('extracts running and terminal states across bash, eval, and task details', () => {
    expect(
      parseOmpAsyncDetails({
        toolCallId: 'tc-1',
        rawOutput: asyncOutput('running', { jobId: 'bg_1', type: 'bash' }),
      }),
    ).toEqual({ jobId: 'bg_1', type: 'bash', state: 'running' })

    expect(
      parseOmpAsyncDetails({
        toolCallId: 'tc-2',
        rawOutput: asyncOutput('completed', { jobId: 'bg_2', type: 'eval' }),
      }),
    ).toEqual({ jobId: 'bg_2', type: 'eval', state: 'completed' })

    expect(
      parseOmpAsyncDetails({
        toolCallId: 'tc-3',
        rawOutput: asyncOutput('failed', { jobId: 'bg_3', type: 'task' }),
      }),
    ).toEqual({ jobId: 'bg_3', type: 'task', state: 'failed' })

    expect(
      parseOmpAsyncDetails({
        toolCallId: 'tc-4',
        rawOutput: asyncOutput('cancelled', { jobId: 'bg_4', type: 'bash' }),
      }),
    ).toEqual({ jobId: 'bg_4', type: 'bash', state: 'cancelled' })
  })

  it('falls back to toolCallId when jobId is omitted and ignores missing or unknown states', () => {
    expect(
      parseOmpAsyncDetails({
        toolCallId: 'tc-fallback',
        rawOutput: { details: { async: { state: 'queued', type: 'bash' } } },
      }),
    ).toEqual({ jobId: 'tc-fallback', type: 'bash', state: 'running' })

    expect(parseOmpAsyncDetails({ toolCallId: 'tc-none', rawOutput: { details: {} } })).toBeNull()
    expect(
      parseOmpAsyncDetails({
        toolCallId: 'tc-unknown',
        rawOutput: { details: { async: { state: 'mystery' } } },
      }),
    ).toBeNull()
  })
})

describe('OmpBackgroundWait', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function setup(settleMs = DEFAULT_OMP_SETTLE_MS) {
    let clock = 1_000
    const waitingEvents: Array<{
      sessionId: string
      waiting: boolean
      reason?: OmpWaitingExitReason
      tasks: BackgroundTaskView[]
    }> = []
    const taskEvents: Array<{
      sessionId: string
      tasks: BackgroundTaskView[]
      running: boolean
    }> = []
    const tracker = new OmpBackgroundWait({
      settleMs,
      now: () => clock,
      onWaitingChange: (sessionId, waiting, reason) => {
        waitingEvents.push({ sessionId, waiting, reason, tasks: tracker.tasksOf(sessionId) })
      },
      onTasksChange: (sessionId, tasks, running) => {
        taskEvents.push({ sessionId, tasks, running })
      },
    })
    return {
      tracker,
      waitingEvents,
      taskEvents,
      advanceClock: (ms: number) => {
        clock += ms
      },
    }
  }

  it('enters waitingBackground after usage_update when an OMP async bash job is still running', () => {
    const { tracker, waitingEvents, taskEvents } = setup(200)
    tracker.onPromptStart('s1')

    // Step 1: launches async bash command.
    tracker.onUpdate(
      's1',
      toolCall('tc-bash', {
        name: 'bash',
        title: '$ sleep 120 && echo DONE',
        rawInput: { command: 'sleep 120 && echo DONE', async: true },
        _meta: { intent: 'Run long build' },
      }),
      false,
    )
    tracker.onUpdate(
      's1',
      toolUpdate('tc-bash', {
        status: 'completed',
        rawOutput: asyncOutput('running', { jobId: 'bg_1', type: 'bash' }),
      }),
      false,
    )
    expect(tracker.runningOf('s1')).toBe(true)
    expect(taskEvents).toEqual([{ sessionId: 's1', tasks: [], running: true }])

    // Step 2: main model replies and OMP emits end-of-turn updates while prompt stays open.
    tracker.onUpdate('s1', textChunk('Build started in the background.'), false)
    tracker.onUpdate('s1', usageUpdate(12_000), false)
    tracker.onUpdate('s1', sessionInfoUpdate('Build session'), false)

    vi.advanceTimersByTime(199)
    expect(waitingEvents).toEqual([])
    expect(tracker.isWaiting('s1')).toBe(false)

    vi.advanceTimersByTime(1)
    expect(tracker.isWaiting('s1')).toBe(true)
    expect(waitingEvents).toEqual([
      {
        sessionId: 's1',
        waiting: true,
        reason: undefined,
        tasks: [
          {
            id: 'tc-bash',
            kind: 'shell',
            title: 'Run long build',
            command: 'sleep 120 && echo DONE',
            status: 'running',
            startedAt: 1_000,
            endedAt: null,
            summary: null,
            entryId: 't:tc-bash',
            stopCapability: 'none',
            outputReadable: false,
          },
        ],
      },
    ])
  })

  it('enters waitingBackground from session_info_update alone when usage_update is omitted', () => {
    const { tracker, waitingEvents } = setup(150)
    tracker.onPromptStart('s1')

    tracker.onUpdate(
      's1',
      toolCall('tc-eval', {
        name: 'eval',
        title: '[python] Train model\nimport time',
        kind: 'execute',
      }),
      false,
    )
    tracker.onUpdate(
      's1',
      toolUpdate('tc-eval', {
        status: 'completed',
        rawOutput: asyncOutput('running', { jobId: 'bg_eval', type: 'eval' }),
      }),
      false,
    )
    // A premature session_info_update before the post-tool reply must not enter waiting.
    tracker.onUpdate('s1', sessionInfoUpdate('Early title'), false)
    vi.advanceTimersByTime(200)
    expect(tracker.isWaiting('s1')).toBe(false)

    // After the model replies, session_info_update settles into waitingBackground.
    tracker.onUpdate('s1', textChunk('Training started.'), false)
    tracker.onUpdate('s1', sessionInfoUpdate('Train session'), false)
    vi.advanceTimersByTime(150)

    expect(tracker.isWaiting('s1')).toBe(true)
    expect(waitingEvents).toHaveLength(1)
    expect(waitingEvents[0]!.tasks).toMatchObject([
      {
        id: 'tc-eval',
        kind: 'other',
        title: '[python] Train model',
        status: 'running',
        entryId: 't:tc-eval',
      },
    ])
  })

  it('never enters waitingBackground for normal turns without background async jobs', () => {
    const { tracker, waitingEvents, taskEvents } = setup(100)
    tracker.onPromptStart('s1')

    tracker.onUpdate(
      's1',
      toolCall('tc-read', { name: 'read', kind: 'read', title: 'read: a.ts' }),
      false,
    )
    tracker.onUpdate('s1', toolUpdate('tc-read', { status: 'completed' }), false)
    tracker.onUpdate('s1', textChunk('Here is the answer.'), false)
    tracker.onUpdate('s1', usageUpdate(8_000), false)
    tracker.onUpdate('s1', sessionInfoUpdate(), false)

    vi.advanceTimersByTime(1_000)
    expect(tracker.isWaiting('s1')).toBe(false)
    expect(waitingEvents).toEqual([])
    expect(taskEvents).toEqual([])

    tracker.onPromptEnd('s1')
    expect(taskEvents).toEqual([])
  })

  it('handles auto-backgrounded commands and ignores progress updates during reply, settle, and wait', () => {
    const { tracker, waitingEvents, taskEvents } = setup(200)
    tracker.onPromptStart('s1')

    // Command starts in foreground without async: true, emits foreground progress, then backgrounds.
    tracker.onUpdate(
      's1',
      toolCall('tc-auto', {
        name: 'bash',
        title: '$ npm run build',
        rawInput: { command: 'npm run build' },
      }),
      false,
    )
    tracker.onUpdate(
      's1',
      toolUpdate('tc-auto', {
        status: 'in_progress',
        rawOutput: { content: [{ type: 'text', text: 'Compiling...' }] },
      }),
      false,
    )
    // Still foreground: usage_update must not trigger wait.
    tracker.onUpdate('s1', usageUpdate(5_000), false)
    vi.advanceTimersByTime(300)
    expect(tracker.isWaiting('s1')).toBe(false)

    // Tool auto-backgrounds and returns running async details.
    tracker.onUpdate(
      's1',
      toolUpdate('tc-auto', {
        status: 'completed',
        rawOutput: asyncOutput('running', { jobId: 'bg_auto', type: 'bash' }),
      }),
      false,
    )

    // Model replies while background progress frames arrive.
    tracker.onUpdate('s1', textChunk('Build moved to background.'), false)
    tracker.onUpdate(
      's1',
      toolUpdate('tc-auto', {
        status: 'in_progress',
        rawOutput: asyncOutput('running', { jobId: 'bg_auto', type: 'bash', text: '50%' }),
      }),
      false,
    )
    tracker.onUpdate('s1', usageUpdate(6_000), false)

    // Progress frame during settle grace window must NOT cancel the settle timer.
    vi.advanceTimersByTime(100)
    tracker.onUpdate(
      's1',
      toolUpdate('tc-auto', {
        status: 'in_progress',
        rawOutput: asyncOutput('running', { jobId: 'bg_auto', type: 'bash', text: '75%' }),
      }),
      false,
    )
    vi.advanceTimersByTime(100)
    expect(tracker.isWaiting('s1')).toBe(true)
    expect(waitingEvents).toHaveLength(1)

    // Progress frame while waiting must NOT exit waiting or spam identical task lists.
    const taskCountBefore = taskEvents.length
    tracker.onUpdate(
      's1',
      toolUpdate('tc-auto', {
        status: 'in_progress',
        rawOutput: asyncOutput('running', { jobId: 'bg_auto', type: 'bash', text: '90%' }),
      }),
      false,
    )
    expect(tracker.isWaiting('s1')).toBe(true)
    expect(waitingEvents).toHaveLength(1)
    expect(taskEvents.length).toBe(taskCountBefore)
  })

  it('tracks job settlement, wakes on async-result activity, and re-enters wait while another job runs', () => {
    const { tracker, waitingEvents, taskEvents, advanceClock } = setup(100)
    tracker.onPromptStart('s1')

    // Two concurrent background jobs: bash + task.
    tracker.onUpdate(
      's1',
      toolCall('tc-1', { name: 'bash', title: '$ sleep 10', rawInput: { command: 'sleep 10' } }),
      false,
    )
    tracker.onUpdate(
      's1',
      toolUpdate('tc-1', {
        status: 'completed',
        rawOutput: asyncOutput('running', { jobId: 'bg_1', type: 'bash' }),
      }),
      false,
    )
    tracker.onUpdate(
      's1',
      toolCall('tc-2', { name: 'task', kind: 'other', title: 'Analyze repo' }),
      false,
    )
    tracker.onUpdate(
      's1',
      toolUpdate('tc-2', {
        status: 'completed',
        rawOutput: asyncOutput('running', { jobId: 'bg_2', type: 'task' }),
      }),
      false,
    )

    tracker.onUpdate('s1', textChunk('Started both tasks.'), false)
    tracker.onUpdate('s1', usageUpdate(10_000), false)
    vi.advanceTimersByTime(100)
    expect(tracker.isWaiting('s1')).toBe(true)
    expect(tracker.tasksOf('s1').map((t) => [t.id, t.status])).toEqual([
      ['tc-1', 'running'],
      ['tc-2', 'running'],
    ])

    // Job 1 fails while job 2 keeps running: task row updates, waiting stays active until wakeup.
    advanceClock(5_000)
    tracker.onUpdate(
      's1',
      toolUpdate('tc-1', {
        status: 'failed',
        rawOutput: asyncOutput('failed', {
          jobId: 'bg_1',
          type: 'bash',
          text: 'Command exited with code 1\nstack trace',
        }),
      }),
      false,
    )
    expect(tracker.isWaiting('s1')).toBe(true)
    expect(tracker.runningOf('s1')).toBe(true)
    expect(taskEvents.at(-1)).toMatchObject({
      running: true,
      tasks: [
        { id: 'tc-1', status: 'failed', endedAt: 6_000, summary: 'Command exited with code 1' },
        { id: 'tc-2', status: 'running', endedAt: null },
      ],
    })

    // Model wakes up to report job 1's failure.
    tracker.onUpdate('s1', thoughtChunk('Job 1 failed; reporting while job 2 continues.'), false)
    expect(tracker.isWaiting('s1')).toBe(false)
    expect(waitingEvents.at(-1)).toMatchObject({ waiting: false, reason: 'activity' })

    tracker.onUpdate('s1', textChunk('Job 1 failed. Still waiting on repo analysis.'), false)
    tracker.onUpdate('s1', usageUpdate(12_000), false)
    vi.advanceTimersByTime(100)
    expect(tracker.isWaiting('s1')).toBe(true)

    // Job 2 is cancelled -> running becomes false; waiting stays until wakeup or prompt end.
    advanceClock(3_000)
    tracker.onUpdate(
      's1',
      toolUpdate('tc-2', {
        status: 'failed',
        rawOutput: asyncOutput('cancelled', { jobId: 'bg_2', type: 'task' }),
      }),
      false,
    )
    expect(tracker.runningOf('s1')).toBe(false)
    expect(taskEvents.at(-1)).toMatchObject({
      running: false,
      tasks: [
        { id: 'tc-1', status: 'failed' },
        { id: 'tc-2', status: 'stopped', endedAt: 9_000, summary: 'Cancelled' },
      ],
    })

    // Wakeup reply with no remaining running jobs does NOT re-enter waitingBackground.
    tracker.onUpdate('s1', textChunk('Job 2 was cancelled.'), false)
    expect(tracker.isWaiting('s1')).toBe(false)
    tracker.onUpdate('s1', usageUpdate(13_000), false)
    tracker.onUpdate('s1', sessionInfoUpdate(), false)
    vi.advanceTimersByTime(300)
    expect(tracker.isWaiting('s1')).toBe(false)

    // Prompt ends and clears surfaced tasks.
    tracker.onPromptEnd('s1')
    expect(taskEvents.at(-1)).toEqual({ sessionId: 's1', tasks: [], running: false })
  })

  it('cancels pending settle timer if the last background job finishes before settleMs elapses', () => {
    const { tracker, waitingEvents } = setup(200)
    tracker.onPromptStart('s1')

    tracker.onUpdate('s1', toolCall('tc-fast', { name: 'bash', title: '$ echo hi' }), false)
    tracker.onUpdate(
      's1',
      toolUpdate('tc-fast', {
        status: 'completed',
        rawOutput: asyncOutput('running', { jobId: 'bg_fast', type: 'bash' }),
      }),
      false,
    )
    tracker.onUpdate('s1', textChunk('Started.'), false)
    tracker.onUpdate('s1', usageUpdate(4_000), false)

    vi.advanceTimersByTime(100)
    tracker.onUpdate(
      's1',
      toolUpdate('tc-fast', {
        status: 'completed',
        rawOutput: asyncOutput('completed', { jobId: 'bg_fast', type: 'bash' }),
      }),
      false,
    )
    vi.advanceTimersByTime(200)

    expect(tracker.isWaiting('s1')).toBe(false)
    expect(waitingEvents).toEqual([])
  })

  it('blocks wait entry while foreground tools or permission cards are open, and supports steering', () => {
    const { tracker, waitingEvents } = setup(100)
    tracker.onPromptStart('s1')

    // Start background job.
    tracker.onUpdate('s1', toolCall('tc-bg', { name: 'bash', title: '$ sleep 60' }), false)
    tracker.onUpdate(
      's1',
      toolUpdate('tc-bg', {
        status: 'completed',
        rawOutput: asyncOutput('running', { jobId: 'bg_1', type: 'bash' }),
      }),
      false,
    )

    // Open a foreground tool and a permission card -> must not enter wait.
    tracker.onUpdate(
      's1',
      toolCall('tc-fg', { name: 'edit', kind: 'edit', title: 'edit: x.ts' }),
      false,
    )
    tracker.onCardStart('s1')
    tracker.onUpdate('s1', usageUpdate(5_000), false)
    vi.advanceTimersByTime(200)
    expect(tracker.isWaiting('s1')).toBe(false)

    // Settle permission card and foreground tool, then reply.
    tracker.onCardEnd('s1')
    tracker.onUpdate('s1', toolUpdate('tc-fg', { status: 'completed' }), false)
    tracker.onUpdate('s1', textChunk('Edited x.ts while background job runs.'), false)
    tracker.onUpdate('s1', usageUpdate(6_000), false)
    vi.advanceTimersByTime(100)
    expect(tracker.isWaiting('s1')).toBe(true)

    // A permission card arriving during wait immediately exits waiting with reason 'card'.
    tracker.onCardStart('s1')
    expect(tracker.isWaiting('s1')).toBe(false)
    expect(waitingEvents.at(-1)).toMatchObject({ waiting: false, reason: 'card' })
    tracker.onCardEnd('s1')

    // Reply again and settle into waiting, then steer with generation guard.
    tracker.onUpdate('s1', textChunk('Continuing to wait.'), false)
    tracker.onUpdate('s1', usageUpdate(7_000), false)
    vi.advanceTimersByTime(100)
    expect(tracker.isWaiting('s1')).toBe(true)

    const before = tracker.generationOf('s1')
    tracker.onSteered('s1', before)
    expect(tracker.isWaiting('s1')).toBe(false)
    expect(waitingEvents.at(-1)).toMatchObject({ waiting: false, reason: 'steer' })

    // After steered reply finishes, settles back into waiting since tc-bg is still running.
    tracker.onUpdate('s1', textChunk('Steered answer.'), false)
    tracker.onUpdate('s1', usageUpdate(8_000), false)
    vi.advanceTimersByTime(100)
    expect(tracker.isWaiting('s1')).toBe(true)
  })

  it('ignores history replay and empty text chunks, and cleans up on prompt end / forget / stop', () => {
    const { tracker, waitingEvents } = setup(100)
    tracker.onPromptStart('s1')

    // Replayed updates must be ignored completely.
    tracker.onUpdate(
      's1',
      toolUpdate('tc-old', {
        status: 'completed',
        rawOutput: asyncOutput('running', { jobId: 'bg_old', type: 'bash' }),
      }),
      true,
    )
    tracker.onUpdate('s1', textChunk('Replayed'), true)
    tracker.onUpdate('s1', usageUpdate(9_000), true)
    vi.advanceTimersByTime(200)
    expect(tracker.runningOf('s1')).toBe(false)
    expect(tracker.isWaiting('s1')).toBe(false)

    // Live background job enters wait; empty text chunk must not exit wait.
    tracker.onUpdate('s1', toolCall('tc-live', { name: 'bash', title: '$ sleep 30' }), false)
    tracker.onUpdate(
      's1',
      toolUpdate('tc-live', {
        status: 'completed',
        rawOutput: asyncOutput('running', { jobId: 'bg_live', type: 'bash' }),
      }),
      false,
    )
    tracker.onUpdate('s1', textChunk('Waiting.'), false)
    tracker.onUpdate('s1', usageUpdate(10_000), false)
    vi.advanceTimersByTime(100)
    expect(tracker.isWaiting('s1')).toBe(true)

    tracker.onUpdate('s1', textChunk(''), false)
    expect(tracker.isWaiting('s1')).toBe(true)
    expect(waitingEvents).toHaveLength(1)

    // Prompt ending before settle cancels timers cleanly.
    tracker.onPromptEnd('s1')
    tracker.onPromptStart('s2')
    tracker.onUpdate('s2', toolCall('tc-2', { name: 'bash', title: '$ sleep 30' }), false)
    tracker.onUpdate(
      's2',
      toolUpdate('tc-2', {
        status: 'completed',
        rawOutput: asyncOutput('running', { jobId: 'bg_2', type: 'bash' }),
      }),
      false,
    )
    tracker.onUpdate('s2', textChunk('Started.'), false)
    tracker.onUpdate('s2', usageUpdate(11_000), false)
    tracker.forget('s2')
    vi.advanceTimersByTime(200)
    expect(waitingEvents).toHaveLength(1)

    tracker.stop()
    tracker.onPromptStart('s3')
    expect(tracker.isWaiting('s3')).toBe(false)
  })

  describe('jobs that outlive a stopped prompt (#8511)', () => {
    function startJob(tracker: OmpBackgroundWait): void {
      tracker.onPromptStart('s1')
      tracker.onUpdate('s1', toolCall('tc-bg', { name: 'bash', title: '$ sleep 900' }), false)
      tracker.onUpdate(
        's1',
        toolUpdate('tc-bg', { rawOutput: asyncOutput('running', { jobId: 'bg_5' }) }),
        false,
      )
    }

    function reply(tracker: OmpBackgroundWait): void {
      tracker.onUpdate('s1', textChunk('Done.'), false)
      tracker.onUpdate('s1', usageUpdate(5_000), false)
      vi.advanceTimersByTime(100)
    }

    it('settles the next prompt into the wait and surfaces the job again', () => {
      const { tracker, waitingEvents, taskEvents } = setup(100)
      startJob(tracker)
      tracker.onPromptEnd('s1', true)
      // OMP sends nothing between prompts, so an idle session does not claim the job still runs.
      expect(taskEvents.at(-1)).toEqual({ sessionId: 's1', tasks: [], running: false })
      expect(tracker.runningOf('s1')).toBe(false)

      for (let turn = 0; turn < 2; turn++) {
        tracker.onPromptStart('s1')
        expect(tracker.tasksOf('s1')).toEqual([])
        // A progress frame carries no command, so the row keeps what the first turn learned.
        if (turn === 1) {
          tracker.onUpdate(
            's1',
            toolUpdate('tc-bg', { rawOutput: asyncOutput('running', { jobId: 'bg_5' }) }),
            false,
          )
        }
        reply(tracker)
        expect(tracker.isWaiting('s1')).toBe(true)
        expect(waitingEvents.at(-1)!.tasks).toMatchObject([
          { id: 'tc-bg', command: 'sleep 900', status: 'running', startedAt: 1_000 },
        ])
        tracker.onPromptEnd('s1', true)
      }
    })

    it('stops tracking a job once it ends, within or between prompts', () => {
      const { tracker } = setup(100)
      const ended = toolUpdate('tc-bg', { rawOutput: asyncOutput('failed', { jobId: 'bg_5' }) })
      startJob(tracker)
      tracker.onPromptEnd('s1', true)
      tracker.onPromptStart('s1')
      tracker.onUpdate('s1', ended, false)
      reply(tracker)
      expect(tracker.isWaiting('s1')).toBe(false)
      tracker.onPromptEnd('s1', true)

      startJob(tracker)
      tracker.onPromptEnd('s1', true)
      tracker.onUpdate('s1', ended, false)
      tracker.onPromptStart('s1')
      reply(tracker)
      expect(tracker.isWaiting('s1')).toBe(false)
    })

    it('forgets the job when a prompt ends by itself or the session closes', () => {
      const { tracker } = setup(100)
      startJob(tracker)
      tracker.onPromptEnd('s1')
      tracker.onPromptStart('s1')
      reply(tracker)
      expect(tracker.isWaiting('s1')).toBe(false)

      startJob(tracker)
      tracker.onPromptEnd('s1', true)
      tracker.forget('s1')
      tracker.onPromptStart('s1')
      reply(tracker)
      expect(tracker.isWaiting('s1')).toBe(false)
    })
  })
})
