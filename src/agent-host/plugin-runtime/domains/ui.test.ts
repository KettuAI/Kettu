import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import type { PluginHostParts } from '../../host/plugin-domains'
import { PluginBadgeBoard } from '../badges'
import { PluginItemBoard } from '../slot-items'
import { UserActions } from '../user-actions'
import { uiDomain } from './ui'

const PLUGIN = 'p0123456789ab'
const title = { en: 'T' }

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

function ui(
  overrides: {
    workflowEnabled?: boolean
  } = {},
) {
  const sent: { ports: readonly string[]; event: HostEvent }[] = []
  const badges = vi.fn()
  const tell = vi.fn(() => 2)
  const told = vi.fn()
  const projectList = [
    { path: '/work/alpha', name: 'Alpha', missing: false, archivedAt: null },
    { path: '/work/gone', name: 'Gone', missing: true, archivedAt: null },
    { path: '/work/old', name: 'Old', missing: false, archivedAt: 1_700_000_000_000 },
  ]
  const keyByPath: Record<string, { projectKey: string; projectName: string }> = {
    '/work/alpha': { projectKey: 'repo:alpha', projectName: 'Alpha' },
    '/work/gone': { projectKey: 'repo:gone', projectName: 'Gone' },
    '/work/old': { projectKey: 'repo:old', projectName: 'Old' },
  }
  const workflowList = [
    {
      id: 'bugfix',
      name: 'Bugfix',
      workflow: { steps: [] },
      problems: [],
      approval: 'approved',
      enabled: true,
    },
    {
      id: 'off',
      name: 'Off',
      workflow: { steps: [] },
      problems: [],
      approval: 'approved',
      enabled: false,
    },
    {
      id: 'unapproved',
      name: 'Unapproved',
      workflow: { steps: [] },
      problems: [],
      approval: 'pending',
      enabled: true,
    },
    {
      id: 'changed',
      name: 'Changed',
      workflow: { steps: [] },
      problems: [],
      approval: 'changed',
      enabled: true,
    },
    {
      id: 'broken',
      name: 'Broken',
      workflow: null,
      problems: [{ line: 1 }],
      approval: 'approved',
      enabled: true,
    },
  ]
  const parts = {
    platform: 'darwin',
    settings: { workflow: { enabled: overrides.workflowEnabled ?? true } },
    hub: {
      interactivePorts: () => ['one', 'two'],
      send: (ports: readonly string[], event: HostEvent) => sent.push({ ports, event }),
    },
    plugins: {
      titleOf: () => 'Board',
      views: () => [
        { id: 'board', kind: 'list', title, pane: false, page: false },
        { id: 'about', kind: 'list', title, pane: false, page: true },
        { id: 'own', kind: 'custom', title, entry: './sh.kettu/ui/i.html', fallback: 'board' },
      ],
      slots: () => [
        { slot: 'sidebar.page', id: 'board', title, view: 'board' },
        { slot: 'message.action', id: 'sum', title },
        { slot: 'statusbar.item', id: 'line', title },
        { slot: 'tray.widget', id: 'tile', title },
      ],
    },
    projects: {
      list: () => projectList,
      find: (folder: string) => projectList.find((item) => item.path === folder),
    },
    projectRefs: {
      of: async (folders: readonly string[]) =>
        folders.map((folder) => keyByPath[folder] ?? { projectKey: null, projectName: null }),
    },
    workflows: {
      list: async () => workflowList,
    },
    sessions: { pluginSessions: { get: (id: string) => (id === 's1' ? { id } : null) } },
    artifacts: {
      get: async (id: string) => {
        if (id === 'a1') return {}
        throw new Error('none')
      },
    },
    userActions: new UserActions(() => Date.now()),
    badges: new PluginBadgeBoard(badges),
    items: new PluginItemBoard(told),
    pluginViews: { refreshes: { stopped: () => {}, dispose: () => {} } },
    pluginFrames: { stopped: () => {}, tell },
  } as unknown as PluginHostParts
  const domain = uiDomain(() => parts)
  const permissions: string[] = []
  const call = async (name: string, ...args: unknown[]) =>
    domain.calls[name]!.run({ pluginId: PLUGIN, permissions } as never, args)
  /** Runs a script's calls as the answer to a click in the window `two`. */
  const clicked = <T>(answer: () => Promise<T>) => parts.userActions.during(PLUGIN, 'two', answer)
  const requests = () =>
    sent.map(({ ports, event }) => ({
      ports,
      ...(event as Extract<HostEvent, { type: 'plugins.ui' }>).request,
    }))
  return {
    domain,
    call,
    clicked,
    requests,
    sent,
    badges,
    tell,
    told,
    permissions,
    items: parts.items,
  }
}

