import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ArchivedSessionItem,
  ConversationHit,
  Project,
  SessionSummary,
} from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import * as toastModule from '@renderer/components/ui/toast'
import { SearchDialog } from '@renderer/features/search/search-dialog'
import { onHost } from '@renderer/lib/host-paths'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostsStore } from '@renderer/stores/hosts'
import {
  usePluginSurfacesStore,
  type HostSurfaces,
  type PluginSlotSource,
} from '@renderer/stores/plugin-surfaces'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { seedStores } from './fixtures'

MotionGlobalConfig.skipAnimations = true

const PROJECT = '/work/atlas'
const NOTHING = new Promise<never>(() => {})

type Answer = (params: Record<string, unknown>) => unknown
let answers: Record<string, Answer> = {}
const request = vi.fn((method: string, params: Record<string, unknown>) => {
  const answer = answers[method]
  return answer ? Promise.resolve(answer(params)) : NOTHING
})

function session(id: string, title: string, rest: Partial<SessionSummary> = {}): SessionSummary {
  const base = Object.values(useSessionsStore.getState().byId)[0]!
  return {
    ...base,
    id,
    title,
    projectPath: PROJECT,
    parentId: null,
    origin: 'user',
    archivedAt: null,
    branch: null,
    ...rest,
  }
}

const work = (id: string, title: string, visibility: 'project' | 'bot_private' | undefined) =>
  session(id, title, {
    origin: 'bot_work',
    bot: { botId: 'helper', role: 'work', ...(visibility ? { visibility } : {}) },
  } as Partial<SessionSummary>)

const hit = (summary: SessionSummary, archived = false): ConversationHit => ({
  sessionId: summary.id,
  pos: 0,
  entryId: `${summary.id}-1`,
  role: 'agent',
  snippet: 'a pinecone fell',
  ...(archived ? { archived, summary } : {}),
})

const page = (items: ArchivedSessionItem[]) => ({
  items,
  nextCursor: null,
  total: items.length,
  totalArchived: items.length,
  projectFacets: [],
  agentFacets: [],
})

const field = () => document.querySelector<HTMLInputElement>('[role="combobox"]')!
const rows = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
const titles = () => rows().map((row) => row.querySelector('.ui-cmc__name')?.textContent)
const count = (scope: string) =>
  [...document.querySelectorAll('[role="tab"]')]
    .find((tab) => tab.textContent?.startsWith(scope))
    ?.querySelector('.ui-cmc__scope-count')?.textContent
const type = (value: string) => fireEvent.change(field(), { target: { value } })
const press = (name: string) =>
  fireEvent.click([...document.querySelectorAll('button')].find((b) => b.textContent === name)!)

function open(sessions: SessionSummary[], scope: string): void {
  useSessionsStore.getState().setAll(sessions)
  useViewStore.setState({ searchOpen: true, searchInit: { scope } as never })
  render(<SearchDialog />)
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  request.mockClear()
  answers = {}
  Object.assign(window.kettu as unknown as Record<string, unknown>, { agents: { request } })
  useHostsStore.setState({ status: null })
  useBotsStore.setState({
    byId: { helper: { id: 'helper', name: 'Helper', showWorkInProjects: true } as BotView },
    loaded: true,
  })
  useProjectsStore.setState({
    projects: [{ path: PROJECT, name: 'Atlas', missing: false, archivedAt: null } as never],
  })
})
afterEach(() => {
  cleanup()
  usePluginSurfacesStore.setState({ byHost: {} })
  useViewStore.setState({ searchOpen: false, searchInit: null } as never)
})

