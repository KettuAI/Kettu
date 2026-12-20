import { describe, expect, it } from 'vitest'
import { resolveShownBotChatSession, type Bot } from './bots'
import { defaultStopShortcut } from './computer-use'
import {
  canTriggerFindInSession,
  findAllShortcutConflicts,
  findShortcutConflict,
  findToggleWindowConflict,
  isValidToggleWindowShortcut,
  sanitizeToggleWindowShortcut,
  toElectronAccelerator,
  validateGlobalShortcut,
  type BotFindInSessionContext,
  type FindInSessionContext,
} from './shortcuts'

describe('global toggle window shortcut validation and conflict detection (#4242)', () => {
  it('requires at least one non-Shift modifier and rejects reserved system shortcuts', () => {
    expect(validateGlobalShortcut('alt+space', 'darwin')).toEqual({
      ok: true,
      normalized: 'Alt+Space',
      parsed: { mod: false, ctrl: false, alt: true, shift: false, key: 'Space' },
    })
    expect(validateGlobalShortcut('shift+cmd+space', 'darwin')).toMatchObject({
      ok: true,
      normalized: 'Mod+Shift+Space',
    })
    expect(validateGlobalShortcut('ctrl+f12', 'win32')).toMatchObject({
      ok: true,
      normalized: 'Ctrl+F12',
    })

    // Global shortcuts must always include Mod, Ctrl, or Alt (bare keys, Shift-only, and bare
    // function keys are rejected so typing and OS/IDE keys are never hijacked).
    for (const missingMod of ['A', 'Space', 'Shift+A', 'Shift+Space', 'F1', 'F12', 'Shift+F12']) {
      expect(validateGlobalShortcut(missingMod, 'darwin')).toEqual({
        ok: false,
        reason: 'missing-modifier',
      })
    }

    // Reserved system shortcuts are rejected globally and on macOS.
    expect(validateGlobalShortcut('Mod+C', 'win32')).toEqual({
      ok: false,
      reason: 'reserved-system',
    })
    expect(validateGlobalShortcut('Mod+Q', 'linux')).toEqual({
      ok: false,
      reason: 'reserved-system',
    })
    expect(validateGlobalShortcut('Alt+F4', 'win32')).toEqual({
      ok: false,
      reason: 'reserved-system',
    })
    expect(validateGlobalShortcut('Mod+H', 'darwin')).toEqual({
      ok: false,
      reason: 'reserved-system',
    })
    expect(validateGlobalShortcut('Mod+M', 'darwin')).toEqual({
      ok: false,
      reason: 'reserved-system',
    })
    // Mod+H is not macOS-reserved on Windows/Linux (caught as builtin history conflict separately).
    expect(validateGlobalShortcut('Mod+H', 'win32')).toMatchObject({
      ok: true,
      normalized: 'Mod+H',
    })

    expect(isValidToggleWindowShortcut('')).toBe(true)
    expect(isValidToggleWindowShortcut('Alt+Space')).toBe(true)
    expect(isValidToggleWindowShortcut('F12')).toBe(false)
    expect(sanitizeToggleWindowShortcut('option+space')).toBe('Alt+Space')
    expect(sanitizeToggleWindowShortcut('F12')).toBe('')
    expect(sanitizeToggleWindowShortcut('')).toBe('')
  })

  it('detects conflicts between toggleWindow and in-app customizable shortcuts (including overrides)', () => {
    // Conflicts with default customizable shortcut (Mod+K -> searchSessions).
    expect(findToggleWindowConflict('Mod+K', {}, 'darwin')).toEqual({
      kind: 'custom',
      actionId: 'searchSessions',
      binding: 'Mod+K',
    })

    // Once searchSessions is overridden to Mod+Shift+K, Mod+K is free and Mod+Shift+K conflicts.
    const overrides = { searchSessions: 'Mod+Shift+K' }
    expect(findToggleWindowConflict('Mod+K', overrides, 'darwin')).toBeNull()
    expect(findToggleWindowConflict('Mod+Shift+K', overrides, 'darwin')).toEqual({
      kind: 'custom',
      actionId: 'searchSessions',
      binding: 'Mod+Shift+K',
    })

    // Platform equivalence on Windows/Linux: Mod+` matches Ctrl+` (toggleTerminal).
    expect(findToggleWindowConflict('Mod+`', {}, 'win32')).toEqual({
      kind: 'custom',
      actionId: 'toggleTerminal',
      binding: 'Ctrl+`',
    })
    // On macOS, Cmd+` is distinct from Ctrl+`.
    expect(findToggleWindowConflict('Mod+`', {}, 'darwin')).toBeNull()
  })

  it('detects conflicts between toggleWindow, built-in reserved shortcuts, and Computer use stopShortcut', () => {
    expect(findToggleWindowConflict('Mod+W', {}, 'darwin')).toEqual({
      kind: 'builtin',
      builtinId: 'close',
      binding: 'Mod+W',
    })
    expect(findToggleWindowConflict('Mod+1', {}, 'linux')).toEqual({
      kind: 'builtin',
      builtinId: 'focusPane',
      binding: 'Mod+1',
    })
    expect(findToggleWindowConflict('Mod+H', {}, 'win32')).toEqual({
      kind: 'builtin',
      builtinId: 'history',
      binding: 'Mod+H',
    })

    // Computer use stop shortcut on macOS and Windows/Linux.
    expect(
      findToggleWindowConflict('Mod+Ctrl+Alt+.', {}, 'darwin', {
        stopShortcut: defaultStopShortcut('darwin'),
      }),
    ).toEqual({
      kind: 'stop-shortcut',
      binding: 'Mod+Ctrl+Alt+.',
    })
    expect(
      findToggleWindowConflict('Mod+Alt+Shift+.', {}, 'win32', {
        stopShortcut: defaultStopShortcut('win32'),
      }),
    ).toEqual({
      kind: 'stop-shortcut',
      binding: 'Ctrl+Alt+Shift+.',
    })

    // Super modifier in stopShortcut must not be stripped into a false Alt+K conflict.
    expect(
      findToggleWindowConflict('Alt+K', {}, 'linux', {
        stopShortcut: 'Super+Alt+K',
      }),
    ).toBeNull()

    // Non-desktop clients never report toggleWindow conflicts.
    expect(findToggleWindowConflict('Mod+K', {}, 'darwin', { desktop: false })).toBeNull()
  })

  it('detects conflicts from in-app shortcuts against an active toggleWindow shortcut', () => {
    expect(
      findShortcutConflict('searchSessions', 'Alt+Space', {}, 'darwin', {
        desktop: true,
        toggleWindowShortcut: 'Alt+Space',
      }),
    ).toEqual({
      kind: 'toggle-window',
      binding: 'Alt+Space',
    })

    // Windows/Linux Mod/Ctrl equivalence when scanning all persisted conflicts.
    const all = findAllShortcutConflicts({ searchSessions: 'Ctrl+Alt+K' }, 'win32', {
      desktop: true,
      toggleWindowShortcut: 'Mod+Alt+K',
    })
    expect(all.searchSessions).toEqual({
      kind: 'toggle-window',
      binding: 'Mod+Alt+K',
    })

    // Ignored when desktop is false.
    expect(
      findShortcutConflict('searchSessions', 'Alt+Space', {}, 'darwin', {
        desktop: false,
        toggleWindowShortcut: 'Alt+Space',
      }),
    ).toBeNull()
  })

  it('formats canonical toggleWindow shortcuts into Electron globalShortcut accelerators', () => {
    expect(toElectronAccelerator('Alt+Space', 'darwin')).toBe('Alt+Space')
    expect(toElectronAccelerator('Mod+Shift+Space', 'darwin')).toBe('Shift+Cmd+Space')
    expect(toElectronAccelerator('Mod+Shift+Space', 'win32')).toBe('Control+Shift+Space')
    expect(toElectronAccelerator('Mod+Ctrl+Alt+K', 'darwin')).toBe('Control+Alt+Cmd+K')
  })
})

