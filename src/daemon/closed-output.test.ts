import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  createOutputErrorRecorder,
  endWithOutput,
  ignoreOutputErrors,
  writeOutputSafely,
  type OutputStreamName,
} from './closed-output'

function start(finishes: boolean): {
  stdout: EventEmitter
  stderr: EventEmitter
  exit: ReturnType<typeof vi.fn>
} {
  const target = { stdout: new EventEmitter(), stderr: new EventEmitter(), exit: vi.fn() }
  endWithOutput(finishes, target as never)
  return target
}

const closed = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })

describe('endWithOutput', () => {
  it('ends the command with 0 once its output is closed', () => {
    const { stdout, stderr, exit } = start(false)
    stderr.emit('error', closed)
    expect(exit).not.toHaveBeenCalled()
    stdout.emit('error', closed)
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('lets a command go on that must finish its work', () => {
    const { stdout, exit } = start(true)
    stdout.emit('error', closed)
    expect(exit).not.toHaveBeenCalled()
  })

  it('hides no other error', () => {
    const { stdout, stderr, exit } = start(false)
    const full = Object.assign(new Error('write ENOSPC'), { code: 'ENOSPC' })
    const io = Object.assign(new Error('write EIO'), { code: 'EIO' })
    expect(() => stdout.emit('error', full)).toThrow(full)
    expect(() => stderr.emit('error', io)).toThrow(io)
    expect(exit).not.toHaveBeenCalled()

    const finishing = start(true)
    expect(() => finishing.stderr.emit('error', full)).toThrow(full)
    expect(() => finishing.stdout.emit('error', io)).toThrow(io)
    expect(finishing.exit).not.toHaveBeenCalled()
  })
})

describe('ignoreOutputErrors and writeOutputSafely', () => {
  it('never throws or exits on EIO, ENOSPC, or EPIPE from stdout or stderr', () => {
    const target = { stdout: new EventEmitter(), stderr: new EventEmitter(), exit: vi.fn() }
    const seen: { stream: OutputStreamName; code: string | undefined }[] = []
    ignoreOutputErrors(target as never, (stream, error) => {
      seen.push({ stream, code: error.code })
    })

    for (const code of ['EIO', 'ENOSPC', 'EPIPE'] as const) {
      const stdoutErr = Object.assign(new Error(`stdout ${code}`), { code })
      const stderrErr = Object.assign(new Error(`stderr ${code}`), { code })
      expect(() => target.stdout.emit('error', stdoutErr)).not.toThrow()
      expect(() => target.stderr.emit('error', stderrErr)).not.toThrow()
    }

    expect(target.exit).not.toHaveBeenCalled()
    expect(seen).toEqual([
      { stream: 'stdout', code: 'EIO' },
      { stream: 'stderr', code: 'EIO' },
      { stream: 'stdout', code: 'ENOSPC' },
      { stream: 'stderr', code: 'ENOSPC' },
      { stream: 'stdout', code: 'EPIPE' },
      { stream: 'stderr', code: 'EPIPE' },
    ])
  })

  it('swallows synchronous write throws and deduplicates repeated stream error reports', () => {
    const recorded: string[] = []
    const record = createOutputErrorRecorder((stream, detail) => {
      recorded.push(`${stream}:${detail}`)
    })

    for (const code of ['EIO', 'ENOSPC', 'EPIPE', 'ENOSPC'] as const) {
      const err = Object.assign(new Error(`sync ${code}`), { code })
      const ok = writeOutputSafely(
        {
          write: () => {
            throw err
          },
        },
        'line\n',
        (writeError) => record('stderr', writeError),
      )
      expect(ok).toBe(false)
    }

    expect(recorded).toEqual(['stderr:EIO', 'stderr:ENOSPC', 'stderr:EPIPE'])
  })
})
