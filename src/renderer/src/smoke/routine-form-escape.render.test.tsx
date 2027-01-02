import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newRoutineDraftKey } from '@shared/routine-new-draft'
import type { Schedule } from '@shared/routines'
import { nextRuns, systemTimeZone } from '@shared/schedule'
import type { AgentId } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Toaster } from '@renderer/components/ui/toast'
import { EXAMPLES_OPEN_KEY } from '@renderer/features/routines/example-cards'
import { matchingRoutineExampleId, routineExample } from '@renderer/features/routines/examples'
import { duplicateRoutineDraft } from '@renderer/features/routines/model'
import RoutinePage from '@renderer/features/routines/routine-page'
import { ScheduleField } from '@renderer/features/routines/schedule-field'
import { applyLanguage } from '@renderer/lib/i18n'
import { removeKey } from '@renderer/lib/storage'
import { useBotsStore } from '@renderer/stores/bots'
import { dropFormDrafts } from '@renderer/stores/form-drafts'
import { useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { getNewRoutineDraft, useRoutinesStore } from '@renderer/stores/routines'
import { useSettingsStore } from '@renderer/stores/settings'
import { openRoutine, useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  removeKey(EXAMPLES_OPEN_KEY)
  applyLanguage('en')
  seedStores()
  dropFormDrafts()
  useSettingsStore.setState((s) => ({
    settings: {
      ...s.settings,
      general: { ...s.settings.general, defaultAgent: 'claude-code' as AgentId },
    },
  }))
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  dropFormDrafts()
  removeKey(EXAMPLES_OPEN_KEY)
  guard.restore()
  vi.restoreAllMocks()
})

