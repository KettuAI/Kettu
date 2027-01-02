import { describe, expect, it } from 'vitest'
import enMain from './locales/en/main.json'
import enSettings from './locales/en/settings.json'
import enShell from './locales/en/shell.json'
import enSidebar from './locales/en/sidebar.json'
import zhMain from './locales/zh-CN/main.json'
import zhSettings from './locales/zh-CN/settings.json'
import zhShell from './locales/zh-CN/shell.json'
import zhSidebar from './locales/zh-CN/sidebar.json'
import { resolveShownBotChatSession, type Bot } from './bots'
import { defaultStopShortcut } from './computer-use'
import { CATALOG } from './settings-catalog'
import {
  CUSTOMIZABLE_SHORTCUTS,
  CUSTOMIZABLE_SHORTCUT_IDS,
  DEFAULT_STOP_SESSION_SHORTCUT,
  DOUBLE_ESC_WINDOW_MS,
  DoubleEscGate,
  buildShortcutList,
  builtinReservedShortcuts,
  canTriggerFindInSession,
  customStopSessionBinding,
  eventToShortcut,
  findAllShortcutConflicts,
  findCaptureAreaConflict,
  findShortcutConflict,
  findStopSessionConflict,
  findToggleWindowConflict,
  formatShortcutForPlatform,
  historyShortcutsForPlatform,
  isCustomizableShortcutId,
  isValidStopSessionShortcut,
  isValidToggleWindowShortcut,
  matchesShortcutEvent,
  menuRegistersAcceleratorOnMac,
  pageHandlesCustomizableShortcut,
  resolveShortcut,
  sanitizeStopSessionShortcut,
  sanitizeToggleWindowShortcut,
  shouldAllowShortcutInFocus,
  stopSessionMode,
  toElectronAccelerator,
  tryResetShortcutOverride,
  validateCustomShortcut,
  validateGlobalShortcut,
  validateStopSessionShortcut,
  type BotFindInSessionContext,
  type CustomShortcutOverrides,
  type FindInSessionContext,
  type ShortcutFocusContext,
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

describe('numpad and primary-row digit shortcut recording and matching (#8072)', () => {
  const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'] as const

  it('records and matches Numpad0-Numpad9 with NumLock on across Windows and Linux', () => {
    for (const platform of ['win32', 'linux'] as const) {
      for (const digit of DIGITS) {
        const numpadEvent = {
          key: digit,
          code: `Numpad${digit}`,
          ctrlKey: true,
          altKey: true,
          shiftKey: false,
          metaKey: false,
        }
        const recorded = eventToShortcut(numpadEvent, platform)
        expect(recorded).toEqual({ kind: 'shortcut', shortcut: `Mod+Alt+${digit}` })
        if (recorded.kind !== 'shortcut') continue

        expect(validateCustomShortcut(recorded.shortcut, platform)).toMatchObject({
          ok: true,
          normalized: `Mod+Alt+${digit}`,
        })

        // The recorded numpad press and the matching primary-row digit press both trigger.
        expect(matchesShortcutEvent(numpadEvent, recorded.shortcut, platform)).toBe(true)
        expect(
          matchesShortcutEvent(
            { ...numpadEvent, code: `Digit${digit}` },
            recorded.shortcut,
            platform,
          ),
        ).toBe(true)

        // Different digits and mismatched modifiers must not trigger.
        const otherDigit = String((Number(digit) + 1) % 10)
        expect(
          matchesShortcutEvent(
            { ...numpadEvent, key: otherDigit, code: `Numpad${otherDigit}` },
            recorded.shortcut,
            platform,
          ),
        ).toBe(false)
        expect(
          matchesShortcutEvent({ ...numpadEvent, altKey: false }, recorded.shortcut, platform),
        ).toBe(false)
        expect(
          matchesShortcutEvent({ ...numpadEvent, shiftKey: true }, recorded.shortcut, platform),
        ).toBe(false)
      }
    }
  })

  it('records and matches Numpad0-Numpad9 on macOS alongside primary-row digits', () => {
    for (const digit of DIGITS) {
      const ctrlEvent = {
        key: digit,
        code: `Numpad${digit}`,
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
        metaKey: false,
      }
      const recordedCtrl = eventToShortcut(ctrlEvent, 'darwin')
      expect(recordedCtrl).toEqual({ kind: 'shortcut', shortcut: `Ctrl+${digit}` })
      expect(validateCustomShortcut(`Ctrl+${digit}`, 'darwin')).toMatchObject({
        ok: true,
        normalized: `Ctrl+${digit}`,
      })
      expect(matchesShortcutEvent(ctrlEvent, `Ctrl+${digit}`, 'darwin')).toBe(true)
      expect(
        matchesShortcutEvent({ ...ctrlEvent, code: `Digit${digit}` }, `Ctrl+${digit}`, 'darwin'),
      ).toBe(true)
      // Cmd and Ctrl remain distinct on macOS.
      expect(matchesShortcutEvent(ctrlEvent, `Mod+${digit}`, 'darwin')).toBe(false)
      expect(
        matchesShortcutEvent(
          { ...ctrlEvent, ctrlKey: false, metaKey: true },
          `Ctrl+${digit}`,
          'darwin',
        ),
      ).toBe(false)

      // Cmd+Alt, Alt, and Ctrl+Shift numpad combos also record and match on macOS.
      const cmdAltEvent = {
        key: digit,
        code: `Numpad${digit}`,
        metaKey: true,
        altKey: true,
        ctrlKey: false,
        shiftKey: false,
      }
      expect(eventToShortcut(cmdAltEvent, 'darwin')).toEqual({
        kind: 'shortcut',
        shortcut: `Mod+Alt+${digit}`,
      })
      expect(matchesShortcutEvent(cmdAltEvent, `Mod+Alt+${digit}`, 'darwin')).toBe(true)

      const ctrlShiftEvent = {
        key: digit,
        code: `Numpad${digit}`,
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        metaKey: false,
      }
      expect(eventToShortcut(ctrlShiftEvent, 'darwin')).toEqual({
        kind: 'shortcut',
        shortcut: `Ctrl+Shift+${digit}`,
      })
      expect(matchesShortcutEvent(ctrlShiftEvent, `Ctrl+Shift+${digit}`, 'darwin')).toBe(true)
    }
  })

  it('does not falsely match digit shortcuts when NumLock is off on Windows/Linux', () => {
    const navCases: ReadonlyArray<{ digit: string; eventKey: string; canonicalNav: string }> = [
      { digit: '1', eventKey: 'End', canonicalNav: 'End' },
      { digit: '2', eventKey: 'ArrowDown', canonicalNav: 'Down' },
      { digit: '3', eventKey: 'PageDown', canonicalNav: 'PageDown' },
      { digit: '4', eventKey: 'ArrowLeft', canonicalNav: 'Left' },
      { digit: '6', eventKey: 'ArrowRight', canonicalNav: 'Right' },
      { digit: '7', eventKey: 'Home', canonicalNav: 'Home' },
      { digit: '8', eventKey: 'ArrowUp', canonicalNav: 'Up' },
      { digit: '9', eventKey: 'PageUp', canonicalNav: 'PageUp' },
    ]

    for (const platform of ['win32', 'linux'] as const) {
      for (const { digit, eventKey, canonicalNav } of navCases) {
        const navEvent = {
          key: eventKey,
          code: `Numpad${digit}`,
          ctrlKey: true,
          altKey: true,
          shiftKey: false,
          metaKey: false,
        }
        // NumLock-off navigation presses must never trigger digit shortcuts.
        expect(matchesShortcutEvent(navEvent, `Mod+Alt+${digit}`, platform)).toBe(false)
        expect(matchesShortcutEvent({ ...navEvent, altKey: false }, `Mod+${digit}`, platform)).toBe(
          false,
        )

        // Recording and matching agree on the navigation key, including with Alt held.
        const recordedNav = eventToShortcut(navEvent, platform)
        expect(recordedNav).toEqual({ kind: 'shortcut', shortcut: `Mod+Alt+${canonicalNav}` })
        expect(matchesShortcutEvent(navEvent, `Mod+Alt+${canonicalNav}`, platform)).toBe(true)
        // Turning NumLock back on stops matching the navigation binding.
        expect(
          matchesShortcutEvent({ ...navEvent, key: digit }, `Mod+Alt+${canonicalNav}`, platform),
        ).toBe(false)
      }

      // Unsupported NumLock-off keys (Insert on Numpad0, Clear/Unidentified on Numpad5) never match digits.
      for (const unsupported of [
        { digit: '0', key: 'Insert' },
        { digit: '5', key: 'Clear' },
        { digit: '5', key: 'Unidentified' },
      ]) {
        const event = {
          key: unsupported.key,
          code: `Numpad${unsupported.digit}`,
          ctrlKey: true,
          altKey: true,
          shiftKey: false,
          metaKey: false,
        }
        expect(eventToShortcut(event, platform)).toEqual({ kind: 'unsupported' })
        expect(matchesShortcutEvent(event, `Mod+Alt+${unsupported.digit}`, platform)).toBe(false)
      }

      // A mismatched numpad code/key pair is rejected symmetrically by recording and matching.
      const mismatched = {
        key: '8',
        code: 'Numpad7',
        ctrlKey: true,
        altKey: true,
        shiftKey: false,
        metaKey: false,
      }
      expect(eventToShortcut(mismatched, platform)).toEqual({ kind: 'unsupported' })
      expect(matchesShortcutEvent(mismatched, 'Mod+Alt+7', platform)).toBe(false)
      expect(matchesShortcutEvent(mismatched, 'Mod+Alt+8', platform)).toBe(false)
    }
  })

  it('preserves physical Digit0-Digit9 matching across Shift, Option, non-US layouts, and code-less events', () => {
    const shiftedDigit7 = {
      key: '&',
      code: 'Digit7',
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
    }
    expect(eventToShortcut(shiftedDigit7, 'win32')).toEqual({
      kind: 'shortcut',
      shortcut: 'Mod+Shift+7',
    })
    expect(matchesShortcutEvent(shiftedDigit7, 'Mod+Shift+7', 'win32')).toBe(true)

    // macOS Option+Digit7 emits a non-digit character, but physical Digit7 still normalizes to '7'.
    const macOptionDigit7 = {
      key: '\u00b6',
      code: 'Digit7',
      altKey: true,
      ctrlKey: false,
      shiftKey: false,
      metaKey: false,
    }
    expect(eventToShortcut(macOptionDigit7, 'darwin')).toEqual({
      kind: 'shortcut',
      shortcut: 'Alt+7',
    })
    expect(matchesShortcutEvent(macOptionDigit7, 'Alt+7', 'darwin')).toBe(true)

    // French AZERTY top-row Digit7 emits accented character without Shift, still matching Digit7.
    const azertyDigit7 = {
      key: '\u00e8',
      code: 'Digit7',
      ctrlKey: true,
      altKey: true,
      shiftKey: false,
      metaKey: false,
    }
    expect(eventToShortcut(azertyDigit7, 'linux')).toEqual({
      kind: 'shortcut',
      shortcut: 'Mod+Alt+7',
    })
    expect(matchesShortcutEvent(azertyDigit7, 'Mod+Alt+7', 'linux')).toBe(true)

    // Synthetic events without a physical code still fall back to event.key.
    const codelessDigit7 = { key: '7', ctrlKey: true, altKey: true }
    expect(eventToShortcut(codelessDigit7, 'win32')).toEqual({
      kind: 'shortcut',
      shortcut: 'Mod+Alt+7',
    })
    expect(matchesShortcutEvent(codelessDigit7, 'Mod+Alt+7', 'win32')).toBe(true)
  })
})

describe('single-row shortcut reset conflict detection (#8071)', () => {
  it('blocks resetting an action whose default is occupied by another rebound shortcut', () => {
    const overrides: CustomShortcutOverrides = {
      searchSessions: 'Mod+Shift+K',
      toggleSidebar: 'Mod+K',
    }
    const snapshot = { ...overrides }

    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      for (const desktop of [true, false]) {
        const blocked = tryResetShortcutOverride(overrides, 'searchSessions', platform, {
          desktop,
        })
        expect(blocked).toEqual({
          ok: false,
          conflict: {
            kind: 'custom',
            actionId: 'toggleSidebar',
            binding: 'Mod+K',
          },
        })
        // Blocked reset leaves existing overrides untouched.
        expect(overrides).toEqual(snapshot)

        // Resetting toggleSidebar back to its free default Mod+B succeeds.
        const freed = tryResetShortcutOverride(overrides, 'toggleSidebar', platform, { desktop })
        expect(freed).toEqual({
          ok: true,
          overrides: { searchSessions: 'Mod+Shift+K' },
        })
        if (!freed.ok) continue

        // Once Mod+K is free again, resetting searchSessions succeeds cleanly.
        expect(
          tryResetShortcutOverride(freed.overrides, 'searchSessions', platform, { desktop }),
        ).toEqual({
          ok: true,
          overrides: {},
        })
      }
    }
  })

  it('blocks both sides when two actions have swapped default shortcuts', () => {
    const swapped: CustomShortcutOverrides = {
      searchSessions: 'Mod+B',
      toggleSidebar: 'Mod+K',
    }

    expect(tryResetShortcutOverride(swapped, 'searchSessions', 'win32', { desktop: true })).toEqual(
      {
        ok: false,
        conflict: { kind: 'custom', actionId: 'toggleSidebar', binding: 'Mod+K' },
      },
    )
    expect(tryResetShortcutOverride(swapped, 'toggleSidebar', 'win32', { desktop: true })).toEqual({
      ok: false,
      conflict: { kind: 'custom', actionId: 'searchSessions', binding: 'Mod+B' },
    })
  })

  it('respects platform Mod/Ctrl equivalence when checking reset conflicts', () => {
    // toggleTerminal defaults to Ctrl+`, which collides with Mod+` on Windows/Linux but not macOS.
    const terminalOverrides: CustomShortcutOverrides = {
      toggleTerminal: 'Mod+Shift+T',
      searchSessions: 'Mod+`',
    }
    for (const platform of ['win32', 'linux'] as const) {
      expect(
        tryResetShortcutOverride(terminalOverrides, 'toggleTerminal', platform, { desktop: true }),
      ).toEqual({
        ok: false,
        conflict: { kind: 'custom', actionId: 'searchSessions', binding: 'Mod+`' },
      })
    }
    expect(
      tryResetShortcutOverride(terminalOverrides, 'toggleTerminal', 'darwin', { desktop: true }),
    ).toEqual({
      ok: true,
      overrides: { searchSessions: 'Mod+`' },
    })

    // Hand-edited Ctrl+K on toggleSidebar collides with Mod+K (searchSessions default) on Windows/Linux.
    const ctrlKOverrides: CustomShortcutOverrides = {
      searchSessions: 'Mod+Shift+K',
      toggleSidebar: 'Ctrl+K',
    }
    expect(
      tryResetShortcutOverride(ctrlKOverrides, 'searchSessions', 'win32', { desktop: true }),
    ).toEqual({
      ok: false,
      conflict: { kind: 'custom', actionId: 'toggleSidebar', binding: 'Ctrl+K' },
    })
    expect(
      tryResetShortcutOverride(ctrlKOverrides, 'searchSessions', 'darwin', { desktop: true }),
    ).toEqual({
      ok: true,
      overrides: { toggleSidebar: 'Ctrl+K' },
    })
  })

  it('respects desktop context for desktopOnly shortcuts, toggleWindow, and stopShortcut', () => {
    // Desktop-only openProject occupying Mod+K blocks reset on Desktop, but not on Web.
    const desktopOnlyOverrides: CustomShortcutOverrides = {
      searchSessions: 'Mod+Shift+K',
      openProject: 'Mod+K',
    }
    expect(
      tryResetShortcutOverride(desktopOnlyOverrides, 'searchSessions', 'win32', { desktop: true }),
    ).toEqual({
      ok: false,
      conflict: { kind: 'custom', actionId: 'openProject', binding: 'Mod+K' },
    })
    expect(
      tryResetShortcutOverride(desktopOnlyOverrides, 'searchSessions', 'win32', { desktop: false }),
    ).toEqual({
      ok: true,
      overrides: { openProject: 'Mod+K' },
    })

    // Resetting desktop-only openProject back to Mod+O is blocked on Desktop if searchSessions took Mod+O.
    const openProjectOverrides: CustomShortcutOverrides = {
      openProject: 'Mod+Shift+O',
      searchSessions: 'Mod+O',
    }
    expect(
      tryResetShortcutOverride(openProjectOverrides, 'openProject', 'win32', { desktop: true }),
    ).toEqual({
      ok: false,
      conflict: { kind: 'custom', actionId: 'searchSessions', binding: 'Mod+O' },
    })

    // Global toggleWindow shortcut blocks reset on Desktop, but is ignored on Web.
    const singleOverride: CustomShortcutOverrides = { searchSessions: 'Mod+Shift+K' }
    expect(
      tryResetShortcutOverride(singleOverride, 'searchSessions', 'darwin', {
        desktop: true,
        toggleWindowShortcut: 'Mod+K',
      }),
    ).toEqual({
      ok: false,
      conflict: { kind: 'toggle-window', binding: 'Mod+K' },
    })
    expect(
      tryResetShortcutOverride(singleOverride, 'searchSessions', 'darwin', {
        desktop: false,
        toggleWindowShortcut: 'Mod+K',
      }),
    ).toEqual({
      ok: true,
      overrides: {},
    })

    // Computer use stopShortcut blocks reset on Desktop, but is ignored on Web.
    expect(
      tryResetShortcutOverride(singleOverride, 'searchSessions', 'darwin', {
        desktop: true,
        stopShortcut: 'Command+K',
      }),
    ).toEqual({
      ok: false,
      conflict: { kind: 'stop-shortcut', binding: 'Mod+K' },
    })
    expect(
      tryResetShortcutOverride(singleOverride, 'searchSessions', 'win32', {
        desktop: true,
        stopShortcut: 'Control+K',
      }),
    ).toEqual({
      ok: false,
      conflict: { kind: 'stop-shortcut', binding: 'Ctrl+K' },
    })
    expect(
      tryResetShortcutOverride(singleOverride, 'searchSessions', 'win32', {
        desktop: false,
        stopShortcut: 'Control+K',
      }),
    ).toEqual({
      ok: true,
      overrides: {},
    })
  })

  it('preserves unrelated overrides when a non-conflicting single-row reset succeeds', () => {
    const overrides: CustomShortcutOverrides = {
      searchSessions: 'Mod+Shift+K',
      toggleSidebar: 'Mod+Alt+B',
      settings: 'Mod+Shift+,',
    }
    expect(
      tryResetShortcutOverride(overrides, 'searchSessions', 'win32', { desktop: true }),
    ).toEqual({
      ok: true,
      overrides: {
        toggleSidebar: 'Mod+Alt+B',
        settings: 'Mod+Shift+,',
      },
    })
  })
})

