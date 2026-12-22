import type { ComponentData } from '../catalog'
import type { COMPOSER_COMPONENTS } from '../catalog/composer'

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

export const COMPOSER_SAMPLES: {
  [Id in keyof typeof COMPOSER_COMPONENTS]: ComponentData<Id>
} = {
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
  'composer.tools': {
    permission: { id: 'acceptEdits', name: 'Accept edits', full: false, open: false },
    adding: false,
    canAdd: true,
    running: false,
  },
  'composer.model': {
    agent: 'claude-code',
    agentName: 'Claude Code',
    model: 'Opus 5.6',
    provider: 'Work gateway',
    effort: 'High',
    fast: false,
    badges: [{ id: 'context', label: '1M', strong: false }],
    extras: ['Thinking'],
    warning: false,
    label: 'Agent Claude Code, model Opus 5.6',
  },
  'composer.effort': {
    label: 'Effort',
    level: 'High',
    index: 2,
    count: 4,
    levels: [
      { id: 'low', name: 'Low', chosen: false, passed: true },
      { id: 'medium', name: 'Medium', chosen: false, passed: true },
      { id: 'high', name: 'High', chosen: true, passed: true },
      { id: 'max', name: 'Max', chosen: false, passed: false },
    ],
    disabled: false,
  },
  'composer.notice': {
    kind: 'out-of-credit',
    place: 'box',
    tone: 'warning',
    title: 'Opus 5.6 is out of credit',
    note: 'Add credit, or go on with another model',
    busy: false,
    buttons: [
      { id: 'retry', label: 'Retry', main: true, disabled: false },
      { id: 'switch-model', label: 'Switch model', main: false, disabled: false },
    ],
    closable: true,
    more: { label: 'Details', open: false },
  },
  'composer.queue': {
    number: 1,
    count: 3,
    text: 'Then run the tests again',
    from: 'from My phone',
    paused: false,
    front: true,
    shown: 1,
    open: false,
    canSend: true,
    canEdit: true,
    words: { attachments: '2 attachments', count: '3 queued', paused: 'Paused', resume: 'Resume' },
  },
  'composer.send': { state: 'send', enabled: true, label: 'Send' },
}
