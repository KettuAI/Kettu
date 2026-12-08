import { describe, expect, it } from 'vitest'
import {
  islandLine,
  LineReader,
  MAX_ID_CHARS,
  MAX_LINE_BYTES,
  parseIslandLine,
  parseIslandLineResult,
} from './protocol'

describe('parseIslandLine', () => {
  it('takes the messages the helper may send', () => {
    expect(parseIslandLine('{"type":"ready","protocol":1,"version":"0.1.0"}')).toEqual({
      type: 'ready',
      protocol: 1,
      version: '0.1.0',
    })
    expect(parseIslandLine('{"type":"answer","id":"a1","request":"s#t","option":"o"}')).toEqual({
      type: 'answer',
      id: 'a1',
      request: 's#t',
      option: 'o',
    })
    expect(parseIslandLine('{"type":"open","row":"s1"}')).toEqual({ type: 'open', row: 's1' })
    expect(parseIslandLine('{"type":"open","row":null}')).toEqual({ type: 'open', row: null })
    expect(parseIslandLine('{"type":"open"}')).toEqual({ type: 'open', row: null })
    expect(parseIslandLine('{"type":"openRequest","request":"task:local/t1"}')).toEqual({
      type: 'openRequest',
      request: 'task:local/t1',
    })
    expect(parseIslandLine('{"type":"notice","notice":"app-update"}')).toEqual({
      type: 'notice',
      notice: 'app-update',
    })
    expect(parseIslandLine('{"type":"newSession"}')).toEqual({ type: 'newSession' })
    expect(parseIslandLine('{"type":"expanded"}')).toEqual({ type: 'expanded' })
    expect(parseIslandLine('{"type":"resync"}')).toEqual({ type: 'resync' })
  })

  it('keeps only the fields it knows', () => {
    expect(parseIslandLine('{"type":"expanded","method":"sessions.show"}')).toEqual({
      type: 'expanded',
    })
    expect(
      parseIslandLine('{"type":"answer","id":"a","request":"r","option":"o","method":"x"}'),
    ).toEqual({ type: 'answer', id: 'a', request: 'r', option: 'o' })
  })

  it('refuses what is not a message, or one with fields of the wrong kind or size', () => {
    const refused = [
      '',
      'not json',
      'null',
      '[]',
      '"ready"',
      '{}',
      '{"type":"quit"}',
      '{"type":"hello"}',
      '{"type":"request","method":"sessions.show","params":{}}',
      '{"type":"ready","protocol":"1","version":"x"}',
      '{"type":"ready","protocol":1.5,"version":"x"}',
      '{"type":"ready","protocol":1}',
      `{"type":"ready","protocol":1,"version":"${'v'.repeat(65)}"}`,
      '{"type":"answer","id":"","request":"r","option":"o"}',
      '{"type":"answer","id":1,"request":"r","option":"o"}',
      '{"type":"answer","id":"a","request":"r"}',
      `{"type":"answer","id":"a","request":"${'r'.repeat(MAX_ID_CHARS + 1)}","option":"o"}`,
      `{"type":"answer","id":"a","request":"r","option":"${'o'.repeat(MAX_ID_CHARS + 1)}"}`,
      '{"type":"answer","id":"a","request":{"key":"r"},"option":"o"}',
      '{"type":"open","row":7}',
      '{"type":"open","row":""}',
      '{"type":"openRequest"}',
      '{"type":"notice"}',
      '{"type":"notice","notice":""}',
      '{"type":"notice","notice":{"action":"restart"}}',
      `{"type":"notice","notice":"${'n'.repeat(MAX_ID_CHARS + 1)}"}`,
      '{"type":"openRequest","request":""}',
      '{"type":"openRequest","request":{"taskId":"t1"}}',
    ]
    for (const line of refused) expect(parseIslandLine(line), line).toBeNull()
  })

  it('accepts long request keys and option ids up to MAX_ID_CHARS (e.g. >128 chars)', () => {
    const longRequest = `${'h'.repeat(32)}/${'s'.repeat(64)}#${'t'.repeat(300)}`
    const longOption = `allow_always:${'cmd_rule_'.repeat(30)}`
    expect(longRequest.length).toBeGreaterThan(128)
    expect(longOption.length).toBeGreaterThan(128)
    expect(
      parseIslandLine(
        JSON.stringify({ type: 'answer', id: 'a1', request: longRequest, option: longOption }),
      ),
    ).toEqual({ type: 'answer', id: 'a1', request: longRequest, option: longOption })
    const atLimit = 'r'.repeat(MAX_ID_CHARS)
    expect(
      parseIslandLine(JSON.stringify({ type: 'answer', id: 'a2', request: atLimit, option: 'p0' })),
    ).toEqual({ type: 'answer', id: 'a2', request: atLimit, option: 'p0' })
  })

  it('surfaces rejection reasons and valid answer ids for invalid answer lines', () => {
    const oversizedRequest = 'r'.repeat(MAX_ID_CHARS + 1)
    const parsed = parseIslandLineResult(
      JSON.stringify({ type: 'answer', id: 'a9', request: oversizedRequest, option: 'p0' }),
    )
    expect(parsed).toEqual({
      ok: false,
      reason: `answer.request length ${MAX_ID_CHARS + 1} exceeds ${MAX_ID_CHARS}`,
      answerId: 'a9',
    })
    const missingOption = parseIslandLineResult(
      JSON.stringify({ type: 'answer', id: 'a10', request: 's1#t1' }),
    )
    expect(missingOption).toEqual({
      ok: false,
      reason: 'answer.option is not a string',
      answerId: 'a10',
    })
  })
})