describe('shortcut list desktopOnly filtering (#8073)', () => {
  it('omits openProject on Web so rebinding searchSessions to Mod+O produces no duplicate row', () => {
    const overrides: CustomShortcutOverrides = { searchSessions: 'Mod+O' }

    // On Web, Mod+O is free because openProject is desktop-only.
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      expect(
        findShortcutConflict('searchSessions', 'Mod+O', {}, platform, { desktop: false }),
      ).toBeNull()

      const webList = buildShortcutList({
        sendKey: 'enter',
        desktop: false,
        overrides,
        historyShortcuts: historyShortcutsForPlatform(platform),
      })
      expect(webList.some((row) => row.action === 'openProject')).toBe(false)
      expect(webList.filter((row) => row.keys === 'Mod+O')).toEqual([
        { group: 'general', action: 'searchSessions', keys: 'Mod+O' },
      ])
    }
  })

  it('matches CUSTOMIZABLE_SHORTCUTS desktopOnly metadata on Web and Desktop', () => {
    const overrides: CustomShortcutOverrides = {
      searchSessions: 'Mod+Shift+K',
      openProject: 'Mod+Shift+O',
      toggleAlwaysOnTop: 'Alt+Shift+P',
    }
    const desktopList = buildShortcutList({
      sendKey: 'enter',
      runningSend: 'queue',
      desktop: true,
      overrides,
      toggleWindow: 'Alt+Space',
    })
    const webList = buildShortcutList({
      sendKey: 'enter',
      runningSend: 'queue',
      desktop: false,
      overrides,
      toggleWindow: 'Alt+Space',
    })

    const desktopActions = new Map(desktopList.map((item) => [item.action, item]))
    const webActions = new Map(webList.map((item) => [item.action, item]))

    // Desktop includes every customizable shortcut plus desktop-only quit and toggleWindow.
    for (const def of CUSTOMIZABLE_SHORTCUTS) {
      expect(desktopActions.get(def.id)).toEqual({
        group: def.group,
        action: def.id,
        keys: resolveShortcut(def.id, overrides),
      })
    }
    expect(desktopActions.get('quit')).toEqual({
      group: 'general',
      action: 'quit',
      keys: 'Mod+Q',
    })
    expect(desktopActions.get('toggleWindow')).toEqual({
      group: 'general',
      action: 'toggleWindow',
      keys: 'Alt+Space',
    })

    // Web omits every desktopOnly customizable shortcut (openProject, toggleAlwaysOnTop, etc.),
    // plus desktop-only quit and toggleWindow, while keeping every cross-client shortcut.
    const desktopOnlyDefs = CUSTOMIZABLE_SHORTCUTS.filter((def) => def.desktopOnly)
    expect(desktopOnlyDefs.map((def) => def.id)).toEqual(['openProject', 'toggleAlwaysOnTop'])
    for (const def of desktopOnlyDefs) {
      expect(webActions.has(def.id)).toBe(false)
    }
    expect(webActions.has('quit')).toBe(false)
    expect(webActions.has('toggleWindow')).toBe(false)

    for (const def of CUSTOMIZABLE_SHORTCUTS.filter((item) => !item.desktopOnly)) {
      expect(webActions.get(def.id)).toEqual({
        group: def.group,
        action: def.id,
        keys: resolveShortcut(def.id, overrides),
      })
    }
  })

  it('defaults to desktop mode and reflects composer sendKey and runningSend settings', () => {
    const defaultDesktop = buildShortcutList({ sendKey: 'mod-enter', runningSend: 'steer' })
    expect(defaultDesktop.some((row) => row.action === 'openProject')).toBe(true)
    expect(defaultDesktop.some((row) => row.action === 'toggleAlwaysOnTop')).toBe(true)
    expect(defaultDesktop.some((row) => row.action === 'quit')).toBe(true)
    expect(defaultDesktop.some((row) => row.action === 'toggleWindow')).toBe(false)
    expect(defaultDesktop.find((row) => row.action === 'send')?.keys).toBe('Mod+Enter')
    expect(defaultDesktop.find((row) => row.action === 'queue')?.keys).toBe('Mod+Shift+Enter')
    expect(defaultDesktop.find((row) => row.action === 'newLine')?.keys).toBe('Enter')

    const quickReplyDesktop = buildShortcutList({ sendKey: 'enter', runningSend: 'quickReply' })
    expect(quickReplyDesktop.find((row) => row.action === 'queue')?.keys).toBe('Mod+Enter')
  })

  it('places editable shortcuts before fixed shortcuts within every group', () => {
    const list = buildShortcutList({ sendKey: 'enter', runningSend: 'queue', desktop: true })
    for (const group of ['general', 'terminal', 'sessions', 'composer'] as const) {
      const items = list.filter((row) => row.group === group)
      let seenFixed = false
      for (const item of items) {
        const editable = isCustomizableShortcutId(item.action)
        if (!editable) seenFixed = true
        else expect(seenFixed).toBe(false)
      }
    }
  })
})

