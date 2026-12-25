import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, ProjectGroup } from '@shared/agent-host'
import { MAX_PROJECT_GROUP_NAME, projectGroupCollapseKey } from '@shared/project-groups'
import type { PluginSetting } from '@shared/plugins'
import { DEFAULT_SETTINGS } from '@shared/settings'
import * as toastModule from '@renderer/components/ui/toast'
import { ColorSetting } from '@renderer/features/marketplace/plugin-setting-fields'
import { TrayIconSection } from '@renderer/features/settings/tray-icon-section'
import { GroupNameDialog } from '@renderer/features/sidebar/group-name-dialog'
import { dissolveGroupAndCleanup } from '@renderer/features/sidebar/project-group-actions'
import { applyLanguage } from '@renderer/lib/i18n'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { seedStores } from './fixtures'

MotionGlobalConfig.skipAnimations = true

const initialProjectsState = useProjectsStore.getState()

beforeEach(() => {
  applyLanguage('en')
  seedStores()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useProjectsStore.setState({ ...initialProjectsState, projectGroups: {}, noProjects: {} })
  useViewStore.setState({ collapsedProjects: {} })
})

describe('undo dissolve project group (#11330)', () => {
  it('restores pin timestamp, custom pinned order, group order by neighbors, and skips moved members', async () => {
    const g1: ProjectGroup = { id: 'g1', name: 'First', order: 0, pinnedAt: 100 }
    const g2: ProjectGroup = { id: 'g2', name: 'Second', order: 1, pinnedAt: 200 }
    const g3: ProjectGroup = { id: 'g3', name: 'Third', order: 2 }
    const pA: Project = {
      path: '/work/a',
      name: 'A',
      lastOpenedAt: 10,
      missing: false,
      groupId: 'g1',
    }
    const pB: Project = {
      path: '/work/b',
      name: 'B',
      lastOpenedAt: 20,
      missing: false,
      groupId: 'g1',
    }

    const deleteGroup = vi.fn(async (_hostId: string | null, id: string) => {
      useProjectsStore.setState((s) => ({
        projectGroups: { '': (s.projectGroups[''] ?? []).filter((g) => g.id !== id) },
        projects: s.projects.map((p) => (p.groupId === id ? { ...p, groupId: undefined } : p)),
        noProjects: {
          '': {
            ...s.noProjects['']!,
            pinnedProjectOrder: (s.noProjects['']?.pinnedProjectOrder ?? []).filter(
              (k) => k !== projectGroupCollapseKey(null, id),
            ),
          },
        },
      }))
    })
    const createGroup = vi.fn(async (_hostId: string | null, name: string) => {
      const created: ProjectGroup = { id: 'g1-new', name, order: 99 }
      useProjectsStore.setState((s) => ({
        projectGroups: { '': [...(s.projectGroups[''] ?? []), created] },
      }))
      return created
    })
    const move = vi.fn(async (path: string, _before: string | null, groupId?: string | null) => {
      useProjectsStore.setState((s) => ({
        projects: s.projects.map((p) =>
          p.path === path ? { ...p, groupId: groupId ?? undefined } : p,
        ),
      }))
    })
    const reorderGroups = vi.fn(async () => {})
    const pinGroup = vi.fn(
      async (_hostId: string | null, id: string, pinned: boolean, pinnedAt?: number) => {
        const updated: ProjectGroup = {
          id,
          name: 'First',
          order: 0,
          ...(pinned ? { pinnedAt: pinnedAt ?? 999 } : {}),
        }
        useProjectsStore.setState((s) => ({
          noProjects: {
            '': {
              ...s.noProjects['']!,
              pinnedProjectOrder: [
                ...(s.noProjects['']?.pinnedProjectOrder ?? []),
                projectGroupCollapseKey(null, id),
              ],
            },
          },
        }))
        return updated
      },
    )
    const setPinnedProjectOrder = vi.fn(async () => {})

    useProjectsStore.setState({
      projects: [pA, pB],
      projectGroups: { '': [g1, g2, g3] },
      noProjects: {
        '': {
          pinnedAt: null,
          pinnedProjectOrder: [
            projectGroupCollapseKey(null, 'g1'),
            projectGroupCollapseKey(null, 'g2'),
          ],
        },
      },
      deleteGroup,
      createGroup,
      move,
      reorderGroups,
      pinGroup,
      setPinnedProjectOrder,
    })
    useViewStore.setState({ collapsedProjects: { [projectGroupCollapseKey(null, 'g1')]: true } })

    const toastSpy = vi.spyOn(toastModule, 'toast')
    await dissolveGroupAndCleanup(null, g1)

    // Before clicking Undo, move pB into g2 and reorder remaining groups to [g3, g2].
    useProjectsStore.setState((s) => ({
      projects: s.projects.map((p) => (p.path === '/work/b' ? { ...p, groupId: 'g2' } : p)),
      projectGroups: { '': [g3, g2] },
    }))

    const undo = toastSpy.mock.calls[0]?.[1]?.onClick
    expect(undo).toBeTypeOf('function')
    await act(async () => {
      undo?.(document.createElement('button'))
      await vi.waitFor(() => expect(setPinnedProjectOrder).toHaveBeenCalled())
    })

    expect(move).toHaveBeenCalledTimes(1)
    expect(move).toHaveBeenCalledWith('/work/a', null, 'g1-new')
    expect(reorderGroups).toHaveBeenCalledWith(null, ['g3', 'g1-new', 'g2'])
    expect(pinGroup).toHaveBeenCalledWith(null, 'g1-new', true, 100)
    expect(setPinnedProjectOrder).toHaveBeenCalledWith([
      projectGroupCollapseKey(null, 'g1-new'),
      projectGroupCollapseKey(null, 'g2'),
    ])
    expect(useViewStore.getState().collapsedProjects[projectGroupCollapseKey(null, 'g1-new')]).toBe(
      true,
    )
  })

  it('quietly skips unsupported pin/reorder RPCs on older hosts', async () => {
    const g1: ProjectGroup = { id: 'g1', name: 'Legacy', order: 0, pinnedAt: 50 }
    const g2: ProjectGroup = { id: 'g2', name: 'Other', order: 1 }
    const unknownMethod = Object.assign(new Error('Unknown method'), { code: 'unknown_method' })

    const deleteGroup = vi.fn(async () => {
      useProjectsStore.setState({ projectGroups: { '': [g2] } })
    })
    const createGroup = vi.fn(async (_hostId: string | null, name: string) => {
      const created: ProjectGroup = { id: 'g1-new', name, order: 1 }
      useProjectsStore.setState({ projectGroups: { '': [g2, created] } })
      return created
    })
    const reorderGroups = vi.fn(async () => {
      throw unknownMethod
    })
    const pinGroup = vi.fn(async () => {
      throw unknownMethod
    })

    useProjectsStore.setState({
      projects: [],
      projectGroups: { '': [g1, g2] },
      noProjects: { '': { pinnedAt: null } },
      deleteGroup,
      createGroup,
      reorderGroups,
      pinGroup,
    })

    const toastSpy = vi.spyOn(toastModule, 'toast')
    await dissolveGroupAndCleanup(null, g1)
    const undo = toastSpy.mock.calls.at(-1)?.[1]?.onClick
    toastSpy.mockClear()
    await act(async () => {
      undo?.(document.createElement('button'))
      await vi.waitFor(() => expect(pinGroup).toHaveBeenCalled())
    })
    // No warning toast should appear for unknown_method
    expect(toastSpy).not.toHaveBeenCalled()
  })
})

