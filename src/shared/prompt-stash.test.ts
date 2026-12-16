import { describe, expect, it } from 'vitest'
import type { SessionMentionRef } from './bot-session-mentions'
import {
  applyRestoreRemovedStashedPrompts,
  applySwapStashedPrompt,
  canTriggerPromptStashShortcut,
  countStashedMentions,
  filterStashedPromptsForScope,
  formatStashedPromptFullText,
  formatStashedPromptPreview,
  hasStashableContent,
  isLongStashedPrompt,
  isPromptStashShortcutEvent,
  matchesPromptStashScope,
  normalizePromptStashScopeKey,
  normalizeStashedPromptInput,
  parseStashedPrompts,
  partitionClearStashedPromptsForScope,
  partitionRemoveStashedPromptsByScope,
  PROMPT_STASH_SHORTCUT,
  PROMPT_STASH_STORAGE_KEY,
  referencedDraftSessionMentions,
  resolvePromptStashEscapeAction,
  resolveRestoredDelegateTarget,
  serializeStashedPrompts,
  type DelegateTarget,
  type ScopedStashedPrompt,
  type StashedPrompt,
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

  describe('sessionMentions, delegateTarget, persistence, and preview formatting (#6318)', () => {
    const sessionRefA: SessionMentionRef = {
      kind: 'session',
      id: 's_auth',
      sessionId: 'sess-auth-1',
      hostId: null,
      clientHostId: null,
      projectPath: '/workspace/app',
      projectName: 'app',
      title: 'Auth refactor',
    }
    const sessionRefB: SessionMentionRef = {
      kind: 'session',
      id: 's_tests',
      sessionId: 'sess-tests-2',
      hostId: 'host-2',
      clientHostId: 'host-2',
      hostName: 'build-box',
      projectPath: '/workspace/app',
      projectName: 'app',
      title: '  Fix   flaky\ntests  ',
    }
    const delegateCodex: DelegateTarget = {
      agentId: 'codex',
      name: 'Codex',
    }
    const delegateRemote: DelegateTarget = {
      agentId: 'claude-code',
      name: 'Claude Code',
      hostId: 'host-2',
    }

    it('deserializes legacy v1 records missing sessionMentions and delegateTarget cleanly', () => {
      const parsed = parseStashedPrompts({
        version: 1,
        items: [
          {
            id: 'stash_legacy',
            createdAt: 1000,
            scopeKey: 'session-1',
            text: 'Check @README.md',
            attachments: [],
            mentions: [],
            quotes: [],
            artifacts: [],
            browserAnnotations: [],
          },
        ],
      })

      expect(parsed).toHaveLength(1)
      expect(parsed[0]!.sessionMentions).toEqual([])
      expect(parsed[0]!.delegateTarget).toBeNull()
    })

    it('round-trips sessionMentions and delegateTarget while pruning unreferenced or corrupt items', () => {
      const normalized = normalizeStashedPromptInput({
        scopeKey: 'bot:helper',
        text: 'Compare [[session:s_tests]] with [[session:s_auth]]',
        attachments: [],
        mentions: [],
        quotes: [],
        sessionMentions: [
          sessionRefA,
          sessionRefB,
          { ...sessionRefA, id: 's_unused', sessionId: 'sess-unused' },
        ],
        artifacts: [],
        browserAnnotations: [],
        delegateTarget: delegateRemote,
      })

      expect(normalized.sessionMentions.map((item) => item.id)).toEqual(['s_tests', 's_auth'])
      expect(normalized.delegateTarget).toEqual(delegateRemote)

      const entry: StashedPrompt = {
        id: 'stash_1',
        createdAt: 2000,
        ...normalized,
      }
      const { raw } = serializeStashedPrompts([entry])
      const restored = parseStashedPrompts(JSON.parse(raw))
      expect(restored).toEqual([entry])

      // Corrupt sessionMentions and delegateTarget values are filtered out without dropping valid text.
      const sanitized = parseStashedPrompts({
        version: 1,
        items: [
          {
            id: 'stash_dirty',
            createdAt: 3000,
            scopeKey: 'session-1',
            text: 'Check [[session:s_auth]] and [[session:s_bad]]',
            attachments: [],
            mentions: [],
            quotes: [],
            sessionMentions: [
              sessionRefA,
              { kind: 'session', id: 's_bad', sessionId: '' },
              { kind: 'other', id: 's_auth' },
            ],
            artifacts: [],
            browserAnnotations: [],
            delegateTarget: { agentId: 'not-a-valid-agent-id!!!', name: '' },
          },
        ],
      })

      expect(sanitized).toHaveLength(1)
      expect(sanitized[0]!.sessionMentions).toEqual([sessionRefA])
      expect(sanitized[0]!.delegateTarget).toBeNull()
    })

    it('expands [[session:<id>]] markers and quotes into readable previews without leaking protocol text', () => {
      const entry = {
        text: 'Review [[quote:q1]] from [[session:s_auth]] and [[session:s_tests]]\nNext line',
        quotes: [{ id: 'q1', text: 'literal [[session:s_auth]] inside quote' }],
        sessionMentions: [sessionRefA, sessionRefB],
      }

      const full = formatStashedPromptFullText(entry)
      expect(full).toBe(
        'Review \u201Cliteral [[session:s_auth]] inside quote\u201D from @Auth refactor and @Fix flaky tests\nNext line',
      )
      expect(formatStashedPromptPreview(entry)).toBe(
        'Review \u201Cliteral [[session:s_auth]] inside quote\u201D from @Auth refactor and @Fix flaky tests Next line',
      )

      // Falls back to sessionId when title is blank, and leaves unresolved tokens intact.
      const blankTitleRef: SessionMentionRef = { ...sessionRefA, id: 's_blank', title: '   ' }
      expect(
        formatStashedPromptFullText({
          text: '[[session:s_blank]] and [[session:missing]]',
          quotes: [],
          sessionMentions: [blankTitleRef],
        }),
      ).toBe('@sess-auth-1 and [[session:missing]]')
    })

    it('counts referenced session mentions alongside inline @ and plugin mentions without duplicates', () => {
      expect(
        countStashedMentions({
          text: 'Check [[session:s_auth]] and [[session:s_auth]] with @README.md',
          mentions: [],
          sessionMentions: [sessionRefA, sessionRefB],
        }),
      ).toBe(2)

      expect(
        countStashedMentions({
          text: 'Check [[session:s_auth]] and [[session:s_tests]]',
          mentions: [
            {
              pluginId: 'p1',
              source: 's1',
              item: 'i1',
              word: 'issue-1',
              name: 'Issue 1',
            },
          ],
          sessionMentions: [sessionRefA, sessionRefB],
        }),
      ).toBe(3)
    })

    it('treats session mention tokens as stashable text while ignoring empty delegate-only drafts', () => {
      expect(
        hasStashableContent({
          text: '[[session:s_auth]]',
          attachments: [],
          artifacts: [],
          browserAnnotations: [],
        }),
      ).toBe(true)

      expect(
        hasStashableContent({
          text: '   ',
          attachments: [],
          artifacts: [],
          browserAnnotations: [],
        }),
      ).toBe(false)

      expect(referencedDraftSessionMentions('no tokens here', [sessionRefA])).toEqual([])
    })

    it('restores delegateTarget only within the matching composer scope', () => {
      expect(
        resolveRestoredDelegateTarget(
          { scopeKey: 'session-1', delegateTarget: delegateCodex },
          'session-1',
        ),
      ).toEqual(delegateCodex)
      expect(
        resolveRestoredDelegateTarget(
          { scopeKey: 'session-1', delegateTarget: delegateCodex },
          'session-2',
        ),
      ).toBeNull()
      expect(
        resolveRestoredDelegateTarget(
          { scopeKey: null, delegateTarget: delegateCodex },
          'session-1',
        ),
      ).toBeNull()
    })
  })
})
