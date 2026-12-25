// New Bot, New routine and New workflow keep what is filled in while another page shows (#10872):
// per computer, until the thing is made or Cancel is pressed, and never over what an entry brings.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS } from '@shared/bots'
import type { AgentId } from '@shared/thread'
import { Root } from '@renderer/app/root'
import { toast as affectToast } from '@renderer/components/affect/toaster'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import {
  dropFormDrafts,
  dropHostFormDrafts,
  keepFormDraft,
  newBotDraftKey,
} from '@renderer/stores/form-drafts'
import { newRoutineDraftKey, newRoutineHostScope } from '@shared/routine-new-draft'
import { DEFAULT_SCHEDULE, DEFAULT_SCOPE, DEFAULT_TIME_LIMIT } from '@shared/routines'
import { setNewRoutineDraft, useRoutinesStore } from '@renderer/stores/routines'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  answerUnsavedGuard,
  getUnsavedGuardSnapshot,
  hasDirtyUnsavedGuard,
} from '@renderer/stores/unsaved-guard'
import {
  goBack,
  openBotEditor,
  openRoutine,
  openRoutines,
  openWorkflowEditor,
  useViewStore,
  type BotPrefillDraft,
} from '@renderer/stores/view'
import { useWorkflowsStore } from '@renderer/stores/workflows'
import { mountGuard, seedStores, settle } from './fixtures'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const STUDIO = 'studio'
const BUILD = 'build'

let guard: ReturnType<typeof mountGuard>

async function go(open: () => void): Promise<void> {
  act(open)
  await settle()
  guard.expectNoCrash('page')
}

const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label)
const fill = (label: string, value: string) => fireEvent.change(field(label), { target: { value } })
const away = () => go(() => openRoutines({ toList: true }))
const press = (name: string) => go(() => fireEvent.click(screen.getByRole('button', { name })))

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  dropFormDrafts()
  useSettingsStore.setState((s) => ({
    settings: {
      ...s.settings,
      general: { ...s.settings.general, defaultAgent: 'claude-code' as AgentId },
      onboarding: { ...s.settings.onboarding, done: true },
    },
  }))
  guard = mountGuard()
  render(<Root />, guard.rootOptions)
  await settle()
})

afterEach(async () => {
  if (getUnsavedGuardSnapshot().pending) await act(() => answerUnsavedGuard('discard'))
  affectToast.dismiss()
  cleanup()
  guard.restore()
  vi.restoreAllMocks()
})

function prefill(name: string): BotPrefillDraft {
  return {
    name,
    handle: 'brought',
    avatar: { kind: 'monogram', color: 'blue' } as unknown as BotPrefillDraft['avatar'],
    agentId: 'codex' as BotPrefillDraft['agentId'],
    model: null,
    effort: null,
    grants: [],
    limits: DEFAULT_BOT_LIMITS,
    roleMarkdown: 'Brought role.',
    proposal: { sessionId: 'running', entryId: 'e1', hostId: null },
  }
}