describe('new routine title Escape cancellation (#11484)', () => {
  const draftKey = newRoutineDraftKey({ fixedHost: undefined, projectPath: '/Users/me/code/app' })

  it('restores the previous name in the input, draft and create request on Escape', async () => {
    const created = useRoutinesStore.getState().byId['r-000000000001']!
    const create = vi.fn().mockResolvedValue(created)
    useRoutinesStore.setState({ create })

    render(
      <TooltipProvider>
        <RoutinePage routineId={null} example={null} projectPath="/Users/me/code/app" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('new routine page')

    const promptInput = screen.getByPlaceholderText('What should the agent do each time?')
    fireEvent.change(promptInput, { target: { value: 'Check build status' } })

    const renameButton = screen.getByRole('button', { name: 'Rename' })
    const nameInput = screen.getByLabelText<HTMLInputElement>('Routine name')

    fireEvent.click(renameButton)
    expect(document.activeElement).toBe(nameInput)
    fireEvent.change(nameInput, { target: { value: 'Original' } })
    fireEvent.keyDown(nameInput, { key: 'Enter' })
    await settle()

    expect(nameInput.value).toBe('Original')
    expect(getNewRoutineDraft(draftKey, undefined)?.name).toBe('Original')

    // Start a second rename and cancel it with Escape.
    fireEvent.click(renameButton)
    expect(document.activeElement).toBe(nameInput)
    fireEvent.change(nameInput, { target: { value: 'Discard me' } })
    expect(nameInput.value).toBe('Discard me')
    fireEvent.keyDown(nameInput, { key: 'Escape' })
    await settle()

    expect(document.activeElement).not.toBe(nameInput)
    expect(nameInput.value).toBe('Original')
    expect(getNewRoutineDraft(draftKey, undefined)?.name).toBe('Original')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create routine' }))
    })
    await settle()

    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]?.[0]).toMatchObject({ name: 'Original' })
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('enabled')
  })

  it('keeps the edited name on blur and uses it as the baseline for a later Escape', async () => {
    render(
      <TooltipProvider>
        <RoutinePage routineId={null} example={null} projectPath="/Users/me/code/app" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const renameButton = screen.getByRole('button', { name: 'Rename' })
    const nameInput = screen.getByLabelText<HTMLInputElement>('Routine name')

    fireEvent.click(renameButton)
    fireEvent.change(nameInput, { target: { value: 'Saved on blur' } })
    fireEvent.blur(nameInput)
    await settle()

    expect(nameInput.value).toBe('Saved on blur')
    expect(getNewRoutineDraft(draftKey, undefined)?.name).toBe('Saved on blur')

    fireEvent.click(renameButton)
    fireEvent.change(nameInput, { target: { value: 'Cancelled edit' } })
    fireEvent.keyDown(nameInput, { key: 'Escape' })
    await settle()

    expect(nameInput.value).toBe('Saved on blur')
    expect(getNewRoutineDraft(draftKey, undefined)?.name).toBe('Saved on blur')
  })

  it('ignores Escape during IME composition', async () => {
    render(
      <TooltipProvider>
        <RoutinePage routineId={null} example={null} projectPath="/Users/me/code/app" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const renameButton = screen.getByRole('button', { name: 'Rename' })
    const nameInput = screen.getByLabelText<HTMLInputElement>('Routine name')

    fireEvent.click(renameButton)
    fireEvent.change(nameInput, { target: { value: 'Original' } })
    fireEvent.keyDown(nameInput, { key: 'Enter' })
    await settle()

    fireEvent.click(renameButton)
    fireEvent.change(nameInput, { target: { value: 'Composing' } })
    fireEvent.keyDown(nameInput, { key: 'Escape', isComposing: true })
    fireEvent.keyDown(nameInput, { key: 'Escape', keyCode: 229 })
    await settle()

    expect(document.activeElement).toBe(nameInput)
    expect(nameInput.value).toBe('Composing')
  })

  it('does not leave a dirty draft when cancelling the first edit on an untouched form', async () => {
    render(
      <TooltipProvider>
        <RoutinePage routineId={null} example={null} projectPath="/Users/me/code/app" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const renameButton = screen.getByRole('button', { name: 'Rename' })
    const nameInput = screen.getByLabelText<HTMLInputElement>('Routine name')

    fireEvent.click(renameButton)
    fireEvent.change(nameInput, { target: { value: 'Temporary' } })
    await settle()
    expect(getNewRoutineDraft(draftKey, undefined)?.name).toBe('Temporary')

    fireEvent.keyDown(nameInput, { key: 'Escape' })
    await settle()

    expect(nameInput.value).toBe('')
    expect(getNewRoutineDraft(draftKey, undefined)).toBeNull()
  })
})

describe('schedule field Escape after invalid time (#11483)', () => {
  it('saves pending weekday changes when Escape restores a valid clock and keeps preview aligned', async () => {
    // Friday 2026-12-25 10:00 UTC: Monday-only next run is Dec 28, adding Saturday moves it to Dec 26.
    const fixedNow = Date.UTC(2026, 11, 25, 10, 0, 0)
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)

    const initial: Schedule = { kind: 'weekly', days: [1], time: '09:00', timeZone: 'UTC' }
    let saved: Schedule = initial
    const onSchedule = vi.fn((next: Schedule) => {
      saved = next
    })

    const { rerender } = render(
      <TooltipProvider>
        <ScheduleField schedule={saved} saved={saved} timeZone="UTC" onSchedule={onSchedule} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const timeInput = screen.getByLabelText<HTMLInputElement>('Time')
    fireEvent.change(timeInput, { target: { value: '24:00' } })
    fireEvent.keyDown(timeInput, { key: 'Enter' })
    await settle()
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(onSchedule).toHaveBeenCalledTimes(0)

    // Select Saturday while time is invalid; save must wait until time is valid again.
    fireEvent.click(screen.getByRole('button', { name: 'Saturday' }))
    await settle()
    expect(onSchedule).toHaveBeenCalledTimes(0)

    // Refocus the time field and press Escape: time reverts to 09:00 and Saturday is saved once.
    fireEvent.focus(timeInput)
    fireEvent.keyDown(timeInput, { key: 'Escape' })
    await settle()

    expect(timeInput.value).toBe('09:00')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(onSchedule).toHaveBeenCalledTimes(1)
    expect(onSchedule).toHaveBeenCalledWith({
      kind: 'weekly',
      days: [1, 6],
      time: '09:00',
      timeZone: 'UTC',
    })

    rerender(
      <TooltipProvider>
        <ScheduleField schedule={saved} saved={saved} timeZone="UTC" onSchedule={onSchedule} />
      </TooltipProvider>,
    )
    await settle()

    const savedNext = nextRuns(saved, fixedNow, { count: 1, timeZone: 'UTC' })[0]!.at
    expect(new Date(savedNext).toISOString()).toBe('2026-12-26T09:00:00.000Z')
    expect(screen.getByRole('button', { name: 'Saturday' }).getAttribute('aria-pressed')).toBe(
      'true',
    )
  })

  it('does not trigger an extra save when Escape cancels an invalid time without other edits', async () => {
    const fixedNow = Date.UTC(2026, 11, 25, 10, 0, 0)
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)

    const saved: Schedule = { kind: 'weekly', days: [1], time: '09:00', timeZone: 'UTC' }
    const onSchedule = vi.fn()

    render(
      <TooltipProvider>
        <ScheduleField schedule={saved} saved={saved} timeZone="UTC" onSchedule={onSchedule} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const timeInput = screen.getByLabelText<HTMLInputElement>('Time')
    fireEvent.change(timeInput, { target: { value: '24:00' } })
    fireEvent.keyDown(timeInput, { key: 'Enter' })
    await settle()
    expect(screen.getByRole('alert')).toBeTruthy()

    fireEvent.focus(timeInput)
    fireEvent.keyDown(timeInput, { key: 'Escape' })
    await settle()

    expect(timeInput.value).toBe('09:00')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(onSchedule).toHaveBeenCalledTimes(0)
  })
})

describe('new routine examples Escape and permission reset', () => {
  it('leaves New routine on Escape while the examples collapsible panel is expanded', async () => {
    act(() => openRoutine(null, { projectPath: '/Users/me/code/app' }))

    render(
      <TooltipProvider>
        <RoutinePage routineId={null} example={null} projectPath="/Users/me/code/app" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('new routine escape with expanded examples')

    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).toBeTruthy()
    expect(useViewStore.getState().main).toMatchObject({ kind: 'routine', routineId: null })

    // Move focus off the prompt textarea onto an example card button, then press Escape.
    const triageButton = screen.getByRole('button', { name: 'Fill from Morning triage' })
    triageButton.focus()
    fireEvent.keyDown(triageButton, { key: 'Escape' })
    await settle()

    expect(useViewStore.getState().main).toEqual({ kind: 'routines' })
  })

  it('resets elevated duplicate permissionMode, allowSubsessions, and readRoots when applying an example', async () => {
    const created = useRoutinesStore.getState().byId['r-000000000001']!
    const create = vi.fn().mockResolvedValue(created)
    useRoutinesStore.setState({ create })

    const duplicate = {
      sourceId: created.id,
      hostId: null,
      draft: {
        name: 'Elevated Copy',
        prompt: 'Run unattended privileged tasks',
        agentId: 'claude-code' as AgentId,
        projectPath: '/Users/me/code/app',
        readRoots: ['/tmp/extra-root'],
        options: [],
        trigger: {
          kind: 'schedule' as const,
          schedule: { kind: 'weekly' as const, days: [1, 2, 3, 4, 5], time: '09:00' },
        },
        scope: { level: 'commands' as const, web: true },
        permissionMode: 'full-access' as const,
        allowSubsessions: true,
        timeLimitMinutes: 30 as const,
        keptRunSessions: 25 as const,
      },
    }

    render(
      <TooltipProvider>
        <RoutinePage routineId={null} example={null} duplicate={duplicate} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('new routine duplicate examples')

    // Examples start collapsed when duplicating an existing routine.
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).toBeNull()

    // Expand examples and apply the Read-only Morning triage template.
    fireEvent.click(screen.getByRole('button', { name: /Start from an example/i }))
    await settle()

    const triageButton = screen.getByRole('button', { name: 'Fill from Morning triage' })
    expect(triageButton.getAttribute('aria-current')).toBeNull()
    fireEvent.click(triageButton)
    await settle()

    expect(triageButton.getAttribute('aria-current')).toBe('true')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create routine' }))
    })
    await settle()

    expect(create).toHaveBeenCalledTimes(1)
    const submitted = create.mock.calls[0]?.[0]
    expect(submitted).toMatchObject({
      name: 'Morning triage',
      scope: { level: 'read', web: false },
    })
    expect(submitted.permissionMode).toBeUndefined()
    expect(submitted.allowSubsessions).toBeUndefined()
    expect(submitted.readRoots).toBeUndefined()
  })

  it('clears stored draft on Undo of an untouched duplicate, preserves later non-template edits, and avoids cross-host readRoots leakage', async () => {
    const remoteHostId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const remoteProjectPath = `kettu-host:${remoteHostId}:/srv/alpha`
    useHostsStore.setState((s) => ({
      status: s.status
        ? {
            ...s.status,
            hosts: [
              ...(s.status.hosts ?? []),
              {
                id: remoteHostId,
                publicKey: `key-${remoteHostId}`,
                name: 'Alpha',
                platform: 'linux',
                version: '0.1.90',
                addresses: [],
                deviceName: 'Alpha',
                addedAt: 1,
                lastOnlineAt: 1,
                removed: false,
                connection: { state: 'online', peer: true },
              },
            ],
          }
        : s.status,
    }))
    useProjectsStore.setState((s) => ({
      projects: [
        ...s.projects,
        {
          path: remoteProjectPath,
          name: 'alpha',
          missing: false,
          lastOpenedAt: 1,
          pinnedAt: null,
          archivedAt: null,
          order: null,
        },
      ],
    }))

    const created = useRoutinesStore.getState().byId['r-000000000001']!
    const create = vi.fn().mockResolvedValue(created)
    useRoutinesStore.setState({ create })

    const duplicate = {
      sourceId: created.id,
      hostId: remoteHostId,
      draft: {
        name: 'Studio Audit (Copy)',
        prompt: 'Inspect studio logs',
        agentId: 'claude-code' as AgentId,
        projectPath: remoteProjectPath,
        readRoots: [`kettu-host:${remoteHostId}:/srv/extra`],
        options: [],
        trigger: {
          kind: 'schedule' as const,
          schedule: { kind: 'weekly' as const, days: [1, 3, 5], time: '09:30' },
        },
        scope: { level: 'edit' as const, web: true },
        permissionMode: 'accept-edits' as const,
        allowSubsessions: true,
        timeLimitMinutes: 30 as const,
        keptRunSessions: 25 as const,
      },
    }
    const dupDraftKey = newRoutineDraftKey({
      fixedHost: undefined,
      duplicateSourceId: duplicate.sourceId,
    })

    const { unmount } = render(
      <TooltipProvider>
        <Toaster />
        <RoutinePage routineId={null} example={null} duplicate={duplicate} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    // Untouched duplicate starts with no persisted draft.
    expect(getNewRoutineDraft(dupDraftKey, undefined)).toBeNull()

    // Expand examples and apply Morning triage -> stores example draft on remote host and shows Undo toast.
    fireEvent.click(screen.getByRole('button', { name: /Start from an example/i }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Fill from Morning triage' }))
    await settle()

    expect(getNewRoutineDraft(dupDraftKey, undefined)).toMatchObject({
      name: 'Morning triage',
      hostId: remoteHostId,
    })

    // Undo on an untouched duplicate restores fields AND removes the stored example draft.
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await settle()

    expect(screen.getByLabelText<HTMLInputElement>('Routine name').value).toBe(
      'Studio Audit (Copy)',
    )
    expect(getNewRoutineDraft(dupDraftKey, undefined)).toBeNull()

    // Apply Morning triage again, switch project to a local path (different host), then Undo:
    // later project change must remain persisted and remote readRoots must not leak onto local host.
    fireEvent.click(screen.getByRole('button', { name: 'Fill from Morning triage' }))
    await settle()

    fireEvent.click(screen.getByRole('combobox', { name: /alpha/i }))
    await settle()
    const localOption = screen.getAllByRole('option').find((el) => el.textContent?.includes('app'))
    expect(localOption).toBeDefined()
    fireEvent.click(localOption!)
    await settle()

    const undoButtons = screen.getAllByRole('button', { name: 'Undo' })
    fireEvent.click(undoButtons[undoButtons.length - 1]!)
    await settle()

    const afterCrossHostUndo = getNewRoutineDraft(dupDraftKey, undefined)
    expect(afterCrossHostUndo).not.toBeNull()
    expect(afterCrossHostUndo?.name).toBe('Studio Audit (Copy)')
    expect(afterCrossHostUndo?.projectPath).toBe('/Users/me/code/app')
    expect(afterCrossHostUndo?.hostId).toBeNull()
    expect(afterCrossHostUndo?.readRoots).toEqual([])

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create routine' }))
    })
    await settle()

    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      name: 'Studio Audit (Copy)',
      projectPath: '/Users/me/code/app',
    })
    expect(create.mock.calls[0]?.[0]?.readRoots).toBeUndefined()
    unmount()
  })

  it('clears invalid schedule input and unmarks Applied when editing an invalid clock, then restores on re-applying without popping a no-op Undo toast or marking a clean seed dirty', async () => {
    const seededDraftKey = newRoutineDraftKey({
      fixedHost: undefined,
      example: 'triage',
      projectPath: '/Users/me/code/app',
    })
    const { unmount } = render(
      <TooltipProvider>
        <Toaster />
        <RoutinePage routineId={null} example="triage" projectPath="/Users/me/code/app" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const triageButton = screen.getByRole('button', { name: 'Fill from Morning triage' })
    expect(triageButton.getAttribute('aria-current')).toBe('true')
    expect(getNewRoutineDraft(seededDraftKey, undefined)).toBeNull()

    // Clicking the already-applied example is a no-op and does not persist a dirty draft.
    fireEvent.click(triageButton)
    await settle()
    expect(getNewRoutineDraft(seededDraftKey, undefined)).toBeNull()

    const timeInput = screen.getByLabelText<HTMLInputElement>('Time')
    fireEvent.change(timeInput, { target: { value: '24:00' } })
    fireEvent.keyDown(timeInput, { key: 'Enter' })
    await settle()

    expect(document.querySelector('.k-problem[role="alert"]')).toBeTruthy()
    expect(triageButton.getAttribute('aria-current')).toBeNull()

    // Re-applying Morning triage resets ScheduleField via scheduleResetSeq, clears the error,
    // keeps the unmodified seed clean, and does not pop a no-op Undo toast.
    fireEvent.click(triageButton)
    await settle()

    expect(document.querySelector('.k-problem[role="alert"]')).toBeNull()
    expect(screen.getByLabelText<HTMLInputElement>('Time').value).toBe('09:00')
    expect(triageButton.getAttribute('aria-current')).toBe('true')
    expect(getNewRoutineDraft(seededDraftKey, undefined)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    unmount()
  })

  it('preserves the original custom Undo snapshot even after an invalid clock edit on an applied example, and guards Undo against double-click re-entry', async () => {
    const { unmount } = render(
      <TooltipProvider>
        <Toaster />
        <RoutinePage routineId={null} example={null} projectPath="/Users/me/code/app" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const promptInput = screen.getByPlaceholderText<HTMLTextAreaElement>(
      'What should the agent do each time?',
    )
    fireEvent.change(promptInput, { target: { value: 'Custom audit prompt' } })
    await settle()

    fireEvent.click(screen.getByRole('button', { name: 'Fill from Morning triage' }))
    await settle()
    expect(screen.getAllByText('Applied “Morning triage”').length).toBeGreaterThan(0)

    // Enter an invalid schedule clock while Morning triage is active, then switch to Nightly test sweep:
    // the original 'Custom audit prompt' snapshot must not be overwritten with Morning triage.
    const timeInput = screen.getByLabelText<HTMLInputElement>('Time')
    fireEvent.change(timeInput, { target: { value: '24:00' } })
    fireEvent.keyDown(timeInput, { key: 'Enter' })
    await settle()
    expect(document.querySelector('.k-problem[role="alert"]')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Fill from Nightly test sweep' }))
    await settle()
    expect(screen.getAllByText('Applied “Nightly test sweep”').length).toBeGreaterThan(0)

    const undoButton = screen.getByRole('button', { name: 'Undo' })
    fireEvent.click(undoButton)
    await settle()
    expect(promptInput.value).toBe('Custom audit prompt')

    // Edit the prompt while the dismissed toast button is still in its exit animation, then click
    // the exiting Undo button again: the sequence guard must ignore the duplicate click.
    fireEvent.change(promptInput, { target: { value: 'Post-undo edit' } })
    fireEvent.click(undoButton)
    await settle()
    expect(promptInput.value).toBe('Post-undo edit')
    unmount()
  })

  it('persists examples collapse state in localStorage across mounts without letting duplicate override it, and invalidates Undo on unmount', async () => {
    const first = render(
      <TooltipProvider>
        <Toaster />
        <RoutinePage routineId={null} example={null} projectPath="/Users/me/code/app" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).toBeTruthy()

    // Collapse the disclosure -> persists false under EXAMPLES_OPEN_KEY.
    fireEvent.click(screen.getByRole('button', { name: /Start from an example/i }))
    await settle()
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).toBeNull()
    first.unmount()

    // Re-mounting a fresh New routine reads the persisted collapsed state.
    const second = render(
      <TooltipProvider>
        <Toaster />
        <RoutinePage routineId={null} example={null} projectPath="/Users/me/code/app" />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).toBeNull()

    // Re-expand and trigger an Undo toast, then unmount RoutinePage while keeping a separate Toaster check:
    fireEvent.click(screen.getByRole('button', { name: /Start from an example/i }))
    await settle()
    const promptInput = screen.getByPlaceholderText('What should the agent do each time?')
    fireEvent.change(promptInput, { target: { value: 'Unmount check' } })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Fill from Morning triage' }))
    await settle()
    const undoBeforeUnmount = screen.getByRole('button', { name: 'Undo' })
    second.unmount()

    // Clicking a reference to the Undo button after unmount does nothing and does not throw.
    expect(() => fireEvent.click(undoBeforeUnmount)).not.toThrow()
  })

  it('matches built-in examples only when anchor phase and permission overrides match', () => {
    const links = routineExample('links')
    expect(
      matchingRoutineExampleId({
        name: links.name,
        prompt: links.prompt,
        schedule: links.schedule,
        scope: links.scope,
        permissionMode: null,
        allowSubsessions: false,
        readRoots: [],
      }),
    ).toBe('links')

    // Shifting every-interval anchor by 60 minutes no longer matches 'links'.
    if (links.schedule.kind === 'every') {
      expect(
        matchingRoutineExampleId({
          name: links.name,
          prompt: links.prompt,
          schedule: { ...links.schedule, from: links.schedule.from + 60 * 60_000 },
          scope: links.scope,
          permissionMode: null,
          allowSubsessions: false,
          readRoots: [],
        }),
      ).toBeNull()
    }

    // Any permission override prevents matching.
    expect(
      matchingRoutineExampleId({
        name: links.name,
        prompt: links.prompt,
        schedule: links.schedule,
        scope: links.scope,
        permissionMode: 'full-access',
        allowSubsessions: false,
        readRoots: [],
      }),
    ).toBeNull()
    expect(
      matchingRoutineExampleId({
        name: links.name,
        prompt: links.prompt,
        schedule: links.schedule,
        scope: links.scope,
        permissionMode: null,
        allowSubsessions: true,
        readRoots: [],
      }),
    ).toBeNull()
    expect(
      matchingRoutineExampleId({
        name: links.name,
        prompt: links.prompt,
        schedule: links.schedule,
        scope: links.scope,
        permissionMode: null,
        allowSubsessions: false,
        readRoots: ['/tmp/extra'],
      }),
    ).toBeNull()

    // Explicit system timeZone still matches, while a different IANA timeZone does not.
    const triage = routineExample('triage')
    if (triage.schedule.kind === 'weekly') {
      const localZone = systemTimeZone()
      const foreignZone = localZone === 'UTC' ? 'America/New_York' : 'UTC'
      expect(
        matchingRoutineExampleId({
          name: triage.name,
          prompt: triage.prompt,
          schedule: { ...triage.schedule, timeZone: localZone },
          scope: triage.scope,
          permissionMode: null,
          allowSubsessions: false,
          readRoots: [],
        }),
      ).toBe('triage')
      expect(
        matchingRoutineExampleId({
          name: triage.name,
          prompt: triage.prompt,
          schedule: { ...triage.schedule, timeZone: foreignZone },
          scope: triage.scope,
          permissionMode: null,
          allowSubsessions: false,
          readRoots: [],
        }),
      ).toBeNull()
    }
  })
})

it.each([false, true])(
  'keeps enabled=%s from the latest copy when restoring a host draft',
  async (enabled) => {
    const source = useRoutinesStore.getState().byId['r-000000000001']!
    const create = vi.fn().mockResolvedValue(source)
    useRoutinesStore.setState({ create })
    const mountCopy = (state: boolean) => {
      const draft = duplicateRoutineDraft({ ...source, enabled: state })
      return render(
        <TooltipProvider>
          <RoutinePage
            routineId={null}
            example={null}
            duplicate={{ sourceId: source.id, hostId: null, draft }}
          />
        </TooltipProvider>,
        guard.rootOptions,
      )
    }
    const previous = mountCopy(!enabled)
    await settle()
    fireEvent.change(screen.getByPlaceholderText('What should the agent do each time?'), {
      target: { value: 'Edited in this scope' },
    })
    await settle()
    previous.unmount()

    // A fresh duplicate opened elsewhere leaves this scope's edits in place.
    mountCopy(enabled)
    await settle()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create routine' }))
    })
    expect(create.mock.calls[0]![0].prompt).toBe('Edited in this scope')
    expect(create.mock.calls[0]![0].enabled).toBe(enabled ? undefined : false)
  },
)