describe('markAllRead shortcut', () => {
  it('has shortcut and palette labels in both locales', () => {
    for (const [settings, shell, sidebar] of [
      [enSettings, enShell, enSidebar],
      [zhSettings, zhShell, zhSidebar],
    ] as const) {
      const { name, description } = settings.shortcuts.items.markAllRead
      expect(name.trim()).not.toBe('')
      expect(description.trim()).not.toBe('')
      expect(shell.shortcuts.markAllRead).toBe(name)
      expect(sidebar.search.action.markAllRead).toBe(name)
    }
  })

  it.each(['darwin', 'win32', 'linux'])('has a free default on %s', (platform) => {
    const binding = resolveShortcut('markAllRead', {})
    expect(binding).toBe('Mod+Shift+M')
    expect(findShortcutConflict('markAllRead', binding, {}, platform)).toBeNull()
    const modifier = platform === 'darwin' ? { metaKey: true } : { ctrlKey: true }
    const key = { ...modifier, key: 'M', code: 'KeyM', shiftKey: true }
    expect(matchesShortcutEvent(key, binding, platform)).toBe(true)
    expect(matchesShortcutEvent({ ...key, shiftKey: false }, binding, platform)).toBe(false)
    expect(findShortcutConflict('searchSessions', binding, {}, platform)).toMatchObject({
      kind: 'custom',
      actionId: 'markAllRead',
    })
  })

  it.each([true, false])('lists the configured sessions binding (desktop: %s)', (desktop) => {
    const overrides = { markAllRead: 'Mod+Alt+M' }
    const list = buildShortcutList({ sendKey: 'enter', overrides, desktop })
    expect(list).toContainEqual({ group: 'sessions', action: 'markAllRead', keys: 'Mod+Alt+M' })
    expect(CATALOG['shortcuts.markAllRead'].row).toBe('shortcut-markAllRead')
  })

  it.each(['darwin', 'win32', 'linux'])(
    'respects recording and terminal focus on %s',
    (platform) => {
      const base: ShortcutFocusContext = {
        recording: false,
        inTerminal: false,
        inCodeEditor: false,
        inTextInput: false,
        inComposer: false,
      }
      const binding = resolveShortcut('markAllRead', {})
      const allowed = (focus: Partial<ShortcutFocusContext>) =>
        shouldAllowShortcutInFocus('markAllRead', binding, { ...base, ...focus }, platform, false)
      expect(allowed({ inComposer: true })).toBe(true)
      expect(allowed({ inCodeEditor: true })).toBe(false)
      expect(allowed({ recording: true })).toBe(false)
      expect(allowed({ inTerminal: true })).toBe(platform === 'darwin')
      expect(
        shouldAllowShortcutInFocus(
          'markAllRead',
          'Mod+Alt+M',
          { ...base, inTerminal: true },
          platform,
          true,
        ),
      ).toBe(false)
    },
  )
})

