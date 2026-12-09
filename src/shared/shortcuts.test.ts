import { describe, expect, it } from 'vitest'
import {
  CUSTOMIZABLE_SHORTCUTS,
  eventToShortcut,
  findAllShortcutConflicts,
  findShortcutConflict,
  formatShortcutForPlatform,
  isCustomizedShortcut,
  isTerminalControlKey,
  matchesShortcutEvent,
  menuRegistersAcceleratorOnMac,
  normalizeShortcut,
  pageHandlesCustomizableShortcut,
  parseShortcut,
  resetAllShortcuts,
  resetShortcutOverride,
  resolveAllShortcuts,
  resolveShortcut,
  sanitizeShortcutOverrides,
  shortcutKeyCapsForPlatform,
  shortcutsEquivalentOnPlatform,
  shouldAllowShortcutInFocus,
  toAriaKeyShortcuts,
  toElectronAccelerator,
  validateCustomShortcut,
  withShortcutOverride,
  type ShortcutFocusContext,
} from './shortcuts'

const PLAIN_FOCUS: ShortcutFocusContext = {
  recording: false,
  inTerminal: false,
  inCodeEditor: false,
  inTextInput: false,
  inComposer: false,
}

describe('可自定义快捷键注册表与解析规范化', () => {
  it('默认注册表包含 15 项不重复核心快捷键，且在 macOS/Windows/Linux 均合法无冲突', () => {
    expect(CUSTOMIZABLE_SHORTCUTS).toHaveLength(15)
    expect(new Set(CUSTOMIZABLE_SHORTCUTS.map((item) => item.id)).size).toBe(15)

    for (const platform of ['darwin', 'win32', 'linux']) {
      for (const item of CUSTOMIZABLE_SHORTCUTS) {
        const checked = validateCustomShortcut(item.defaultKeys, platform)
        expect(checked.ok).toBe(true)
      }
      expect(findAllShortcutConflicts({}, platform, { desktop: true })).toEqual({})
    }
  })

  it('能规范化别名与修饰键顺序，并拒绝非法格式、重复修饰键及系统保留键', () => {
    expect(normalizeShortcut('shift+cmd+k')).toBe('Mod+Shift+K')
    expect(normalizeShortcut('option+control+arrowleft')).toBe('Ctrl+Alt+Left')
    expect(normalizeShortcut('Ctrl+`')).toBe('Ctrl+`')
    expect(normalizeShortcut('f8')).toBe('F8')

    expect(parseShortcut('')).toBeNull()
    expect(parseShortcut('Mod+Mod+K')).toBeNull()
    expect(parseShortcut('Unknown+K')).toBeNull()
    expect(parseShortcut('Mod+InvalidKey')).toBeNull()

    expect(validateCustomShortcut('K')).toEqual({ ok: false, reason: 'missing-modifier' })
    expect(validateCustomShortcut('Shift+K')).toEqual({ ok: false, reason: 'missing-modifier' })
    expect(validateCustomShortcut('F2')).toEqual({
      ok: true,
      normalized: 'F2',
      parsed: { mod: false, ctrl: false, alt: false, shift: false, key: 'F2' },
    })

    for (const reserved of [
      'Mod+C',
      'Mod+V',
      'Mod+X',
      'Mod+A',
      'Mod+Z',
      'Mod+Shift+Z',
      'Mod+Q',
      'Alt+F4',
    ]) {
      expect(validateCustomShortcut(reserved)).toEqual({ ok: false, reason: 'reserved-system' })
    }
    expect(validateCustomShortcut('Mod+M', 'darwin')).toEqual({
      ok: false,
      reason: 'reserved-system',
    })
    expect(validateCustomShortcut('Mod+H', 'darwin')).toEqual({
      ok: false,
      reason: 'reserved-system',
    })
  })

  it('覆写解析、单项恢复默认、全局恢复默认与清洗逻辑一致', () => {
    const step1 = withShortcutOverride({}, 'searchSessions', 'shift+cmd+k', 'darwin')
    expect(step1).toEqual({ searchSessions: 'Mod+Shift+K' })
    expect(resolveShortcut('searchSessions', step1)).toBe('Mod+Shift+K')
    expect(isCustomizedShortcut('searchSessions', step1, 'darwin')).toBe(true)

    // 写入与默认值等价的按键时自动移除冗余覆写。
    const backToDefault = withShortcutOverride(step1, 'searchSessions', 'Mod+K', 'darwin')
    expect(backToDefault).toEqual({})
    expect(isCustomizedShortcut('searchSessions', backToDefault, 'darwin')).toBe(false)

    // Windows 上将 toggleTerminal 改写为 Mod+` 与默认 Ctrl+` 等价，自动归一化回默认。
    expect(withShortcutOverride({}, 'toggleTerminal', 'Mod+`', 'win32')).toEqual({})

    const multi = withShortcutOverride(step1, 'toggleSidebar', 'Alt+Shift+B', 'darwin')
    expect(resolveAllShortcuts(multi).toggleSidebar).toBe('Alt+Shift+B')
    expect(resetShortcutOverride(multi, 'searchSessions')).toEqual({
      toggleSidebar: 'Alt+Shift+B',
    })
    expect(resetAllShortcuts()).toEqual({})

    // 清洗脏数据：剔除未知 ID、无修饰单键、系统保留键以及与默认相同的项。
    expect(
      sanitizeShortcutOverrides({
        searchSessions: 'shift+mod+k',
        toggleSidebar: 'Mod+B',
        newSession: 'Mod+C',
        openProject: 'A',
        unknownAction: 'Mod+Shift+X',
      }),
    ).toEqual({ searchSessions: 'Mod+Shift+K' })
  })
})

