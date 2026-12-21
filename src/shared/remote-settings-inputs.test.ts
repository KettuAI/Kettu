// Regression tests for remote settings custom port-forward draft preservation (#6915),
// remote file inbox directory error retention (#6910), and IME Enter/Escape guards (#6861).

import { describe, expect, it, vi } from 'vitest'
import { IME_COMPOSITION_END_ENTER_GUARD_MS } from './ime-guard'
import {
  createCustomForwardInputController,
  createRemoteInboxDirEditorController,
  createSettingsApplyController,
  normalizeRemoteInboxDirDraft,
  parseCustomForwardTarget,
  resolveCustomForwardInputKey,
  resolveRemoteInboxDirInputKey,
} from './remote-settings-inputs'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('parseCustomForwardTarget', () => {
  it('parses bare ports and loopback host:port targets', () => {
    expect(parseCustomForwardTarget('3000', false)).toEqual({ remotePort: 3000 })
    expect(parseCustomForwardTarget('  65535 ', false)).toEqual({ remotePort: 65535 })
    expect(parseCustomForwardTarget('127.0.0.1:8080', false)).toEqual({
      remoteHost: '127.0.0.1',
      remotePort: 8080,
    })
    expect(parseCustomForwardTarget('localhost:5173', false)).toEqual({
      remoteHost: '127.0.0.1',
      remotePort: 5173,
    })
    expect(parseCustomForwardTarget('[::1]:9000', false)).toEqual({
      remoteHost: '::1',
      remotePort: 9000,
    })
  })

  it('enforces allowLan for non-loopback hosts and rejects invalid inputs', () => {
    expect(parseCustomForwardTarget('192.168.1.10:5432', false)).toBeNull()
    expect(parseCustomForwardTarget('192.168.1.10:5432', true)).toEqual({
      remoteHost: '192.168.1.10',
      remotePort: 5432,
    })
    expect(parseCustomForwardTarget('db.internal:5432', false)).toBeNull()
    expect(parseCustomForwardTarget('db.internal:5432', true)).toEqual({
      remoteHost: 'db.internal',
      remotePort: 5432,
    })
    expect(parseCustomForwardTarget('', true)).toBeNull()
    expect(parseCustomForwardTarget('   ', true)).toBeNull()
    expect(parseCustomForwardTarget('0', true)).toBeNull()
    expect(parseCustomForwardTarget('65536', true)).toBeNull()
    expect(parseCustomForwardTarget(':8080', true)).toBeNull()
    expect(parseCustomForwardTarget('127.0.0.1:abc', true)).toBeNull()
  })
})

