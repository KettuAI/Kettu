// Render regression tests for #14424: rename fields select all text by default (or the filename
// stem for files) while keeping `scrollLeft = 0` so overflowing names stay visually still.

import { cleanup, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotChat } from '@shared/bots'
import type { TaskSummary } from '@shared/workflow'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BotChatRenameDialog } from '@renderer/features/bots/bot-chat-dialogs'
import { SidebarList } from '@renderer/features/sidebar/app-sidebar'
import { SessionTitleField } from '@renderer/features/sidebar/session-menu'
import { TaskTitleField } from '@renderer/features/tasks/task-menu'
import { applyLanguage } from '@renderer/lib/i18n'
import { selectFileRenameText, selectRenameText } from '@renderer/lib/rename-selection'
import { useSessionsStore } from '@renderer/stores/sessions'
import { mountGuard, seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

beforeEach(async () => {
  await applyLanguage('en')
  seedStores()
  await settle()
})

afterEach(() => {
  cleanup()
})

describe('rename default selection (#14424)', () => {
  it('selects all text in SessionTitleField on mount and keeps scrollLeft at 0', async () => {
    const summary = Object.values(useSessionsStore.getState().byId).find((s) => s.title)!
    const guard = mountGuard()
    const { container } = render(
      <SessionTitleField summary={summary} onDone={() => {}} />,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('SessionTitleField')

    const input = container.querySelector('input')!
    expect(input).not.toBeNull()
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe(input.value.length)
    expect(input.selectionDirection).toBe('backward')
    expect(input.scrollLeft).toBe(0)
  })

  it('selects all text when double-clicking or pressing F2 on a sidebar session row', async () => {
    const guard = mountGuard()
    const { container } = render(
      <TooltipProvider>
        <SidebarList />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('SidebarList double-click rename')

    const row = container.querySelector<HTMLElement>('[data-sidebar-row][data-session-id]')!
    expect(row).not.toBeNull()
    const sessionId = row.dataset['sessionId']!
    const expectedTitle = useSessionsStore.getState().byId[sessionId]!.title!

    fireEvent.doubleClick(row)
    await settle()
    const dblInput = container.querySelector<HTMLInputElement>('.ui-as-chat-row__rename input')!
    expect(dblInput).not.toBeNull()
    expect(dblInput.value).toBe(expectedTitle)
    expect(dblInput.selectionStart).toBe(0)
    expect(dblInput.selectionEnd).toBe(expectedTitle.length)
    expect(dblInput.selectionDirection).toBe('backward')
    expect(dblInput.scrollLeft).toBe(0)

    fireEvent.keyDown(dblInput, { key: 'Escape' })
    await settle()

    const restoredRow = container.querySelector<HTMLElement>(
      `[data-sidebar-row][data-session-id="${sessionId}"]`,
    )!
    expect(restoredRow).not.toBeNull()
    fireEvent.keyDown(restoredRow, { key: 'F2' })
    await settle()
    const f2Input = container.querySelector<HTMLInputElement>('.ui-as-chat-row__rename input')!
    expect(f2Input).not.toBeNull()
    expect(f2Input.selectionStart).toBe(0)
    expect(f2Input.selectionEnd).toBe(expectedTitle.length)
    expect(f2Input.selectionDirection).toBe('backward')
    expect(f2Input.scrollLeft).toBe(0)
  })

  it('selects all text in TaskTitleField on mount', async () => {
    const task: TaskSummary = {
      id: 'task-rename',
      projectPath: '/Users/me/code/app',
      title: 'Refactor sidebar rename selection',
      workflowId: 'wf-1',
      workflowName: 'Standard',
      workflowShortName: 'Std',
      status: 'running',
      end: null,
      at: 0,
      needsYou: false,
      needKinds: [],
      error: false,
      running: true,
      branch: null,
      worktreePath: null,
      agents: ['claude-code'],
      pinnedAt: null,
      archivedAt: null,
      unread: false,
      createdAt: 1_770_000_000_000,
      updatedAt: 1_770_000_000_000,
      endedAt: null,
      from: null,
      sendBackLimit: 3,
      steps: [],
      edges: [],
    }
    const guard = mountGuard()
    const { container } = render(
      <TaskTitleField task={task} onDone={() => {}} />,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('TaskTitleField')

    const input = container.querySelector('input')!
    expect(input).not.toBeNull()
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe(task.title.length)
    expect(input.selectionDirection).toBe('backward')
    expect(input.scrollLeft).toBe(0)
  })

  it('selects all text once when BotChatRenameDialog opens and resets after close', async () => {
    const target: BotChat = {
      id: 'chat-1',
      kind: 'user',
      title: 'Release notes draft',
      sessionId: 's-chat-1',
      createdAt: 1,
      updatedAt: 1,
      archived: false,
    }
    const guard = mountGuard()
    const { rerender } = render(
      <BotChatRenameDialog
        target={target}
        initialTitle={target.title}
        onClose={() => {}}
        onSave={async () => true}
      />,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('BotChatRenameDialog')

    const input = document.querySelector<HTMLInputElement>('input[maxlength="120"]')!
    expect(input).not.toBeNull()
    fireEvent.focus(input)
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe(target.title.length)

    // Mid-edit blur/refocus should keep the user's caret instead of wiping selection again.
    input.setSelectionRange(3, 3)
    fireEvent.blur(input)
    fireEvent.focus(input)
    expect(input.selectionStart).toBe(3)
    expect(input.selectionEnd).toBe(3)

    // Closing and reopening for the same chat selects all again.
    rerender(
      <BotChatRenameDialog
        target={null}
        initialTitle=""
        onClose={() => {}}
        onSave={async () => true}
      />,
    )
    await settle()
    rerender(
      <BotChatRenameDialog
        target={target}
        initialTitle={target.title}
        onClose={() => {}}
        onSave={async () => true}
      />,
    )
    await settle()
    const reopened = document.querySelector<HTMLInputElement>('input[maxlength="120"]')!
    expect(reopened).not.toBeNull()
    fireEvent.focus(reopened)
    expect(reopened.selectionStart).toBe(0)
    expect(reopened.selectionEnd).toBe(target.title.length)
  })

  it('selects full text for names and stem-only for non-dotfile files', () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    try {
      input.value = 'A very long session title that overflows'
      input.scrollLeft = 48
      selectRenameText(input)
      expect(input.selectionStart).toBe(0)
      expect(input.selectionEnd).toBe(input.value.length)
      expect(input.selectionDirection).toBe('backward')
      expect(input.scrollLeft).toBe(0)

      input.value = 'report.final.md'
      selectFileRenameText(input, false)
      expect(input.selectionStart).toBe(0)
      expect(input.selectionEnd).toBe('report.final'.length)

      input.value = '.env'
      selectFileRenameText(input, false)
      expect(input.selectionStart).toBe(0)
      expect(input.selectionEnd).toBe('.env'.length)

      input.value = 'v1.2.3'
      selectFileRenameText(input, true)
      expect(input.selectionStart).toBe(0)
      expect(input.selectionEnd).toBe('v1.2.3'.length)
    } finally {
      input.remove()
    }
  })
})