describe('islandLine', () => {
  it('writes one line of JSON', () => {
    expect(islandLine({ type: 'quit' })).toBe('{"type":"quit"}\n')
  })

  it('refuses a message past the line limit, counted in UTF-8 bytes', () => {
    const fits = 'x'.repeat(MAX_LINE_BYTES - 100)
    expect(islandLine({ type: 'appearance', colorMode: 'dark', pad: fits } as never)).not.toBeNull()
    // Three bytes each in UTF-8, so a third of the limit in characters is already too long.
    const wide = '界'.repeat(MAX_LINE_BYTES / 3)
    expect(islandLine({ type: 'pop', row: null, kind: 'error', title: wide, body: '' })).toBeNull()
  })
})

describe('LineReader', () => {
  function reader() {
    const lines: string[] = []
    const bad: string[] = []
    const r = new LineReader(
      (line) => lines.push(line),
      (reason) => bad.push(reason),
    )
    return { push: (text: string | Uint8Array) => r.push(bytes(text)), lines, bad }
  }
  const bytes = (text: string | Uint8Array) =>
    typeof text === 'string' ? new TextEncoder().encode(text) : text

  it('splits lines across chunks and skips blank ones', () => {
    const r = reader()
    r.push('{"a":1}\n{"b"')
    r.push(':2}\r\n\n  \n{"c":3}')
    expect(r.lines).toEqual(['{"a":1}', '{"b":2}'])
    r.push('\n')
    expect(r.lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}'])
    expect(r.bad).toEqual([])
  })

  it('keeps a character split between chunks', () => {
    const r = reader()
    const all = new TextEncoder().encode('"界"\n')
    r.push(all.subarray(0, 2))
    r.push(all.subarray(2))
    expect(r.lines).toEqual(['"界"'])
  })

  it('drops a line past the limit up to its newline, and reads on after it', () => {
    const r = reader()
    const chunk = 'x'.repeat(64 * 1024)
    for (let i = 0; i < 17; i++) r.push(chunk)
    r.push('tail\n{"ok":true}\n')
    expect(r.bad).toEqual(['too_long'])
    expect(r.lines).toEqual(['{"ok":true}'])
  })

  it('takes a line of exactly the limit', () => {
    const r = reader()
    r.push(`${'x'.repeat(MAX_LINE_BYTES)}\n`)
    expect(r.bad).toEqual([])
    expect(r.lines[0]?.length).toBe(MAX_LINE_BYTES)
  })

  it('reports a line that is not UTF-8', () => {
    const r = reader()
    r.push(new Uint8Array([0xff, 0xfe, 0x0a]))
    r.push('{"ok":1}\n')
    expect(r.bad).toEqual(['not_utf8'])
    expect(r.lines).toEqual(['{"ok":1}'])
  })
})