describe('toggleSidePanel shortcut (#6440)', () => {
  it('registers directly after toggleSidebar in general group for Desktop, Web, and macOS menu', () => {
    const sidebarIdx = CUSTOMIZABLE_SHORTCUT_IDS.indexOf('toggleSidebar')
    expect(CUSTOMIZABLE_SHORTCUT_IDS[sidebarIdx + 1]).toBe('toggleSidePanel')

    const def = CUSTOMIZABLE_SHORTCUTS[sidebarIdx + 1]
    expect(def).toEqual({
      id: 'toggleSidePanel',
      group: 'general',
      defaultKeys: 'Mod+Shift+B',
      macMenu: true,
    })

    for (const desktop of [true, false]) {
      const list = buildShortcutList({ sendKey: 'enter', desktop })
      const idx = list.findIndex((row) => row.action === 'toggleSidebar')
      expect(list[idx + 1]).toEqual({
        group: 'general',
        action: 'toggleSidePanel',
        keys: 'Mod+Shift+B',
      })
    }

    expect(formatShortcutForPlatform('Mod+Shift+B', 'darwin')).toBe('⇧⌘B')
    expect(formatShortcutForPlatform('Mod+Shift+B', 'win32')).toBe('Ctrl+Shift+B')
    expect(formatShortcutForPlatform('Mod+Shift+B', 'linux')).toBe('Ctrl+Shift+B')
    expect(toElectronAccelerator('Mod+Shift+B', 'darwin')).toBe('Shift+Cmd+B')
    expect(toElectronAccelerator('Mod+Shift+B', 'win32')).toBe('Control+Shift+B')
  })

  it('matches Cmd+Shift+B on macOS and Ctrl+Shift+B on Windows/Linux without colliding with Mod+B', () => {
    expect(
      matchesShortcutEvent(
        { key: 'B', code: 'KeyB', metaKey: true, shiftKey: true },
        'Mod+Shift+B',
        'darwin',
      ),
    ).toBe(true)
    expect(
      matchesShortcutEvent({ key: 'b', code: 'KeyB', metaKey: true }, 'Mod+Shift+B', 'darwin'),
    ).toBe(false)
    expect(
      matchesShortcutEvent(
        { key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true },
        'Mod+Shift+B',
        'win32',
      ),
    ).toBe(true)
    expect(
      matchesShortcutEvent(
        { key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true },
        'Mod+Shift+B',
        'linux',
      ),
    ).toBe(true)
    expect(
      matchesShortcutEvent(
        { key: 'B', code: 'KeyB', ctrlKey: true, altKey: true, shiftKey: true },
        'Mod+Shift+B',
        'win32',
      ),
    ).toBe(false)
  })

  it('detects conflicts with Mod+Shift+B and respects custom overrides and resets', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      expect(findShortcutConflict('toggleSidebar', 'Mod+Shift+B', {}, platform)).toEqual({
        kind: 'custom',
        actionId: 'toggleSidePanel',
        binding: 'Mod+Shift+B',
      })
      expect(findShortcutConflict('toggleSidePanel', 'Mod+B', {}, platform)).toEqual({
        kind: 'custom',
        actionId: 'toggleSidebar',
        binding: 'Mod+B',
      })
      expect(findToggleWindowConflict('Mod+Shift+B', {}, platform)).toEqual({
        kind: 'custom',
        actionId: 'toggleSidePanel',
        binding: 'Mod+Shift+B',
      })
    }

    // Rebinding toggleSidePanel frees Mod+Shift+B for another action, and blocks resetting back while taken.
    const swapped: CustomShortcutOverrides = {
      toggleSidePanel: 'Mod+Alt+B',
      toggleSidebar: 'Mod+Shift+B',
    }
    expect(
      findShortcutConflict(
        'toggleSidebar',
        'Mod+Shift+B',
        { toggleSidePanel: 'Mod+Alt+B' },
        'darwin',
      ),
    ).toBeNull()
    expect(
      tryResetShortcutOverride(swapped, 'toggleSidePanel', 'darwin', { desktop: true }),
    ).toEqual({
      ok: false,
      conflict: { kind: 'custom', actionId: 'toggleSidebar', binding: 'Mod+Shift+B' },
    })
    expect(
      tryResetShortcutOverride({ toggleSidePanel: 'Mod+Alt+B' }, 'toggleSidePanel', 'win32', {
        desktop: false,
      }),
    ).toEqual({ ok: true, overrides: {} })
  })

  it('uses the same focus policy as toggleSidebar across every focus context and platform', () => {
    const base: ShortcutFocusContext = {
      recording: false,
      inTerminal: false,
      inCodeEditor: false,
      inTextInput: false,
      inComposer: false,
    }
    const contexts: ShortcutFocusContext[] = [
      base,
      { ...base, recording: true },
      { ...base, inTerminal: true },
      { ...base, inCodeEditor: true },
      { ...base, inTextInput: true },
      { ...base, inComposer: true },
    ]
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      for (const focus of contexts) {
        expect(
          shouldAllowShortcutInFocus('toggleSidePanel', 'Mod+Shift+B', focus, platform, false),
        ).toBe(shouldAllowShortcutInFocus('toggleSidebar', 'Mod+B', focus, platform, false))
        expect(
          shouldAllowShortcutInFocus('toggleSidePanel', 'Alt+Shift+B', focus, platform, true),
        ).toBe(shouldAllowShortcutInFocus('toggleSidebar', 'Alt+Shift+B', focus, platform, true))
      }
    }
  })

  it('registers on macOS View menu by default and lets the page handle Web, Windows/Linux, and custom bindings', () => {
    expect(menuRegistersAcceleratorOnMac('toggleSidePanel', {})).toBe(true)
    expect(menuRegistersAcceleratorOnMac('toggleSidePanel', { toggleSidePanel: 'Mod+Alt+B' })).toBe(
      false,
    )

    expect(pageHandlesCustomizableShortcut('toggleSidePanel', {}, 'darwin', 'desktop')).toBe(false)
    expect(
      pageHandlesCustomizableShortcut(
        'toggleSidePanel',
        { toggleSidePanel: 'Mod+Alt+B' },
        'darwin',
        'desktop',
      ),
    ).toBe(true)
    expect(pageHandlesCustomizableShortcut('toggleSidePanel', {}, 'darwin', 'web')).toBe(true)
    expect(pageHandlesCustomizableShortcut('toggleSidePanel', {}, 'win32', 'desktop')).toBe(true)
    expect(pageHandlesCustomizableShortcut('toggleSidePanel', {}, 'win32', 'web')).toBe(true)
    expect(pageHandlesCustomizableShortcut('toggleSidePanel', {}, 'linux', 'desktop')).toBe(true)
  })

  it('registers toggleSidePanel in settings catalog and en/zh-CN shell, settings, and main locales', () => {
    expect(CATALOG['shortcuts.toggleSidePanel']).toMatchObject({
      section: 'shortcuts',
      row: 'shortcut-toggleSidePanel',
      group: 'shortcuts.groups.general',
      name: 'shortcuts.items.toggleSidePanel.name',
      description: 'shortcuts.items.toggleSidePanel.description',
    })
    expect(enShell.shortcuts.toggleSidePanel).toBe('Show or hide side panel')
    expect(zhShell.shortcuts.toggleSidePanel).toBe('显示或隐藏侧边面板')
    expect(enSettings.shortcuts.items.toggleSidePanel.name).toBe('Show or hide side panel')
    expect(zhSettings.shortcuts.items.toggleSidePanel.name).toBe('显示或隐藏侧边面板')
    expect(enMain.menu.toggleSidePanel).toBe('Show or Hide Side Panel')
    expect(zhMain.menu.toggleSidePanel).toBe('显示或隐藏侧边面板')
  })
})

