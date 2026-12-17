import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  extractShortTaskId,
  findAgyTaskCompletionFromTranscript,
  findAgyTaskLogFromTranscript,
  parseAgyTaskCompletions,
} from './agy-task-log'

describe('agy-task-log completion parsing and large transcript scanning', () => {
  it('parses finished, failed, signal-terminated, canceled, truncated, and batched task notifications while ignoring heartbeats', () => {
    expect(
      parseAgyTaskCompletions(
        'The following is a <SYSTEM_MESSAGE>\n' +
          '[Message] timestamp=2026-12-17T08:00:00Z sender=s-1/task-16 priority=MESSAGE_PRIORITY_HIGH ' +
          'content=Task id "s-1/task-16" finished with result:\n' +
          'Duration: 2s\n' +
          'Command exited with code 1.\n\n' +
          "Command output:\nERROR 1054 (42S22): Unknown column 'label_type' in 'field list'\n",
      ),
    ).toEqual([
      {
        taskId: 's-1/task-16',
        status: 'failed',
        summary: 'Command exited with code 1.',
      },
    ])

    expect(
      parseAgyTaskCompletions(
        '<SYSTEM_MESSAGE>\n' +
          '[Message] timestamp=2026-12-17T08:23:45Z sender=s-1/task-82 priority=MESSAGE_PRIORITY_LOW ' +
          'content=Task id "s-1/task-82" was canceled with result:\n' +
          'Tool execution was canceled\n' +
          'Log: file:///tmp/task-82.log\n' +
          '</SYSTEM_MESSAGE>',
      ),
    ).toEqual([
      {
        taskId: 's-1/task-82',
        status: 'stopped',
        summary: 'Tool execution was canceled',
      },
    ])

    expect(
      parseAgyTaskCompletions(
        'Task id "s-1/task-177" finished with result:\n' +
          "The tool's output was truncated due to being too long.\n\n" +
          'Here is a preview with the middle of the output truncated:\n' +
          'Duration: 32s\n' +
          'Command exited with code 1.\n',
      ),
    ).toEqual([
      {
        taskId: 's-1/task-177',
        status: 'failed',
        summary: 'Command exited with code 1.',
      },
    ])

    expect(
      parseAgyTaskCompletions(
        '<SYSTEM_MESSAGE>\n' +
          '[Message] timestamp=2026-12-17T08:00:01Z sender=s-1/task-12 content=Task id "s-1/task-12" finished with result:\n' +
          'Duration: 1s\nCommand exited with code 0.\n' +
          '[Message] timestamp=2026-12-17T08:00:02Z sender=s-1/task-16 content=Task id "s-1/task-16" finished with result:\n' +
          'Duration: 2s\nCommand exited with code 1.\n' +
          '</SYSTEM_MESSAGE>',
      ),
    ).toEqual([
      { taskId: 's-1/task-12', status: 'completed', summary: 'Command exited with code 0.' },
      { taskId: 's-1/task-16', status: 'failed', summary: 'Command exited with code 1.' },
    ])

    expect(
      parseAgyTaskCompletions(
        '<SYSTEM_MESSAGE>\n' +
          '[Message] timestamp=2026-12-17T07:13:32Z sender=s-1/task-140 ' +
          'content=Background command is still running after 120s: pnpm test\n' +
          '</SYSTEM_MESSAGE>',
      ),
    ).toEqual([])
  })

  it('extracts short task ids from full ids and task log paths', () => {
    expect(extractShortTaskId('conv-1/task-42', null)).toBe('task-42')
    expect(extractShortTaskId(null, '/tmp/brain/conv-1/.system_generated/tasks/task-42.log')).toBe(
      'task-42',
    )
    expect(extractShortTaskId(null, '/tmp/evil.log')).toBeNull()
  })

  it('locates task logs and completion/cancellation records past 256 KiB from EOF in long transcripts', async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-task-log-'))
    try {
      const sessionId = 'session-long-6725'
      const base = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', sessionId)
      const logsDir = path.join(base, '.system_generated', 'logs')
      const tasksDir = path.join(base, '.system_generated', 'tasks')
      await mkdir(logsDir, { recursive: true })
      await mkdir(tasksDir, { recursive: true })
      const log16 = path.join(tasksDir, 'task-16.log')
      await writeFile(log16, "ERROR 1054 (42S22): Unknown column 'label_type' in 'field list'\n")

      const startedAt = Date.parse('2026-12-17T08:00:00Z')
      const startLine = JSON.stringify({
        step_index: 16,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-17T08:00:01Z',
        content:
          `Tool is running as a background task with task id: ${sessionId}/task-16\n` +
          'Task Description: mysql -u root -e "SELECT label_type FROM items"\n' +
          `Task logs are available at: ${pathToFileURL(log16).href}`,
      })
      const finishLine = JSON.stringify({
        step_index: 17,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-17T08:00:03Z',
        content:
          `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId}/task-16 ` +
          `content=Task id "${sessionId}/task-16" finished with result:\n` +
          'Duration: 2s\nCommand exited with code 1.\n</SYSTEM_MESSAGE>',
      })
      const cancelLine = JSON.stringify({
        step_index: 19,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-17T08:01:00Z',
        content:
          `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId}/task-19 ` +
          `content=Task id "${sessionId}/task-19" was canceled with result:\n` +
          'Tool execution was canceled\n</SYSTEM_MESSAGE>',
      })
      // Append > 350 KiB of later conversation steps so the records sit well past 256 KiB from EOF.
      const filler = Array.from({ length: 400 }, (_, i) =>
        JSON.stringify({
          step_index: 20 + i,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: `Step ${i}: ${'x'.repeat(900)}`,
        }),
      ).join('\n')

      await writeFile(
        path.join(logsDir, 'transcript.jsonl'),
        `${startLine}\n${finishLine}\n${cancelLine}\n${filler}\n`,
        'utf8',
      )

      const resolvedLog = await findAgyTaskLogFromTranscript(
        sessionId,
        'mysql -u root -e "SELECT label_type FROM items"',
        startedAt,
        fakeHome,
      )
      expect(resolvedLog).toBe(path.resolve(log16))

      const failed = await findAgyTaskCompletionFromTranscript(
        sessionId,
        null,
        resolvedLog,
        fakeHome,
      )
      expect(failed).toEqual({
        status: 'failed',
        summary: 'Command exited with code 1.',
      })

      const canceled = await findAgyTaskCompletionFromTranscript(
        sessionId,
        `${sessionId}/task-19`,
        null,
        fakeHome,
      )
      expect(canceled).toEqual({
        status: 'stopped',
        summary: 'Tool execution was canceled',
      })
    } finally {
      await rm(fakeHome, { recursive: true, force: true })
    }
  })
})