describe('GroupNameDialog Enter submission and length hint (#11307)', () => {
  it('submits on Enter for valid names, ignores empty/IME/too-long, and shows over-limit error', async () => {
    const onCreate = vi.fn(async () => {})
    const onOpenChange = vi.fn()
    render(
      <GroupNameDialog
        open
        target="local"
        title="New group"
        hint={null}
        placeholder="Group name"
        onOpenChange={onOpenChange}
        onCreate={onCreate}
      />,
    )

    const input = document.querySelector<HTMLInputElement>('#project-group-name-input')!
    const createBtn = [...document.querySelectorAll('button')].find(
      (b) => b.textContent === 'Create',
    )!

    // Empty / whitespace-only: disabled and Enter does not submit
    fireEvent.change(input, { target: { value: '   ' } })
    expect(createBtn.disabled).toBe(true)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onCreate).not.toHaveBeenCalled()

    // Over 100 chars: NOT truncated, shows error hint, disables Create, Enter ignored
    const overLimit = 'a'.repeat(MAX_PROJECT_GROUP_NAME + 5)
    fireEvent.change(input, { target: { value: overLimit } })
    expect(input.value).toBe(overLimit)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(document.body.textContent).toContain(`at most ${MAX_PROJECT_GROUP_NAME} characters`)
    expect(createBtn.disabled).toBe(true)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onCreate).not.toHaveBeenCalled()

    // IME composition Enter does not submit
    fireEvent.change(input, { target: { value: 'Frontend' } })
    expect(createBtn.disabled).toBe(false)
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(onCreate).not.toHaveBeenCalled()

    // Normal Enter submits trimmed name and closes dialog
    fireEvent.keyDown(input, { key: 'Enter' })
    await vi.waitFor(() => expect(onCreate).toHaveBeenCalledWith('Frontend'))
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })
})

