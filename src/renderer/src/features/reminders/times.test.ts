import { afterAll, beforeAll, expect, it } from 'vitest'
import { applyLanguage } from '@renderer/lib/i18n'
import { reminderDate, reminderTime, timePresets } from './times'

const now = new Date(2026, 11, 23, 16, 0).getTime()
const at = (day: number, hour: number): number => new Date(2026, 11, day, hour, 0).getTime()

beforeAll(() => applyLanguage('en'))
afterAll(() => applyLanguage('en'))

it('says the date with its weekday, and the year only of another year', () => {
  expect(reminderDate(at(24, 9), now)).toBe('Thu, Dec 24')
  expect(reminderDate(at(23, 20), now)).toBe('Wed, Dec 23')
  expect(reminderDate(at(33, 9), now)).toContain('2027')
})

it('puts the weekday after the date in Chinese', async () => {
  await applyLanguage('zh-CN')
  expect(reminderDate(at(24, 9), now)).toBe('12月24日 周四')
  await applyLanguage('en')
})

it('says a day of the coming week by its short name', () => {
  expect(reminderTime(at(25, 9), now)).toMatch(/^Fri, 9:00/)
})

it('offers tonight only until it has passed', () => {
  const ids = (hour: number) => timePresets(at(23, hour)).map(({ id }) => id)
  expect(ids(19)).toContain('tonight')
  expect(ids(20)).not.toContain('tonight')
})
