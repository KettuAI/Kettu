// Verifies RoutineChangeEntry renders permissionMode (with danger highlight on full-access)
// and allowSubsessions on create and update diff cards.

import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import enRoutines from '@shared/locales/en/routines.json'
import enSession from '@shared/locales/en/session.json'
import type { RoutineChangeEntry as Entry } from '@shared/thread'

const state = vi.hoisted(() => ({
  entry: null as Entry | null,
}))

vi.mock(
  '@hugeicons/core-free-icons',
  () =>
    new Proxy(
      {},
      {
        get: (_target, prop) => (prop === '__esModule' ? true : prop === 'then' ? undefined : prop),
        has: (_target, prop) => prop !== 'then',
      },
    ),
)

vi.mock('@hugeicons/react', () => ({
  HugeiconsIcon: () => null,
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => null,
}))

vi.mock('@renderer/components/affect/permission-request', () => ({
  PermissionRequest: ({
    title,
    subtitle,
    children,
  }: {
    title?: ReactNode
    subtitle?: ReactNode
    children?: ReactNode
  }) => createElement('section', null, title, subtitle, children),
}))

vi.mock('@renderer/components/ui/button', () => ({
  Button: ({ children }: { children?: ReactNode }) => createElement('button', null, children),
}))

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
}))

vi.mock('@renderer/lib/host', () => ({
  host: vi.fn(),
}))

vi.mock('@renderer/features/routines/model', () => ({
  minutesLabel: (m: number) => `${m} min`,
  scheduleWords: () => 'Weekdays 03:00',
}))

vi.mock('@renderer/stores/agents', () => ({
  agentName: () => 'Claude Code',
}))

vi.mock('@renderer/stores/projects', () => ({
  useProjectsStore: (selector: (s: { projects: unknown[] }) => unknown) =>
    selector({ projects: [] }),
  findProjectForPath: () => null,
}))

vi.mock('@renderer/stores/view', () => ({
  openRoutine: vi.fn(),
}))

vi.mock('../use-thread', () => ({
  useEntry: () => state.entry,
  useEntryAnimation: () => '',
}))

vi.mock('./helpers', () => ({
  revealWaiting: () => {},
}))

vi.mock('./session-host', () => ({
  useSessionHost: () => ({ hostId: null, name: null }),
}))

vi.mock('./use-answering', () => ({
  useAnswering: () => ({ answering: null, error: null, away: false, send: vi.fn() }),
}))

import { RoutineChangeEntry } from './routine-change-entry'

const i18n = i18next.createInstance()

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    ns: ['session', 'routines'],
    defaultNS: 'session',
    resources: { en: { session: enSession, routines: enRoutines } },
    interpolation: { escapeValue: false },
  })
})

function renderEntry(entry: Entry): string {
  state.entry = entry
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(RoutineChangeEntry, {
        sessionId: 's1',
        entryId: entry.id,
        agentName: 'Claude Code',
      }),
    ),
  )
}

const BASE_FIELDS: Entry['routine'] = {
  name: 'Nightly audit',
  prompt: 'Run integration suite',
  schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '03:00' },
  projectPath: '/repo',
  agentId: 'claude-code',
  model: 'Opus',
  effort: null,
  scope: { level: 'commands', web: false },
  timeLimitMinutes: 60,
  enabled: true,
}

describe('RoutineChangeEntry permissionMode and allowSubsessions (#2885)', () => {
  it('highlights full-access in danger color and shows allowSubsessions on create cards', () => {
    const html = renderEntry({
      kind: 'routine_change',
      id: 'rc-1',
      action: 'create',
      routineId: null,
      routine: {
        ...BASE_FIELDS,
        permissionMode: 'full-access',
        allowSubsessions: true,
      },
      before: null,
      sessions: null,
      expiresAt: 0,
      outcome: null,
      after: null,
    })
    expect(html).toContain(enRoutines.permission.mode.name)
    expect(html).toContain(`data-danger="true">${enRoutines.permission.mode.fullAccess}</ins>`)
    expect(html).toContain(enRoutines.permission.allowSubsessions.cardLabel)
    expect(html).toContain(enRoutines.permission.allowSubsessions.allowed)
  })

  it('omits permissionMode and allowSubsessions rows on create when left at defaults, and shows diffs on update', () => {
    const defaultHtml = renderEntry({
      kind: 'routine_change',
      id: 'rc-2',
      action: 'create',
      routineId: null,
      routine: BASE_FIELDS,
      before: null,
      sessions: null,
      expiresAt: 0,
      outcome: null,
      after: null,
    })
    expect(defaultHtml).not.toContain(enRoutines.permission.mode.name)
    expect(defaultHtml).not.toContain(enRoutines.permission.allowSubsessions.cardLabel)

    const diffHtml = renderEntry({
      kind: 'routine_change',
      id: 'rc-3',
      action: 'update',
      routineId: 'r-0123456789ab',
      routine: { ...BASE_FIELDS, permissionMode: 'auto', allowSubsessions: true },
      before: { ...BASE_FIELDS, permissionMode: null, allowSubsessions: false },
      sessions: null,
      expiresAt: 0,
      outcome: null,
      after: null,
    })
    expect(diffHtml).toContain(`<del>${enRoutines.permission.mode.followScope}</del>`)
    expect(diffHtml).toContain(`<ins>${enRoutines.permission.mode.auto}</ins>`)
    expect(diffHtml).toContain(`<del>${enRoutines.permission.allowSubsessions.blocked}</del>`)
    expect(diffHtml).toContain(`<ins>${enRoutines.permission.allowSubsessions.allowed}</ins>`)
  })
})
