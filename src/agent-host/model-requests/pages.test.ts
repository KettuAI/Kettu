import { describe, expect, it } from 'vitest'
import { bufferSource } from '../usage/lines'
import { readPageFrom, type PageRules } from './pages'

const CHUNK = 1 << 18

function rulesWith(options: {
  enoughAfter?: number
  turnStart?: (line: string) => boolean
  requestEnd?: (line: string) => boolean
}): PageRules {
  let count = 0
  return {
    add() {
      count++
    },
    enough() {
      return options.enoughAfter !== undefined && count >= options.enoughAfter
    },
    turnStart(line) {
      return options.turnStart?.(line.toString('utf8')) ?? false
    },
    requestEnd(line) {
      return options.requestEnd?.(line.toString('utf8')) ?? false
    },
  }
}

describe('readPageFrom', () => {
  it('terminates without looping when a 256 KiB chunk boundary lands on a newline', async () => {
    const before = '{"id":"before","role":"user"}'
    const firstAfter = '{"id":"after-1","role":"assistant"}'
    const lastTemplate = '{"id":"last","p":""}\n'
    // Size the trailing lines so the slice starting at the '\n' after `before` is exactly CHUNK
    // bytes, putting the first chunk start (`end - CHUNK`) directly on that '\n'.
    const fillCount =
      CHUNK - 1 - Buffer.byteLength(`${firstAfter}\n`) - Buffer.byteLength(lastTemplate)
    const lastAfter = `{"id":"last","p":"${'x'.repeat(fillCount)}"}\n`
    const tail = Buffer.from(`\n${firstAfter}\n${lastAfter}`, 'utf8')
    expect(tail.length).toBe(CHUNK)
    expect(tail[0]).toBe(0x0a)

    const content = Buffer.concat([Buffer.from(before, 'utf8'), tail])
    const result = await readPageFrom(bufferSource(content), content.length, rulesWith({}))

    expect(result.from).toBe(0)
    expect(result.lines.map((line) => line.bytes.toString('utf8'))).toEqual([
      before,
      firstAfter,
      lastAfter.slice(0, -1),
    ])
    expect(result.lines[0]).toMatchObject({ start: 0, end: Buffer.byteLength(before) })
    expect(result.lines[1]).toMatchObject({
      start: Buffer.byteLength(before) + 1,
      end: Buffer.byteLength(before) + 1 + Buffer.byteLength(firstAfter),
    })
  })

  it('stops at the turn start before a chunk-leading newline at a page boundary', async () => {
    const earlier = '{"id":"earlier","turn":true}'
    const turnLine = '{"id":"turn-start","turn":true}'
    const reqLine = '{"id":"req","role":"assistant"}'
    const tailTemplate = '{"id":"tail","p":""}\n'
    const fillCount =
      CHUNK - 1 - Buffer.byteLength(`${reqLine}\n`) - Buffer.byteLength(tailTemplate)
    const tailLine = `{"id":"tail","p":"${'z'.repeat(fillCount)}"}\n`
    const afterChunk = Buffer.from(`\n${reqLine}\n${tailLine}`, 'utf8')
    expect(afterChunk.length).toBe(CHUNK)
    expect(afterChunk[0]).toBe(0x0a)

    const prefix = Buffer.from(`${earlier}\n${turnLine}`, 'utf8')
    const content = Buffer.concat([prefix, afterChunk])

    const result = await readPageFrom(
      bufferSource(content),
      content.length,
      rulesWith({
        enoughAfter: 2,
        turnStart: (line) => line.includes('"turn":true'),
      }),
    )

    const expectedFrom = Buffer.byteLength(`${earlier}\n`)
    expect(result.from).toBe(expectedFrom)
    expect(result.lines.map((line) => line.bytes.toString('utf8'))).toEqual([
      turnLine,
      reqLine,
      tailLine.slice(0, -1),
    ])
  })

  it('handles a file that starts with a leading newline', async () => {
    const content = Buffer.from('\n{"id":"only"}\n', 'utf8')
    const result = await readPageFrom(bufferSource(content), content.length, rulesWith({}))

    expect(result.from).toBe(0)
    expect(result.lines.map((line) => line.bytes.toString('utf8'))).toEqual(['{"id":"only"}'])
    expect(result.lines[0]).toMatchObject({ start: 1, end: 14 })
  })
})
