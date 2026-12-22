import type { ComponentData } from '../catalog'

const DAY = 86_400

const fiveHour = {
  id: 'five_hour',
  label: '5h',
  used: 62,
  left: 38,
  level: 'mid',
  reached: false,
  resetsIn: 7920,
}
const week = {
  id: 'seven_day',
  label: '7d',
  used: 28,
  left: 72,
  level: 'ok',
  reached: false,
  resetsIn: 5 * DAY + 19 * 3600,
}

export const COMPOSER_SAMPLES: { 'composer.foot': ComponentData<'composer.foot'> } = {
  'composer.foot': {
    project: 'garden',
    branch: { name: 'main', changed: 3, added: 48, removed: 12, ahead: 1, behind: 0 },
    running: false,
    speed: { rate: 68, recent: [52, 61, 58, 70, 64, 68] },
    cache: { state: 'warm', left: 272, ttl: 300, tokens: 84_200 },
    limits: [fiveHour, week],
    tightest: fiveHour,
    context: { used: 84_200, size: 200_000, percent: 42, level: 'ok' },
    hit: 96,
    accounts: [
      {
        name: 'Work',
        agent: 'claude-code',
        plan: 'Max',
        current: true,
        used: 62,
        left: 38,
        level: 'mid',
        resetsIn: 7920,
      },
      { name: 'Home', agent: 'codex', current: false, used: 15, left: 85, level: 'ok' },
    ],
  },
}