describe('a message to the plugin’s own pages', () => {
  it('goes to its pages alone, and says how many there are', async () => {
    const { call, tell } = ui()
    expect(await call('ui.postMessage', { a: 1 })).toBe(2)
    await call('ui.postMessage', null, { view: 'own', frame: 'a'.repeat(32) })
    expect(tell.mock.calls).toEqual([
      [PLUGIN, '{"a":1}', { view: undefined, frame: undefined }],
      [PLUGIN, 'null', { view: 'own', frame: 'a'.repeat(32) }],
    ])
  })

  it('names only a page of the plugin’s own', async () => {
    const { call, tell } = ui()
    await expect(call('ui.postMessage', 1, { view: 'board' })).rejects.toThrow('not a custom view')
    await expect(call('ui.postMessage', 1, { frame: 'x' })).rejects.toThrow('frame must be')
    await expect(call('ui.postMessage', 1, { plugin: 'p' })).rejects.toThrow('no option plugin')
    await expect(call('ui.postMessage', 'x'.repeat(1 << 20))).rejects.toThrow('larger than 1 MB')
    expect(tell).not.toHaveBeenCalled()
  })
})

describe('taking the user somewhere', () => {
  it('is refused without a click', async () => {
    const { call, requests } = ui()
    await expect(call('ui.focusSession', 's1')).rejects.toThrow('answer to a user')
    await expect(call('ui.openArtifact', 'a1')).rejects.toThrow('answer to a user')
    expect(requests()).toEqual([])
  })

  it('happens once for a click, in the window that was clicked in', async () => {
    const { call, clicked, requests } = ui()
    await clicked(async () => {
      await call('ui.focusSession', 's1')
      await expect(call('ui.focusSession', 's1')).rejects.toThrow('answer to a user')
      await expect(call('ui.openArtifact', 'a1')).rejects.toThrow('answer to a user')
    })
    await clicked(() => call('ui.openArtifact', 'a1'))
    expect(requests()).toEqual([
      { ports: ['two'], kind: 'session', sessionId: 's1' },
      { ports: ['two'], kind: 'artifact', artifactId: 'a1' },
    ])
  })

  it('is refused for what does not exist, which leaves the click for what does', async () => {
    const { call, clicked, requests } = ui()
    await clicked(async () => {
      await expect(call('ui.focusSession', 'nope')).rejects.toThrow('There is no session')
      await expect(call('ui.openArtifact', 'nope')).rejects.toThrow('There is no artifact')
      await expect(call('ui.focusSession', { id: 's1' })).rejects.toThrow()
      await call('ui.focusSession', 's1')
    })
    expect(requests()).toHaveLength(1)
  })
})

describe('opening a view', () => {
  it('opens as the answer to a click, and is only offered without one', async () => {
    const { call, clicked, requests } = ui()
    expect(await call('ui.openView', 'board', { id: '7' })).toEqual({ opened: false })
    expect(await clicked(() => call('ui.openView', 'board'))).toEqual({ opened: true })
    expect(requests()).toEqual([
      { ports: ['one', 'two'], kind: 'view', view: 'board', params: { id: '7' }, clicked: false },
      { ports: ['two'], kind: 'view', view: 'board', clicked: true },
    ])
  })

  it('is refused for a view of the plugin’s own page and for one it does not declare', async () => {
    const { call } = ui()
    for (const bad of ['about', 'nope', '', null, { id: 'board' }]) {
      await expect(call('ui.openView', bad)).rejects.toThrow()
    }
    await expect(call('ui.openView', 'board', { a: { b: 1 } })).rejects.toThrow()
  })
})