it.each([false, true])('duplicates a routine with enabled=%s', async (enabled) => {
  const source = { ...useRoutinesStore.getState().byId['r-000000000001']!, enabled }
  const create = vi.fn().mockResolvedValue(source)
  useRoutinesStore.setState({ create })
  render(
    <TooltipProvider>
      <RoutinePage
        routineId={null}
        example={null}
        duplicate={{ sourceId: source.id, hostId: null, draft: duplicateRoutineDraft(source) }}
        projectPath={source.projectPath}
      />
    </TooltipProvider>,
    guard.rootOptions,
  )
  await settle()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Create routine' }))
  })
  expect(create).toHaveBeenCalledTimes(1)
  expect(create.mock.calls[0]![0].enabled).toBe(enabled ? undefined : false)
})

describe('a copy of a routine that follows its Bot (#12551)', () => {
  const copyOf = async (bots: 'loading' | 'there' | 'gone', example = false) => {
    const source = useRoutinesStore.getState().byId['r-000000000001']!
    const create = vi.fn().mockResolvedValue(source)
    useRoutinesStore.setState({ create })
    const bot = { ...useBotsStore.getState().byId['release-bot']!, agentId: 'codex' as AgentId }
    useBotsStore.setState({
      byId: bots === 'there' ? { [bot.id]: bot } : {},
      loadedHosts: bots === 'loading' ? {} : { '': true },
      loadingHosts: bots === 'loading' ? { '': true } : {},
    })
    const draft = {
      ...duplicateRoutineDraft(source),
      agentId: 'claude-code' as AgentId,
      projectPath: null,
      botId: bot.id,
      inheritBotAgent: true,
      reportPolicy: 'on_error' as const,
    }
    render(
      <TooltipProvider>
        <RoutinePage
          routineId={null}
          example={null}
          duplicate={{ sourceId: source.id, hostId: null, draft }}
        />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('routine copy')
    if (example) {
      fireEvent.click(screen.getByRole('button', { name: /Start from an example/i }))
      await settle()
      fireEvent.click(screen.getByRole('button', { name: 'Fill from Morning triage' }))
      await settle()
    }
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create routine' }))
    })
    return create.mock.calls[0]?.[0]
  }

  const follow = { inheritBotAgent: true, options: [], reportPolicy: 'on_error' }

  it('sends the follow with the agent of the Bot', async () => {
    expect(await copyOf('there')).toMatchObject({ ...follow, agentId: 'codex' })
  })

  it('sends the follow before the Bots are read', async () => {
    expect(await copyOf('loading')).toMatchObject(follow)
  })

  it('keeps the follow when an example fills in the task', async () => {
    const sent = await copyOf('there', true)
    expect(sent).toMatchObject({ ...follow, name: 'Morning triage', agentId: 'codex' })
  })

  it('does not follow a Bot that is gone', async () => {
    const sent = await copyOf('gone')
    expect(sent).toMatchObject({ agentId: 'claude-code' })
    expect(sent).not.toHaveProperty('inheritBotAgent')
  })
})

it('leaves a run alone when "Stop" gets the second click of a double click (#14298)', async () => {
  const cancelRun = vi.fn().mockResolvedValue(undefined)
  useRoutinesStore.setState({ cancelRun })
  render(
    <TooltipProvider>
      <RoutinePage routineId="r-000000000002" example={null} />
    </TooltipProvider>,
    guard.rootOptions,
  )
  await settle()
  const stop = screen.getByRole('button', { name: 'Stop' })
  await act(async () => fireEvent.click(stop, { detail: 2 }))
  expect(cancelRun).not.toHaveBeenCalled()
  await act(async () => fireEvent.click(stop, { detail: 1 }))
  expect(cancelRun).toHaveBeenCalledTimes(1)
})
