import { describe, expect, it } from 'vitest'
import { ReplayBuffer } from './replay'

describe('ReplayBuffer (#6480)', () => {
  it('trims the front of a compacted history chunk instead of wiping it after >512 chunks', () => {
    const limit = 1024
    const buffer = new ReplayBuffer(limit)

    // Append 600 small chunks (< limit) so ReplayBuffer compacts at >512 chunks into chunks[0].
    let expected = ''
    for (let i = 0; i < 600; i += 1) {
      const piece = `${String(i).padStart(3, '0')}\n`
      // Stop right below limit before pushing over it.
      if (Buffer.byteLength(expected) + Buffer.byteLength(piece) > limit) break
      buffer.append(piece)
      expected += piece
    }
    // Feed enough 1-byte chunks after compaction so chunks.length exceeds 512 while staying under limit.
    const smallBuffer = new ReplayBuffer(600)
    let raw = ''
    for (let i = 0; i < 550; i += 1) {
      const ch = i % 10 === 9 ? '\n' : String(i % 10)
      smallBuffer.append(ch)
      raw += ch
    }
    expect(smallBuffer.size).toBe(550)

    // Push past limit by 10 bytes: must keep 600 bytes (not drop the whole 550-byte compacted chunk).
    const tail = '012345678901234567890123456789012345678901234567890123456789' // 60 bytes -> 610 total
    smallBuffer.append(tail)
    raw += tail

    expect(smallBuffer.size).toBe(600)
    // Cut landed right after byte 10 ('012345678\n' -> index 9 is '\n'), so startsAtLine is true.
    expect(smallBuffer.snapshot()).toBe(raw.slice(-600))

    // Append another small chunk so the compacted chunk trims again mid-line.
    smallBuffer.append('ABC')
    raw += 'ABC'
    expect(smallBuffer.size).toBe(600)
    // Mid-line cut drops only up to the first newline in snapshot(), preserving the bulk of history.
    const snap = smallBuffer.snapshot()
    expect(snap.length).toBeGreaterThan(580)
    expect(snap.endsWith('ABC')).toBe(true)
    expect(raw.endsWith(snap)).toBe(true)
  })

  it('preserves multi-byte UTF-8 character boundaries when trimming a compacted chunk', () => {
    // Each '中' is 3 bytes in UTF-8; 520 chunks -> 1560 bytes compacted into a single chunk.
    const buffer = new ReplayBuffer(1600)
    for (let i = 0; i < 520; i += 1) {
      buffer.append('中')
    }
    expect(buffer.size).toBe(1560)

    // Push 41 bytes past limit -> excess is 1 byte (mid-character inside the first '中'), so all 3 bytes of it skip.
    const ascii = 'x'.repeat(41)
    buffer.append(ascii)
    expect(buffer.size).toBe(1598) // 519 * 3 + 41 = 1598 <= 1600
    const snap = buffer.snapshot()
    expect(snap).toBe(`${'中'.repeat(519)}${ascii}`)
    expect(snap.includes('\uFFFD')).toBe(false)
  })

  it('drops an entire front chunk cleanly when a UTF-8 cut skips to the end of that chunk', () => {
    const buffer = new ReplayBuffer(10)
    buffer.append('😀') // 4 bytes
    buffer.append('12345678') // 8 bytes -> total 12, excess 2 lands inside '😀' continuation bytes
    expect(buffer.size).toBe(8)
    expect(buffer.snapshot()).toBe('12345678')
  })

  it('handles single oversized appends and exact newline cuts', () => {
    const buffer = new ReplayBuffer(10)
    buffer.append('01234\n6789abcdef') // 16 bytes, byte at index 5 is '\n'
    expect(buffer.size).toBe(10)
    expect(buffer.snapshot()).toBe('6789abcdef')

    const midLine = new ReplayBuffer(10)
    midLine.append('01234567\nabcdef') // 15 bytes -> keeps '567\nabcdef' (10 bytes), snapshot skips partial '567\n'
    expect(midLine.size).toBe(10)
    expect(midLine.snapshot()).toBe('abcdef')
  })

  it('handles zero limit safely without retaining data', () => {
    const buffer = new ReplayBuffer(0)
    buffer.append('hello\n')
    expect(buffer.size).toBe(0)
    expect(buffer.snapshot()).toBe('')
  })
})
