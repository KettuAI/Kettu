import { describe, expect, it } from 'vitest'
import {
  canSaveStashedPromptText,
  canTriggerPromptStashPanelShortcut,
  filterStashedPrompts,
  formatPromptStashBadgeCount,
  isLongStashedPrompt,
  isPromptStashPanelShortcutEvent,
  matchesStashedPromptQuery,
  PROMPT_STASH_PANEL_SHORTCUT,
  PROMPT_STASH_SHORTCUT,
  PROMPT_STASH_STORAGE_KEY,
  resolvePromptStashEscapeAction,
  selectActivePromptStashTarget,
  type PromptStashSearchable,
} from './prompt-stash'
import { builtinReservedShortcuts, findShortcutConflict } from './shortcuts'

describe('prompt-stash shared logic', () => {
  describe('backward-compatible constants and shortcut registration', () => {
    it('keeps the v1 storage key and reserves both drawer toggle and quick-stash shortcuts', () => {
      expect(PROMPT_STASH_STORAGE_KEY).toBe('kettu.prompt-stash.v1')
      expect(PROMPT_STASH_PANEL_SHORTCUT).toBe('Mod+Shift+S')
      expect(PROMPT_STASH_SHORTCUT).toBe('Alt+Shift+S')

      for (const platform of ['darwin', 'win32', 'linux'] as const) {
        for (const desktop of [true, false]) {
          const reserved = builtinReservedShortcuts(platform, desktop)
          expect(reserved).toContainEqual({
            id: 'togglePromptStash',
            keys: PROMPT_STASH_PANEL_SHORTCUT,
          })
          expect(reserved).toContainEqual({
            id: 'stashPrompt',
            keys: PROMPT_STASH_SHORTCUT,
          })

          const panelConflict = findShortcutConflict(
            'searchSessions',
            'Mod+Shift+S',
            {},
            platform,
            {
              desktop,
            },
          )
          expect(panelConflict).toEqual({
            kind: 'builtin',
            builtinId: 'togglePromptStash',
            binding: 'Mod+Shift+S',
          })

          const stashConflict = findShortcutConflict(
            'searchSessions',
            'Alt+Shift+S',
            {},
            platform,
            {
              desktop,
            },
          )
          expect(stashConflict).toEqual({
            kind: 'builtin',
            builtinId: 'stashPrompt',
            binding: 'Alt+Shift+S',
          })
        }
      }
    })
  })

  describe('filterStashedPrompts and matchesStashedPromptQuery', () => {
    interface SampleEntry {
      id: string
      text: string
      preview?: string
      attachments?: string[]
      artifacts?: string[]
      browser?: string[]
    }

    const entries: SampleEntry[] = [
      {
        id: '1',
        text: 'Refactor OAuth token refresh for café endpoint',
        attachments: ['auth-trace.log'],
      },
      {
        id: '2',
        text: '梳理移动端底部导航栏间距并对齐高保真稿',
        artifacts: ['Mobile Hi-Fi Spec'],
      },
      {
        id: '3',
        text: 'Check layout regression',
        preview: 'Check layout regression “Header button clips on narrow pane”',
        browser: ['button#submit-order'],
      },
    ]

    const describeEntry = (entry: SampleEntry): PromptStashSearchable => ({
      text: entry.text,
      preview: entry.preview,
      attachmentNames: entry.attachments,
      artifactTitles: entry.artifacts,
      browserLabels: entry.browser,
    })

    it('returns all entries when query is empty or whitespace', () => {
      expect(filterStashedPrompts(entries, '', describeEntry).map((e) => e.id)).toEqual([
        '1',
        '2',
        '3',
      ])
      expect(filterStashedPrompts(entries, '   \t\n ', describeEntry).map((e) => e.id)).toEqual([
        '1',
        '2',
        '3',
      ])
      expect(matchesStashedPromptQuery(describeEntry(entries[0]!), [])).toBe(true)
    })

    it('matches case-insensitively, accent-insensitively, and across multiple terms', () => {
      expect(filterStashedPrompts(entries, 'oauth cafe', describeEntry).map((e) => e.id)).toEqual([
        '1',
      ])
      expect(
        filterStashedPrompts(entries, '移动端 高保真', describeEntry).map((e) => e.id),
      ).toEqual(['2'])
    })

    it('searches across attachment names, artifact titles, expanded quote previews, and browser labels', () => {
      expect(
        filterStashedPrompts(entries, 'auth-trace.log', describeEntry).map((e) => e.id),
      ).toEqual(['1'])
      expect(filterStashedPrompts(entries, 'hi-fi spec', describeEntry).map((e) => e.id)).toEqual([
        '2',
      ])
      expect(filterStashedPrompts(entries, 'narrow pane', describeEntry).map((e) => e.id)).toEqual([
        '3',
      ])
      expect(filterStashedPrompts(entries, 'submit-order', describeEntry).map((e) => e.id)).toEqual(
        ['3'],
      )
      expect(filterStashedPrompts(entries, 'nonexistent term', describeEntry)).toEqual([])
    })
  })

  describe('preview length, badge formatting, and save validation', () => {
    it('flags long or multi-line prompts as expandable', () => {
      expect(isLongStashedPrompt('')).toBe(false)
      expect(isLongStashedPrompt('   \n  ')).toBe(false)
      expect(isLongStashedPrompt('Short single-line prompt')).toBe(false)
      expect(isLongStashedPrompt('Line 1\nLine 2')).toBe(false)
      expect(isLongStashedPrompt('Line 1\nLine 2\nLine 3')).toBe(true)
      expect(isLongStashedPrompt('a'.repeat(140))).toBe(false)
      expect(isLongStashedPrompt('a'.repeat(141))).toBe(true)
    })

    it('formats subtle ear count badges cleanly', () => {
      expect(formatPromptStashBadgeCount(0)).toBeNull()
      expect(formatPromptStashBadgeCount(-5)).toBeNull()
      expect(formatPromptStashBadgeCount(Number.NaN)).toBeNull()
      expect(formatPromptStashBadgeCount(Number.POSITIVE_INFINITY)).toBeNull()
      expect(formatPromptStashBadgeCount(1)).toBe('1')
      expect(formatPromptStashBadgeCount(99)).toBe('99')
      expect(formatPromptStashBadgeCount(100)).toBe('99+')
      expect(formatPromptStashBadgeCount(250)).toBe('99+')
    })

    it('validates saveable text with or without non-text references', () => {
      expect(canSaveStashedPromptText('')).toBe(false)
      expect(canSaveStashedPromptText('   \n\t  ')).toBe(false)
      expect(canSaveStashedPromptText('Run tests')).toBe(true)
      expect(canSaveStashedPromptText('  ', { attachmentCount: 1 })).toBe(true)
      expect(canSaveStashedPromptText('', { artifactCount: 1 })).toBe(true)
      expect(canSaveStashedPromptText('', { browserAnnotationCount: 1 })).toBe(true)
    })
  })

  describe('Cmd+Shift+S / Ctrl+Shift+S shortcut matching and focus isolation', () => {
    it('matches Cmd+Shift+S on macOS and Ctrl+Shift+S on Windows/Linux', () => {
      const macEvent = {
        key: 'S',
        code: 'KeyS',
        metaKey: true,
        shiftKey: true,
        ctrlKey: false,
        altKey: false,
      }
      const winEvent = {
        key: 'S',
        code: 'KeyS',
        metaKey: false,
        shiftKey: true,
        ctrlKey: true,
        altKey: false,
      }

      expect(isPromptStashPanelShortcutEvent(macEvent, 'darwin')).toBe(true)
      expect(isPromptStashPanelShortcutEvent(winEvent, 'darwin')).toBe(false)

      expect(isPromptStashPanelShortcutEvent(winEvent, 'win32')).toBe(true)
      expect(isPromptStashPanelShortcutEvent(winEvent, 'linux')).toBe(true)
      expect(isPromptStashPanelShortcutEvent(macEvent, 'win32')).toBe(false)

      // Reject plain Save (Mod+S), quick-stash (Alt+Shift+S), IME composing, and key repeats.
      expect(isPromptStashPanelShortcutEvent({ ...macEvent, shiftKey: false }, 'darwin')).toBe(
        false,
      )
      expect(
        isPromptStashPanelShortcutEvent(
          { key: 'S', code: 'KeyS', altKey: true, shiftKey: true, metaKey: false, ctrlKey: false },
          'darwin',
        ),
      ).toBe(false)
      expect(isPromptStashPanelShortcutEvent({ ...macEvent, repeat: true }, 'darwin')).toBe(false)
      expect(isPromptStashPanelShortcutEvent({ ...macEvent, isComposing: true }, 'darwin')).toBe(
        false,
      )
      expect(isPromptStashPanelShortcutEvent({ ...macEvent, keyCode: 229 }, 'darwin')).toBe(false)
    })

    it('gates panel toggle strictly across focus contexts while permitting close from inside drawer', () => {
      const base = {
        drawerOpen: false,
        inTerminal: false,
        inCodeEditor: false,
        inTextInput: false,
        inStashDrawer: false,
        settingsOpen: false,
        layerOpen: false,
        composerVisible: true,
      }

      expect(canTriggerPromptStashPanelShortcut(base)).toBe(true)
      expect(canTriggerPromptStashPanelShortcut({ ...base, composerVisible: false })).toBe(false)
      expect(canTriggerPromptStashPanelShortcut({ ...base, inTerminal: true })).toBe(false)
      expect(canTriggerPromptStashPanelShortcut({ ...base, inCodeEditor: true })).toBe(false)
      expect(canTriggerPromptStashPanelShortcut({ ...base, settingsOpen: true })).toBe(false)
      expect(canTriggerPromptStashPanelShortcut({ ...base, layerOpen: true })).toBe(false)
      expect(canTriggerPromptStashPanelShortcut({ ...base, inTextInput: true })).toBe(false)

      // While open, pressing Mod+Shift+S inside the drawer's search or edit textarea closes it.
      expect(
        canTriggerPromptStashPanelShortcut({
          ...base,
          drawerOpen: true,
          inTextInput: true,
          inStashDrawer: true,
        }),
      ).toBe(true)
      // Unrelated text inputs outside the drawer remain protected even while the drawer is open.
      expect(
        canTriggerPromptStashPanelShortcut({
          ...base,
          drawerOpen: true,
          inTextInput: true,
          inStashDrawer: false,
        }),
      ).toBe(false)
      // Open dialogs/menus over the drawer still take precedence.
      expect(
        canTriggerPromptStashPanelShortcut({
          ...base,
          drawerOpen: true,
          inStashDrawer: true,
          layerOpen: true,
        }),
      ).toBe(false)
    })
  })

  describe('layered Escape resolution and active composer selection', () => {
    it('steps down through create, edit, confirm-clear, and drawer close in order', () => {
      expect(
        resolvePromptStashEscapeAction({
          open: false,
          creating: true,
          editingId: 's1',
          confirmClear: true,
        }),
      ).toBe('none')
      expect(
        resolvePromptStashEscapeAction({
          open: true,
          creating: true,
          editingId: 's1',
          confirmClear: true,
        }),
      ).toBe('cancel-create')
      expect(
        resolvePromptStashEscapeAction({
          open: true,
          creating: false,
          editingId: 's1',
          confirmClear: true,
        }),
      ).toBe('cancel-edit')
      expect(
        resolvePromptStashEscapeAction({
          open: true,
          creating: false,
          editingId: null,
          confirmClear: true,
        }),
      ).toBe('clear-confirm')
      expect(
        resolvePromptStashEscapeAction({
          open: true,
          creating: false,
          editingId: null,
          confirmClear: false,
        }),
      ).toBe('close')
    })

    it('selects only the focused composer target and prefers the most recent registration on ties', () => {
      expect(selectActivePromptStashTarget([])).toBeNull()
      expect(
        selectActivePromptStashTarget([
          { target: { key: 'left' }, focused: false, order: 1 },
          { target: { key: 'right' }, focused: false, order: 2 },
        ]),
      ).toBeNull()
      expect(
        selectActivePromptStashTarget([
          { target: { key: 'left' }, focused: true, order: 1 },
          { target: { key: 'right' }, focused: false, order: 2 },
        ]),
      ).toEqual({ key: 'left' })
      expect(
        selectActivePromptStashTarget([
          { target: { key: 'old' }, focused: true, order: 3 },
          { target: { key: 'new' }, focused: true, order: 4 },
        ]),
      ).toEqual({ key: 'new' })
    })
  })
})
