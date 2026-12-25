import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newRoutineDraftKey } from '@shared/routine-new-draft'
import type { AgentId } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import RoutinePage from '@renderer/features/routines/routine-page'
import { applyLanguage } from '@renderer/lib/i18n'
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