describe('a notice', () => {
  it('reaches the windows once a second at most, the last of them', async () => {
    const { call, requests } = ui()
    for (const text of ['one', 'two', 'three']) await call('ui.toast', text)
    expect(requests()).toEqual([
      { ports: ['one', 'two'], kind: 'toast', text: 'one', tone: 'neutral' },
    ])
    vi.advanceTimersByTime(1_000)
    expect(requests().slice(1)).toMatchObject([{ text: 'three' }])
  })

  it('is one short line in a known tone', async () => {
    const { call, clicked, requests } = ui()
    await clicked(() => call('ui.toast', 'Two\n  lines', 'success'))
    expect(requests()).toEqual([
      { ports: ['two'], kind: 'toast', text: 'Two lines', tone: 'success' },
    ])
    for (const bad of ['', ' ', 'x'.repeat(301), 7, null, { text: 'a' }]) {
      await expect(call('ui.toast', bad)).rejects.toThrow()
    }
    await expect(call('ui.toast', 'a', 'loud')).rejects.toThrow('tone')
  })

  it('is not shown any more once the plugin has stopped', async () => {
    const { domain, call, requests } = ui()
    await call('ui.toast', 'one')
    await call('ui.toast', 'two')
    domain.stopped!(PLUGIN)
    vi.advanceTimersByTime(5_000)
    expect(requests()).toHaveLength(1)
  })
})

describe('a badge', () => {
  it('is set on a page of the plugin’s, taken off, and gone with its script', async () => {
    const { domain, call, badges } = ui()
    await call('ui.setBadge', 'board', 3)
    expect(badges).toHaveBeenLastCalledWith({ [PLUGIN]: { board: 3 } })
    await call('ui.setBadge', 'board', true)
    await call('ui.setBadge', 'board', 0)
    vi.advanceTimersByTime(1_000)
    expect(badges).toHaveBeenLastCalledWith({})
    await call('ui.setBadge', 'board', 5)
    vi.advanceTimersByTime(1_000)
    domain.stopped!(PLUGIN)
    vi.advanceTimersByTime(1_000)
    expect(badges).toHaveBeenLastCalledWith({})
  })

  it('is refused for another kind of entry and for what is not a count or a dot', async () => {
    const { call, badges } = ui()
    for (const entry of ['sum', 'nope', '', null]) {
      await expect(call('ui.setBadge', entry, 1)).rejects.toThrow()
    }
    for (const value of [-1, 1.5, 1_000_000, NaN, '3', false, undefined, {}]) {
      await expect(call('ui.setBadge', 'board', value)).rejects.toThrow('badge must be')
    }
    expect(badges).not.toHaveBeenCalled()
  })
})

describe('the line an entry shows', () => {
  it('is set everywhere or in one session, and gone with its script', async () => {
    const { domain, call, told, permissions, items } = ui()
    await call('ui.setItem', 'line', { text: 'Idle' }, { refreshSeconds: 60 })
    expect(told).toHaveBeenLastCalledWith(PLUGIN, 'line', null, {
      items: [{ text: 'Idle' }],
      refreshSeconds: 60,
    })
    permissions.push('sessions.summary')
    await call('ui.setItem', 'line', { text: 'Busy' }, { session: 's1' })
    expect(items.get(PLUGIN, 'line', 's1')).toEqual({ items: [{ text: 'Busy' }] })
    expect(items.get(PLUGIN, 'line', 's2')).toMatchObject({ items: [{ text: 'Idle' }] })
    await call('ui.setItem', 'line', null, { session: 's1' })
    expect(items.get(PLUGIN, 'line', 's1')).toEqual({ items: [] })
    domain.stopped!(PLUGIN)
    expect(items.get(PLUGIN, 'line', 's1')).toBeNull()
    expect(told).toHaveBeenLastCalledWith(PLUGIN, 'line', 's1', null)
  })

  it('names no session without the permission to see them, nor one that is not there', async () => {
    const { call, told, permissions } = ui()
    const line = { text: 'a' }
    await expect(call('ui.setItem', 'line', line, { session: 's1' })).rejects.toThrow('permission')
    permissions.push('sessions.summary')
    await expect(call('ui.setItem', 'line', line, { session: 'gone' })).rejects.toThrow('gone')
    await expect(call('ui.setItem', 'tile', line, { session: 's1' })).rejects.toThrow('session')
    for (const entry of ['sum', 'board', 'nope']) {
      await expect(call('ui.setItem', entry, line)).rejects.toThrow()
    }
    for (const more of [{ refreshSeconds: 1 }, { every: 5 }, 7]) {
      await expect(call('ui.setItem', 'line', line, more)).rejects.toThrow()
    }
    expect(told).not.toHaveBeenCalled()
  })
})

