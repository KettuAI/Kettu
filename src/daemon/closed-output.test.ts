import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { endWithOutput } from './closed-output'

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
    const { stdout, exit } = start(false)
    const full = Object.assign(new Error('write ENOSPC'), { code: 'ENOSPC' })
    expect(() => stdout.emit('error', full)).toThrow(full)
    expect(exit).not.toHaveBeenCalled()
  })
})