describe('跨平台按键录制、展示格式化与事件匹配', () => {
  it('能跨平台正确转换录制键盘事件，处理 Esc 取消、纯修饰键、IME 及 Option 字符偏移', () => {
    expect(eventToShortcut({ key: 'Escape', code: 'Escape' }, 'darwin')).toEqual({ kind: 'cancel' })
    expect(eventToShortcut({ key: 'Meta', code: 'MetaLeft', metaKey: true }, 'darwin')).toEqual({
      kind: 'modifier-only',
    })
    expect(eventToShortcut({ key: 'k', code: 'KeyK', isComposing: true }, 'darwin')).toEqual({
      kind: 'unsupported',
    })
    // Windows/Linux 不支持 Meta/Win 组合。
    expect(eventToShortcut({ key: 'k', code: 'KeyK', metaKey: true }, 'win32')).toEqual({
      kind: 'unsupported',
    })
    // macOS 按 Option+S 时 event.key 可能为 ß，按物理 code 稳定产出 Alt+S。
    expect(eventToShortcut({ key: 'ß', code: 'KeyS', altKey: true }, 'darwin')).toEqual({
      kind: 'shortcut',
      shortcut: 'Alt+S',
    })
    // Windows/Linux 下 Ctrl 录制归一化为跨平台 Mod。
    expect(
      eventToShortcut({ key: 'K', code: 'KeyK', ctrlKey: true, shiftKey: true }, 'win32'),
    ).toEqual({
      kind: 'shortcut',
      shortcut: 'Mod+Shift+K',
    })
    // macOS 区分 Command (Mod) 与 Control (Ctrl)。
    expect(eventToShortcut({ key: '`', code: 'Backquote', ctrlKey: true }, 'darwin')).toEqual({
      kind: 'shortcut',
      shortcut: 'Ctrl+`',
    })
  })

  it('跨平台格式化、键帽拆分、Electron 菜单加速器与 ARIA 属性一致', () => {
    expect(formatShortcutForPlatform('Mod+Shift+K', 'darwin')).toBe('⇧⌘K')
    expect(formatShortcutForPlatform('Mod+Shift+K', 'win32')).toBe('Ctrl+Shift+K')
    expect(formatShortcutForPlatform('Ctrl+`', 'darwin')).toBe('⌃`')
    expect(formatShortcutForPlatform('Ctrl+`', 'linux')).toBe('Ctrl+`')
    expect(shortcutKeyCapsForPlatform('Mod+Alt+Left', 'darwin')).toEqual(['⌥', '⌘', '←'])
    expect(shortcutKeyCapsForPlatform('Mod+Alt+Left', 'win32')).toEqual(['Ctrl', 'Alt', '←'])

    expect(toElectronAccelerator('Mod+N', 'darwin')).toBe('Cmd+N')
    expect(toElectronAccelerator('Mod+Shift+N', 'darwin')).toBe('Shift+Cmd+N')
    expect(toElectronAccelerator('Ctrl+`', 'darwin')).toBe('Control+`')
    expect(toElectronAccelerator('Mod+Shift+K', 'win32')).toBe('Control+Shift+K')

    expect(toAriaKeyShortcuts('Mod+K', 'darwin')).toBe('Meta+K')
    expect(toAriaKeyShortcuts('Mod+K', 'win32')).toBe('Control+K')
    expect(toAriaKeyShortcuts('Ctrl+`', 'darwin')).toBe('Control+`')
  })

  it('跨平台按键事件精准匹配修饰键与物理 code', () => {
    expect(
      matchesShortcutEvent(
        { key: 'k', code: 'KeyK', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
        'Mod+K',
        'darwin',
      ),
    ).toBe(true)
    expect(
      matchesShortcutEvent(
        { key: 'k', code: 'KeyK', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        'Mod+K',
        'darwin',
      ),
    ).toBe(false)
    expect(
      matchesShortcutEvent(
        { key: 'k', code: 'KeyK', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        'Mod+K',
        'win32',
      ),
    ).toBe(true)
    // macOS Option+S 产生 ß 仍能命中 Alt+S。
    expect(
      matchesShortcutEvent(
        { key: 'ß', code: 'KeyS', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
        'Alt+S',
        'darwin',
      ),
    ).toBe(true)
    // Shift+[ 产生 { 时仍命中 Mod+Shift+[。
    expect(
      matchesShortcutEvent(
        {
          key: '{',
          code: 'BracketLeft',
          metaKey: false,
          ctrlKey: true,
          altKey: false,
          shiftKey: true,
        },
        'Mod+Shift+[',
        'linux',
      ),
    ).toBe(true)
  })
})

describe('快捷键冲突检测', () => {
  it('能检测与其他可自定义项、内置固定键、跨平台等价键及停止热键的冲突', () => {
    // 与另一项可自定义快捷键冲突。
    expect(findShortcutConflict('searchSessions', 'Mod+N', {}, 'darwin')).toEqual({
      kind: 'custom',
      actionId: 'newSession',
      binding: 'Mod+N',
    })
    // 与自身现有绑定不冲突。
    expect(findShortcutConflict('searchSessions', 'Mod+K', {}, 'darwin')).toBeNull()

    // Windows/Linux 下 Mod+` 与默认 toggleTerminal (Ctrl+`) 等价，应判冲突；macOS 下不冲突。
    expect(shortcutsEquivalentOnPlatform('Mod+`', 'Ctrl+`', 'win32')).toBe(true)
    expect(shortcutsEquivalentOnPlatform('Mod+`', 'Ctrl+`', 'darwin')).toBe(false)
    expect(findShortcutConflict('searchSessions', 'Mod+`', {}, 'win32')).toEqual({
      kind: 'custom',
      actionId: 'toggleTerminal',
      binding: 'Ctrl+`',
    })
    expect(findShortcutConflict('searchSessions', 'Mod+`', {}, 'darwin')).toBeNull()

    // 与内置固定快捷键冲突。
    expect(findShortcutConflict('searchSessions', 'Mod+W', {}, 'darwin')).toEqual({
      kind: 'builtin',
      builtinId: 'close',
      binding: 'Mod+W',
    })
    expect(findShortcutConflict('searchSessions', 'Mod+1', {}, 'win32')).toEqual({
      kind: 'builtin',
      builtinId: 'focusPane',
      binding: 'Mod+1',
    })
    expect(findShortcutConflict('searchSessions', 'Mod+Y', {}, 'darwin')).toEqual({
      kind: 'builtin',
      builtinId: 'history',
      binding: 'Mod+Y',
    })
    expect(findShortcutConflict('searchSessions', 'Mod+H', {}, 'win32')).toEqual({
      kind: 'builtin',
      builtinId: 'history',
      binding: 'Mod+H',
    })

    // 与 Computer use 紧急停止热键冲突。
    expect(
      findShortcutConflict('searchSessions', 'Ctrl+Alt+Mod+.', {}, 'darwin', {
        stopShortcut: 'Control+Alt+Command+.',
      }),
    ).toEqual({
      kind: 'stop-shortcut',
      binding: 'Mod+Ctrl+Alt+.',
    })

    // Web 模式不与 desktopOnly 动作（如 openProject = Mod+O）冲突。
    expect(
      findShortcutConflict('searchSessions', 'Mod+O', {}, 'darwin', { desktop: false }),
    ).toBeNull()

    // 静态全表冲突扫描（模拟手工编辑 settings.json 写入重复覆写）。
    const conflicts = findAllShortcutConflicts(
      { newSession: 'Mod+Shift+K', searchSessions: 'Mod+Shift+K' },
      'darwin',
    )
    expect(conflicts.newSession?.kind).toBe('custom')
    expect(conflicts.searchSessions?.kind).toBe('custom')
  })
})

describe('终端与输入焦点严格隔离及 macOS 菜单分流', () => {
  it('录制态下屏蔽全部快捷键（含 toggleTerminal）', () => {
    const recordingFocus: ShortcutFocusContext = { ...PLAIN_FOCUS, recording: true }
    expect(
      shouldAllowShortcutInFocus('toggleTerminal', 'Ctrl+`', recordingFocus, 'darwin', false),
    ).toBe(false)
    expect(
      shouldAllowShortcutInFocus('searchSessions', 'Mod+K', recordingFocus, 'win32', false),
    ).toBe(false)
  })

  it('内置终端聚焦时严格隔离自定义快捷键与终端控制键，仅允许安全的 toggleTerminal', () => {
    const terminalFocus: ShortcutFocusContext = { ...PLAIN_FOCUS, inTerminal: true }

    expect(isTerminalControlKey('Ctrl+B', 'darwin')).toBe(true)
    expect(isTerminalControlKey('Mod+K', 'win32')).toBe(true)
    expect(isTerminalControlKey('Ctrl+`', 'darwin')).toBe(false)
    expect(isTerminalControlKey('Ctrl+Shift+`', 'win32')).toBe(false)

    // 默认 Ctrl+` 及自定义安全键（如 F12）在终端聚焦时可正常开关终端。
    expect(
      shouldAllowShortcutInFocus('toggleTerminal', 'Ctrl+`', terminalFocus, 'darwin', false),
    ).toBe(true)
    expect(
      shouldAllowShortcutInFocus('toggleTerminal', 'Ctrl+`', terminalFocus, 'win32', false),
    ).toBe(true)
    expect(shouldAllowShortcutInFocus('toggleTerminal', 'F12', terminalFocus, 'linux', true)).toBe(
      true,
    )
    // 若用户把 toggleTerminal 改成了单 Ctrl+B 等 shell 控制键，终端内必须拦截隔离。
    expect(
      shouldAllowShortcutInFocus('toggleTerminal', 'Ctrl+B', terminalFocus, 'darwin', true),
    ).toBe(false)
    expect(
      shouldAllowShortcutInFocus('toggleTerminal', 'Mod+D', terminalFocus, 'win32', true),
    ).toBe(false)

    // 其余自定义快捷键在终端聚焦时无论平台一律隔离。
    expect(
      shouldAllowShortcutInFocus('searchSessions', 'Mod+Shift+K', terminalFocus, 'darwin', true),
    ).toBe(false)
    expect(
      shouldAllowShortcutInFocus('searchSessions', 'Mod+Shift+K', terminalFocus, 'win32', true),
    ).toBe(false)
    expect(shouldAllowShortcutInFocus('toggleSwarm', 'Alt+S', terminalFocus, 'darwin', false)).toBe(
      false,
    )
    // Windows/Linux 终端聚焦时默认全局键也隔离，macOS 仅保留原默认 Cmd 全局键。
    expect(
      shouldAllowShortcutInFocus('searchSessions', 'Mod+K', terminalFocus, 'win32', false),
    ).toBe(false)
    expect(
      shouldAllowShortcutInFocus('searchSessions', 'Mod+K', terminalFocus, 'darwin', false),
    ).toBe(true)
  })

  it('代码编辑器与表单输入框聚焦时严格隔离自定义快捷键与非 Mod 快捷键', () => {
    const editorFocus: ShortcutFocusContext = { ...PLAIN_FOCUS, inCodeEditor: true }
    const inputFocus: ShortcutFocusContext = { ...PLAIN_FOCUS, inTextInput: true }
    const composerFocus: ShortcutFocusContext = { ...PLAIN_FOCUS, inComposer: true }

    // 代码编辑器：自定义键与编辑器保留键一律隔离。
    expect(
      shouldAllowShortcutInFocus('searchSessions', 'Mod+Shift+K', editorFocus, 'darwin', true),
    ).toBe(false)
    expect(shouldAllowShortcutInFocus('showShortcuts', 'Mod+/', editorFocus, 'darwin', false)).toBe(
      false,
    )
    expect(
      shouldAllowShortcutInFocus('previousSession', 'Mod+Shift+[', editorFocus, 'win32', false),
    ).toBe(false)
    expect(
      shouldAllowShortcutInFocus('toggleTerminal', 'Ctrl+`', editorFocus, 'darwin', false),
    ).toBe(true)

    // 普通表单输入框：自定义键与 Alt/Ctrl 键一律隔离。
    expect(
      shouldAllowShortcutInFocus('newSession', 'Mod+Shift+E', inputFocus, 'darwin', true),
    ).toBe(false)
    expect(shouldAllowShortcutInFocus('toggleSwarm', 'Alt+S', inputFocus, 'darwin', false)).toBe(
      false,
    )
    expect(shouldAllowShortcutInFocus('searchSessions', 'Mod+K', inputFocus, 'darwin', false)).toBe(
      true,
    )

    // 会话主输入框 Composer：隔离导航/编辑主键和非 Mod 自定义键，保留安全 Mod 组合键。
    expect(
      shouldAllowShortcutInFocus('searchSessions', 'Mod+Left', composerFocus, 'darwin', true),
    ).toBe(false)
    expect(
      shouldAllowShortcutInFocus('searchSessions', 'Alt+K', composerFocus, 'darwin', true),
    ).toBe(false)
    expect(
      shouldAllowShortcutInFocus('searchSessions', 'Mod+Shift+K', composerFocus, 'darwin', true),
    ).toBe(true)
    expect(shouldAllowShortcutInFocus('toggleSwarm', 'Alt+S', composerFocus, 'darwin', false)).toBe(
      true,
    )
  })

  it('macOS 菜单项在默认态保持原生注册，覆写后交由渲染进程接管', () => {
    expect(menuRegistersAcceleratorOnMac('newSession', {})).toBe(true)
    expect(pageHandlesCustomizableShortcut('newSession', {}, 'darwin', 'desktop')).toBe(false)
    expect(pageHandlesCustomizableShortcut('newSession', {}, 'win32', 'desktop')).toBe(true)
    expect(pageHandlesCustomizableShortcut('newSession', {}, 'darwin', 'web')).toBe(true)

    const overrides = { newSession: 'Mod+Shift+E' }
    expect(menuRegistersAcceleratorOnMac('newSession', overrides)).toBe(false)
    expect(pageHandlesCustomizableShortcut('newSession', overrides, 'darwin', 'desktop')).toBe(true)
  })
})
