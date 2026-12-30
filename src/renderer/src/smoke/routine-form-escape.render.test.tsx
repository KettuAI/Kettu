import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newRoutineDraftKey } from '@shared/routine-new-draft'
import type { Schedule } from '@shared/routines'
import { nextRuns } from '@shared/schedule'
import type { AgentId } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { duplicateRoutineDraft } from '@renderer/features/routines/model'
import RoutinePage from '@renderer/features/routines/routine-page'
import { ScheduleField } from '@renderer/features/routines/schedule-field'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { dropFormDrafts } from '@renderer/stores/form-drafts'
import { getNewRoutineDraft, useRoutinesStore } from '@renderer/stores/routines'
import { useSettingsStore } from '@renderer/stores/settings'
import { mountGuard, seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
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

describe('a copy of a routine that follows its Bot (#12551)', () => {
  const copyOf = async (bots: 'loading' | 'there' | 'gone') => {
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
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create routine' }))
    })
    return create.mock.calls[0]?.[0]
  }

  it('sends the follow with the agent of the Bot, also before the Bots are read', async () => {
    const follow = { inheritBotAgent: true, options: [], reportPolicy: 'on_error' }
    expect(await copyOf('there')).toMatchObject({ ...follow, agentId: 'codex' })
    cleanup()
    dropFormDrafts()
    expect(await copyOf('loading')).toMatchObject(follow)
  })

  it('does not follow a Bot that is gone', async () => {
    const sent = await copyOf('gone')
    expect(sent).toMatchObject({ agentId: 'claude-code' })
    expect(sent).not.toHaveProperty('inheritBotAgent')
  })
})
