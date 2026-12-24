// New Bot, New routine and New workflow keep what is filled in while another page shows (#10872):
// per computer, until the thing is made or Cancel is pressed, and never over what an entry brings.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS } from '@shared/bots'
import { Root } from '@renderer/app/root'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { dropFormDrafts, dropHostFormDrafts } from '@renderer/stores/form-drafts'
import { useRoutinesStore } from '@renderer/stores/routines'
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
    settings: { ...s.settings, onboarding: { ...s.settings.onboarding, done: true } },
  }))
  guard = mountGuard()
  render(<Root />, guard.rootOptions)
  await settle()
})

afterEach(async () => {
  if (getUnsavedGuardSnapshot().pending) await act(() => answerUnsavedGuard('discard'))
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
