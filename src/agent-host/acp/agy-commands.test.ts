import type * as acp from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import { AgyCommands } from './agy-commands'

function runCommandCall(
  toolCallId: string,
  command: string,
  extra: Partial<acp.ToolCallUpdate> = {},
): acp.ToolCallUpdate {
  return {
    toolCallId,
    title: 'Run run_command',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { CommandLine: command, toolSummary: 'Query database', WaitMsBeforeAsync: 500 },
    ...extra,
  }
}

describe('AgyCommands background lifecycle convergence', () => {
  it('settles a backgrounded run_command from session_message before turnEnded so it is never carried as running', () => {
    let now = 10_000
    const commands = new AgyCommands({ now: () => now })

    commands.follow(
      runCommandCall('tc-sql-1', 'mysql -e "SELECT label_type FROM items"', {
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'Tool is running as a background task with task id: conv-1/task-16',
            },
          },
        ],
      }),
      true,
      now,
    )

    now += 1_500
    const res = commands.followSessionMessage(
      {
        sessionUpdate: 'session_message',
        messageId: 'sm-1',
        senderSessionId: 'conv-1/task-16',
        content: [
          {
            type: 'text',
            text:
              'Task id "conv-1/task-16" finished with result:\n' +
              'Duration: 1s\n' +
              'Command exited with code 1.\n\n' +
              "Command output:\nERROR 1054 (42S22): Unknown column 'label_type' in 'field list'",
          },
        ],
      },
      now,
    )

    expect(res.settled).toEqual([{ toolCallId: 'tc-sql-1', status: 'failed' }])
    expect(commands.inspect('tc-sql-1')?.status).toBe('failed')
    expect(commands.hasActiveBackground).toBe(false)

    // Late duplicate in_progress update must never resurrect a settled task.
    commands.follow(
      {
        toolCallId: 'tc-sql-1',
        status: 'in_progress',
      },
      true,
      now + 100,
    )
    expect(commands.inspect('tc-sql-1')?.status).toBe('failed')

    // Ending the turn must not carry the already-failed command onto the board as running.
    expect(commands.turnEnded(false, now + 200)).toBe(false)
    expect(commands.tasks()).toEqual([])
    expect(commands.running).toBe(false)
  })

  it('refines status across streamed session_message_chunk frames and ignores still-running heartbeats', () => {
    const now = 20_000
    const commands = new AgyCommands({ now: () => now })

    commands.follow(
      runCommandCall('tc-sql-2', 'mysql -e "SELECT name FROM items"', {
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'Tool is running as a background task with task id: conv-1/task-22',
            },
          },
        ],
      }),
      true,
      now,
    )
    expect(commands.turnEnded(false, now + 500)).toBe(true)
    expect(commands.tasks()).toMatchObject([{ id: 'tc-sql-2', status: 'running' }])

    // NotificationTimeoutSeconds still-running heartbeat must keep the command running.
    const ping = commands.followSessionMessage(
      {
        sessionUpdate: 'session_message',
        messageId: 'sm-ping',
        senderSessionId: 'conv-1/task-22',
        content: [
          {
            type: 'text',
            text: 'Background command is still running after 120s: mysql -e "SELECT name FROM items"',
          },
        ],
      },
      now + 1_000,
    )
    expect(ping.boardChanged).toBe(false)
    expect(commands.tasks()).toMatchObject([{ id: 'tc-sql-2', status: 'running' }])

    // Header chunk arrives first, then exit-code chunk refines status from completed to failed.
    const first = commands.followSessionMessage(
      {
        sessionUpdate: 'session_message',
        messageId: 'sm-done',
        senderSessionId: 'conv-1/task-22',
        content: [{ type: 'text', text: 'Task id "conv-1/task-22" finished with result:\n' }],
      },
      now + 2_000,
    )
    expect(first.boardChanged).toBe(true)
    expect(commands.tasks()).toMatchObject([{ id: 'tc-sql-2', status: 'completed' }])

    const second = commands.followSessionMessage(
      {
        sessionUpdate: 'session_message_chunk',
        messageId: 'sm-done',
        content: { type: 'text', text: 'Duration: 2s\nCommand exited with code 1.\n' },
      },
      now + 2_100,
    )
    expect(second.boardChanged).toBe(true)
    expect(commands.tasks()).toMatchObject([
      {
        id: 'tc-sql-2',
        status: 'failed',
        summary: 'Command exited with code 1.',
      },
    ])
    expect(commands.running).toBe(false)
  })

  it('matches buffered completions once a task log path is resolved and converges all running tasks on markAllStopped', () => {
    const now = 30_000
    const commands = new AgyCommands({ now: () => now })

    commands.follow(runCommandCall('tc-late-id', 'mysql -e "SELECT 1"'), true, now)
    commands.follow(runCommandCall('tc-other', 'sleep 30'), true, now)
    commands.turnEnded(false, now + 500)

    const early = commands.followSessionMessage(
      {
        sessionUpdate: 'session_message',
        messageId: 'sm-early',
        content: [
          {
            type: 'text',
            text: 'Task id "conv-1/task-77" was canceled with result:\nTool execution was canceled\n',
          },
        ],
      },
      now + 1_000,
    )
    expect(early.boardChanged).toBe(false)
    expect(early.unmatchedCompletion).toBe(true)

    const settled = commands.setResolvedLogPath(
      'tc-late-id',
      '/tmp/brain/conv-1/.system_generated/tasks/task-77.log',
    )
    expect(settled).toBe(true)
    expect(commands.tasks()).toMatchObject([
      { id: 'tc-late-id', status: 'stopped', summary: 'Tool execution was canceled' },
      { id: 'tc-other', status: 'running' },
    ])

    expect(commands.markAllStopped('Process had already exited', now + 2_000)).toBe(true)
    expect(commands.tasks()).toMatchObject([
      { id: 'tc-late-id', status: 'stopped' },
      { id: 'tc-other', status: 'stopped', summary: 'Process had already exited' },
    ])
    expect(commands.running).toBe(false)
  })

  it('surfaces armed schedule tasks immediately, clears non-daemon schedules on turnEnded, and reconciles empty vs failed manage_task list', () => {
    const now = Date.UTC(2026, 11, 25, 10, 0, 0)
    const commands = new AgyCommands({ now: () => now })

    // Arm a non-daemon one-shot timer during a turn (before waitingBackground is ever entered).
    const armed = commands.follow(
      {
        toolCallId: 'sched-1',
        name: 'schedule',
        title: 'Run schedule',
        kind: 'other',
        status: 'completed',
        rawInput: {
          DurationSeconds: 600,
          Prompt: 'Remind me about the deploy',
        },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Scheduled timer (running as a background task).' },
          },
        ],
      },
      true,
      now,
    )
    expect(armed).toBe(true)
    expect(commands.scheduledCount).toBe(1)
    // Board task list must surface the armed schedule immediately instead of hiding it until waitingBackground.
    expect(commands.tasks()).toMatchObject([
      {
        id: 'sched-1',
        status: 'running',
        title: 'Remind me about the deploy',
        schedule: { mode: 'timer', fireAt: now + 600_000 },
      },
    ])

    // If the turn ends without ever entering waitingBackground (e.g. usage_limit error),
    // deleting the non-daemon schedule must report changed=true so scheduledCount resets to 0.
    expect(commands.turnEnded(true, now + 1_000)).toBe(true)
    expect(commands.scheduledCount).toBe(0)
    expect(commands.tasks().filter((t) => t.status === 'running')).toEqual([])

    // Arm a daemon cron without an observed taskId and verify fireAt is computed.
    commands.follow(
      {
        toolCallId: 'cron-1',
        name: 'schedule',
        title: 'Run schedule',
        kind: 'other',
        status: 'completed',
        rawInput: {
          CronExpression: '30 14 * * *',
          IsDaemon: true,
          Prompt: 'Check afternoon build',
        },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Cron is running as a background task.' },
          },
        ],
      },
      true,
      now + 2_000,
    )
    expect(commands.scheduledCount).toBe(1)
    const cronTask = commands.tasks().find((t) => t.id === 'cron-1')
    expect(cronTask?.schedule?.fireAt).toBeTypeOf('number')
    expect(cronTask!.schedule!.fireAt!).toBeGreaterThan(now + 2_000)

    // Temporary lookup failure / timeout on manage_task(list) must NOT clear the active schedule.
    commands.follow(
      {
        toolCallId: 'list-timeout',
        name: 'manage_task',
        title: 'Run manage_task',
        kind: 'other',
        status: 'completed',
        rawInput: { action: 'list' },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Error: timed out waiting for background task list' },
          },
        ],
      },
      true,
      now + 3_000,
    )
    expect(commands.scheduledCount).toBe(1)

    // Explicit empty JSON list from manage_task(action: 'list') clears even tasks with taskId === null.
    const cleared = commands.follow(
      {
        toolCallId: 'list-empty',
        name: 'manage_task',
        title: 'Run manage_task',
        kind: 'other',
        status: 'completed',
        rawInput: { action: 'list' },
        content: [{ type: 'content', content: { type: 'text', text: '[]' } }],
      },
      true,
      now + 4_000,
    )
    expect(cleared).toBe(true)
    expect(commands.scheduledCount).toBe(0)

    // Authoritative "No background tasks are currently running." still signals sync even when local map is empty.
    const resynced = commands.follow(
      {
        toolCallId: 'list-none-again',
        name: 'manage_task',
        title: 'Run manage_task',
        kind: 'other',
        status: 'completed',
        rawInput: { Action: 'list' },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'No background tasks are currently running.' },
          },
        ],
      },
      true,
      now + 5_000,
    )
    expect(resynced).toBe(true)
  })

  it('ignores non-empty manage_task(list) arrays whose rows cannot be parsed instead of marking running work completed', () => {
    const now = Date.UTC(2026, 11, 25, 11, 0, 0)
    const commands = new AgyCommands({ now: () => now })

    // Running shell command + running scheduled cron.
    commands.follow(
      {
        toolCallId: 'cmd-1',
        name: 'run_command',
        title: 'Run dev server',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'Running as a background task with task id: conv/task-1',
            },
          },
        ],
      },
      true,
      now,
    )
    commands.follow(
      {
        toolCallId: 'sched-unparseable-1',
        name: 'schedule',
        title: 'Run schedule',
        kind: 'other',
        status: 'completed',
        rawInput: { CronExpression: '0 * * * *', IsDaemon: true, Prompt: 'Hourly check' },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Cron is running as a background task.' },
          },
        ],
      },
      true,
      now + 500,
    )
    commands.turnEnded(false, now + 1_000)
    expect(commands.tasks().filter((t) => t.status === 'running')).toHaveLength(2)

    // Non-empty array with unrecognized schema (no `taskId` fields) must be treated as unparseable,
    // leaving both the running shell command and scheduled cron untouched.
    const changed = commands.follow(
      {
        toolCallId: 'list-unparseable',
        name: 'manage_task',
        title: 'Run manage_task',
        kind: 'other',
        status: 'completed',
        rawInput: { Action: 'list' },
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: JSON.stringify([{ status: 'running', summary: 'unrecognized row shape' }]),
            },
          },
        ],
      },
      true,
      now + 2_000,
    )
    expect(changed).toBe(false)
    expect(commands.scheduledCount).toBe(1)
    expect(commands.tasks().filter((t) => t.status === 'running')).toHaveLength(2)
  })
})