describe('find-in-session (Mod+F) routing for session and Bot workbench views (#7353)', () => {
  const baseBotContext = (
    overrides: Partial<BotFindInSessionContext> = {},
  ): BotFindInSessionContext => ({
    manageBotId: null,
    memoryDocBotId: null,
    recordBotId: null,
    diffPreviewBotId: null,
    chatSessionId: 'bot-sess-1',
    hasChatSummary: true,
    ...overrides,
  })

  const baseFindContext = (
    overrides: Partial<FindInSessionContext> = {},
  ): FindInSessionContext => ({
    shiftKey: false,
    inCodeEditor: false,
    inTerminal: false,
    inBrowser: false,
    settingsOpen: false,
    hasUsedPane: false,
    layerOpen: false,
    main: { kind: 'session' },
    ...overrides,
  })

  const makeBot = (
    overrides: Partial<
      Pick<Bot, 'id' | 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'>
    > = {},
  ): Pick<Bot, 'id' | 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'> => ({
    id: 'bot-1',
    mainSessionId: 'bot-sess-1',
    defaultChatId: 'main',
    createdAt: 1_700_000_000_000,
    chats: [
      {
        id: 'main',
        kind: 'main',
        sessionId: 'bot-sess-1',
        title: '',
        archived: false,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ],
    ...overrides,
  })

  it('keeps standard session view behavior unchanged and preserves all focus/overlay guards', () => {
    expect(canTriggerFindInSession(baseFindContext())).toBe(true)

    const blockers: Array<Partial<FindInSessionContext>> = [
      { shiftKey: true },
      { inCodeEditor: true },
      { inTerminal: true },
      { inBrowser: true },
      { settingsOpen: true },
      { hasUsedPane: true },
      { layerOpen: true },
    ]
    for (const blocker of blockers) {
      expect(canTriggerFindInSession(baseFindContext(blocker))).toBe(false)
    }

    for (const kind of [
      'new',
      'bot-edit',
      'overview',
      'task',
      'marketplace',
      'artifacts',
      'launch',
    ]) {
      expect(canTriggerFindInSession(baseFindContext({ main: { kind } }))).toBe(false)
    }
  })

  it('allows Mod+F in Bot workbench when an active chat SessionView is shown without overlays', () => {
    expect(
      canTriggerFindInSession(
        baseFindContext({
          main: { kind: 'bot', botId: 'bot-1' },
          bot: baseBotContext(),
        }),
      ),
    ).toBe(true)

    // Existing focus, terminal, browser, editor, used-pane, settings, and dialog guards stay enforced.
    const blockers: Array<Partial<FindInSessionContext>> = [
      { shiftKey: true },
      { inCodeEditor: true },
      { inTerminal: true },
      { inBrowser: true },
      { settingsOpen: true },
      { hasUsedPane: true },
      { layerOpen: true },
    ]
    for (const blocker of blockers) {
      expect(
        canTriggerFindInSession(
          baseFindContext({
            main: { kind: 'bot', botId: 'bot-1' },
            bot: baseBotContext(),
            ...blocker,
          }),
        ),
      ).toBe(false)
    }
  })

  it('does not intercept Mod+F on blank Bot chats or before the chat SessionView summary loads', () => {
    // Blank chat (sessionId === null, e.g. BotEmptyComposer).
    expect(
      canTriggerFindInSession(
        baseFindContext({
          main: { kind: 'bot', botId: 'bot-1' },
          bot: baseBotContext({ chatSessionId: null, hasChatSummary: false }),
        }),
      ),
    ).toBe(false)

    // Session ID known on Bot metadata, but summary is not loaded yet (ThreadSkeleton / hydrating).
    expect(
      canTriggerFindInSession(
        baseFindContext({
          main: { kind: 'bot', botId: 'bot-1' },
          bot: baseBotContext({ chatSessionId: 'bot-sess-1', hasChatSummary: false }),
        }),
      ),
    ).toBe(false)

    // Missing bot context (e.g. bot not loaded / offline backup placeholder).
    expect(
      canTriggerFindInSession(
        baseFindContext({
          main: { kind: 'bot', botId: 'bot-1' },
          bot: undefined,
        }),
      ),
    ).toBe(false)
  })

  it('does not intercept Mod+F when full-page or dialog Bot sub-views are open for the active Bot', () => {
    const subViews: Array<Partial<BotFindInSessionContext>> = [
      { manageBotId: 'bot-1' },
      { memoryDocBotId: 'bot-1' },
      { recordBotId: 'bot-1' },
      { diffPreviewBotId: 'bot-1' },
    ]
    for (const subView of subViews) {
      expect(
        canTriggerFindInSession(
          baseFindContext({
            main: { kind: 'bot', botId: 'bot-1' },
            bot: baseBotContext(subView),
          }),
        ),
      ).toBe(false)
    }

    // Stale sub-view state targeting another Bot must not block the active Bot's chat thread.
    expect(
      canTriggerFindInSession(
        baseFindContext({
          main: { kind: 'bot', botId: 'bot-1' },
          bot: baseBotContext({
            manageBotId: 'bot-2',
            memoryDocBotId: 'bot-2',
            recordBotId: 'bot-2',
            diffPreviewBotId: 'bot-2',
          }),
        }),
      ),
    ).toBe(true)
  })

  it('resolves the active shown Bot chat session accurately across blank and multi-chat threads', () => {
    const freshBlankBot = makeBot({ mainSessionId: null, chats: [] })
    expect(resolveShownBotChatSession(freshBlankBot, undefined)).toBeNull()
    expect(
      canTriggerFindInSession(
        baseFindContext({
          main: { kind: 'bot', botId: freshBlankBot.id },
          bot: baseBotContext({
            chatSessionId: resolveShownBotChatSession(freshBlankBot, undefined),
            hasChatSummary: false,
          }),
        }),
      ),
    ).toBe(false)

    // A Bot with an existing mainSessionId switched to a new blank chat must resolve null
    // (must NOT fall back to mainSessionId and hijack Mod+F on BotEmptyComposer).
    const multiChatBot = makeBot({
      chats: [
        {
          id: 'main',
          kind: 'main',
          sessionId: 'bot-sess-1',
          title: 'Main',
          archived: false,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
        {
          id: 'draft-chat',
          kind: 'user',
          sessionId: null,
          title: '',
          archived: false,
          createdAt: 1_700_000_001_000,
          updatedAt: 1_700_000_001_000,
        },
        {
          id: 'second-chat',
          kind: 'user',
          sessionId: 'bot-sess-2',
          title: 'Deploy',
          archived: false,
          createdAt: 1_700_000_002_000,
          updatedAt: 1_700_000_002_000,
        },
        {
          id: 'archived-chat',
          kind: 'user',
          sessionId: 'bot-sess-old',
          title: 'Old',
          archived: true,
          createdAt: 1_700_000_000_500,
          updatedAt: 1_700_000_000_500,
        },
      ],
    })

    const onBlankSecondChat = resolveShownBotChatSession(multiChatBot, { 'bot-1': 'draft-chat' })
    expect(onBlankSecondChat).toBeNull()
    expect(
      canTriggerFindInSession(
        baseFindContext({
          main: { kind: 'bot', botId: multiChatBot.id },
          bot: baseBotContext({ chatSessionId: onBlankSecondChat, hasChatSummary: true }),
        }),
      ),
    ).toBe(false)

    const onSecondLiveChat = resolveShownBotChatSession(multiChatBot, { 'bot-1': 'second-chat' })
    expect(onSecondLiveChat).toBe('bot-sess-2')
    expect(
      canTriggerFindInSession(
        baseFindContext({
          main: { kind: 'bot', botId: multiChatBot.id },
          bot: baseBotContext({ chatSessionId: onSecondLiveChat, hasChatSummary: true }),
        }),
      ),
    ).toBe(true)

    // Archived chat selection falls back to the default open chat, matching BotWorkbench.
    expect(resolveShownBotChatSession(multiChatBot, { 'bot-1': 'archived-chat' })).toBe(
      'bot-sess-1',
    )
    expect(resolveShownBotChatSession(undefined, { 'bot-1': 'main' })).toBeNull()
  })
})