describe('area capture shortcut conflicts', () => {
  it('is checked against every other shortcut, and they against it', () => {
    expect(findCaptureAreaConflict('Mod+K', null, 'darwin')).toMatchObject({ kind: 'custom' })
    expect(findCaptureAreaConflict('Mod+F', null, 'darwin')).toMatchObject({ kind: 'builtin' })
    expect(
      findCaptureAreaConflict('Alt+Space', null, 'darwin', { toggleWindowShortcut: 'Alt+Space' }),
    ).toMatchObject({ kind: 'toggle-window' })
    expect(findCaptureAreaConflict('Mod+Alt+4', null, 'darwin')).toBeNull()

    const taken = { captureAreaShortcut: 'Mod+Alt+4' }
    expect(findToggleWindowConflict('Mod+Alt+4', null, 'darwin', taken)).toMatchObject({
      kind: 'capture-area',
    })
    expect(findShortcutConflict('newSession', 'Mod+Alt+4', null, 'darwin', taken)).toMatchObject({
      kind: 'capture-area',
    })
  })
})

describe('Git menu and diff shortcuts (#11102)', () => {
  it('registers commit, commit-and-push, next change, and previous change in the git group', () => {
    expect(CUSTOMIZABLE_SHORTCUT_IDS.slice(-4)).toEqual([
      'gitCommit',
      'gitCommitAndPush',
      'gitNextChange',
      'gitPreviousChange',
    ])

    for (const desktop of [true, false]) {
      const list = buildShortcutList({ sendKey: 'enter', desktop })
      expect(list.filter((row) => row.group === 'git')).toEqual([
        { group: 'git', action: 'gitCommit', keys: 'Mod+Enter' },
        { group: 'git', action: 'gitCommitAndPush', keys: 'Mod+Shift+Enter' },
        { group: 'git', action: 'gitNextChange', keys: 'F7' },
        { group: 'git', action: 'gitPreviousChange', keys: 'Shift+F7' },
      ])
    }

    expect(formatShortcutForPlatform('Mod+Enter', 'darwin')).toBe('⌘↩')
    expect(formatShortcutForPlatform('Mod+Shift+Enter', 'darwin')).toBe('⇧⌘↩')
    expect(formatShortcutForPlatform('F7', 'darwin')).toBe('F7')
    expect(formatShortcutForPlatform('Shift+F7', 'darwin')).toBe('⇧F7')
    expect(formatShortcutForPlatform('Mod+Enter', 'win32')).toBe('Ctrl+Enter')
    expect(formatShortcutForPlatform('Mod+Shift+Enter', 'win32')).toBe('Ctrl+Shift+Enter')
    expect(toElectronAccelerator('Mod+Enter', 'darwin')).toBe('Cmd+Enter')
    expect(toElectronAccelerator('Mod+Shift+Enter', 'darwin')).toBe('Shift+Cmd+Enter')
  })

  it('never registers macOS menu accelerators and stays isolated from the composer', () => {
    const gitIds = ['gitCommit', 'gitCommitAndPush', 'gitNextChange', 'gitPreviousChange'] as const
    for (const id of gitIds) {
      expect(menuRegistersAcceleratorOnMac(id)).toBe(false)
      expect(menuRegistersAcceleratorOnMac(id, { [id]: 'Mod+Alt+G' })).toBe(false)
    }

    const base = {
      recording: false,
      inTerminal: false,
      inCodeEditor: false,
      inTextInput: false,
      inComposer: false,
    }
    for (const id of ['gitCommit', 'gitCommitAndPush'] as const) {
      const keys = resolveShortcut(id)
      expect(
        shouldAllowShortcutInFocus(id, keys, { ...base, inComposer: true }, 'darwin', false),
      ).toBe(false)
      expect(
        shouldAllowShortcutInFocus(id, keys, { ...base, inTerminal: true }, 'darwin', false),
      ).toBe(false)
      expect(
        shouldAllowShortcutInFocus(id, keys, { ...base, inCodeEditor: true }, 'darwin', false),
      ).toBe(false)
      expect(
        shouldAllowShortcutInFocus(id, keys, { ...base, inGitPane: false }, 'darwin', false),
      ).toBe(false)
      expect(
        shouldAllowShortcutInFocus(id, keys, { ...base, inGitPane: true }, 'darwin', false),
      ).toBe(true)
      expect(
        shouldAllowShortcutInFocus(
          id,
          keys,
          { ...base, inGitPane: true, recording: true },
          'darwin',
          false,
        ),
      ).toBe(false)
    }
    for (const id of ['gitNextChange', 'gitPreviousChange'] as const) {
      const keys = resolveShortcut(id)
      expect(
        shouldAllowShortcutInFocus(id, keys, { ...base, inTerminal: true }, 'darwin', false),
      ).toBe(false)
      expect(
        shouldAllowShortcutInFocus(id, keys, { ...base, recording: true }, 'darwin', false),
      ).toBe(false)
      expect(shouldAllowShortcutInFocus(id, keys, base, 'darwin', false)).toBe(true)
    }
  })

  it('registers all four Git shortcuts in settings catalog and en/zh-CN locales', () => {
    for (const id of [
      'gitCommit',
      'gitCommitAndPush',
      'gitNextChange',
      'gitPreviousChange',
    ] as const) {
      expect(CATALOG[`shortcuts.${id}`]).toMatchObject({
        section: 'shortcuts',
        row: `shortcut-${id}`,
        group: 'shortcuts.groups.git',
        name: `shortcuts.items.${id}.name`,
        description: `shortcuts.items.${id}.description`,
      })
      expect(enShell.shortcuts[id]).toBeTruthy()
      expect(zhShell.shortcuts[id]).toBeTruthy()
      expect(enSettings.shortcuts.items[id].name).toBeTruthy()
      expect(zhSettings.shortcuts.items[id].name).toBeTruthy()
    }
    expect(enMain.menu.git).toBe('Git')
    expect(zhMain.menu.git).toBe('Git')
    expect(enMain.menu.gitInit).toBe('Initialize Git')
    expect(zhMain.menu.gitInit).toBe('初始化 Git')
  })
})