describe('Hex color inputs (#11388)', () => {
  it('TrayIconSection lets user type 6 digits without expanding 3 digits, normalizes on Enter/blur, and flags invalid input', async () => {
    const update = vi.fn(async (patch: Partial<typeof DEFAULT_SETTINGS>) => {
      useSettingsStore.setState((s) => ({
        settings: {
          ...s.settings,
          appearance: { ...s.settings.appearance, ...patch.appearance },
        },
      }))
    })
    useSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        general: { ...s.settings.general, trayIcon: true },
        appearance: {
          ...s.settings.appearance,
          trayIconStyle: 'color',
          trayIconColor: '#FA5615',
        },
      },
      update: update as never,
    }))

    render(<TrayIconSection />)
    const hexInput = document.querySelector<HTMLInputElement>('.k-tray-hex-input')!
    const wheel = document.querySelector<HTMLInputElement>('.k-tray-color-wheel')!

    // Typing #123 must NOT expand to #112233 or rewrite input while typing
    fireEvent.change(hexInput, { target: { value: '#123' } })
    expect(hexInput.value).toBe('#123')
    expect(update).not.toHaveBeenCalled()

    // Typing full 6 digits previews live without rewriting input or persisting prematurely
    fireEvent.change(hexInput, { target: { value: '123456' } })
    expect(hexInput.value).toBe('123456')
    expect(wheel.value.toLowerCase()).toBe('#123456')
    expect(update).not.toHaveBeenCalled()

    // Enter normalizes (adds # and uppercases) and persists
    fireEvent.keyDown(hexInput, { key: 'Enter' })
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        appearance: { trayIconStyle: 'color', trayIconColor: '#123456' },
      }),
    )
    expect(hexInput.value).toBe('#123456')

    // 3-digit shorthand expands on blur
    fireEvent.change(hexInput, { target: { value: '#f50' } })
    expect(hexInput.value).toBe('#f50')
    fireEvent.blur(hexInput)
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        appearance: { trayIconStyle: 'color', trayIconColor: '#FF5500' },
      }),
    )
    expect(hexInput.value).toBe('#FF5500')

    // Invalid input reverts on Enter and shows error hint beside input
    fireEvent.change(hexInput, { target: { value: 'zzzzzz' } })
    fireEvent.keyDown(hexInput, { key: 'Enter' })
    expect(hexInput.value).toBe('#FF5500')
    expect(hexInput.getAttribute('aria-invalid')).toBe('true')
    expect(document.querySelector('.k-tray-hex-error')?.textContent).toContain('hex color')
  })

  it('ColorSetting shares the same live-preview, commit normalization, and invalid hint behavior', async () => {
    const onCommit = vi.fn(async () => null)
    const setting: PluginSetting = { key: 'accent', type: 'color', title: 'Accent' }
    render(<ColorSetting setting={setting} value="#3b82f6" onCommit={onCommit} />)

    const textInput = document.querySelector<HTMLInputElement>(
      'input[type="text"], input:not([type])',
    )!
    const wheel = document.querySelector<HTMLInputElement>('input[type="color"]')!

    // Typing 3 digits does not rewrite or save
    fireEvent.change(textInput, { target: { value: '#f50' } })
    expect(textInput.value).toBe('#f50')
    expect(onCommit).not.toHaveBeenCalled()

    // Full 6 digits without # previews on wheel and normalizes on Enter
    fireEvent.change(textInput, { target: { value: '00ffaa' } })
    expect(textInput.value).toBe('00ffaa')
    expect(wheel.value.toLowerCase()).toBe('#00ffaa')
    fireEvent.keyDown(textInput, { key: 'Enter' })
    await vi.waitFor(() => expect(onCommit).toHaveBeenCalledWith('#00ffaa'))

    // 3-digit shorthand expands on Enter
    fireEvent.change(textInput, { target: { value: 'f50' } })
    fireEvent.keyDown(textInput, { key: 'Enter' })
    await vi.waitFor(() => expect(onCommit).toHaveBeenCalledWith('#ff5500'))

    // Invalid input reverts and displays error hint
    fireEvent.change(textInput, { target: { value: 'not-a-color' } })
    fireEvent.blur(textInput)
    expect(textInput.value).toBe('#3b82f6')
    expect(textInput.getAttribute('aria-invalid')).toBe('true')
    expect(document.body.textContent).toContain('hex color')
  })
})
