import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  agyTaskLogFileFromTaskId,
  agyTasksDir,
  extractAgyTaskLogPath,
  findAgyTaskCompletionFromTranscript,
  findAgyTaskLogFromTranscript,
  formatDisplayLogPath,
  readFileLogSlice,
  resolveSafeAgyTaskLogFile,
  sliceTextAsTaskLog,
} from './agy-task-log'

const tempDirs: string[] = []

async function makeTempHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kettu-agy-task-log-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('agy-task-log', () => {
  it('extracts file:// log URLs and enforces strict session tasks directory containment', async () => {
    const home = await makeTempHome()
    const sessionId = 'conv-abc-123'
    const tasksDir = agyTasksDir(sessionId, home)!
    const validPath = path.join(tasksDir, 'task-88.log')
    const url = pathToFileURL(validPath).href

    const extracted = extractAgyTaskLogPath(
      `Tool is running as a background task with task id: ${sessionId}/task-88\nTask logs are available at: ${url}\nLog output:\nhello`,
    )
    expect(extracted).toBe(validPath)
    expect(resolveSafeAgyTaskLogFile(extracted, sessionId, home)).toBe(validPath)
    expect(agyTaskLogFileFromTaskId(`${sessionId}/task-88`, sessionId, home)).toBe(validPath)

    // 拒绝路径穿越、跨会话路径以及非 task-*.log 文件。
    expect(
      resolveSafeAgyTaskLogFile(
        path.join(tasksDir, '..', 'logs', 'transcript.jsonl'),
        sessionId,
        home,
      ),
    ).toBeNull()
    expect(resolveSafeAgyTaskLogFile(path.join(tasksDir, 'other.log'), sessionId, home)).toBeNull()
    expect(
      resolveSafeAgyTaskLogFile(
        path.join(agyTasksDir('other-session', home)!, 'task-88.log'),
        sessionId,
        home,
      ),
    ).toBeNull()
    expect(agyTaskLogFileFromTaskId('../../etc/passwd', sessionId, home)).toBeNull()
  })

  it('locates a task log from transcript.jsonl tail when ACP omits the log path', async () => {
    const home = await makeTempHome()
    const sessionId = 'conv-fallback-1'
    const tasksDir = agyTasksDir(sessionId, home)!
    const logsDir = path.join(path.dirname(tasksDir), 'logs')
    await fs.mkdir(tasksDir, { recursive: true })
    await fs.mkdir(logsDir, { recursive: true })

    const targetLog = path.join(tasksDir, 'task-42.log')
    await fs.writeFile(targetLog, 'CompileSwift normal arm64 Foo.swift\n', 'utf8')

    const startedAt = Date.parse('2026-12-05T13:34:20Z')
    const record = {
      step_index: 42,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-05T13:34:22Z',
      content: [
        'Created At: 2026-12-05T05:34:22-08:00',
        `Tool is running as a background task with task id: ${sessionId}/task-42`,
        'Task Description: xcodebuild -project Kettu.xcodeproj   -scheme Kettu build',
        `Task logs are available at: ${pathToFileURL(targetLog).href}`,
        'Log output:',
        'CompileSwift normal arm64 Foo.swift',
      ].join('\n'),
    }
    await fs.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      `${JSON.stringify(record)}\n`,
      'utf8',
    )

    const found = await findAgyTaskLogFromTranscript(
      sessionId,
      'xcodebuild -project Kettu.xcodeproj -scheme Kettu build',
      startedAt,
      home,
    )
    expect(found).toBe(targetLog)
  })

  it('reads paginated file slices safely across UTF-8 multi-byte boundaries and returns empty on ENOENT', async () => {
    const home = await makeTempHome()
    const sessionId = 'conv-slice-1'
    const tasksDir = agyTasksDir(sessionId, home)!
    await fs.mkdir(tasksDir, { recursive: true })

    const missing = await readFileLogSlice(path.join(tasksDir, 'task-999.log'), {}, home)
    expect(missing).toEqual({
      output: '',
      startOffset: 0,
      endOffset: 0,
      totalBytes: 0,
      hasEarlier: false,
      logPath: null,
    })

    const logFile = path.join(tasksDir, 'task-7.log')
    const lines = Array.from(
      { length: 80 },
      (_, i) => `第 ${String(i + 1).padStart(3, '0')} 行：编译模块 KettuBoard_${i + 1}\r\n`,
    )
    const content = lines.join('')
    await fs.writeFile(logFile, content, 'utf8')

    // 第一页：读取尾部 1024 字节
    const tail = await readFileLogSlice(logFile, { maxBytes: 1024 }, home)
    expect(tail.hasEarlier).toBe(true)
    expect(tail.startOffset).toBeGreaterThan(0)
    expect(tail.endOffset).toBe(Buffer.byteLength(content, 'utf8'))
    expect(tail.output).toContain('第 080 行：编译模块 KettuBoard_80')
    expect(tail.output).not.toContain('\r')
    expect(tail.output).not.toContain('\uFFFD')
    expect(tail.logPath).toBe(formatDisplayLogPath(logFile, home))

    // 第二页：基于 startOffset 继续向前加载，拼接后无重复、无乱码
    const earlier = await readFileLogSlice(
      logFile,
      { maxBytes: 1024, beforeOffset: tail.startOffset },
      home,
    )
    expect(earlier.endOffset).toBe(tail.startOffset)
    expect(earlier.output).not.toContain('\uFFFD')
    expect(earlier.output.endsWith('\n')).toBe(true)
  })

  it('slices in-memory text consistently for fallback and ACP v2 terminal buffers', () => {
    const text = Array.from({ length: 60 }, (_, i) => `line-${i + 1} 输出内容`).join('\n')
    const tail = sliceTextAsTaskLog(text, { maxBytes: 1024 })
    expect(tail.output).toContain('line-60 输出内容')
    expect(tail.totalBytes).toBe(Buffer.byteLength(text, 'utf8'))
    expect(tail.output).not.toContain('\uFFFD')
  })

  it('detects finished background task outcomes from transcript.jsonl tail', async () => {
    const home = await makeTempHome()
    const sessionId = 'conv-finish-1'
    const tasksDir = agyTasksDir(sessionId, home)!
    const logsDir = path.join(path.dirname(tasksDir), 'logs')
    await fs.mkdir(tasksDir, { recursive: true })
    await fs.mkdir(logsDir, { recursive: true })

    const records = [
      {
        step_index: 10,
        content: `Task id "${sessionId}/task-11" finished with result:\nDuration: 5s\nCommand exited with code 0.\n\nCommand output:\nready`,
      },
      {
        step_index: 11,
        content: `Task id "${sessionId}/task-12" finished with result:\nDuration: 2s\nCommand exited with code 1.\n\nCommand output:\nerror`,
      },
      {
        step_index: 12,
        content: `Task id "${sessionId}/task-13" finished with result:\nDuration: 8s\nCommand was terminated by signal or canceled.\n`,
      },
    ]
    await fs.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      `${records.map((item) => JSON.stringify(item)).join('\n')}\n`,
      'utf8',
    )

    expect(
      await findAgyTaskCompletionFromTranscript(sessionId, `${sessionId}/task-11`, null, home),
    ).toEqual({ status: 'completed', summary: 'Command exited with code 0.' })
    expect(
      await findAgyTaskCompletionFromTranscript(
        sessionId,
        null,
        path.join(tasksDir, 'task-12.log'),
        home,
      ),
    ).toEqual({ status: 'failed', summary: 'Command exited with code 1.' })
    expect(
      await findAgyTaskCompletionFromTranscript(sessionId, `${sessionId}/task-13`, null, home),
    ).toEqual({ status: 'stopped', summary: 'Command was terminated by signal or canceled.' })
    expect(
      await findAgyTaskCompletionFromTranscript(sessionId, `${sessionId}/task-99`, null, home),
    ).toBeNull()
  })
})
