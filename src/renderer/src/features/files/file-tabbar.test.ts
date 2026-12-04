import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FolderOpenIcon } from '@hugeicons/core-free-icons'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileDocTab } from '@renderer/stores/view'

const {
  autoSaveFileMock,
  selectFileTabMock,
  capturedPanelButtons,
  capturedTabButtons,
  capturedPaneIcons,
} = vi.hoisted(() => ({
  autoSaveFileMock: vi.fn<() => Promise<boolean>>(async () => true),
  selectFileTabMock: vi.fn(),
  capturedPanelButtons: [] as Array<{
    label: string
    pressed?: boolean
    onClick: () => void
  }>,
  capturedTabButtons: [] as Array<{
    title?: string
    selected?: boolean
    onClick?: () => void
  }>,
  capturedPaneIcons: [] as unknown[],
}))

function collectTabButtons(node: ReactNode): void {
  if (Array.isArray(node)) {
    for (const child of node) collectTabButtons(child)
    return
  }
  if (!isValidElement<Record<string, unknown>>(node)) return
  const el = node as ReactElement<Record<string, unknown>>
  if (el.type === 'button' && el.props.role === 'tab') {
    capturedTabButtons.push({
      title: typeof el.props.title === 'string' ? el.props.title : undefined,
      selected: Boolean(el.props['aria-selected']),
      onClick:
        typeof el.props.onClick === 'function' ? (el.props.onClick as () => void) : undefined,
    })
  }
  if (el.props.children) collectTabButtons(el.props.children as ReactNode)
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@dnd-kit/react', () => ({
  DragDropProvider: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DragOverlay: () => null,
  KeyboardSensor: {
    defaults: { keyboardCodes: {} },
    configure: () => ({}),
  },
  PointerSensor: {
    defaults: { activationConstraints: [] },
    configure: () => ({}),
  },
}))

vi.mock('@dnd-kit/react/sortable', () => ({
  isSortable: () => false,
  useSortable: () => ({
    ref: () => undefined,
    handleRef: () => undefined,
    isDragging: false,
  }),
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => null,
}))

vi.mock('@renderer/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  ContextMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  ContextMenuItem: ({ children }: { children?: ReactNode }) =>
    createElement('button', { type: 'button' }, children),
  ContextMenuSeparator: () => null,
  ContextMenuTrigger: ({ children, className }: { children?: ReactNode; className?: string }) => {
    collectTabButtons(children)
    return createElement('div', { className }, children)
  },
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/features/shell/panel-button', () => ({
  PaneIcon: ({ icon }: { icon: unknown }) => {
    capturedPaneIcons.push(icon)
    return createElement('span', { 'data-pane-icon': '' })
  },
  PanelButton: ({
    label,
    pressed,
    onClick,
    children,
  }: {
    label: string
    pressed?: boolean
    onClick: () => void
    children?: ReactNode
  }) => {
    capturedPanelButtons.push({ label, pressed, onClick })
    return createElement(
      'button',
      {
        type: 'button',
        'aria-label': label,
        'aria-pressed': pressed,
        className: 'kp-tool',
        onClick,
      },
      children,
    )
  },
}))

vi.mock('@renderer/lib/host-paths', () => ({
  hostOfPath: () => null,
}))

vi.mock('@renderer/stores/agents', () => ({
  agentName: () => 'Agent',
}))

vi.mock('@renderer/stores/files', () => ({
  asksBeforeClose: () => false,
  autoSaveFile: autoSaveFileMock,
  closeFileTab: vi.fn(),
  closeFileTabs: vi.fn(),
  useFilesStore: Object.assign(
    (selector: (state: { open: Record<string, never[]> }) => unknown) => selector({ open: {} }),
    { getState: () => ({ open: {} }) },
  ),
}))

vi.mock('@renderer/stores/file-reviews', () => ({
  useFileReviews: () => [],
}))

vi.mock('@renderer/stores/view', () => ({
  docKey: (tab: FileDocTab) => `file:${tab.id}`,
  keepDoc: vi.fn(),
  moveFileTab: vi.fn(),
  panelSession: () => 'sess-1',
  selectFileTab: selectFileTabMock,
}))

vi.mock('./file-drag', () => ({
  finishFileComposerDrag: () => false,
  moveFileComposerDrag: vi.fn(),
  startFileComposerDrag: vi.fn(),
}))