describe('New Bot', () => {
  it('keeps its fields for Back and for opening it again', async () => {
    await go(() => openBotEditor(null))
    fill('Name', 'Draft Check')
    fill('Role', 'Checks drafts. Every day.')
    await away()
    await go(() => goBack(() => true))
    expect(field('Name').value).toBe('Draft Check')
    expect(field('Role').value).toBe('Checks drafts. Every day.')
    await away()
    await go(() => openBotEditor(null))
    expect(field('Name').value).toBe('Draft Check')
  })

  it('starts empty after Cancel', async () => {
    await go(() => openBotEditor(null))
    fill('Name', 'Draft Check')
    await press('Cancel')
    await go(() => openBotEditor(null))
    expect(field('Name').value).toBe('')
  })

  it('starts empty after the Bot is made, and keeps a failed one', async () => {
    const made = useBotsStore.getState().byId['release-bot']!
    const create = vi.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValueOnce(made)
    useBotsStore.setState({ create })
    await go(() => openBotEditor(null))
    fill('Name', 'Draft Check')
    await press('Create')
    await away()
    await go(() => openBotEditor(null))
    expect(field('Name').value).toBe('Draft Check')
    await press('Create')
    expect(create).toHaveBeenCalledTimes(2)
    await go(() => openBotEditor(null))
    expect(field('Name').value).toBe('')
  })

  it('shows a draft only on the computer it was written for', async () => {
    await go(() => openBotEditor(null, { hostId: STUDIO }))
    fill('Name', 'On Studio')
    await go(() => openBotEditor(null, { hostId: BUILD }))
    expect(field('Name').value).toBe('')
    await go(() => openBotEditor(null))
    expect(field('Name').value).toBe('')
    await go(() => openBotEditor(null, { hostId: STUDIO }))
    expect(field('Name').value).toBe('On Studio')
    await away()
    act(() => dropHostFormDrafts(STUDIO))
    await go(() => openBotEditor(null, { hostId: STUDIO }))
    expect(field('Name').value).toBe('')
  })

  it('takes what an entry brings over a draft, and leaves the plain draft alone', async () => {
    await go(() => openBotEditor(null))
    fill('Name', 'Plain')
    await go(() => openBotEditor(null, { prefill: prefill('Brought') }))
    expect(field('Name').value).toBe('Brought')
    fill('Name', 'Brought, changed')
    await away()
    await go(() => goBack(() => true))
    expect(field('Name').value).toBe('Brought, changed')
    await away()
    await go(() => openBotEditor(null, { prefill: prefill('Brought again') }))
    expect(field('Name').value).toBe('Brought again')
    await go(() => openBotEditor(null))
    expect(field('Name').value).toBe('Plain')
  })

  it('keeps a newer New Bot draft and notifies with Open when a delayed create resolves (#11397)', async () => {
    const firstBot = {
      ...useBotsStore.getState().byId['release-bot']!,
      id: 'bot-first',
      name: 'First Bot',
    }
    const pending = deferred<typeof firstBot>()
    const create = vi.fn().mockReturnValueOnce(pending.promise)
    useBotsStore.setState({ create })

    await go(() => openBotEditor(null))
    fill('Name', 'First Bot')
    fill('Role', 'First role.')
    await press('Create')
    expect(create).toHaveBeenCalledTimes(1)

    // Leave while the first create is in flight, reopen on the same computer and type Second.
    await away()
    await go(() => openBotEditor(null))
    fill('Name', 'Second Bot')
    fill('Role', 'Second role.')

    await act(async () => {
      pending.resolve(firstBot)
    })
    await settle()

    // Stays on the newer form without clearing its draft, and offers a toast with Open.
    expect(useViewStore.getState().main.kind).toBe('bot-edit')
    expect(field('Name').value).toBe('Second Bot')
    expect(field('Role').value).toBe('Second role.')
    expect(screen.getAllByText('Created “First Bot”').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Open' })).toBeTruthy()

    // Leaving and reopening New Bot still restores Second Bot.
    await away()
    await go(() => openBotEditor(null))
    expect(field('Name').value).toBe('Second Bot')
    expect(field('Role').value).toBe('Second role.')
  })

  it('clears the stale Bot draft and stays on the current page when user navigated away (#11397)', async () => {
    const firstBot = {
      ...useBotsStore.getState().byId['release-bot']!,
      id: 'bot-away',
      name: 'Away Bot',
    }
    const pending = deferred<typeof firstBot>()
    const create = vi.fn().mockReturnValueOnce(pending.promise)
    useBotsStore.setState({ create })

    await go(() => openBotEditor(null))
    fill('Name', 'Away Bot')
    fill('Role', 'Away role.')
    await press('Create')
    await away()

    await act(async () => {
      pending.resolve(firstBot)
    })
    await settle()

    expect(useViewStore.getState().main.kind).toBe('routines')
    expect(screen.getAllByText('Created “Away Bot”').length).toBeGreaterThan(0)
    await press('Open')
    expect(useViewStore.getState().main).toMatchObject({ kind: 'bot', botId: 'bot-away' })

    // Reopening New Bot starts empty because the stale Away Bot draft was cleared.
    await go(() => openBotEditor(null))
    expect(field('Name').value).toBe('')
  })

  it('preserves in-place edits made while Bot creation is pending and lets the second submit create a new Bot (#11397)', async () => {
    const firstBot = {
      ...useBotsStore.getState().byId['release-bot']!,
      id: 'bot-one',
      name: 'Inline One',
    }
    const secondBot = {
      ...useBotsStore.getState().byId['release-bot']!,
      id: 'bot-two',
      name: 'Inline Two',
    }
    const pending = deferred<typeof firstBot>()
    const create = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(secondBot)
    useBotsStore.setState({ create })

    await go(() => openBotEditor(null))
    fill('Name', 'Inline One')
    fill('Role', 'First role.')
    await press('Create')

    // Edit in place while the first request is still pending.
    fill('Name', 'Inline Two')
    fill('Role', 'Second role.')

    await act(async () => {
      pending.resolve(firstBot)
    })
    await settle()

    expect(useViewStore.getState().main.kind).toBe('bot-edit')
    expect(field('Name').value).toBe('Inline Two')
    expect(screen.getAllByText('Created “Inline One”').length).toBeGreaterThan(0)

    // Submitting Inline Two creates a distinct second Bot instead of reusing Inline One's flow state.
    await press('Create')
    expect(create).toHaveBeenCalledTimes(2)
    expect(useViewStore.getState().main).toMatchObject({ kind: 'bot', botId: 'bot-two' })
  })

  it('still runs avatar failure recovery and group filing when a delayed Bot create finishes after navigation (#11397)', async () => {
    const firstBot = {
      ...useBotsStore.getState().byId['release-bot']!,
      id: 'bot-followup',
      name: 'Followup Bot',
    }
    const pending = deferred<typeof firstBot>()
    const create = vi.fn().mockReturnValueOnce(pending.promise)
    const uploadAvatar = vi.fn().mockRejectedValueOnce(new Error('upload broke'))
    useBotsStore.setState({ create, uploadAvatar })

    keepFormDraft(newBotDraftKey(null), null, {
      name: 'Followup Bot',
      nameTouched: true,
      handle: 'followup-bot',
      handleTouched: true,
      avatar: { kind: 'image', mimeType: 'image/png' },
      avatarTouched: true,
      upload: {
        mimeType: 'image/png',
        dataBase64: 'AA==',
        previewUrl: 'data:image/png;base64,AA==',
      },
      pendingPack: null,
      role: 'First role.',
      ownDescription: null,
      limits: DEFAULT_BOT_LIMITS,
      grants: [],
      syncMode: 'single_host',
      newLevel: 'commands',
      picked: null,
    })

    await go(() => openBotEditor(null, { groupName: 'Ops' }))
    await press('Create')
    await away()
    await go(() => openBotEditor(null))
    fill('Name', 'Next Bot')

    await act(async () => {
      pending.resolve(firstBot)
    })
    await settle()

    expect(uploadAvatar).toHaveBeenCalledWith('bot-followup', 'image/png', 'AA==')
    expect(screen.getAllByText('Created “Followup Bot”').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Retry upload' })).toBeTruthy()
    expect(useViewStore.getState().main.kind).toBe('bot-edit')
    expect(field('Name').value).toBe('Next Bot')
  })
})

describe('New routine', () => {
  it('keeps its fields when New routine is pressed again, until Cancel', async () => {
    await go(() => openRoutine(null))
    fill('Routine name', 'Nightly')
    await away()
    await press('New routine')
    expect(field('Routine name').value).toBe('Nightly')
    await press('Cancel')
    await press('New routine')
    expect(field('Routine name').value).toBe('')
  })

  it('takes an example anew each time it is chosen', async () => {
    act(() => useRoutinesStore.setState({ byId: {}, order: [] }))
    await away()
    const choose = () => go(() => fireEvent.click(document.querySelector('.k-rex__card')!))
    await choose()
    const own = field('Routine name').value
    expect(own).not.toBe('')
    fill('Routine name', 'Changed')
    await away()
    await go(() => goBack(() => true))
    expect(field('Routine name').value).toBe('Changed')
    await away()
    await choose()
    expect(field('Routine name').value).toBe(own)
  })

  it('keeps a newer New routine draft and preserves drafts on failure when a delayed create resolves (#11397)', async () => {
    const firstRoutine = {
      ...useRoutinesStore.getState().byId['r-000000000001']!,
      id: 'routine-first',
      name: 'First Routine',
    }
    const pending = deferred<typeof firstRoutine>()
    const create = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('nope'))
    const setDelivery = vi.fn().mockResolvedValue(firstRoutine)
    useRoutinesStore.setState({ create, setDelivery })

    const routineKey = newRoutineDraftKey({
      fixedHost: undefined,
      projectPath: '/Users/me/code/app',
    })
    const deliverTo = {
      botId: 'release-bot',
      channelKey: 'telegram',
      chatId: 'chat-1',
      direct: true,
      channelTitle: 'Telegram',
      chatTitle: 'Owner',
    }
    setNewRoutineDraft({
      key: routineKey,
      hostScope: newRoutineHostScope(undefined),
      hostId: null,
      name: 'First Routine',
      prompt: 'First prompt.',
      projectPath: '/Users/me/code/app',
      projectChosen: true,
      agentId: 'claude-code' as AgentId,
      userPickedAgent: true,
      values: {},
      timeLimit: DEFAULT_TIME_LIMIT,
      kept: 100,
      scope: DEFAULT_SCOPE,
      readRoots: [],
      permissionMode: null,
      allowSubsessions: false,
      botId: 'release-bot',
      deliverTo,
      schedule: DEFAULT_SCHEDULE,
    })

    await go(() => openRoutine(null, { projectPath: '/Users/me/code/app' }))
    await press('Create routine')
    expect(create).toHaveBeenCalledTimes(1)

    // Leave while pending, reopen the same New routine form and write Second Routine.
    await away()
    await go(() => openRoutine(null, { projectPath: '/Users/me/code/app' }))
    fill('Routine name', 'Second Routine')
    fireEvent.change(screen.getByPlaceholderText('What should the agent do each time?'), {
      target: { value: 'Second prompt.' },
    })

    await act(async () => {
      pending.resolve(firstRoutine)
    })
    await settle()

    expect(setDelivery).toHaveBeenCalledWith('routine-first', deliverTo)

    expect(useViewStore.getState().main).toMatchObject({ kind: 'routine', routineId: null })
    expect(field('Routine name').value).toBe('Second Routine')
    expect(
      screen.getByPlaceholderText<HTMLTextAreaElement>('What should the agent do each time?').value,
    ).toBe('Second prompt.')
    expect(screen.getAllByText('Created “First Routine”').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Open' })).toBeTruthy()

    // Leaving and reopening New routine still restores Second Routine.
    await away()
    await go(() => openRoutine(null, { projectPath: '/Users/me/code/app' }))
    expect(field('Routine name').value).toBe('Second Routine')
    expect(
      screen.getByPlaceholderText<HTMLTextAreaElement>('What should the agent do each time?').value,
    ).toBe('Second prompt.')

    // A failed create leaves the current draft intact.
    await press('Create routine')
    await away()
    await go(() => openRoutine(null, { projectPath: '/Users/me/code/app' }))
    expect(field('Routine name').value).toBe('Second Routine')
  })

  it('clears the stale routine draft and stays put with an Open toast when user navigated away (#11397)', async () => {
    const firstRoutine = {
      ...useRoutinesStore.getState().byId['r-000000000001']!,
      id: 'routine-away',
      name: 'Away Routine',
    }
    const pending = deferred<typeof firstRoutine>()
    const create = vi.fn().mockReturnValueOnce(pending.promise)
    useRoutinesStore.setState({ create })

    await go(() => openRoutine(null, { projectPath: '/Users/me/code/app' }))
    fill('Routine name', 'Away Routine')
    fireEvent.change(screen.getByPlaceholderText('What should the agent do each time?'), {
      target: { value: 'First prompt.' },
    })
    await press('Create routine')
    await away()

    await act(async () => {
      pending.resolve(firstRoutine)
    })
    await settle()

    expect(useViewStore.getState().main.kind).toBe('routines')
    expect(screen.getAllByText('Created “Away Routine”').length).toBeGreaterThan(0)
    await press('Open')
    expect(useViewStore.getState().main).toMatchObject({
      kind: 'routine',
      routineId: 'routine-away',
    })

    await go(() => openRoutine(null, { projectPath: '/Users/me/code/app' }))
    expect(field('Routine name').value).toBe('')
  })
})

describe('New workflow', () => {
  const ask = () => screen.getByPlaceholderText<HTMLInputElement>(/^Describe how to update/)

  async function rename(from: string, to: string): Promise<void> {
    await go(() => fireEvent.click(screen.getByTitle(from)))
    const input = screen.getByPlaceholderText('Workflow name')
    fireEvent.change(input, { target: { value: to } })
    await go(() => fireEvent.keyDown(input, { key: 'Enter' }))
  }

  it('keeps the edits of each computer without asking, and still warns before closing', async () => {
    await go(() => openWorkflowEditor(null, STUDIO))
    const start = titleShown()
    await rename(start, 'On Studio')
    fireEvent.change(ask(), { target: { value: 'Add a review' } })
    expect(hasDirtyUnsavedGuard()).toBe(true)
    await away()
    expect(getUnsavedGuardSnapshot().pending).toBeNull()
    expect(useViewStore.getState().main.kind).toBe('routines')
    await go(() => openWorkflowEditor(null, null))
    expect(titleShown()).toBe(start)
    expect(ask().value).toBe('')
    await go(() => openWorkflowEditor(null, STUDIO))
    expect(titleShown()).toBe('On Studio')
    expect(ask().value).toBe('Add a review')
    expect(hasDirtyUnsavedGuard()).toBe(true)
  })

  it('starts anew once the workflow is saved', async () => {
    const entry = { id: 'kept', name: 'Kept', approval: 'approved', hash: 'a'.repeat(64) }
    const save = vi.fn().mockResolvedValue({ entry, problems: [] })
    const { agents } = window.kettu
    const { load } = useWorkflowsStore.getState()
    useWorkflowsStore.setState({ load: async () => {} })
    Object.assign(window.kettu, {
      agents: new Proxy(agents, {
        get: (own, key) =>
          key === 'request'
            ? (method: string) =>
                method === 'workflows.save'
                  ? save()
                  : (own.request as (method: string, params: object) => unknown)(method, {})
            : Reflect.get(own, key),
      }),
    })
    try {
      await go(() => openWorkflowEditor(null, null))
      const start = titleShown()
      await rename(start, 'Kept')
      await go(() => fireEvent.click(screen.getByTitle(/^Save (&|and) approve/i)))
      expect(useViewStore.getState().main).toMatchObject({ workflowId: 'kept' })
      await go(() => openWorkflowEditor(null, null))
      expect(titleShown()).toBe(start)
    } finally {
      Object.assign(window.kettu, { agents })
      useWorkflowsStore.setState({ load })
    }
  })
})

/** The name in the workflow editor's bar. */
function titleShown(): string {
  return document.querySelector('button.min-w-14[title] > span.truncate')?.textContent ?? ''
}