describe('opening New session with a draft', () => {
  it('is refused without a click and spends the click once in the clicked window', async () => {
    const { call, clicked, requests } = ui()
    await expect(call('ui.compose', { text: 'Fix #1' })).rejects.toThrow('answer to a user')
    expect(requests()).toEqual([])

    await clicked(async () => {
      expect(
        await call('ui.compose', {
          project: 'repo:alpha',
          workflowId: 'bugfix',
          text: '/review\nCheck login',
        }),
      ).toBeNull()
      await expect(call('ui.compose', { text: 'again' })).rejects.toThrow('answer to a user')
    })

    expect(requests()).toEqual([
      {
        ports: ['two'],
        kind: 'compose',
        text: '/review\nCheck login',
        projectPath: '/work/alpha',
        workflowId: 'bugfix',
        focus: true,
      },
    ])
  })

  it('supports No project, omitted options, focus: false, and paths with projects.paths', async () => {
    const { call, clicked, requests, permissions } = ui()
    await clicked(() => call('ui.compose', { project: null, text: 'Scratch', focus: false }))
    await clicked(() => call('ui.compose'))
    await clicked(async () => {
      await expect(call('ui.compose', { project: '/work/alpha', text: 'Hi' })).rejects.toThrow(
        'projects.paths',
      )
      permissions.push('projects.paths')
      await call('ui.compose', { project: '/work/alpha', text: 'Hi' })
    })
    expect(requests()).toEqual([
      { ports: ['two'], kind: 'compose', text: 'Scratch', projectPath: null, focus: false },
      { ports: ['two'], kind: 'compose', focus: true },
      { ports: ['two'], kind: 'compose', text: 'Hi', projectPath: '/work/alpha', focus: true },
    ])
  })

  it('refuses unavailable projects, unapproved workflows, and bad options without spending the click', async () => {
    const { call, clicked, requests } = ui()
    await clicked(async () => {
      await expect(call('ui.compose', { project: 'repo:missing' })).rejects.toThrow(
        'No project here has the key',
      )
      await expect(call('ui.compose', { project: 'repo:old' })).rejects.toThrow('archived')
      await expect(call('ui.compose', { project: 'repo:gone' })).rejects.toThrow('not available')
      await expect(call('ui.compose', { workflowId: 'missing' })).rejects.toThrow(
        'There is no workflow',
      )
      await expect(call('ui.compose', { workflowId: 'off' })).rejects.toThrow('turned off')
      await expect(call('ui.compose', { workflowId: 'unapproved' })).rejects.toThrow('not approved')
      await expect(call('ui.compose', { workflowId: 'changed' })).rejects.toThrow('not approved')
      await expect(call('ui.compose', { workflowId: 'broken' })).rejects.toThrow('has errors')
      await expect(call('ui.compose', { project: null, workflowId: 'bugfix' })).rejects.toThrow(
        'cannot be used with project: null',
      )
      await expect(call('ui.compose', { text: '   ' })).rejects.toThrow('non-blank')
      await expect(call('ui.compose', { focus: 'yes' })).rejects.toThrow('true or false')
      await expect(call('ui.compose', { autoSend: true })).rejects.toThrow('no option autoSend')
      // Click is still intact after validation failures.
      await call('ui.compose', { project: 'repo:alpha', text: 'Valid' })
    })
    expect(requests()).toHaveLength(1)
  })

  it('refuses workflowId when workflows are turned off in Settings', async () => {
    const { call, clicked, requests } = ui({ workflowEnabled: false })
    await clicked(async () => {
      await expect(
        call('ui.compose', { project: 'repo:alpha', workflowId: 'bugfix' }),
      ).rejects.toThrow('turned off in Settings')
    })
    expect(requests()).toEqual([])
  })
})
