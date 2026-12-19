// Main-process window keyboard shortcut handling for main app BrowserWindows.
// Replaces @electron-toolkit/utils's optimizer.watchWindowShortcuts, which unconditionally
// prevents KeyR with Ctrl or Meta in packaged builds and swallows terminal Ctrl+R (^R).

export interface WindowShortcutEvent {
  preventDefault(): void
}

export interface WindowShortcutInput {
  type: string
  key: string
  code?: string
  control?: boolean
  meta?: boolean
  alt?: boolean
  shift?: boolean
  isAutoRepeat?: boolean
}

export interface WindowShortcutContext {
  platform: NodeJS.Platform
  isPackaged: boolean
  isDebugRun: boolean
  isRevoked: boolean
}

export type WindowShortcutAction = 'reload-revoked' | 'toggle-devtools'

export interface WindowShortcutTarget {
  isDestroyed(): boolean
  on(
    event: 'before-input-event',
    listener: (event: WindowShortcutEvent, input: WindowShortcutInput) => void,
  ): unknown
  off(
    event: 'before-input-event',
    listener: (event: WindowShortcutEvent, input: WindowShortcutInput) => void,
  ): unknown
}

export interface AttachWindowShortcutsOptions {
  platform?: NodeJS.Platform
  isPackaged: boolean
  isDebugRun: boolean
  isRevoked(): boolean
  reloadWindow(): void
  toggleDevTools(): void
}

function isKeyR(input: Pick<WindowShortcutInput, 'code' | 'key'>): boolean {
  return input.code === 'KeyR' || (!input.code && input.key.toLowerCase() === 'r')
}

function isKeyI(input: Pick<WindowShortcutInput, 'code' | 'key'>): boolean {
  return input.code === 'KeyI' || (!input.code && input.key.toLowerCase() === 'i')
}

function isF5(input: Pick<WindowShortcutInput, 'code' | 'key'>): boolean {
  return input.code === 'F5' || input.key === 'F5'
}

function isPlainF12(input: WindowShortcutInput): boolean {
  return (
    !input.control &&
    !input.meta &&
    !input.alt &&
    !input.shift &&
    (input.code === 'F12' || input.key === 'F12')
  )
}

/**
 * Decides whether a main-window `before-input-event` should be handled in the main process.
 *
 * Production reload prevention lives in `installMenu` (no reload role in macOS packaged menus;
 * `Menu.setApplicationMenu(null)` on Windows and Linux), so normal windows never suppress
 * `Ctrl+R` / `Mod+R` here and terminal reverse history search (`^R`) reaches xterm.js intact.
 */
export function resolveWindowShortcutAction(
  input: WindowShortcutInput,
  context: WindowShortcutContext,
): WindowShortcutAction | null {
  if (input.type !== 'keyDown') return null

  if (context.isRevoked) {
    const mod =
      context.platform === 'darwin'
        ? Boolean(input.meta) && !input.control
        : Boolean(input.control) && !input.meta
    const modReload = mod && !input.alt && isKeyR(input)
    const f5Reload =
      context.platform !== 'darwin' && !input.control && !input.meta && !input.alt && isF5(input)
    if (modReload || f5Reload) return 'reload-revoked'
  }

  if (!context.isPackaged && isPlainF12(input)) {
    return 'toggle-devtools'
  }

  if (context.isPackaged && context.isDebugRun && context.platform !== 'darwin') {
    const inspect =
      Boolean(input.control) && Boolean(input.shift) && !input.alt && !input.meta && isKeyI(input)
    if (isPlainF12(input) || inspect) return 'toggle-devtools'
  }

  return null
}

/**
 * Attaches main-window `before-input-event` handling for revoked-window recovery reloads and
 * dev/debug DevTools keys. Returns a detach callback.
 */
export function attachWindowShortcuts(
  contents: WindowShortcutTarget,
  options: AttachWindowShortcutsOptions,
): () => void {
  const platform = options.platform ?? process.platform
  const onInput = (event: WindowShortcutEvent, input: WindowShortcutInput): void => {
    if (contents.isDestroyed()) return
    const action = resolveWindowShortcutAction(input, {
      platform,
      isPackaged: options.isPackaged,
      isDebugRun: options.isDebugRun,
      isRevoked: options.isRevoked(),
    })
    if (!action) return
    event.preventDefault()
    if (input.isAutoRepeat) return
    if (action === 'reload-revoked') {
      options.reloadWindow()
    } else {
      options.toggleDevTools()
    }
  }
  contents.on('before-input-event', onInput)
  return () => {
    contents.off('before-input-event', onInput)
  }
}
