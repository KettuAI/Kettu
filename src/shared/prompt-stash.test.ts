import { describe, expect, it } from 'vitest'
import enComposer from './locales/en/composer.json'
import zhComposer from './locales/zh-CN/composer.json'
import type { SessionMentionRef } from './bot-session-mentions'
import {
  applyRestoreRemovedStashedPrompts,
  applySwapStashedPrompt,
  botEmptyPromptStashScopeKey,
  canTriggerPromptStashShortcut,
  countStashedMentions,
  filterStashedPromptsForScope,
  formatStashedPromptFullText,
  formatStashedPromptPreview,
  hasStashableContent,
  isDraftComment,
  isDraftFileComment,
  isLongStashedPrompt,
  isPromptStashShortcutEvent,
  matchesBotEmptyPromptStashScope,
  matchesPromptStashScope,
  migratePromptStashScope,
  normalizePromptStashScopeKey,
  normalizeStashedPromptInput,
  parseStashedPrompts,
  partitionClearStashedPromptsForScope,
  partitionRemoveStashedPromptsByScope,
  partitionRemoveStashedPromptsForBot,
  planBotPromptStashReconciliation,
  PROMPT_STASH_SHORTCUT,
  PROMPT_STASH_STORAGE_KEY,
  referencedDraftSessionMentions,
  resolveBotChatSessionId,
  resolvePromptStashEscapeAction,
  resolveRestoredComments,
  resolveRestoredDelegateTarget,
  serializeStashedPrompts,
  type DelegateTarget,
  type DraftComment,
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

  describe('Bot empty composer scope migration and orphan cleanup (#6400)', () => {
    const REMOTE_HOST_A = '0123456789abcdef0123456789abcdef'
    const REMOTE_HOST_B = 'fedcba9876543210fedcba9876543210'
    const remoteBotA = `kettu-host:${REMOTE_HOST_A}:bot-1`
    const remoteBotB = `kettu-host:${REMOTE_HOST_B}:bot-1`

    it('formats and matches Bot empty draft scope keys without prefix or cross-host collisions', () => {
      expect(botEmptyPromptStashScopeKey('bot-1')).toBe('bot:bot-1')
      expect(botEmptyPromptStashScopeKey('bot-1', { id: 'main', kind: 'main' })).toBe('bot:bot-1')
      expect(botEmptyPromptStashScopeKey('bot-1', { id: 'chat-7', kind: 'user' })).toBe(
        'bot:bot-1:chat-7',
      )
      expect(botEmptyPromptStashScopeKey(remoteBotA, { id: 'main', kind: 'main' })).toBe(
        `bot:${remoteBotA}`,
      )
      expect(botEmptyPromptStashScopeKey(remoteBotA, { id: 'chat-9', kind: 'user' })).toBe(
        `bot:${remoteBotA}:chat-9`,
      )

      expect(matchesBotEmptyPromptStashScope('bot:bot-1', 'bot-1')).toBe(true)
      expect(matchesBotEmptyPromptStashScope('bot:bot-1:chat-7', 'bot-1')).toBe(true)
      expect(matchesBotEmptyPromptStashScope('bot:bot-10', 'bot-1')).toBe(false)
      expect(matchesBotEmptyPromptStashScope('bot:bot-10:chat-7', 'bot-1')).toBe(false)
      expect(matchesBotEmptyPromptStashScope(`bot:${remoteBotA}`, 'bot-1')).toBe(false)
      expect(matchesBotEmptyPromptStashScope(`bot:${remoteBotA}:chat-9`, remoteBotA)).toBe(true)
      expect(matchesBotEmptyPromptStashScope(`bot:${remoteBotB}:chat-9`, remoteBotA)).toBe(false)
      expect(matchesBotEmptyPromptStashScope('session-1', 'bot-1')).toBe(false)
      expect(matchesBotEmptyPromptStashScope(null, 'bot-1')).toBe(false)
    })

    it('migrates stashed entries atomically from a bot:* draft scope to the new sessionId', () => {
      const delegateTarget: DelegateTarget = { agentId: 'codex', name: 'Codex' }
      const fullItems: StashedPrompt[] = [
        {
          id: 'stash-bot-new',
          createdAt: 400,
          scopeKey: 'bot:bot-1:chat-2',
          text: 'Follow up after first turn',
          attachments: [
            {
              attachment: {
                id: 'att-1',
                type: 'image',
                name: 'shot.png',
                uri: null,
                mimeType: 'image/png',
                size: 1024,
                sent: null,
                thumb: null,
                blob: null,
              },
              pixels: { width: 100, height: 100 },
              scaled: null,
            },
          ],
          mentions: [],
          quotes: [],
          sessionMentions: [],
          artifacts: [],
          browserAnnotations: [],
          delegateTarget,
        },
        {
          id: 'stash-other-chat',
          createdAt: 300,
          scopeKey: 'bot:bot-1',
          text: 'Main chat stash stays put',
          attachments: [],
          mentions: [],
          quotes: [],
          sessionMentions: [],
          artifacts: [],
          browserAnnotations: [],
          delegateTarget: null,
        },
        {
          id: 'stash-bot-old',
          createdAt: 200,
          scopeKey: 'bot:bot-1:chat-2',
          text: 'Earlier note',
          attachments: [],
          mentions: [],
          quotes: [],
          sessionMentions: [],
          artifacts: [],
          browserAnnotations: [],
          delegateTarget: null,
        },
        {
          id: 'stash-legacy',
          createdAt: 100,
          scopeKey: null,
          text: 'Legacy unscoped',
          attachments: [],
          mentions: [],
          quotes: [],
          sessionMentions: [],
          artifacts: [],
          browserAnnotations: [],
          delegateTarget: null,
        },
      ]

      const migrated = migratePromptStashScope(fullItems, 'bot:bot-1:chat-2', 'sess-created-2')
      expect(migrated.migrated).toBe(2)
      expect(migrated.items.map((item) => [item.id, item.scopeKey])).toEqual([
        ['stash-bot-new', 'sess-created-2'],
        ['stash-other-chat', 'bot:bot-1'],
        ['stash-bot-old', 'sess-created-2'],
        ['stash-legacy', null],
      ])
      // Preserves attachments and re-enables scope-locked delegateTarget under the new sessionId.
      expect(migrated.items[0]!.attachments).toEqual(fullItems[0]!.attachments)
      expect(resolveRestoredDelegateTarget(migrated.items[0]!, 'sess-created-2')).toEqual(
        delegateTarget,
      )
      expect(
        filterStashedPromptsForScope(migrated.items, 'sess-created-2').map((i) => i.id),
      ).toEqual(['stash-bot-new', 'stash-bot-old', 'stash-legacy'])
      expect(
        filterStashedPromptsForScope(migrated.items, 'bot:bot-1:chat-2').map((i) => i.id),
      ).toEqual(['stash-legacy'])
      // Unchanged entries keep referential identity.
      expect(migrated.items[1]).toBe(fullItems[1])
      expect(migrated.items[3]).toBe(fullItems[3])

      // No-op guards: blank, null, same-scope, or unmatched source scopes do nothing.
      expect(migratePromptStashScope(fullItems, '', 'sess-created-2').migrated).toBe(0)
      expect(migratePromptStashScope(fullItems, 'bot:bot-1:chat-2', '   ').migrated).toBe(0)
      expect(migratePromptStashScope(fullItems, null, 'sess-created-2').migrated).toBe(0)
      expect(migratePromptStashScope(fullItems, 'bot:bot-1', 'bot:bot-1').migrated).toBe(0)
      expect(migratePromptStashScope(fullItems, 'bot:missing', 'sess-created-2').migrated).toBe(0)
    })

    it('resolves the host-scoped sessionId from scopedBot over raw RPC fallback', () => {
      const remoteScopedBot = {
        mainSessionId: 'scoped-remote-main-sess',
        chats: [
          { id: 'main', kind: 'main', sessionId: 'scoped-remote-main-sess' },
          { id: 'chat-5', kind: 'user', sessionId: 'scoped-remote-sub-sess' },
        ],
      }

      expect(
        resolveBotChatSessionId(remoteScopedBot, { id: 'main', kind: 'main' }, 'raw-rpc-sess'),
      ).toBe('scoped-remote-main-sess')
      expect(
        resolveBotChatSessionId(remoteScopedBot, { id: 'chat-5', kind: 'user' }, 'raw-rpc-sess'),
      ).toBe('scoped-remote-sub-sess')
      // Synthetic main chat whose ID changed falls back to scopedBot.mainSessionId before raw RPC.
      expect(
        resolveBotChatSessionId(remoteScopedBot, { id: 'main-1', kind: 'main' }, 'raw-rpc-sess'),
      ).toBe('scoped-remote-main-sess')
      // Falls back to RPC sessionId only when neither matching chat nor mainSessionId exists.
      expect(
        resolveBotChatSessionId(
          { mainSessionId: null, chats: [] },
          { id: 'chat-missing', kind: 'user' },
          'raw-rpc-sess',
        ),
      ).toBe('raw-rpc-sess')
    })

    it('removes all empty draft scopes and chat session scopes for a deleted Bot without touching peers', () => {
      const entries: SampleStash[] = [
        { id: 'b1-main', createdAt: 700, scopeKey: 'bot:bot-1', text: 'Bot 1 empty main' },
        { id: 'b1-sub', createdAt: 600, scopeKey: 'bot:bot-1:chat-2', text: 'Bot 1 empty sub' },
        { id: 'b1-sess', createdAt: 500, scopeKey: 'sess-b1', text: 'Bot 1 started chat' },
        { id: 'b10-main', createdAt: 400, scopeKey: 'bot:bot-10', text: 'Bot 10 main' },
        { id: 'b10-sub', createdAt: 350, scopeKey: 'bot:bot-10:chat-2', text: 'Bot 10 sub' },
        { id: 'rem-a', createdAt: 300, scopeKey: `bot:${remoteBotA}`, text: 'Remote A main' },
        {
          id: 'rem-a-sub',
          createdAt: 250,
          scopeKey: `bot:${remoteBotA}:chat-1`,
          text: 'Remote A sub',
        },
        { id: 'rem-b', createdAt: 200, scopeKey: `bot:${remoteBotB}`, text: 'Remote B main' },
        { id: 'work-sess', createdAt: 150, scopeKey: 'sess-work-kept', text: 'Kept work session' },
        { id: 'legacy', createdAt: 100, scopeKey: null, text: 'Legacy unscoped' },
      ]

      const localDelete = partitionRemoveStashedPromptsForBot(entries, 'bot-1', ['sess-b1'])
      expect(localDelete.removed.map((e) => e.id)).toEqual(['b1-main', 'b1-sub', 'b1-sess'])
      expect(localDelete.remaining.map((e) => e.id)).toEqual([
        'b10-main',
        'b10-sub',
        'rem-a',
        'rem-a-sub',
        'rem-b',
        'work-sess',
        'legacy',
      ])

      const remoteDelete = partitionRemoveStashedPromptsForBot(localDelete.remaining, remoteBotA)
      expect(remoteDelete.removed.map((e) => e.id)).toEqual(['rem-a', 'rem-a-sub'])
      expect(remoteDelete.remaining.map((e) => e.id)).toEqual([
        'b10-main',
        'b10-sub',
        'rem-b',
        'work-sess',
        'legacy',
      ])
    })

    it('plans migrations and orphan cleanups across Bot chat lifecycle transitions', () => {
      // 1. Empty main chat sends first message -> migrates bot:<id> to new mainSessionId.
      expect(
        planBotPromptStashReconciliation(
          {
            id: remoteBotA,
            mainSessionId: null,
            chats: [{ id: 'main', kind: 'main', sessionId: null, archived: false }],
          },
          {
            id: remoteBotA,
            mainSessionId: 'sess-main-1',
            chats: [{ id: 'main', kind: 'main', sessionId: 'sess-main-1', archived: false }],
          },
        ),
      ).toEqual({
        migrations: [{ fromScope: `bot:${remoteBotA}`, toScope: 'sess-main-1' }],
        removeScopes: [],
      })

      // 2. Empty sub-chat sends first message -> migrates bot:<id>:<chatId> to new sessionId.
      expect(
        planBotPromptStashReconciliation(
          {
            id: 'bot-1',
            mainSessionId: 'sess-main-1',
            chats: [
              { id: 'main', kind: 'main', sessionId: 'sess-main-1', archived: false },
              { id: 'chat-2', kind: 'user', sessionId: null, archived: false },
            ],
          },
          {
            id: 'bot-1',
            mainSessionId: 'sess-main-1',
            chats: [
              { id: 'main', kind: 'main', sessionId: 'sess-main-1', archived: false },
              { id: 'chat-2', kind: 'user', sessionId: 'sess-sub-2', archived: false },
            ],
          },
        ),
      ).toEqual({
        migrations: [{ fromScope: 'bot:bot-1:chat-2', toScope: 'sess-sub-2' }],
        removeScopes: [],
      })

      // 3. Synthetic empty main chat whose chat ID changed on first send still migrates bot:<id>.
      expect(
        planBotPromptStashReconciliation(
          {
            id: 'bot-1',
            mainSessionId: null,
            chats: [
              { id: 'main-1', kind: 'main', sessionId: null, archived: false },
              { id: 'old-main', kind: 'user', sessionId: 'sess-old', archived: true },
            ],
          },
          {
            id: 'bot-1',
            mainSessionId: 'sess-fresh',
            chats: [
              { id: 'chat-fresh', kind: 'main', sessionId: 'sess-fresh', archived: false },
              { id: 'old-main', kind: 'user', sessionId: 'sess-old', archived: true },
            ],
          },
        ),
      ).toEqual({
        migrations: [{ fromScope: 'bot:bot-1', toScope: 'sess-fresh' }],
        removeScopes: [],
      })

      // 4. Closing an empty sub-chat removes its orphaned bot:<id>:<chatId> scope.
      expect(
        planBotPromptStashReconciliation(
          {
            id: 'bot-1',
            mainSessionId: 'sess-main-1',
            chats: [
              { id: 'main', kind: 'main', sessionId: 'sess-main-1', archived: false },
              { id: 'chat-2', kind: 'user', sessionId: null, archived: false },
            ],
          },
          {
            id: 'bot-1',
            mainSessionId: 'sess-main-1',
            chats: [{ id: 'main', kind: 'main', sessionId: 'sess-main-1', archived: false }],
          },
        ),
      ).toEqual({
        migrations: [],
        removeScopes: ['bot:bot-1:chat-2'],
      })

      // 5. Closing an empty main chat when another started chat (sess-2) takes over mainSessionId
      //    must remove bot:<id> rather than migrating its stash into the unrelated existing sess-2.
      expect(
        planBotPromptStashReconciliation(
          {
            id: 'bot-1',
            mainSessionId: null,
            chats: [
              { id: 'main', kind: 'main', sessionId: null, archived: false },
              { id: 'chat-2', kind: 'user', sessionId: 'sess-2', archived: false },
            ],
          },
          {
            id: 'bot-1',
            mainSessionId: 'sess-2',
            chats: [{ id: 'chat-2', kind: 'user', sessionId: 'sess-2', archived: false }],
          },
        ),
      ).toEqual({
        migrations: [],
        removeScopes: ['bot:bot-1'],
      })

      // 6. Sole empty chat remaining open (no-op close/archive) keeps its stash untouched.
      expect(
        planBotPromptStashReconciliation(
          {
            id: 'bot-1',
            mainSessionId: null,
            chats: [{ id: 'main', kind: 'main', sessionId: null, archived: false }],
          },
          {
            id: 'bot-1',
            mainSessionId: null,
            chats: [{ id: 'main', kind: 'main', sessionId: null, archived: false }],
          },
        ),
      ).toEqual({
        migrations: [],
        removeScopes: [],
      })
    })
  })

  describe('storage failure feedback localization parity (#7216)', () => {
    it('defines non-empty en and zh-CN copy for every stash persistence warning key', () => {
      const keys = [
        'stashedMemoryOnly',
        'stashStorageFull',
        'swapStorageFull',
        'storageFullHint',
        'updateStorageFailed',
        'updateStorageFailedHint',
        'restoreStorageFailed',
      ] as const
      for (const key of keys) {
        expect(enComposer.stash[key].trim().length).toBeGreaterThan(0)
        expect(zhComposer.stash[key].trim().length).toBeGreaterThan(0)
      }
    })
  })

  describe('paragraph and file comment snapshots (#7084)', () => {
    const passageComment: DraftComment = {
      id: 'c-1',
      entryId: 'entry-42',
      passage: 'Original paragraph excerpt',
      start: 12,
      end: 38,
      comment: 'Clarify this edge case',
    }
    const fileComment: DraftComment = {
      id: 'c-2',
      entryId: 'file:src/index.ts',
      passage: 'const x = 1',
      start: 0,
      end: 11,
      comment: 'Avoid magic constant',
      file: {
        projectPath: '/repo/app',
        path: 'src/index.ts',
        startLine: 10,
        endLine: 12,
        text: 'const x = 1',
      },
    }

    it('validates, deduplicates, serializes, and parses stashed comments while keeping legacy snapshots compatible', () => {
      expect(isDraftComment(passageComment)).toBe(true)
      expect(isDraftComment(fileComment)).toBe(true)
      expect(isDraftFileComment(fileComment.file)).toBe(true)
      expect(isDraftComment({ ...passageComment, start: Number.NaN })).toBe(false)
      expect(isDraftComment({ ...fileComment, file: { path: 'missing-fields.ts' } })).toBe(false)

      expect(
        hasStashableContent({
          text: '',
          attachments: [],
          artifacts: [],
          browserAnnotations: [],
          comments: [passageComment],
        }),
      ).toBe(true)

      const normalized = normalizeStashedPromptInput({
        scopeKey: 'sess-7084',
        text: 'Main body',
        attachments: [],
        mentions: [],
        quotes: [],
        artifacts: [],
        browserAnnotations: [],
        comments: [passageComment, passageComment, fileComment],
      })
      expect(normalized.comments).toEqual([passageComment, fileComment])
      // Returned clones are isolated from later mutation.
      expect(normalized.comments![0]).not.toBe(passageComment)
      expect(normalized.comments![1]!.file).not.toBe(fileComment.file)

      const serialized = serializeStashedPrompts([
        {
          id: 'stash-comments',
          createdAt: 1000,
          ...normalized,
        },
        // Legacy v1 snapshot without the comments field still parses cleanly.
        {
          id: 'stash-legacy',
          createdAt: 900,
          scopeKey: 'sess-7084',
          text: 'Legacy text only',
          attachments: [],
          mentions: [],
          quotes: [],
          sessionMentions: [],
          artifacts: [],
          browserAnnotations: [],
          delegateTarget: null,
        },
      ])
      const reparsed = parseStashedPrompts(JSON.parse(serialized.raw))
      expect(reparsed).toHaveLength(2)
      expect(reparsed[0]!.comments).toEqual([passageComment, fileComment])
      expect(reparsed[1]!.comments).toBeUndefined()

      // Comments-only stashed entries survive JSON round-trip.
      const commentsOnly = parseStashedPrompts([
        {
          id: 'stash-only-comments',
          createdAt: 1100,
          scopeKey: 'sess-7084',
          text: '',
          attachments: [],
          mentions: [],
          quotes: [],
          sessionMentions: [],
          artifacts: [],
          browserAnnotations: [],
          comments: [passageComment, { id: 'bad', start: 'nope' }],
          delegateTarget: null,
        },
      ])
      expect(commentsOnly).toHaveLength(1)
      expect(commentsOnly[0]!.comments).toEqual([passageComment])
    })

    it('restores stashed comments only for the matching session scope and defines en/zh-CN copy', () => {
      const entry = { scopeKey: 'sess-a', comments: [passageComment] }
      expect(resolveRestoredComments(entry, 'sess-a')).toEqual([passageComment])
      expect(resolveRestoredComments(entry, 'sess-b')).toEqual([])
      expect(
        resolveRestoredComments({ scopeKey: null, comments: [passageComment] }, 'sess-a'),
      ).toEqual([])
      expect(resolveRestoredComments({ scopeKey: 'sess-a' }, 'sess-a')).toEqual([])

      expect(enComposer.stash.tagComments_one.trim().length).toBeGreaterThan(0)
      expect(enComposer.stash.tagComments_other.trim().length).toBeGreaterThan(0)
      expect(enComposer.stash.commentsOnly_one.trim().length).toBeGreaterThan(0)
      expect(enComposer.stash.commentsOnly_other.trim().length).toBeGreaterThan(0)
      expect(zhComposer.stash.tagComments_other.trim().length).toBeGreaterThan(0)
      expect(zhComposer.stash.commentsOnly_other.trim().length).toBeGreaterThan(0)
    })
  })
})