vi.mock('./file-hover-anchor', () => ({
  useAnchoredFileHover: () => ({
    target: null,
    enter: vi.fn(),
    leave: vi.fn(),
    clear: vi.fn(),
    popupHandlers: { onPointerEnter: vi.fn(), onPointerLeave: vi.fn() },
  }),
}))

vi.mock('./file-hover-popover', () => ({
  AnchoredFileHoverPopover: () => null,
}))

vi.mock('./file-type-icon', () => ({
  FileTypeIcon: () => createElement('span', { 'data-file-icon': '' }),
}))

vi.mock('./mention-lines', () => ({
  mentionPaths: vi.fn(),
  useComposerTarget: () => null,
}))

vi.mock('./operations', () => ({
  copyPaths: vi.fn(),
}))

import { FileTabBar } from './file-tabbar'

function renderTabBar(
  props: {
    tabs?: readonly FileDocTab[]
    activePath?: string | null
    railOpen?: boolean
  } = {},
) {
  const onToggleRail = vi.fn<() => void>()
  const onSelectTab = vi.fn<() => void>()
  const html = renderToStaticMarkup(
    createElement(FileTabBar, {
      panel: 'sess-1',
      projectPath: '/workspace',
      tabs: props.tabs ?? [
        { kind: 'file', id: 'src/a.ts', preview: false },
        { kind: 'file', id: 'src/b.ts', preview: false },
      ],
      activePath: props.activePath !== undefined ? props.activePath : 'src/a.ts',
      railOpen: props.railOpen ?? false,
      onToggleRail,
      onSelectTab,
    }),
  )
  return { html, onToggleRail, onSelectTab }
}

describe('FileTabBar', () => {
  beforeEach(() => {
    autoSaveFileMock.mockClear()
    selectFileTabMock.mockClear()
    capturedPanelButtons.length = 0
    capturedTabButtons.length = 0
    capturedPaneIcons.length = 0
  })

  it('renders the fixed right-side rail toggle with FolderOpenIcon and tracks railOpen state', () => {
    const collapsed = renderTabBar({ railOpen: false })
    expect(collapsed.html).toContain('class="kp-ftabs__tools"')
    expect(collapsed.html).toContain('aria-label="files:rail.show"')
    expect(collapsed.html).toContain('aria-pressed="false"')
    expect(capturedPaneIcons).toContain(FolderOpenIcon)
    expect(capturedPanelButtons).toHaveLength(1)
    expect(capturedPanelButtons[0]?.pressed).toBe(false)

    capturedPanelButtons[0]?.onClick()
    expect(collapsed.onToggleRail).toHaveBeenCalledTimes(1)

    capturedPanelButtons.length = 0
    capturedPaneIcons.length = 0

    const expanded = renderTabBar({ railOpen: true })
    expect(expanded.html).toContain('aria-label="files:rail.hide"')
    expect(expanded.html).toContain('aria-pressed="true"')
    expect(capturedPaneIcons).toContain(FolderOpenIcon)
    expect(capturedPanelButtons[0]?.pressed).toBe(true)
  })

  it('selects the tab, auto-saves the previously active file, and invokes onSelectTab', () => {
    const { onSelectTab } = renderTabBar({ activePath: 'src/a.ts', railOpen: true })
    expect(capturedTabButtons).toHaveLength(2)

    const inactiveTab = capturedTabButtons.find((tab) => tab.title === 'src/b.ts')
    expect(inactiveTab?.selected).toBe(false)
    inactiveTab?.onClick?.()

    expect(autoSaveFileMock).toHaveBeenCalledWith('/workspace', 'src/a.ts')
    expect(selectFileTabMock).toHaveBeenCalledWith('sess-1', 'file:src/b.ts')
    expect(onSelectTab).toHaveBeenCalledTimes(1)

    autoSaveFileMock.mockClear()
    selectFileTabMock.mockClear()
    onSelectTab.mockClear()

    // Clicking the already active tab still notifies onSelectTab so a narrow drawer can dismiss.
    const activeTab = capturedTabButtons.find((tab) => tab.title === 'src/a.ts')
    expect(activeTab?.selected).toBe(true)
    activeTab?.onClick?.()

    expect(autoSaveFileMock).not.toHaveBeenCalled()
    expect(selectFileTabMock).toHaveBeenCalledWith('sess-1', 'file:src/a.ts')
    expect(onSelectTab).toHaveBeenCalledTimes(1)
  })
})