describe('built-in shortcuts visibility and Mod+T browser scoping (#12334)', () => {
  it('includes filesSearch, newBrowserTab, and platform-specific devTools in buildShortcutList', () => {
    const macDesktop = buildShortcutList({ sendKey: 'enter', desktop: true, platform: 'darwin' })
    expect(macDesktop.find((row) => row.action === 'filesSearch')).toEqual({
      group: 'general',
      action: 'filesSearch',
      keys: 'Mod+P',
    })
    expect(macDesktop.find((row) => row.action === 'newBrowserTab')).toEqual({
      group: 'general',
      action: 'newBrowserTab',
      keys: 'Mod+T',
    })
    expect(macDesktop.find((row) => row.action === 'devTools')).toEqual({
      group: 'general',
      action: 'devTools',
      keys: 'Mod+Alt+I',
    })

    const winDesktop = buildShortcutList({
      sendKey: 'enter',
      desktop: true,
      platform: 'win32',
      historyShortcuts: historyShortcutsForPlatform('win32'),
    })
    expect(winDesktop.find((row) => row.action === 'devTools')).toEqual({
      group: 'general',
      action: 'devTools',
      keys: 'Mod+Shift+I',
    })
    expect(winDesktop.find((row) => row.action === 'newBrowserTab')?.keys).toBe('Mod+T')
    expect(winDesktop.find((row) => row.action === 'filesSearch')?.keys).toBe('Mod+P')

    const web = buildShortcutList({ sendKey: 'enter', desktop: false, platform: 'darwin' })
    expect(web.find((row) => row.action === 'filesSearch')?.keys).toBe('Mod+P')
    expect(web.some((row) => row.action === 'newBrowserTab')).toBe(false)
    expect(web.some((row) => row.action === 'devTools')).toBe(false)

    for (const id of ['filesSearch', 'newBrowserTab', 'devTools'] as const) {
      expect(enShell.shortcuts[id]).toBeTruthy()
      expect(zhShell.shortcuts[id]).toBeTruthy()
    }
  })

  it('scopes Mod+T to the browser pane instead of reserving it globally against main-session shortcuts', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const reserved = builtinReservedShortcuts(platform, true)
      expect(reserved.some((item) => item.keys === 'Mod+T')).toBe(false)
      expect(reserved.some((item) => item.id === 'filesSearch' && item.keys === 'Mod+P')).toBe(true)
      expect(reserved.some((item) => item.id === 'devTools')).toBe(true)

      expect(findShortcutConflict('sideChat', 'Mod+T', {}, platform, { desktop: true })).toBeNull()
      expect(
        findShortcutConflict('toggleSidebar', 'Mod+T', {}, platform, { desktop: true }),
      ).toBeNull()
      expect(
        findShortcutConflict('sideChat', 'Mod+P', {}, platform, { desktop: true }),
      ).toMatchObject({ kind: 'builtin', builtinId: 'filesSearch' })
      expect(
        findShortcutConflict(
          'sideChat',
          platform === 'darwin' ? 'Mod+Alt+I' : 'Mod+Shift+I',
          {},
          platform,
          { desktop: true },
        ),
      ).toMatchObject({ kind: 'builtin', builtinId: 'devTools' })
    }
  })
})

