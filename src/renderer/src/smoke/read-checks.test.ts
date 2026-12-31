import { describe, expect, it } from 'vitest'
import { parseReplyCard } from '@shared/reply-cards'
import { countChecks, readChecks } from '@renderer/features/session/reply-cards/read-checks'

function checks(detail: string, state = 'pass', count = '') {
  const source = `| Name | State | Detail | Count |
|---|---|---|---|
| Unit | ${state} | ${detail} | ${count} |`
  return readChecks(parseReplyCard('checks', source, true))
}

describe('checks card ratios (#14381)', () => {
  it.each([
    'Ready，下次 12/31 12:00，退出码 0',
    'Next run 1/2',
    'Next run 12 / 31',
    'Updated tests 12/31 12:00',
    'Next run 4/5 testsuite',
    '03/04 at noon',
    'Updated 12/31, ready',
    'Failed 12/31 12:00',
    'Failed 12/31',
    'Passed 12/31',
    '失败 12/31',
    '通过 12/31',
    'Next run 2026/12/31 12:00',
    'Updated 12/31/2026',
  ])('keeps the date in "%s" out of the totals', (detail) => {
    const rows = checks(detail)
    expect(rows[0]).toMatchObject({ state: 'ok', detail, aside: '', parts: null })
    expect(countChecks(rows)).toEqual({ ok: 1, bad: 0, warn: 0, wait: 0 })
  })

  it('preserves explicit counts and the stated result beside a date', () => {
    expect(countChecks(checks('Retried 1/10 09:00', 'failed', '7'))).toEqual({
      ok: 0,
      bad: 7,
      warn: 0,
      wait: 0,
    })
  })

  it('ignores impossible totals instead of reporting negative failures', () => {
    expect(checks('31/12')[0]).toMatchObject({ state: 'ok', parts: null, detail: '31/12' })
  })

  it.each([
    ['46/48', 46, 2],
    ['4/5', 4, 1],
    ['12/15 tests', 12, 3],
    ['4/5 tests.', 4, 1],
    ['4/5 项', 4, 1],
    ['4/5 项通过', 4, 1],
    ['5/6 个用例', 5, 1],
    ['Ran 2 / 3 checks', 2, 1],
    ['Ran 4/5 cases', 4, 1],
    ['5/6 passed', 5, 1],
    ['Tests: 3/8', 3, 5],
    ['Ran tests: 4/5 00:12 elapsed', 4, 1],
    ['数量： 4/5 00:12', 4, 1],
    ['0/10', 0, 10],
    ['On 12/31 12:00, 46/48', 46, 2],
    ['On 2026/12/31 4/5 tests', 4, 1],
  ])('counts the ratio in "%s" even beside a pass state', (detail, passed, lost) => {
    const rows = checks(detail)
    expect(rows[0]).toMatchObject({ state: 'bad', parts: { passed, lost } })
    expect(countChecks(rows)).toEqual({ ok: passed, bad: lost, warn: 0, wait: 0 })
  })

  it.each(['pass 4/5', 'OK 4/5'])('keeps a partial ratio in the state column (%s)', (state) => {
    expect(checks('1 s', state)[0]).toMatchObject({
      state: 'bad',
      parts: { passed: 4, lost: 1 },
      aside: '4/5 · 1 s',
    })
  })

  it('reads failures from the state and keeps a date in the detail', () => {
    expect(checks('Next run 12/31', 'failed 2/10')[0]).toMatchObject({
      state: 'bad',
      parts: { passed: 8, lost: 2 },
      aside: '8/10',
      detail: 'Next run 12/31',
    })
  })
})
