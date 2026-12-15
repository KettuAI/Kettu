import { describe, expect, it } from 'vitest'
import {
  applyRestoreRemovedStashedPrompts,
  applySwapStashedPrompt,
  canTriggerPromptStashShortcut,
  filterStashedPromptsForScope,
  isLongStashedPrompt,
  isPromptStashShortcutEvent,
  matchesPromptStashScope,
  normalizePromptStashScopeKey,
  partitionClearStashedPromptsForScope,
  partitionRemoveStashedPromptsByScope,
  PROMPT_STASH_SHORTCUT,
  PROMPT_STASH_STORAGE_KEY,
  resolvePromptStashEscapeAction,
  type ScopedStashedPrompt,
} from './prompt-stash'
import { builtinReservedShortcuts, findShortcutConflict } from './shortcuts'

interface SampleStash extends ScopedStashedPrompt {
  text: string
}

describe('prompt-stash shared logic', () => {
  describe('backward-compatible constants and shortcut registration', () => {
    it('keeps the v1 storage key, reserves only Alt+Shift+S, and frees Mod+Shift+S', () => {
      expect(PROMPT_STASH_STORAGE_KEY).toBe('kettu.prompt-stash.v1')
      expect(PROMPT_STASH_SHORTCUT).toBe('Alt+Shift+S')

      for (const platform of ['darwin', 'win32', 'linux'] as const) {
        for (const desktop of [true, false]) {
          const reserved = builtinReservedShortcuts(platform, desktop)
          expect(reserved).toContainEqual({
            id: 'stashPrompt',
            keys: PROMPT_STASH_SHORTCUT,
          })
          expect(reserved.some((item) => item.keys === 'Mod+Shift+S')).toBe(false)

          const modShiftSConflict = findShortcutConflict(
            'searchSessions',
            'Mod+Shift+S',
            {},
            platform,
            { desktop },
          )
          expect(modShiftSConflict).toBeNull()

          const stashConflict = findShortcutConflict(
            'searchSessions',
            'Alt+Shift+S',
            {},
            platform,
            { desktop },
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

  describe('session scope isolation and legacy unscoped compatibility', () => {
    const entries: SampleStash[] = [
      { id: 's1-a', createdAt: 400, scopeKey: 'session-1', text: 'Session 1 latest' },
      { id: 's2-a', createdAt: 300, scopeKey: 'session-2', text: 'Session 2 draft' },
      { id: 'legacy-null', createdAt: 200, scopeKey: null, text: 'Legacy v1 null scope' },
      { id: 'legacy-missing', createdAt: 100, text: 'Legacy v1 omitted scope' },
      { id: 'bot-a', createdAt: 50, scopeKey: 'bot:helper', text: 'Bot composer draft' },
    ]

    it('normalizes valid scope keys and maps empty or non-string keys to null', () => {
      expect(normalizePromptStashScopeKey('session-1')).toBe('session-1')
      expect(normalizePromptStashScopeKey('new:path:/Users/me/My App')).toBe(
        'new:path:/Users/me/My App',
      )
      expect(normalizePromptStashScopeKey('')).toBeNull()
      expect(normalizePromptStashScopeKey('   \t ')).toBeNull()
      expect(normalizePromptStashScopeKey(null)).toBeNull()
      expect(normalizePromptStashScopeKey(undefined)).toBeNull()
      expect(normalizePromptStashScopeKey(42)).toBeNull()
    })

    it('filters by session scope while showing legacy unscoped items in every composer', () => {
      expect(matchesPromptStashScope({ scopeKey: 'session-1' }, 'session-1')).toBe(true)
      expect(matchesPromptStashScope({ scopeKey: 'session-1' }, 'session-2')).toBe(false)
      expect(matchesPromptStashScope({ scopeKey: null }, 'session-2')).toBe(true)
      expect(matchesPromptStashScope({}, 'bot:helper')).toBe(true)

      expect(filterStashedPromptsForScope(entries, 'session-1').map((e) => e.id)).toEqual([
        's1-a',
        'legacy-null',
        'legacy-missing',
      ])
      expect(filterStashedPromptsForScope(entries, 'session-2').map((e) => e.id)).toEqual([
        's2-a',
        'legacy-null',
        'legacy-missing',
      ])
      expect(filterStashedPromptsForScope(entries, 'bot:helper').map((e) => e.id)).toEqual([
        'legacy-null',
        'legacy-missing',
        'bot-a',
      ])
      expect(filterStashedPromptsForScope(entries, 'session-empty').map((e) => e.id)).toEqual([
        'legacy-null',
        'legacy-missing',
      ])
    })

    it('atomically swaps within the active scope without touching other sessions', () => {
      const replacement: SampleStash = {
        id: 's1-swapped',
        createdAt: 500,
        scopeKey: 'session-1',
        text: 'Current draft in session 1',
      }

      const swapped = applySwapStashedPrompt(entries, 's1-a', replacement, 'session-1')
      expect(swapped.restored?.id).toBe('s1-a')
      expect(swapped.stashed?.id).toBe('s1-swapped')
      expect(swapped.stashed?.scopeKey).toBe('session-1')
      expect(swapped.kept.map((e) => e.id)).toEqual([
        's1-swapped',
        's2-a',
        'legacy-null',
        'legacy-missing',
        'bot-a',
      ])
      expect(swapped.overflow).toEqual([])

      // Restoring a legacy unscoped entry removes it and binds the swapped-in draft to active scope.
      const legacySwap = applySwapStashedPrompt(entries, 'legacy-null', replacement, 'session-1')
      expect(legacySwap.restored?.id).toBe('legacy-null')
      expect(legacySwap.kept.map((e) => e.id)).toEqual([
        's1-swapped',
        's1-a',
        's2-a',
        'legacy-missing',
        'bot-a',
      ])

      // Cross-scope restore is rejected so session-1 cannot accidentally pull session-2's entry.
      const blocked = applySwapStashedPrompt(entries, 's2-a', replacement, 'session-1')
      expect(blocked.restored).toBeNull()
      expect(blocked.stashed).toBeNull()
      expect(blocked.kept.map((e) => e.id)).toEqual(entries.map((e) => e.id))
    })

    it('enforces max entry cap and reports overflow during swap', () => {
      const replacement: SampleStash = {
        id: 'new-top',
        createdAt: 500,
        scopeKey: 'session-1',
        text: 'Replacement',
      }
      const res = applySwapStashedPrompt(entries, 's1-a', replacement, 'session-1', 3)
      expect(res.kept.map((e) => e.id)).toEqual(['new-top', 's2-a', 'legacy-null'])
      expect(res.overflow.map((e) => e.id)).toEqual(['legacy-missing', 'bot-a'])
    })

    it('clears a tray scope (own + visible legacy) without affecting other sessions', () => {
      const { remaining, removed } = partitionClearStashedPromptsForScope(entries, 'session-1')
      expect(removed.map((e) => e.id)).toEqual(['s1-a', 'legacy-null', 'legacy-missing'])
      expect(remaining.map((e) => e.id)).toEqual(['s2-a', 'bot-a'])
    })

    it('removes strictly session-owned entries on session deletion while preserving legacy and other sessions', () => {
      const { remaining, removed } = partitionRemoveStashedPromptsByScope(entries, 'session-1')
      expect(removed.map((e) => e.id)).toEqual(['s1-a'])
      expect(remaining.map((e) => e.id)).toEqual(['s2-a', 'legacy-null', 'legacy-missing', 'bot-a'])
    })

    it('restores removed entries for Undo in reverse chronological order without duplicating IDs', () => {
      const { remaining, removed } = partitionClearStashedPromptsForScope(entries, 'session-1')
      const restored = applyRestoreRemovedStashedPrompts(remaining, removed)
      expect(restored.kept.map((e) => e.id)).toEqual([
        's1-a',
        's2-a',
        'legacy-null',
        'legacy-missing',
        'bot-a',
      ])

      const deduped = applyRestoreRemovedStashedPrompts(restored.kept, removed)
      expect(deduped.kept.map((e) => e.id)).toEqual(restored.kept.map((e) => e.id))
    })
  })

  describe('Alt+Shift+S shortcut matching, focus isolation, and Escape layering', () => {
    it('matches Alt+Shift+S across platforms and rejects Mod+Shift+S, Alt+S, repeat, and IME composing', () => {
      const altShiftS = {
        key: 'S',
        code: 'KeyS',
        altKey: true,
        shiftKey: true,
        metaKey: false,
        ctrlKey: false,
      }
      for (const platform of ['darwin', 'win32', 'linux'] as const) {
        expect(isPromptStashShortcutEvent(altShiftS, platform)).toBe(true)
        // Reject Mod+Shift+S (old drawer shortcut, now removed).
        expect(
          isPromptStashShortcutEvent(
            {
              key: 'S',
              code: 'KeyS',
              altKey: false,
              shiftKey: true,
              metaKey: platform === 'darwin',
              ctrlKey: platform !== 'darwin',
            },
            platform,
          ),
        ).toBe(false)
        // Reject Alt+S (Swarm toggle), repeat, and IME composition.
        expect(isPromptStashShortcutEvent({ ...altShiftS, shiftKey: false }, platform)).toBe(false)
        expect(isPromptStashShortcutEvent({ ...altShiftS, repeat: true }, platform)).toBe(false)
        expect(isPromptStashShortcutEvent({ ...altShiftS, isComposing: true }, platform)).toBe(
          false,
        )
        expect(isPromptStashShortcutEvent({ ...altShiftS, keyCode: 229 }, platform)).toBe(false)
      }
    })

    it('strictly isolates Alt+Shift+S from terminals, code editors, form inputs, Settings, and overlays', () => {
      const base = {
        inTerminal: false,
        inCodeEditor: false,
        inTextInput: false,
        settingsOpen: false,
        layerOpen: false,
        composerVisible: true,
      }
      expect(canTriggerPromptStashShortcut(base)).toBe(true)
      expect(canTriggerPromptStashShortcut({ ...base, composerVisible: false })).toBe(false)
      expect(canTriggerPromptStashShortcut({ ...base, inTerminal: true })).toBe(false)
      expect(canTriggerPromptStashShortcut({ ...base, inCodeEditor: true })).toBe(false)
      expect(canTriggerPromptStashShortcut({ ...base, inTextInput: true })).toBe(false)
      expect(canTriggerPromptStashShortcut({ ...base, settingsOpen: true })).toBe(false)
      expect(canTriggerPromptStashShortcut({ ...base, layerOpen: true })).toBe(false)
    })

    it('steps Escape from clear-confirm to close inside the open tray', () => {
      expect(resolvePromptStashEscapeAction({ open: false, confirmClear: true })).toBe('none')
      expect(resolvePromptStashEscapeAction({ open: true, confirmClear: true })).toBe(
        'clear-confirm',
      )
      expect(resolvePromptStashEscapeAction({ open: true, confirmClear: false })).toBe('close')
    })

    it('flags long or multi-line prompts as expandable', () => {
      expect(isLongStashedPrompt('')).toBe(false)
      expect(isLongStashedPrompt('   \n  ')).toBe(false)
      expect(isLongStashedPrompt('Short single-line prompt')).toBe(false)
      expect(isLongStashedPrompt('Line 1\nLine 2')).toBe(false)
      expect(isLongStashedPrompt('Line 1\nLine 2\nLine 3')).toBe(true)
      expect(isLongStashedPrompt('a'.repeat(140))).toBe(false)
      expect(isLongStashedPrompt('a'.repeat(141))).toBe(true)
    })
  })
})
