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
    'Updated tests 12/31',
    'Tests 12/31 12:00',
    'Next check: 12/31 12:00',
    'Last test: 12/31 09:30',
    'Scheduled tests: 12/31 12:00',
    'Expires 12/2026',
    'FY 2026/2027',
    'Updated 2/29',
    'Next run 4/5 testsuite',
    '03/04 at noon',
    'Updated 12/31, ready',
    'Failed 12/31 12:00',
    'Failed 12/31',
    'Passed 12/31',
    '失败 12/31',
    '通过 12/31',
    '12/31 通过',
    '已于 12/31 通过',
    '12/31 失败',
    '12/31 passed',
    '12/31 failed',
    '5/6 passed',
    '12/31 项目上线',
    '12/31 个人安排',
    '12/31 条件触发',
    '12/31 项下任务',
    '12/31 check-in',
    '12/31 tests/unit',
    '12/31 checks.ts',
    '编号A46/48',
    'Dates:2026/12/31',
    'Dates:12/31/2026',
    'Next run 2026/12/31 12:00',
    'Updated 12/31/2026',
  ])('keeps the date in "%s" out of the totals', (detail) => {
    const rows = checks(detail)
    expect(rows[0]).toMatchObject({ state: 'ok', detail, aside: '', parts: null })
    expect(countChecks(rows)).toEqual({ ok: 1, bad: 0, warn: 0, wait: 0 })
  })

  it.each([
    'GET http://localhost:80/200 OK',
    'GET http://tests:80/200 OK',
    'ports:80/443',
    'status:200/204',
    'err:400/500',
    'line:15/20',
    'line,15/20',
  ])('keeps "%s" as ordinary detail', (detail) => {
    expect(checks(detail)[0]).toMatchObject({ state: 'ok', detail, aside: '', parts: null })
  })

  it('sums dates, explicit counts and real ratios across rows (#14381)', () => {
    const source = `| Name | State | Detail | Count |
|---|---|---|---|
| Server | pass | Next check: 12/31 12:00 | |
| API | pass | GET http://localhost:80/200 OK | 3 |
| Tests | pass | Tests:4/5 | |
| Cache | warn | Expires 12/2026 | 2 |
| Lint | 0/0 failed | | |
| Build | pending | FY 2026/2027 | |`
    const rows = readChecks(parseReplyCard('checks', source, true))
    expect(countChecks(rows)).toEqual({ ok: 8, bad: 2, warn: 2, wait: 1 })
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

  it.each(['2/10 failed', '2/10 失败'])('keeps "%s" as failure detail', (detail) => {
    const rows = checks(detail, 'failed')
    expect(rows[0]).toMatchObject({ state: 'bad', parts: null, detail })
    expect(countChecks(rows)).toEqual({ ok: 0, bad: 1, warn: 0, wait: 0 })
  })

  it.each([
    ['failed', 'bad'],
    ['warn', 'warn'],
    ['', 'wait'],
  ])('keeps the row for state "%s" with a zero total', (state, expected) => {
    const rows = checks('0/0', state)
    expect(rows[0]).toMatchObject({ state: expected, parts: null, detail: '0/0' })
    expect(countChecks(rows)).toEqual({ ok: 0, bad: 0, warn: 0, wait: 0, [expected]: 1 })
  })

  it('keeps the State column when the detail also starts with a status word', () => {
    expect(checks('Passed 12/31', '0/0 failed')[0]).toMatchObject({
      state: 'bad',
      parts: null,
      detail: 'Passed 12/31',
    })
  })

  it.each([
    ['0/0 failed', 'bad'],
    ['0/0 pass', 'ok'],
    ['0/0 tests failed', 'bad'],
    ['7/6 checks failed', 'bad'],
    ['7/6 pass', 'ok'],
    ['0/0', 'wait'],
  ])('keeps the state after an invalid ratio in "%s"', (state, expected) => {
    const rows = checks('', state)
    expect(rows[0]).toMatchObject({ state: expected, parts: null, aside: '' })
    expect(countChecks(rows)).toEqual({ ok: 0, bad: 0, warn: 0, wait: 0, [expected]: 1 })
  })

  it.each([
    ['46/48', 46, 2],
    ['Updated 2/30', 2, 28],
    ['Updated 4/31', 4, 27],
    ['4/5', 4, 1],
    ['12/15 tests', 12, 3],
    ['4/5 tests.', 4, 1],
    ['4/5 项', 4, 1],
    ['4/5 项通过', 4, 1],
    ['5/6 个用例', 5, 1],
    ['Ran 2 / 3 checks', 2, 1],
    ['Ran 4/5 cases', 4, 1],
    ['Tests 4/5', 4, 1],
    ['数量：4/5', 4, 1],
    ['项数：3/5', 3, 2],
    ['Tests:4/5', 4, 1],
    ['完成，46/48', 46, 2],
    ['Done,46/48', 46, 2],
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

  it('keeps a warning beside a complete count', () => {
    expect(checks('', 'warn 5/5 项')[0]).toMatchObject({
      state: 'warn',
      parts: { passed: 5, lost: 0 },
    })
  })

  it.each(['failed 2/10', 'failed 2/10 tests', '2/10 tests failed'])(
    'reads failures from "%s" and keeps a date in the detail',
    (state) => {
      expect(checks('Next run 12/31', state)[0]).toMatchObject({
        state: 'bad',
        parts: { passed: 8, lost: 2 },
        aside: '8/10',
        detail: 'Next run 12/31',
      })
    },
  )
})
