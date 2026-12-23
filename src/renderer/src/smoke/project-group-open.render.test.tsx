import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, ProjectGroup } from '@shared/agent-host'
import { Root } from '@renderer/app/root'
import { onHost } from '@renderer/lib/host-paths'
import { applyLanguage } from '@renderer/lib/i18n'
import { useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const REMOTE = '0123456789abcdef0123456789abcdef'
const SITE = '/Users/me/code/site'
const PICKED = '/Users/me/code/picked'
const LOCAL_GROUP: ProjectGroup = { id: 'group-local', name: 'Local tools', order: 0 }
const REMOTE_GROUP: ProjectGroup = { id: 'group-remote', name: 'Remote tools', order: 0 }

const initial = useProjectsStore.getState()
const bridge = window.kettu as unknown as Record<string, unknown>

const pick = vi.fn<() => Promise<string | null>>()
const add = vi.fn<(path: string) => Promise<Project>>()
const update = vi.fn<(path: string, patch: { groupId?: string | null }) => Promise<Project>>()

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  bridge['dialogs'] = { openProject: pick }
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, onboarding: { ...s.settings.onboarding, done: true } },
  }))
  useHostsStore.setState((s) => ({
    status: s.status && {
      ...s.status,
      hosts: (s.status.hosts ?? []).slice(0, 1).map((host) => ({ ...host, id: REMOTE })),
    },
  }))
  const site = useProjectsStore.getState().projects.find((project) => project.path === SITE)!
  useProjectsStore.setState({
    projects: [{ ...site, groupId: LOCAL_GROUP.id }],
    projectGroups: { '': [LOCAL_GROUP], [REMOTE]: [REMOTE_GROUP] },
    add,
    lostOwner: () => Promise.resolve(null),
    update,
  })
  pick.mockResolvedValue(PICKED)
  add.mockImplementation((path) => {
    const added = { ...site, path, name: 'picked' }
    useProjectsStore.setState((s) => ({ projects: [...s.projects, added] }))
    return Promise.resolve(added)
  })
  update.mockImplementation((path, patch) => {
    const found = useProjectsStore.getState().projects.find((project) => project.path === path)!
    const updated = { ...found, groupId: patch.groupId ?? undefined }
    useProjectsStore.setState((s) => ({
      projects: s.projects.map((project) => (project.path === path ? updated : project)),
    }))
    return Promise.resolve(updated)
  })
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
  delete bridge['dialogs']
  useProjectsStore.setState({ ...initial, projectGroups: {} })
  useViewStore.setState({ collapsedProjects: {} })
  vi.resetAllMocks()
})

async function pressPlus(group: ProjectGroup): Promise<void> {
  const tools = document.querySelectorAll<HTMLButtonElement>(
    `section[aria-label="${group.name}"] .kettu-pg-head__tools > button`,
  )
  expect(tools.length).toBeGreaterThan(0)
  fireEvent.click(tools[tools.length - 1]!)
  await settle()
}

const folderDialog = () => document.querySelector('[role="dialog"] [role="listbox"]')
const shows = (text: string) => document.body.textContent.includes(text)

describe('a project group opens a project into itself', () => {
  it('asks for a folder though the group has a project, and files it there', async () => {
    render(<Root />, guard.rootOptions)
    await settle()
    await pressPlus(LOCAL_GROUP)
    expect(pick).toHaveBeenCalledTimes(1)
    expect(add).toHaveBeenCalledWith(PICKED)
    expect(update).toHaveBeenCalledWith(PICKED, { groupId: LOCAL_GROUP.id })
    guard.expectNoCrash('Open project into a group')
  })

  it('says why a chosen folder could not be opened or filed, and nothing on Cancel', async () => {
    render(<Root />, guard.rootOptions)
    await settle()
    pick.mockResolvedValueOnce(null)
    await pressPlus(LOCAL_GROUP)
    expect(add).not.toHaveBeenCalled()

    add.mockRejectedValueOnce(new Error('fake add failure'))
    await pressPlus(LOCAL_GROUP)
    expect(shows('fake add failure')).toBe(true)
    expect(update).not.toHaveBeenCalled()

    update.mockRejectedValueOnce(new Error('fake group failure'))
    await pressPlus(LOCAL_GROUP)
    expect(shows('fake group failure')).toBe(true)
  })

  it("browses the other computer's folders, and keeps doing so once the group is gone", async () => {
    useProjectsStore.setState((s) => ({
      projects: [
        ...s.projects,
        { ...s.projects[0]!, path: onHost(REMOTE, '/srv/app'), groupId: REMOTE_GROUP.id },
      ],
    }))
    render(<Root />, guard.rootOptions)
    await settle()
    await pressPlus(REMOTE_GROUP)
    expect(pick).not.toHaveBeenCalled()
    expect(folderDialog()).not.toBeNull()
    act(() => useProjectsStore.getState().setProjectGroups(REMOTE, []))
    await settle()
    expect(folderDialog()).not.toBeNull()
    guard.expectNoCrash('Open project into another computer group')
  })
})
