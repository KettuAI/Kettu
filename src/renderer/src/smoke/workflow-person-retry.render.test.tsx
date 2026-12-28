// Regression tests for #13010: prefilling pending retry userInput (text and attachments) in
// PersonCard so the user can review, edit, or explicitly clear it before choosing a branch.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TaskView } from '@shared/workflow'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { StepNeedCards } from '@renderer/features/tasks/needs'
import { applyLanguage } from '@renderer/lib/i18n'
import { useTasksStore } from '@renderer/stores/tasks'
import { seedStores, settle } from './fixtures'

let calls: { method: string; params: unknown }[] = []

function makeRetriedManualTaskView(options?: {
  text?: string | null
  attachments?: { kind: 'file' | 'image'; name: string; path?: string; attachmentId?: string }[]
}): TaskView {
  const text = options?.text === undefined ? 'Use a blue header with white text.' : options.text
  const attachments = options?.attachments ?? [
    { kind: 'file', name: 'spec.md', path: '/durable/spec.md', attachmentId: 'att-retry-1' },
  ]
  return {
    id: 't-13010',
    projectPath: '/Users/me/code/app',
    title: 'Brief task',
    workflowId: 'wf-brief',
    workflowName: 'Brief and work',
    status: 'running',
    end: null,
    workflow: {
      format: 2,
      name: 'Brief and work',
      steps: [
        {
          id: 'brief',
          name: 'Brief',
          mode: 'input',
          by: 'you',
          prompt: 'Provide brief instructions.',
          handIn: 'note',
          youReview: false,
          hint: null,
          reviewOf: [],
          tools: {},
          input: { required: false, allowAttachments: true },
          outcomes: [
            { name: 'Continue', to: ['work'] },
            { name: 'Skip', end: 'done' },
          ],
        },
        {
          id: 'work',
          name: 'Work',
          mode: 'auto',
          by: 'agent',
          prompt: 'Do work.',
          handIn: 'note',
          youReview: false,
          hint: null,
          reviewOf: [],
          tools: {},
          outcomes: [{ name: 'Done', end: 'done' }],
        },
      ],
    },
    steps: [
      { id: 'brief', name: 'Brief', state: 'needs_you' },
      { id: 'work', name: 'Work', state: 'pending' },
    ],
    rounds: [
      {
        id: 'round-2',
        stepId: 'brief',
        n: 2,
        state: 'person',
        by: null,
        pickedBy: 'auto',
        reason: null,
        sessionId: null,
        branch: null,
        queuedAt: 1,
        startedAt: 1,
        endedAt: null,
        outcome: null,
        note: null,
        document: null,
        sentBack: null,
        stuck: null,
        asking: false,
        merge: null,
        userInput: {
          text,
          at: 1,
          ...(attachments.length > 0 ? { attachments } : {}),
        },
      },
    ],
    needs: [{ kind: 'person', stepId: 'brief', roundId: 'round-2' }],
    notes: [],
    createdAt: 1,
    updatedAt: 1,
  } as unknown as TaskView
}

beforeEach(() => {
  applyLanguage('en')
  calls = []
  const api = window.kettu as unknown as Record<string, unknown>
  const request = (method: string, params: unknown): Promise<unknown> => {
    calls.push({ method, params })
    if (method === 'tasks.triggerInput') {
      return Promise.resolve({ ...makeRetriedManualTaskView(), needs: [] })
    }
    return Promise.resolve({})
  }
  api.agents = new Proxy({} as Record<PropertyKey, unknown>, {
    get: (_target, key) => (key === 'request' ? request : () => () => {}),
  })
  seedStores()
  useTasksStore.setState({ needDrafts: {}, views: {}, summaries: {}, hosts: {} })
})

afterEach(() => {
  cleanup()
  useTasksStore.setState({ needDrafts: {}, views: {}, summaries: {}, hosts: {} })
})

describe('#13010 PersonCard prefills pending retry input for review, edit, or explicit clear', () => {
  it('prefills retry text and attachment chip and submits them when choosing a branch', async () => {
    const view = makeRetriedManualTaskView()
    render(
      <TooltipProvider>
        <StepNeedCards view={view} stepId="brief" />
      </TooltipProvider>,
    )
    await settle()

    const textbox = screen.getByRole<HTMLTextAreaElement>('textbox')
    expect(textbox.value).toBe('Use a blue header with white text.')
    expect(screen.getByText('spec.md')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    })
    await waitFor(() =>
      expect(calls.some((call) => call.method === 'tasks.triggerInput')).toBe(true),
    )

    expect(calls.find((c) => c.method === 'tasks.triggerInput')?.params).toMatchObject({
      taskId: 't-13010',
      stepId: 'brief',
      roundId: 'round-2',
      outcome: 'Continue',
      text: 'Use a blue header with white text.',
      attachments: [
        { kind: 'file', name: 'spec.md', path: '/durable/spec.md', attachmentId: 'att-retry-1' },
      ],
    })
  })

  it('lets the user explicitly clear prefilled text and remove preserved attachment without re-prefilling or calling attachments.remove', async () => {
    const view = makeRetriedManualTaskView()
    const rendered = render(
      <TooltipProvider>
        <StepNeedCards view={view} stepId="brief" />
      </TooltipProvider>,
    )
    await settle()

    const textbox = screen.getByRole<HTMLTextAreaElement>('textbox')
    fireEvent.change(textbox, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Remove attachment' }))
    await settle()

    // Re-rendering the same round must NOT re-prefill the explicitly cleared text/attachment.
    rendered.rerender(
      <TooltipProvider>
        <StepNeedCards view={makeRetriedManualTaskView()} stepId="brief" />
      </TooltipProvider>,
    )
    await settle()
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('')
    expect(screen.queryByText('spec.md')).toBeNull()
    expect(calls.filter((c) => c.method === 'attachments.remove')).toHaveLength(0)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    })
    await waitFor(() =>
      expect(calls.some((call) => call.method === 'tasks.triggerInput')).toBe(true),
    )

    expect(calls.find((c) => c.method === 'tasks.triggerInput')?.params).toMatchObject({
      taskId: 't-13010',
      stepId: 'brief',
      roundId: 'round-2',
      outcome: 'Continue',
      text: '',
      attachments: [],
    })
  })
})