describe('Stop running session shortcut setting (#12224)', () => {
  it('validates, classifies, and sanitizes preset and custom stopSession values', () => {
    expect(DEFAULT_STOP_SESSION_SHORTCUT).toBe('esc')
    expect(validateStopSessionShortcut('esc')).toEqual({ ok: true, normalized: 'esc' })
    expect(validateStopSessionShortcut('double-esc')).toEqual({
      ok: true,
      normalized: 'double-esc',
    })
    expect(validateStopSessionShortcut('off')).toEqual({ ok: true, normalized: 'off' })
    expect(validateStopSessionShortcut('cmd+.')).toEqual({ ok: true, normalized: 'Mod+.' })
    expect(validateStopSessionShortcut('F8')).toEqual({ ok: true, normalized: 'F8' })

    expect(validateStopSessionShortcut('K')).toEqual({ ok: false, reason: 'missing-modifier' })
    expect(validateStopSessionShortcut('Mod+C')).toEqual({ ok: false, reason: 'reserved-system' })
    expect(validateStopSessionShortcut('Esc')).toEqual({ ok: false, reason: 'invalid' })
    expect(isValidStopSessionShortcut('double-esc')).toBe(true)
    expect(isValidStopSessionShortcut('Mod+.')).toBe(true)
    expect(isValidStopSessionShortcut('')).toBe(false)

    expect(sanitizeStopSessionShortcut('cmd+.')).toBe('Mod+.')
    expect(sanitizeStopSessionShortcut('invalid')).toBe('esc')
    expect(stopSessionMode('esc')).toBe('esc')
    expect(stopSessionMode('double-esc')).toBe('double-esc')
    expect(stopSessionMode('off')).toBe('off')
    expect(stopSessionMode('Mod+.')).toBe('custom')
    expect(customStopSessionBinding('esc')).toBeNull()
    expect(customStopSessionBinding('double-esc')).toBeNull()
    expect(customStopSessionBinding('off')).toBeNull()
    expect(customStopSessionBinding('cmd+.')).toBe('Mod+.')
  })

  it('handles single Esc, double Esc, disabled, and custom bindings in DoubleEscGate', () => {
    const gate = new DoubleEscGate(DOUBLE_ESC_WINDOW_MS)
    const esc = { key: 'Escape', code: 'Escape' }

    // Default single Esc stops on first press and ignores modified or composing events.
    expect(gate.handle(esc, 'esc', 'darwin', 's1', 1000)).toBe('stop')
    expect(gate.handle({ ...esc, ctrlKey: true }, 'esc', 'darwin', 's1', 1100)).toBe('none')
    expect(gate.handle({ ...esc, isComposing: true }, 'esc', 'darwin', 's1', 1200)).toBe('none')

    // Disabled never stops.
    expect(gate.handle(esc, 'off', 'darwin', 's1', 1300)).toBe('none')
    expect(gate.handle(esc, 'off', 'darwin', 's1', 1400)).toBe('none')

    // Double Esc requires two distinct presses within the window for the same session.
    expect(gate.handle(esc, 'double-esc', 'darwin', 's1', 2000)).toBe('arm')
    expect(gate.handle({ ...esc, repeat: true }, 'double-esc', 'darwin', 's1', 2100)).toBe('none')
    expect(gate.handle(esc, 'double-esc', 'darwin', 's1', 2300)).toBe('stop')

    // Expired window re-arms instead of stopping.
    expect(gate.handle(esc, 'double-esc', 'darwin', 's1', 3000)).toBe('arm')
    expect(gate.handle(esc, 'double-esc', 'darwin', 's1', 3000 + DOUBLE_ESC_WINDOW_MS + 1)).toBe(
      'arm',
    )

    // Any non-Esc key or session switch clears arming.
    expect(gate.handle({ key: 'a', code: 'KeyA' }, 'double-esc', 'darwin', 's1', 3900)).toBe('none')
    expect(gate.handle(esc, 'double-esc', 'darwin', 's1', 4000)).toBe('arm')
    expect(gate.handle(esc, 'double-esc', 'darwin', 's2', 4100)).toBe('arm')
    expect(gate.handle(esc, 'double-esc', 'darwin', 's2', 4200)).toBe('stop')

    // Custom shortcut ignores plain Esc and matches the configured combination.
    expect(gate.handle(esc, 'Mod+.', 'darwin', 's1', 5000)).toBe('none')
    expect(
      gate.handle({ key: '.', code: 'Period', metaKey: true }, 'Mod+.', 'darwin', 's1', 5100),
    ).toBe('stop')
    expect(
      gate.handle({ key: '.', code: 'Period', ctrlKey: true }, 'Mod+.', 'win32', 's1', 5200),
    ).toBe('stop')
  })

  it('checks conflicts against custom stopSession shortcuts and reflects stopSession in buildShortcutList', () => {
    expect(findStopSessionConflict('Mod+K', {}, 'darwin')).toMatchObject({
      kind: 'custom',
      actionId: 'searchSessions',
    })
    expect(findStopSessionConflict('Mod+P', {}, 'darwin')).toMatchObject({
      kind: 'builtin',
      builtinId: 'filesSearch',
    })
    expect(findStopSessionConflict('Mod+T', {}, 'darwin')).toBeNull()
    expect(findStopSessionConflict('Mod+.', {}, 'darwin')).toBeNull()

    expect(
      findShortcutConflict('sideChat', 'Mod+.', {}, 'darwin', { stopSessionShortcut: 'Mod+.' }),
    ).toEqual({ kind: 'stop-session', binding: 'Mod+.' })
    expect(
      findToggleWindowConflict('Mod+.', {}, 'darwin', { stopSessionShortcut: 'Mod+.' }),
    ).toEqual({ kind: 'stop-session', binding: 'Mod+.' })
    expect(
      findCaptureAreaConflict('Mod+.', {}, 'darwin', { stopSessionShortcut: 'Mod+.' }),
    ).toEqual({ kind: 'stop-session', binding: 'Mod+.' })
    expect(
      findAllShortcutConflicts({ sideChat: 'Mod+.' }, 'darwin', {
        stopSessionShortcut: 'Mod+.',
      }),
    ).toEqual({ sideChat: { kind: 'stop-session', binding: 'Mod+.' } })

    expect(
      buildShortcutList({ sendKey: 'enter', stopSession: 'esc' }).find(
        (row) => row.action === 'cancelTurn',
      )?.keys,
    ).toBe('Esc')
    expect(
      buildShortcutList({ sendKey: 'enter', stopSession: 'double-esc' }).find(
        (row) => row.action === 'cancelTurn',
      )?.keys,
    ).toBe('Esc Esc')
    expect(
      buildShortcutList({ sendKey: 'enter', stopSession: 'Mod+.' }).find(
        (row) => row.action === 'cancelTurn',
      )?.keys,
    ).toBe('Mod+.')
    expect(
      buildShortcutList({ sendKey: 'enter', stopSession: 'off' }).some(
        (row) => row.action === 'cancelTurn',
      ),
    ).toBe(false)

    expect(CATALOG['shortcuts.stopSession']).toMatchObject({
      section: 'shortcuts',
      row: 'shortcut-stopSession',
      group: 'shortcuts.groups.sessions',
    })
    expect(enSettings.shortcuts.items.stopSession.name).toBeTruthy()
    expect(zhSettings.shortcuts.items.stopSession.name).toBeTruthy()
  })
})