describe('Bot work in what was said (#10116)', () => {
  it('lists and counts the work a project shows, by the rule of the titles', async () => {
    const all = [
      session('plain', 'Sample plain'),
      work('shown', 'Sample shown', 'project'),
      work('default', 'Sample default', undefined),
      work('private', 'Sample private', 'bot_private'),
    ]
    answers['sessions.search'] = () => ({ hits: all.map((item) => hit(item)), indexing: null })
    open(all, 'conversations')
    type('pinecone')
    await vi.waitFor(() => expect(rows()).toHaveLength(3))
    expect(titles().sort()).toEqual(['Sample default', 'Sample plain', 'Sample shown'])
    expect(count('Conversations')).toBe('3')

    press('Sessions0')
    type('sample')
    await vi.waitFor(() => expect(rows()).toHaveLength(3))
    expect(titles().sort()).toEqual(['Sample default', 'Sample plain', 'Sample shown'])
  })

  it('keeps private work out of every result and count, archived too', async () => {
    const hidden = { ...work('private', 'Sample private', 'bot_private'), archivedAt: 1 }
    const shown = { ...work('shown', 'Sample shown', 'project'), archivedAt: 1 }
    answers['sessions.search'] = ({ includeArchived }) => ({
      hits: includeArchived ? [hit(hidden, true), hit(shown, true)] : [],
      indexing: null,
    })
    answers['sessions.listArchived'] = () =>
      page([hidden, shown].map((summary) => ({ summary, parentTitle: null, subSessionCount: 0 })))
    open([], 'sessions')
    type('sample')
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('1 match in archived sessions'),
    )
    press('Search archived sessions')
    await vi.waitFor(() => expect(titles()).toEqual(['Sample shown']))
    press('All')
    await vi.waitFor(() => expect(titles()).toEqual(['Sample shown', 'Sample shown']))
    expect(document.body.textContent).not.toContain('Sample private')
  })
})

describe('an archived sub-session found with its parent (#10136)', () => {
  const parent = () => session('p', 'Orchid')
  const child = () => session('c', 'Nebula', { parentId: 'p', archivedAt: 1 })
  const item = (parentTitle: string | null) => ({
    summary: child(),
    parentTitle,
    subSessionCount: 0,
  })

  it('lists what the hint counted and names the parent only when it matched', async () => {
    answers['sessions.listArchived'] = () => page([item('Orchid')])
    open([parent()], 'sessions')
    type('Orchid Nebula')
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('1 match in archived sessions'),
    )
    press('Search archived sessions')
    await vi.waitFor(() => expect(titles()).toEqual(['Nebula']))
    expect(rows()[0]!.textContent).toContain('Sub-session of “Orchid”')

    type('Atlas Nebula')
    await vi.waitFor(() => expect(titles()).toEqual(['Nebula']))
    expect(rows()[0]!.textContent).not.toContain('Orchid')
  })

  it('does not name a parent that is private Bot work', async () => {
    answers['sessions.listArchived'] = () => page([item('Orchid')])
    open([work('p', 'Orchid', 'bot_private')], 'sessions')
    press('Include archived')
    type('Nebula')
    await vi.waitFor(() => expect(titles()).toEqual(['Nebula']))
    type('Orchid Nebula')
    await vi.waitFor(() => expect(document.body.textContent).toContain('No results for'))
    expect(titles()).toEqual([])
  })
})