describe('createCustomForwardInputController (#6915)', () => {
  it('keeps user input while tunnel opening is pending and preserves it on failure until retry succeeds', async () => {
    const snapshots: Array<{ value: string; submitting: boolean }> = []
    const controller = createCustomForwardInputController((next) => snapshots.push(next))
    const onInvalidTarget = vi.fn()
    const onClearError = vi.fn()
    const onError = vi.fn()

    controller.change('192.168.1.25:5432')
    expect(controller.getState()).toEqual({ value: '192.168.1.25:5432', submitting: false })

    // First attempt fails (e.g. host offline or forwarding rejected): input must stay intact.
    const firstAttempt = deferred<boolean>()
    const openTunnel = vi.fn().mockReturnValueOnce(firstAttempt.promise)
    const firstPromise = controller.submit({
      allowLanForwards: true,
      openTunnel,
      onInvalidTarget,
      onClearError,
      onError,
    })

    // While in flight, input is still visible and not cleared ahead of the request.
    expect(controller.getState()).toEqual({ value: '192.168.1.25:5432', submitting: true })
    expect(onClearError).toHaveBeenCalledTimes(1)
    expect(openTunnel).toHaveBeenCalledWith({ remoteHost: '192.168.1.25', remotePort: 5432 })

    const networkErr = new Error('Host temporarily offline')
    firstAttempt.reject(networkErr)
    expect(await firstPromise).toBe('failed')
    expect(onError).toHaveBeenCalledWith(networkErr)
    expect(controller.getState()).toEqual({ value: '192.168.1.25:5432', submitting: false })

    // Direct retry without re-typing succeeds and only then clears the input.
    openTunnel.mockResolvedValueOnce(true)
    const retryOutcome = await controller.submit({
      allowLanForwards: true,
      openTunnel,
      onInvalidTarget,
      onClearError,
      onError,
    })
    expect(retryOutcome).toBe('opened')
    expect(controller.getState()).toEqual({ value: '', submitting: false })
    expect(onInvalidTarget).not.toHaveBeenCalled()
    expect(snapshots.at(-1)).toEqual({ value: '', submitting: false })
  })

  it('preserves user input when validation fails or openTunnel resolves false', async () => {
    const controller = createCustomForwardInputController()
    const onInvalidTarget = vi.fn()
    const openTunnel = vi.fn().mockResolvedValue(false)

    controller.change('10.0.0.5:8080')
    expect(
      await controller.submit({
        allowLanForwards: false,
        openTunnel,
        onInvalidTarget,
      }),
    ).toBe('invalid')
    expect(onInvalidTarget).toHaveBeenCalledTimes(1)
    expect(openTunnel).not.toHaveBeenCalled()
    expect(controller.getState().value).toBe('10.0.0.5:8080')

    expect(
      await controller.submit({
        allowLanForwards: true,
        openTunnel,
        onInvalidTarget,
      }),
    ).toBe('not_opened')
    expect(openTunnel).toHaveBeenCalledTimes(1)
    expect(controller.getState()).toEqual({ value: '10.0.0.5:8080', submitting: false })
  })

  it('does not wipe newer input edited while an earlier tunnel request was still in flight', async () => {
    const controller = createCustomForwardInputController()
    const pending = deferred<boolean>()
    controller.change('127.0.0.1:3000')

    const submitPromise = controller.submit({
      allowLanForwards: false,
      openTunnel: () => pending.promise,
      onInvalidTarget: vi.fn(),
    })

    controller.change('127.0.0.1:4000')
    pending.resolve(true)
    expect(await submitPromise).toBe('opened')
    expect(controller.getState()).toEqual({ value: '127.0.0.1:4000', submitting: false })
  })

  it('blocks duplicate submissions while in flight or busy and ignores stale results after invalidate', async () => {
    const controller = createCustomForwardInputController()
    const openTunnel = vi.fn()
    controller.change('3000')

    // Busy scope blocks submission.
    expect(
      await controller.submit({
        allowLanForwards: false,
        busy: true,
        openTunnel,
        onInvalidTarget: vi.fn(),
      }),
    ).toBe('busy')
    expect(openTunnel).not.toHaveBeenCalled()

    // Concurrent second submit while first is pending is ignored.
    const pending = deferred<boolean>()
    openTunnel.mockReturnValueOnce(pending.promise)
    const first = controller.submit({
      allowLanForwards: false,
      openTunnel,
      onInvalidTarget: vi.fn(),
      onError: vi.fn(),
    })
    expect(
      await controller.submit({
        allowLanForwards: false,
        openTunnel,
        onInvalidTarget: vi.fn(),
      }),
    ).toBe('busy')
    expect(openTunnel).toHaveBeenCalledTimes(1)

    // Scope switch invalidates the in-flight request so late rejection does not report stale error.
    const staleErrHandler = vi.fn()
    controller.invalidate()
    pending.reject(new Error('old host disconnected'))
    expect(await first).toBe('stale')
    expect(staleErrHandler).not.toHaveBeenCalled()
    expect(controller.getState()).toEqual({ value: '', submitting: false })
  })
})

