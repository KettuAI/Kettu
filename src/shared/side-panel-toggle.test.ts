import { describe, expect, it } from 'vitest'
import {
  resolveSessionSidePanelTarget,
  resolveSidePanelToggleAction,
  type SidePanelToggleInput,
  type SidePanelToggleTarget,
} from './side-panel-toggle'

function makeInput(overrides: Partial<SidePanelToggleInput> = {}): SidePanelToggleInput {
  return {
    settingsOpen: false,
    mainKind: 'session',
    focusedSidePanelKey: null,
    sidePanelTarget: null,
    focusedPaneTarget: { panel: 'sess-1', projectPath: '/work/app' },
    taskTarget: null,
    visiblePaneFor: () => undefined,
    sessionIdFor: (panel) => (panel.startsWith('new:') || panel.startsWith('task:') ? null : panel),
    ...overrides,
  }
}

describe('resolveSidePanelToggleAction (#6440)', () => {
  it('opens the focused pane side panel when closed and closes it when visible', () => {
    expect(resolveSidePanelToggleAction(makeInput())).toEqual({
      kind: 'open',
      panel: 'sess-1',
      projectPath: '/work/app',
    })

    expect(
      resolveSidePanelToggleAction(
        makeInput({
          visiblePaneFor: () => 'files',
        }),
      ),
    ).toEqual({
      kind: 'close',
      panel: 'sess-1',
      dismissSwarmSessionId: null,
    })
  })

  it('records Swarm session dismissal when closing a visible Swarm side pane', () => {
    expect(
      resolveSidePanelToggleAction(
        makeInput({
          visiblePaneFor: () => 'swarm',
        }),
      ),
    ).toEqual({
      kind: 'close',
      panel: 'sess-1',
      dismissSwarmSessionId: 'sess-1',
    })
  })

  it('prefers the side panel holding focus over the focused split pane (matching resolveTerminalPanel)', () => {
    const retained: SidePanelToggleTarget = { panel: 'sess-left', projectPath: '/work/left' }
    const focused: SidePanelToggleTarget = { panel: 'sess-right', projectPath: '/work/right' }

    expect(
      resolveSidePanelToggleAction(
        makeInput({
          focusedSidePanelKey: 'sess-left',
          sidePanelTarget: retained,
          focusedPaneTarget: focused,
          visiblePaneFor: ({ panel }) => (panel === 'sess-left' ? 'files' : undefined),
        }),
      ),
    ).toEqual({
      kind: 'close',
      panel: 'sess-left',
      dismissSwarmSessionId: null,
    })

    // Falls back to the focused pane when focus is not inside a side panel.
    expect(
      resolveSidePanelToggleAction(
        makeInput({
          focusedSidePanelKey: null,
          sidePanelTarget: null,
          focusedPaneTarget: focused,
          visiblePaneFor: ({ panel }) => (panel === 'sess-left' ? 'files' : undefined),
        }),
      ),
    ).toEqual({
      kind: 'open',
      panel: 'sess-right',
      projectPath: '/work/right',
    })
  })

  it('supports New session views with or without a project folder', () => {
    expect(
      resolveSidePanelToggleAction(
        makeInput({
          mainKind: 'new',
          focusedPaneTarget: { panel: 'new-no-project:local', projectPath: null },
        }),
      ),
    ).toEqual({
      kind: 'open',
      panel: 'new-no-project:local',
      projectPath: null,
    })

    expect(
      resolveSidePanelToggleAction(
        makeInput({
          mainKind: 'new',
          focusedPaneTarget: { panel: 'new:/work/app', projectPath: '/work/app' },
          visiblePaneFor: () => 'surfaces',
        }),
      ),
    ).toEqual({
      kind: 'close',
      panel: 'new:/work/app',
      dismissSwarmSessionId: null,
    })
  })

  it('supports task views only when the task has a working folder', () => {
    expect(
      resolveSidePanelToggleAction(
        makeInput({
          mainKind: 'task',
          focusedPaneTarget: null,
          taskTarget: { panel: 'task:t-1', projectPath: '/work/app' },
        }),
      ),
    ).toEqual({
      kind: 'open',
      panel: 'task:t-1',
      projectPath: '/work/app',
    })

    expect(
      resolveSidePanelToggleAction(
        makeInput({
          mainKind: 'task',
          focusedPaneTarget: null,
          taskTarget: null,
        }),
      ),
    ).toEqual({ kind: 'noop' })
  })

  it('is a no-op while Settings is open or on pages without a side panel', () => {
    expect(resolveSidePanelToggleAction(makeInput({ settingsOpen: true }))).toEqual({
      kind: 'noop',
    })

    for (const mainKind of [
      'overview',
      'usage',
      'routines',
      'routine',
      'bot',
      'bot-edit',
      'artifacts',
      'artifact',
      'marketplace',
      'workflow-editor',
      'remote-desktop-hub',
      'remote-desktop',
      'launch',
    ]) {
      expect(resolveSidePanelToggleAction(makeInput({ mainKind }))).toEqual({ kind: 'noop' })
    }
  })

  it('treats hidden panes (such as bottom-docked terminal or floating board) as closed and reopens', () => {
    expect(
      resolveSidePanelToggleAction(
        makeInput({
          visiblePaneFor: () => undefined,
        }),
      ),
    ).toEqual({
      kind: 'open',
      panel: 'sess-1',
      projectPath: '/work/app',
    })
  })
})

describe('resolveSessionSidePanelTarget', () => {
  it('routes embedded task conversations to the mounted task side panel when a folder exists', () => {
    expect(
      resolveSessionSidePanelTarget({
        mainKind: 'task',
        mainTaskId: 'task-42',
        taskHasSidePanel: true,
        sessionId: 'step-session-1',
        isBotPanel: false,
      }),
    ).toBe('task:task-42')
  })

  it('falls back to full-page (null) on folderless task pages without a mounted side panel', () => {
    expect(
      resolveSessionSidePanelTarget({
        mainKind: 'task',
        mainTaskId: 'task-42',
        taskHasSidePanel: false,
        sessionId: 'step-session-1',
        isBotPanel: false,
      }),
    ).toBeNull()
    expect(
      resolveSessionSidePanelTarget({
        mainKind: 'task',
        mainTaskId: null,
        taskHasSidePanel: true,
        sessionId: 'step-session-1',
        isBotPanel: false,
      }),
    ).toBeNull()
  })

  it('targets the session panel on regular session views and returns null for bot or empty sessions', () => {
    expect(
      resolveSessionSidePanelTarget({
        mainKind: 'session',
        mainTaskId: null,
        taskHasSidePanel: false,
        sessionId: 'sess-1',
        isBotPanel: false,
      }),
    ).toBe('sess-1')
    expect(
      resolveSessionSidePanelTarget({
        mainKind: 'bot',
        mainTaskId: null,
        taskHasSidePanel: false,
        sessionId: 'sess-1',
        isBotPanel: false,
      }),
    ).toBeNull()
    expect(
      resolveSessionSidePanelTarget({
        mainKind: 'session',
        mainTaskId: null,
        taskHasSidePanel: false,
        sessionId: 'sess-bot',
        isBotPanel: true,
      }),
    ).toBeNull()
    expect(
      resolveSessionSidePanelTarget({
        mainKind: 'session',
        mainTaskId: null,
        taskHasSidePanel: false,
        sessionId: null,
        isBotPanel: false,
      }),
    ).toBeNull()
  })
})