describe('what a plugin found for the query before (#10103)', () => {
  const source: PluginSlotSource = {
    decl: { slot: 'search.source', id: 'find', title: { en: 'Notes' } } as never,
    plugin: {
      pluginId: 'notes',
      name: 'notes',
      title: 'Notes',
      titles: {},
      icon: null,
      revision: '1',
      views: [],
      panes: [],
      actions: [],
      missing: [],
    } as never,
    offered: false,
  }
  const ran = () => request.mock.calls.filter(([method]) => method === 'plugins.slotRun')

  it('is taken back at once, and neither a click nor Enter runs it', async () => {
    usePluginSurfacesStore.setState({
      byHost: {
        '': {
          plugins: [source.plugin],
          settings: [],
          installed: ['notes'],
          names: {},
          slots: { 'search.source': [source] },
          loaded: true,
        } as HostSurfaces,
      },
    })
    let answerLate: (result: unknown) => void = () => {}
    answers['sessions.search'] = () => ({ hits: [], indexing: null })
    answers['sessions.listArchived'] = () => page([])
    answers['plugins.slotSearch'] = ({ query }) =>
      query === 'alpha'
        ? { ok: true, rows: [{ id: 'a1', title: 'Old row' }] }
        : new Promise((resolve) => (answerLate = resolve))
    open([session('s', 'Alpine')], 'all')
    type('alpha')
    await vi.waitFor(() => expect(titles()).toContain('Old row'))
    fireEvent.keyDown(field(), { key: 'ArrowDown' })

    type('alphab')
    expect(titles()).not.toContain('Old row')
    expect(document.body.textContent).toContain('Plugins are searching')
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(ran()).toEqual([])
    expect(useViewStore.getState().searchOpen).toBe(true)

    type('alp')
    expect(titles()).toEqual(['Alpine'])
    expect(document.body.textContent).toContain('Plugins are searching')
    expect(rows()[0]!.getAttribute('aria-selected')).toBe('true')
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        'plugins.slotSearch',
        expect.objectContaining({ query: 'alp' }),
      ),
    )
    await act(async () => answerLate({ ok: true, rows: [{ id: 'a2', title: 'New row' }] }))
    expect(titles()).toEqual(['Alpine', 'New row'])
    expect(document.body.textContent).not.toContain('Plugins are searching')
    fireEvent.click(rows()[1]!)
    expect(ran()).toEqual([
      ['plugins.slotRun', expect.objectContaining({ subject: { kind: 'result', id: 'a2' } })],
    ])
  })

  it('is not shown for another computer that brings the same source (#10598)', async () => {
    const on = (missing: string[]) =>
      ({
        plugins: [source.plugin],
        settings: [],
        installed: ['notes'],
        names: {},
        slots: {
          'search.source': [{ ...source, plugin: { ...source.plugin, missing } as never }],
        },
        loaded: true,
      }) as unknown as HostSurfaces
    const show = (byHost: Record<string, HostSurfaces>) =>
      act(async () => usePluginSurfacesStore.setState({ byHost }))
    const asked: string[] = []
    let answerOther: (result: unknown) => void = () => {}
    answers['sessions.search'] = () => ({ hits: [], indexing: null })
    answers['sessions.listArchived'] = () => page([])
    answers['plugins.slotSearch'] = () => ({ ok: true, rows: [{ id: 'a1', title: 'Here' }] })
    Object.assign(window.kettu as unknown as Record<string, unknown>, {
      hosts: {
        request: (hostId: string, method: string) => {
          if (method !== 'plugins.slotSearch') return NOTHING
          asked.push(hostId)
          return new Promise((resolve) => (answerOther = resolve))
        },
      },
    })
    useHostsStore.setState({
      status: { hosts: [{ id: 'other', name: 'Other', connection: { state: 'online' } }] } as never,
    })
    await show({ '': on([]) })
    open([session('s', 'Alpine')], 'all')
    type('alpha')
    await vi.waitFor(() => expect(titles()).toContain('Here'))

    // The same source, now of the other computer, where it is not set up yet.
    await show({ other: on(['token']) })
    expect(titles()).not.toContain('Here')
    await show({ other: on([]) })
    expect(titles()).not.toContain('Here')
    expect(document.body.textContent).toContain('Plugins are searching')
    await vi.waitFor(() => expect(asked).toEqual(['other']))
    await act(async () => answerOther({ ok: true, rows: [{ id: 'b1', title: 'There' }] }))
    expect(titles()).toContain('There')
  })
})