describe('createSettingsApplyController & createRemoteInboxDirEditorController (#6910)', () => {
  it('normalizes inbox directory drafts cleanly', () => {
    expect(normalizeRemoteInboxDirDraft('')).toBeNull()
    expect(normalizeRemoteInboxDirDraft('   ')).toBeNull()
    expect(normalizeRemoteInboxDirDraft('  /srv/kettu-drop  ')).toBe('/srv/kettu-drop')
  })

  it('awaits real settings.update outcome and suppresses superseded or invalidated errors', async () => {
    const errors: Array<string | null> = []
    const applier = createSettingsApplyController({
      formatError: (err) => (err instanceof Error ? err.message : String(err)),
      onErrorChange: (err) => errors.push(err),
    })

    // Failure resolves false and publishes formatted error.
    const first = deferred<void>()
    const p1 = applier.apply(() => first.promise)
    first.reject(new Error('Host offline'))
    expect(await p1).toBe(false)
    expect(applier.getError()).toBe('Host offline')

    // clearError removes the error immediately.
    applier.clearError()
    expect(applier.getError()).toBeNull()

    // Overlapping slow failure does not overwrite a newer successful request.
    const slowFail = deferred<void>()
    const fastOk = deferred<void>()
    const slowPromise = applier.apply(() => slowFail.promise)
    const fastPromise = applier.apply(() => fastOk.promise)
    fastOk.resolve()
    expect(await fastPromise).toBe(true)
    slowFail.reject(new Error('Stale timeout'))
    expect(await slowPromise).toBe(false)
    expect(applier.getError()).toBeNull()

    // Invalidated request (e.g. host switch/unmount) does not set error on late failure.
    const unmounted = deferred<void>()
    const unmountedPromise = applier.apply(() => unmounted.promise)
    applier.invalidate()
    unmounted.reject(new Error('Old host closed'))
    expect(await unmountedPromise).toBe(false)
    expect(applier.getError()).toBeNull()
    expect(errors).toEqual(['Host offline', null])
  })

  it('stays in edit mode and retains draftDir when saving remote inbox dir fails, exiting only on success', async () => {
    const applier = createSettingsApplyController({
      formatError: (err) => (err instanceof Error ? err.message : String(err)),
    })
    const editor = createRemoteInboxDirEditorController()
    const onSaved = vi.fn()
    const updates: Array<string | null> = []

    editor.startEdit('')
    editor.change('/data/remote-inbox')
    expect(editor.getState()).toEqual({
      editing: true,
      draftDir: '/data/remote-inbox',
      saving: false,
    })

    // Failing settings.update must keep editing=true, preserve draftDir, show error, and skip refresh.
    const failingWrite = deferred<void>()
    const savePromise = editor.save({
      onBeforeSave: () => applier.clearError(),
      applyDir: (dir) =>
        applier.apply(() => {
          updates.push(dir)
          return failingWrite.promise
        }),
      onSaved,
    })

    // While pending, editing remains open and concurrent save/cancel/change are blocked.
    expect(editor.getState()).toEqual({
      editing: true,
      draftDir: '/data/remote-inbox',
      saving: true,
    })
    expect(editor.cancel()).toBe(false)
    editor.change('/should-be-ignored-while-saving')
    expect(editor.getState().draftDir).toBe('/data/remote-inbox')
    expect(
      await editor.save({
        applyDir: async () => true,
        onSaved,
      }),
    ).toBe('saving')

    failingWrite.reject(new Error('Host unreachable'))
    expect(await savePromise).toBe('failed')
    expect(editor.getState()).toEqual({
      editing: true,
      draftDir: '/data/remote-inbox',
      saving: false,
    })
    expect(applier.getError()).toBe('Host unreachable')
    expect(onSaved).not.toHaveBeenCalled()

    // User tweaks path (clearing error) and retries; success closes editor and refreshes once.
    applier.clearError()
    editor.change('/mnt/remote-inbox')
    const okOutcome = await editor.save({
      onBeforeSave: () => applier.clearError(),
      applyDir: (dir) =>
        applier.apply(async () => {
          updates.push(dir)
        }),
      onSaved,
    })
    expect(okOutcome).toBe('saved')
    expect(applier.getError()).toBeNull()
    expect(editor.getState()).toEqual({
      editing: false,
      draftDir: '/mnt/remote-inbox',
      saving: false,
    })
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(updates).toEqual(['/data/remote-inbox', '/mnt/remote-inbox'])
  })

  it('preserves empty reset draft on failure and ignores stale save completion after invalidate', async () => {
    const editor = createRemoteInboxDirEditorController()
    const onSaved = vi.fn()

    editor.startEdit('/old/custom')
    editor.change('   ')
    expect(
      await editor.save({
        applyDir: async (dir) => {
          expect(dir).toBeNull()
          throw new Error('Rejected by remote host')
        },
        onSaved,
      }),
    ).toBe('failed')
    expect(editor.getState()).toEqual({ editing: true, draftDir: '   ', saving: false })
    expect(onSaved).not.toHaveBeenCalled()

    // Invalidate while a save is pending (scope switch / unmount): late resolution is ignored.
    const slowSave = deferred<boolean>()
    const pending = editor.save({
      applyDir: () => slowSave.promise,
      onSaved,
    })
    editor.invalidate()
    slowSave.resolve(true)
    expect(await pending).toBe('stale')
    expect(onSaved).not.toHaveBeenCalled()
    expect(editor.getState()).toEqual({ editing: false, draftDir: '', saving: false })
  })
})

