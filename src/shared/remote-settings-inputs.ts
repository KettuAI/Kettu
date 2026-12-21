// Shared input controllers and IME-safe key resolvers for Settings > Remote access
// (custom port-forward target, remote file inbox directory editor, and awaitable settings apply).

import {
  createImeCompositionGuard,
  isImeComposingKeyEvent,
  type ImeCompositionGuard,
  type ImeKeyEventLike,
} from './ime-guard'

export interface CustomForwardTarget {
  remoteHost?: string
  remotePort: number
}

/** Parses `port` or `host:port` (when LAN forwards are enabled) for custom port forwarding. */
export function parseCustomForwardTarget(
  raw: string,
  allowLan: boolean,
): CustomForwardTarget | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) {
    const port = Number(trimmed)
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? { remotePort: port } : null
  }
  const idx = trimmed.lastIndexOf(':')
  if (idx <= 0) return null
  const host = trimmed
    .slice(0, idx)
    .replace(/^\[|\]$/g, '')
    .trim()
  const port = Number(trimmed.slice(idx + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  const isLoopback = host === '127.0.0.1' || host === '::1' || host === 'localhost'
  if (!isLoopback && !allowLan) return null
  return { remoteHost: host === 'localhost' ? '127.0.0.1' : host, remotePort: port }
}

/** Normalizes the remote file inbox directory draft into a stored setting value (`null` resets to default). */
export function normalizeRemoteInboxDirDraft(draft: string): string | null {
  const trimmed = draft.trim()
  return trimmed || null
}

export type CustomForwardInputKeyAction = 'none' | 'submit'

/**
 * Resolves the keyboard action for the custom port-forward input while ignoring IME composition
 * (`isComposing`, `keyCode === 229`, active composition spans, and trailing post-`compositionend`
 * Enter).
 */
export function resolveCustomForwardInputKey(
  event: ImeKeyEventLike,
  options?: {
    disabled?: boolean
    imeGuard?: ImeCompositionGuard
    now?: number
  },
): CustomForwardInputKeyAction {
  const composing = options?.imeGuard
    ? options.imeGuard.isComposingKeyDown(event, options.now)
    : isImeComposingKeyEvent(event)
  if (composing || options?.disabled) return 'none'
  return event.key === 'Enter' ? 'submit' : 'none'
}

export type RemoteInboxDirInputKeyAction = 'none' | 'save' | 'cancel'

/**
 * Resolves the keyboard action for the remote file inbox directory editor while ignoring IME
 * composition and in-flight saves.
 */
export function resolveRemoteInboxDirInputKey(
  event: ImeKeyEventLike,
  options?: {
    saving?: boolean
    imeGuard?: ImeCompositionGuard
    now?: number
  },
): RemoteInboxDirInputKeyAction {
  const composing = options?.imeGuard
    ? options.imeGuard.isComposingKeyDown(event, options.now)
    : isImeComposingKeyEvent(event)
  if (composing || options?.saving) return 'none'
  if (event.key === 'Enter') return 'save'
  if (event.key === 'Escape') return 'cancel'
  return 'none'
}

export interface SettingsApplyController {
  getError: () => string | null
  apply: (update: () => Promise<void>) => Promise<boolean>
  clearError: () => void
  invalidate: () => void
}

/**
 * Coordinates settings updates so callers can await a boolean outcome while stale failures from
 * superseded, cleared, or unmounted requests never overwrite current error state.
 */
export function createSettingsApplyController(options: {
  formatError: (error: unknown) => string
  onErrorChange?: (error: string | null) => void
}): SettingsApplyController {
  let error: string | null = null
  let requestId = 0

  const setError = (next: string | null): void => {
    if (error === next) return
    error = next
    options.onErrorChange?.(next)
  }

  return {
    getError: () => error,
    clearError() {
      requestId += 1
      setError(null)
    },
    invalidate() {
      requestId += 1
      error = null
    },
    async apply(update: () => Promise<void>): Promise<boolean> {
      const id = ++requestId
      setError(null)
      try {
        await update()
        return true
      } catch (err: unknown) {
        if (requestId === id) setError(options.formatError(err))
        return false
      }
    },
  }
}

export interface CustomForwardInputState {
  value: string
  submitting: boolean
}

export interface CustomForwardSubmitParams {
  allowLanForwards: boolean
  busy?: boolean
  openTunnel: (target: CustomForwardTarget) => Promise<boolean>
  onInvalidTarget: () => void
  onError?: (error: unknown) => void
  onClearError?: () => void
}

export type CustomForwardSubmitOutcome =
  'busy' | 'invalid' | 'opened' | 'not_opened' | 'failed' | 'stale'

export interface CustomForwardInputController {
  getState: () => CustomForwardInputState
  change: (nextValue: string) => void
  onCompositionStart: () => void
  onCompositionEnd: (now?: number) => void
  onBlur: () => void
  keyDown: (
    event: ImeKeyEventLike,
    options?: { busy?: boolean; now?: number },
  ) => CustomForwardInputKeyAction
  submit: (params: CustomForwardSubmitParams) => Promise<CustomForwardSubmitOutcome>
  invalidate: () => void
}

/**
 * Stateful controller for the custom port-forward target input. Preserves the user's draft while a
 * tunnel request is in flight or fails, and clears it only after opening succeeds (and only if the
 * user has not already started typing a different target).
 */
export function createCustomForwardInputController(
  onStateChange?: (state: CustomForwardInputState) => void,
): CustomForwardInputController {
  let value = ''
  let submitting = false
  let generation = 0
  const imeGuard = createImeCompositionGuard()

  const emit = (): void => {
    onStateChange?.({ value, submitting })
  }

  return {
    getState: () => ({ value, submitting }),

    change(nextValue: string): void {
      value = nextValue
      emit()
    },

    onCompositionStart(): void {
      imeGuard.onCompositionStart()
    },

    onCompositionEnd(now?: number): void {
      imeGuard.onCompositionEnd(now)
    },

    onBlur(): void {
      imeGuard.reset()
    },

    keyDown(
      event: ImeKeyEventLike,
      options?: { busy?: boolean; now?: number },
    ): CustomForwardInputKeyAction {
      return resolveCustomForwardInputKey(event, {
        disabled: submitting || options?.busy,
        imeGuard,
        now: options?.now,
      })
    },

    async submit(params: CustomForwardSubmitParams): Promise<CustomForwardSubmitOutcome> {
      if (submitting || params.busy) return 'busy'
      const parsed = parseCustomForwardTarget(value, params.allowLanForwards)
      if (!parsed) {
        params.onInvalidTarget()
        return 'invalid'
      }
      const submitted = value
      const gen = generation
      params.onClearError?.()
      submitting = true
      emit()
      try {
        const opened = await params.openTunnel(parsed)
        if (generation !== gen) return 'stale'
        submitting = false
        if (opened) {
          if (value === submitted) value = ''
          emit()
          return 'opened'
        }
        emit()
        return 'not_opened'
      } catch (err: unknown) {
        if (generation !== gen) return 'stale'
        submitting = false
        emit()
        params.onError?.(err)
        return 'failed'
      }
    },

    invalidate(): void {
      generation += 1
      imeGuard.reset()
      value = ''
      submitting = false
    },
  }
}

export interface RemoteInboxDirEditorState {
  editing: boolean
  draftDir: string
  saving: boolean
}

export interface RemoteInboxDirSaveParams {
  applyDir: (dir: string | null) => Promise<boolean>
  onBeforeSave?: () => void
  onSaved?: () => void
}

export type RemoteInboxDirSaveOutcome = 'not_editing' | 'saving' | 'saved' | 'failed' | 'stale'

export interface RemoteInboxDirEditorController {
  getState: () => RemoteInboxDirEditorState
  startEdit: (initialDraft: string) => void
  change: (nextDraft: string) => void
  cancel: () => boolean
  onCompositionStart: () => void
  onCompositionEnd: (now?: number) => void
  onBlur: () => void
  keyDown: (event: ImeKeyEventLike, options?: { now?: number }) => RemoteInboxDirInputKeyAction
  save: (params: RemoteInboxDirSaveParams) => Promise<RemoteInboxDirSaveOutcome>
  invalidate: () => void
}

/**
 * Stateful controller for the remote file inbox directory editor. Stays in edit mode and retains
 * `draftDir` when saving fails, exiting edit mode and triggering refresh only after persistence
 * succeeds.
 */
export function createRemoteInboxDirEditorController(
  onStateChange?: (state: RemoteInboxDirEditorState) => void,
): RemoteInboxDirEditorController {
  let editing = false
  let draftDir = ''
  let saving = false
  let generation = 0
  const imeGuard = createImeCompositionGuard()

  const emit = (): void => {
    onStateChange?.({ editing, draftDir, saving })
  }

  return {
    getState: () => ({ editing, draftDir, saving }),

    startEdit(initialDraft: string): void {
      if (saving) return
      imeGuard.reset()
      draftDir = initialDraft
      editing = true
      emit()
    },

    change(nextDraft: string): void {
      if (!editing || saving) return
      draftDir = nextDraft
      emit()
    },

    cancel(): boolean {
      if (!editing || saving) return false
      imeGuard.reset()
      editing = false
      emit()
      return true
    },

    onCompositionStart(): void {
      imeGuard.onCompositionStart()
    },

    onCompositionEnd(now?: number): void {
      imeGuard.onCompositionEnd(now)
    },

    onBlur(): void {
      imeGuard.reset()
    },

    keyDown(event: ImeKeyEventLike, options?: { now?: number }): RemoteInboxDirInputKeyAction {
      if (!editing) return 'none'
      return resolveRemoteInboxDirInputKey(event, { saving, imeGuard, now: options?.now })
    },

    async save(params: RemoteInboxDirSaveParams): Promise<RemoteInboxDirSaveOutcome> {
      if (!editing) return 'not_editing'
      if (saving) return 'saving'
      const gen = generation
      const dir = normalizeRemoteInboxDirDraft(draftDir)
      params.onBeforeSave?.()
      saving = true
      emit()
      let ok: boolean
      try {
        ok = await params.applyDir(dir)
      } catch {
        ok = false
      }
      if (generation !== gen) return 'stale'
      saving = false
      if (!ok) {
        emit()
        return 'failed'
      }
      imeGuard.reset()
      editing = false
      emit()
      params.onSaved?.()
      return 'saved'
    },

    invalidate(): void {
      generation += 1
      imeGuard.reset()
      editing = false
      draftDir = ''
      saving = false
    },
  }
}