describe('"Show all" from among all results (#10704)', () => {
  const said = Array.from({ length: 8 }, (_, index) => session(`c${index}`, `Talk ${index + 1}`))
  const named = Array.from({ length: 6 }, (_, index) =>
    session(`s${index}`, `Pinecone ${index + 1}`),
  )

  it.each([
    ['a group before it', named],
    ['no group before it', []],
  ])('goes on from the first row it adds, with %s', async (_, before) => {
    answers['sessions.search'] = () => ({ hits: said.map((item) => hit(item)), indexing: null })
    open([...before, ...said], 'all')
    type('pinecone')
    await vi.waitFor(() => expect(titles()).toContain('Show all 8'))
    const shown = titles().filter((title) => title?.startsWith('Talk'))
    expect(shown).toHaveLength(3)
    const at = titles().indexOf('Show all 8')
    for (let index = 0; index < at; index++) fireEvent.keyDown(field(), { key: 'ArrowDown' })
    fireEvent.keyDown(field(), { key: 'Enter' })
    await vi.waitFor(() => expect(rows()).toHaveLength(8))
    expect(titles().slice(0, 3)).toEqual(shown)
    expect(rows().findIndex((row) => row.getAttribute('aria-selected') === 'true')).toBe(3)
  })
})

describe('archived projects in search (#11305)', () => {
  const makeProject = (overrides: Partial<Project> & { path: string; name: string }): Project => ({
    lastOpenedAt: 1_000,
    missing: false,
    archivedAt: null,
    ...overrides,
  })

  it('lists archived projects only when Include archived is on, labels hosts, and restores with undo', async () => {
    const localArchived = makeProject({
      path: '/work/old-lab',
      name: 'Old Lab',
      archivedAt: 500,
    })
    const remoteHostId = '0123456789abcdef0123456789abcdef'
    const remoteArchived = makeProject({
      path: onHost(remoteHostId, '/srv/archived-api'),
      name: 'Archived API',
      archivedAt: 400,
    })
    useProjectsStore.setState({
      projects: [makeProject({ path: PROJECT, name: 'Atlas' }), localArchived, remoteArchived],
    })
    useHostsStore.setState({
      status: {
        hosts: [{ id: remoteHostId, name: 'Build Box', connection: { state: 'online' } }],
      } as never,
    })
    const unarchiveSpy = vi.fn(async (path: string) => {
      const updated = { ...localArchived, path, archivedAt: null }
      useProjectsStore.setState((s) => ({
        projects: s.projects.map((p) => (p.path === path ? updated : p)),
      }))
      return updated
    })
    const archiveSpy = vi.fn(async (path: string) => {
      const updated = { ...localArchived, path, archivedAt: 999 }
      useProjectsStore.setState((s) => ({
        projects: s.projects.map((p) => (p.path === path ? updated : p)),
      }))
      return updated
    })
    useProjectsStore.setState({ unarchive: unarchiveSpy, archive: archiveSpy })
    const toastSpy = vi.spyOn(toastModule, 'toast')
    answers['sessions.search'] = () => ({ hits: [], indexing: null })
    answers['sessions.listArchived'] = () => page([])

    open([], 'projects')
    type('Old Lab')
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('1 match in archived projects'),
    )
    expect(titles()).toEqual([])

    press('Search archived projects')
    await vi.waitFor(() => expect(titles()).toEqual(['Old Lab']))
    const row = rows()[0]!
    expect(row.textContent).toContain('Restore and open')
    expect(row.textContent).toContain('This Mac')
    expect(row.querySelector('.ui-cmc__trail')?.textContent).toBe('Archived')

    type('Archived API')
    await vi.waitFor(() => expect(titles()).toEqual(['Archived API']))
    expect(rows()[0]!.textContent).toContain('Build Box')
    expect(rows()[0]!.textContent).toContain('Restore and open')

    type('Old Lab')
    await vi.waitFor(() => expect(titles()).toEqual(['Old Lab']))
    fireEvent.click(rows()[0]!)

    await vi.waitFor(() => expect(unarchiveSpy).toHaveBeenCalledWith('/work/old-lab'))
    await vi.waitFor(() => expect(toastSpy).toHaveBeenCalled())
    const [message, action] = toastSpy.mock.calls.at(-1)!
    expect(message).toContain('Old Lab')
    expect(action?.label).toBe('Undo')
    act(() => action?.onClick(document.createElement('button')))
    await vi.waitFor(() => expect(archiveSpy).toHaveBeenCalledWith('/work/old-lab'))
    toastSpy.mockRestore()
  })
})