describe('IME composition key guards in remote settings inputs (#6861)', () => {
  const plainEnter = {
    key: 'Enter',
    keyCode: 13,
    which: 13,
    nativeEvent: { isComposing: false, keyCode: 13, which: 13 },
  }
  const plainEscape = {
    key: 'Escape',
    keyCode: 27,
    which: 27,
    nativeEvent: { isComposing: false, keyCode: 27, which: 27 },
  }

  it('blocks Enter in the custom port-forward input during IME composition and trailing compositionend Enter', () => {
    const controller = createCustomForwardInputController()
    controller.change('127.0.0.1:8080')

    // Direct isComposing, keyCode/which 229, and Process key must all be ignored.
    expect(
      controller.keyDown({ key: 'Enter', nativeEvent: { isComposing: true } }, { now: 100 }),
    ).toBe('none')
    expect(controller.keyDown({ key: 'Enter', isComposing: true }, { now: 100 })).toBe('none')
    expect(
      controller.keyDown(
        { key: 'Enter', keyCode: 229, nativeEvent: { isComposing: false } },
        { now: 100 },
      ),
    ).toBe('none')
    expect(controller.keyDown({ key: 'Enter', which: 229 }, { now: 100 })).toBe('none')
    expect(controller.keyDown({ key: 'Process', keyCode: 13 }, { now: 100 })).toBe('none')

    // Active compositionstart..compositionend blocks Enter even if isComposing is false.
    controller.onCompositionStart()
    expect(controller.keyDown(plainEnter, { now: 200 })).toBe('none')

    // WebKit / macOS trailing Enter immediately after compositionend is swallowed once.
    controller.onCompositionEnd(300)
    expect(controller.keyDown(plainEnter, { now: 305 })).toBe('none')

    // Next deliberate Enter submits.
    expect(controller.keyDown(plainEnter, { now: 320 })).toBe('submit')

    // After the post-compositionend window elapses, Enter submits immediately.
    controller.onCompositionStart()
    controller.onCompositionEnd(500)
    expect(
      controller.keyDown(plainEnter, { now: 500 + IME_COMPOSITION_END_ENTER_GUARD_MS + 1 }),
    ).toBe('submit')

    // Blur clears any dangling composition state.
    controller.onCompositionStart()
    controller.onBlur()
    expect(controller.keyDown(plainEnter, { now: 700 })).toBe('submit')

    // Busy state suppresses Enter submit even outside composition.
    expect(controller.keyDown(plainEnter, { busy: true, now: 750 })).toBe('none')
    expect(resolveCustomForwardInputKey({ key: 'a' })).toBe('none')
  })

  it('blocks Enter and Escape in the remote inbox directory input during IME composition and saving', async () => {
    const editor = createRemoteInboxDirEditorController()
    editor.startEdit('/Users/demo/文档')

    // Direct isComposing / keyCode 229 / Process key ignore both Enter and Escape.
    expect(editor.keyDown({ key: 'Enter', nativeEvent: { isComposing: true } }, { now: 100 })).toBe(
      'none',
    )
    expect(
      editor.keyDown({ key: 'Escape', nativeEvent: { isComposing: true } }, { now: 100 }),
    ).toBe('none')
    expect(
      editor.keyDown(
        { key: 'Enter', keyCode: 229, nativeEvent: { isComposing: false } },
        { now: 100 },
      ),
    ).toBe('none')
    expect(
      editor.keyDown(
        { key: 'Escape', keyCode: 229, nativeEvent: { isComposing: false } },
        { now: 100 },
      ),
    ).toBe('none')
    expect(editor.keyDown({ key: 'Process', keyCode: 13 }, { now: 100 })).toBe('none')

    // Active composition span ignores Enter and Escape even when isComposing is false.
    editor.onCompositionStart()
    expect(editor.keyDown(plainEnter, { now: 200 })).toBe('none')
    expect(editor.keyDown(plainEscape, { now: 205 })).toBe('none')

    // Trailing Enter immediately after compositionend is swallowed; next deliberate Enter saves.
    editor.onCompositionEnd(300)
    expect(editor.keyDown(plainEnter, { now: 310 })).toBe('none')
    expect(editor.keyDown(plainEnter, { now: 330 })).toBe('save')

    // Plain Escape outside composition cancels.
    expect(editor.keyDown(plainEscape, { now: 400 })).toBe('cancel')

    // While saving is in flight, both Enter and Escape are ignored.
    const pendingSave = deferred<boolean>()
    const savePromise = editor.save({ applyDir: () => pendingSave.promise })
    expect(editor.keyDown(plainEnter, { now: 450 })).toBe('none')
    expect(editor.keyDown(plainEscape, { now: 455 })).toBe('none')
    pendingSave.resolve(false)
    await savePromise

    // After failed save, Enter works again for retry and Escape works for cancel.
    expect(editor.keyDown(plainEnter, { now: 500 })).toBe('save')
    expect(editor.keyDown(plainEscape, { now: 510 })).toBe('cancel')

    // Blur resets dangling composition state; cancel exits edit mode so keys become no-ops.
    editor.onCompositionStart()
    editor.onBlur()
    expect(editor.keyDown(plainEnter, { now: 600 })).toBe('save')
    expect(editor.cancel()).toBe(true)
    expect(editor.keyDown(plainEnter, { now: 610 })).toBe('none')
    expect(resolveRemoteInboxDirInputKey({ key: 'Tab' })).toBe('none')
  })
})
