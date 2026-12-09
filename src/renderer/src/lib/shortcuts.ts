// 渲染进程快捷键订阅与焦点状态工具：统一读取用户自定义覆写并格式化跨平台展示。

import {
  formatShortcutForPlatform,
  resolveShortcut,
  shortcutKeyCapsForPlatform,
  toAriaKeyShortcuts,
  type CustomizableShortcutId,
  type CustomShortcutOverrides,
} from '@shared/shortcuts'
import { useSettingsStore } from '@renderer/stores/settings'
import { platform } from './platform'

/** 快捷键录制按钮在录制态携带的 DOM 标记属性选择器。 */
export const SHORTCUT_RECORDER_ACTIVE_SELECTOR = '[data-shortcut-recorder="recording"]'

/** 判断页面中是否正处于快捷键录制态，用于在全局快捷键与弹窗 Esc 关闭中严格让路。 */
export function isShortcutRecordingActive(): boolean {
  if (typeof document === 'undefined') return false
  return document.querySelector(SHORTCUT_RECORDER_ACTIVE_SELECTOR) !== null
}

/** 同步读取指定可自定义快捷键当前生效的规范串。 */
export function currentShortcut(id: CustomizableShortcutId): string {
  return resolveShortcut(id, useSettingsStore.getState().settings.shortcuts?.overrides)
}

/** 响应式订阅指定可自定义快捷键的当前生效规范串（仅在该项变化时触发重渲染）。 */
export function useShortcutBinding(id: CustomizableShortcutId): string {
  return useSettingsStore((s) => resolveShortcut(id, s.settings.shortcuts?.overrides))
}

/** 响应式订阅指定快捷键的平台展示文本（如 `⌘K` / `Ctrl+K`）。 */
export function useFormattedShortcut(id: CustomizableShortcutId): string {
  const binding = useShortcutBinding(id)
  return formatShortcutForPlatform(binding, platform)
}

/** 响应式订阅指定快捷键的 WAI-ARIA `aria-keyshortcuts` 值。 */
export function useAriaShortcut(id: CustomizableShortcutId): string {
  const binding = useShortcutBinding(id)
  return toAriaKeyShortcuts(binding, platform)
}

/** 响应式读取当前全部快捷键覆写表。 */
export function useShortcutOverrides(): CustomShortcutOverrides {
  return useSettingsStore((s) => s.settings.shortcuts?.overrides ?? EMPTY_OVERRIDES)
}

/** 将指定快捷键格式化为当前平台展示文本（非 Hook 场景）。 */
export function formatCustomShortcut(
  id: CustomizableShortcutId,
  overrides?: CustomShortcutOverrides | null,
): string {
  return formatShortcutForPlatform(resolveShortcut(id, overrides), platform)
}

/** 将指定快捷键拆分为当前平台键帽数组（用于 `<Kbd>` 渲染）。 */
export function customShortcutKeyCaps(
  id: CustomizableShortcutId,
  overrides?: CustomShortcutOverrides | null,
): string[] {
  return shortcutKeyCapsForPlatform(resolveShortcut(id, overrides), platform)
}

const EMPTY_OVERRIDES: CustomShortcutOverrides = {}
