import { describe, expect, it, vi } from 'vitest'
import {
  REPORT_EXTRAS,
  type PreparedReport,
  type ReportRequest,
  type ReportSubmitResult,
} from './report'
import {
  createReportDialogSlot,
  createReportFormController,
  type ReportPrepareOutcome,
} from './report-dialog'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve()
  }
}

function makePreparedReport(id: string): PreparedReport {
  return {
    id,
    files: [{ path: 'summary.txt', size: 128, kind: 'text' }],
    size: 256,
  }
}

interface TestDialog {
  key: number
  label: string
}

function makeSlot() {
  let current: TestDialog | null = null
  const slot = createReportDialogSlot<TestDialog>({
    get: () => current,
    set: (next) => {
      current = next
    },
  })
  return { slot, getCurrent: () => current }
}

describe('report-dialog', () => {
  describe('createReportDialogSlot (keyed lifecycle & async capture race guard)', () => {
    it('assigns strictly monotonic keys across rapid reopens and only closes matching keys', async () => {
      const { slot } = makeSlot()

      const first = await slot.open(null, (key) => ({ key, label: 'first' }))
      expect(first).toEqual({ key: 1, label: 'first' })
      expect(slot.isActive(1)).toBe(true)

      // Close first and immediately reopen within the same tick.
      expect(slot.close(1)).toBe(true)
      expect(slot.get()).toBeNull()
      expect(slot.isActive(1)).toBe(false)

      const second = await slot.open(null, (key) => ({ key, label: 'second' }))
      expect(second).toEqual({ key: 2, label: 'second' })
      expect(slot.isActive(2)).toBe(true)
      expect(slot.isActive(1)).toBe(false)

      // Late close from the first dialog must not close the second dialog (#7170).
      expect(slot.close(1)).toBe(false)
      expect(slot.get()).toEqual({ key: 2, label: 'second' })

      // Matching key closes the active dialog; repeating it is a no-op.
      expect(slot.close(2)).toBe(true)
      expect(slot.get()).toBeNull()
      expect(slot.close(2)).toBe(false)
    })

    it('drops stale async opens when superseded by a newer open or unconditional close', async () => {
      const { slot } = makeSlot()
      const capture1 = deferred<void>()
      const capture2 = deferred<void>()

      const open1 = slot.open(
        () => capture1.promise,
        (key) => ({ key, label: 'stale' }),
      )
      const open2 = slot.open(
        () => capture2.promise,
        (key) => ({ key, label: 'fresh' }),
      )

      // Second open finishes first.
      capture2.resolve()
      expect(await open2).toEqual({ key: 1, label: 'fresh' })
      expect(slot.get()).toEqual({ key: 1, label: 'fresh' })

      // First capture finishes late and must not overwrite the newer dialog.
      capture1.resolve()
      expect(await open1).toBeNull()
      expect(slot.get()).toEqual({ key: 1, label: 'fresh' })

      // Unconditional close cancels an in-flight capture so it cannot reopen after close.
      const capture3 = deferred<void>()
      const open3 = slot.open(
        () => capture3.promise,
        (key) => ({ key, label: 'cancelled' }),
      )
      expect(slot.close()).toBe(true)
      expect(slot.get()).toBeNull()

      capture3.resolve()
      expect(await open3).toBeNull()
      expect(slot.get()).toBeNull()
    })

    it('does not cancel a pending reopen when a stale keyed close arrives during capture', async () => {
      const { slot } = makeSlot()
      const first = await slot.open(null, (key) => ({ key, label: 'first' }))
      expect(first?.key).toBe(1)
      expect(slot.close(1)).toBe(true)

      const capture2 = deferred<void>()
      const open2 = slot.open(
        () => capture2.promise,
        (key) => ({ key, label: 'second' }),
      )

      // Stale close for key 1 arrives while key 2 is capturing.
      expect(slot.close(1)).toBe(false)

      capture2.resolve()
      const second = await open2
      expect(second).toEqual({ key: 2, label: 'second' })
      expect(slot.get()).toEqual({ key: 2, label: 'second' })
    })
  })

  describe('createReportFormController (draft locking during packaging & actions - #7169)', () => {
    it('locks description, range, and extras synchronously during save packaging and unlocks on cancel', async () => {
      const { slot } = makeSlot()
      const dialog = (await slot.open(null, (key) => ({ key, label: 'report-1' })))!

      const prepareDeferred = deferred<ReportPrepareOutcome>()
      const saveDeferred = deferred<string | null>()
      const prepare = vi.fn<(request: ReportRequest) => Promise<ReportPrepareOutcome>>(
        () => prepareDeferred.promise,
      )
      const save = vi.fn<(id: string) => Promise<string | null>>(() => saveDeferred.promise)
      const submit = vi.fn<() => Promise<ReportSubmitResult>>()
      const discard = vi.fn()
      const onSaved = vi.fn()
      const onEntryAnswered = vi.fn()

      const controller = createReportFormController({
        dialogKey: dialog.key,
        initialDescription: 'Description A',
        initialRange: { kind: 'hour' },
        initialExtras: ['titles'],
        offeredExtras: REPORT_EXTRAS,
        context: null,
        isDialogActive: slot.isActive,
        closeDialog: slot.close,
        prepare,
        submit,
        save,
        discard,
        onSaved,
        onEntryAnswered,
      })
      controller.mount()

      const saveRun = controller.run('save')
      // Locked synchronously before any microtask or React re-render.
      expect(controller.getSnapshot().busy).toBe('save')

      // Edits during packaging must be rejected so text B can never be typed and silently lost.
      expect(controller.setDescription('Description B')).toBe(false)
      expect(controller.setRange({ kind: 'today' })).toBe(false)
      expect(controller.setExtra('verbose', true)).toBe(false)
      expect(controller.applyAgentDraft('Agent draft')).toBe(false)
      expect(controller.getSnapshot().description).toBe('Description A')
      expect(controller.getSnapshot().range).toEqual({ kind: 'hour' })
      expect(controller.getSnapshot().extras).toEqual(['titles'])

      // Duplicate clicks while busy are ignored.
      await controller.run('submit')
      expect(prepare).toHaveBeenCalledTimes(1)
      expect(prepare).toHaveBeenCalledWith({
        description: 'Description A',
        range: { kind: 'hour' },
        extras: ['titles'],
        context: null,
      })

      prepareDeferred.resolve({ ok: true, report: makePreparedReport('rep-1'), ref: null })
      await flushMicrotasks()

      // Still locked while OS save dialog is open.
      expect(save).toHaveBeenCalledWith('rep-1')
      expect(controller.getSnapshot().busy).toBe('save')
      expect(controller.setDescription('Description B during save')).toBe(false)
      expect(controller.getSnapshot().description).toBe('Description A')

      // Cancelling the save dialog unlocks the form with Description A preserved.
      saveDeferred.resolve(null)
      await saveRun

      expect(controller.getSnapshot().busy).toBeNull()
      expect(controller.getSnapshot().description).toBe('Description A')
      expect(slot.isActive(dialog.key)).toBe(true)
      expect(onSaved).not.toHaveBeenCalled()
      expect(onEntryAnswered).not.toHaveBeenCalled()

      // Now edits are allowed again, and saving again discards the stale bundle and prepares B.
      expect(controller.setDescription('Description B')).toBe(true)
      expect(controller.getSnapshot().description).toBe('Description B')

      const prepare2 = deferred<ReportPrepareOutcome>()
      const save2 = deferred<string | null>()
      prepare.mockReturnValueOnce(prepare2.promise)
      save.mockReturnValueOnce(save2.promise)

      const secondSave = controller.run('save')
      expect(discard).toHaveBeenCalledWith('rep-1')
      expect(prepare).toHaveBeenLastCalledWith({
        description: 'Description B',
        range: { kind: 'hour' },
        extras: ['titles'],
        context: null,
      })

      prepare2.resolve({ ok: true, report: makePreparedReport('rep-2'), ref: null })
      await flushMicrotasks()
      save2.resolve('/tmp/report-b.zip')
      await secondSave

      expect(slot.get()).toBeNull()
      expect(onSaved).toHaveBeenCalledWith('/tmp/report-b.zip')
      expect(onEntryAnswered).toHaveBeenCalledWith({ kind: 'saved' })
      expect(discard).toHaveBeenCalledWith('rep-2')
    })

    it('locks edits during submit packaging and submission, and handles submit failure vs success', async () => {
      const { slot } = makeSlot()
      const dialog = (await slot.open(null, (key) => ({ key, label: 'submit-1' })))!

      const prepareDeferred = deferred<ReportPrepareOutcome>()
      const submitDeferred1 = deferred<ReportSubmitResult>()
      const prepare = vi.fn(() => prepareDeferred.promise)
      const submit = vi.fn(() => submitDeferred1.promise)
      const save = vi.fn<() => Promise<string | null>>()
      const discard = vi.fn()
      const onEntryAnswered = vi.fn()

      const controller = createReportFormController({
        dialogKey: dialog.key,
        initialDescription: 'Description A',
        initialRange: { kind: 'hour' },
        initialExtras: [],
        offeredExtras: REPORT_EXTRAS,
        context: null,
        isDialogActive: slot.isActive,
        closeDialog: slot.close,
        prepare,
        submit,
        save,
        discard,
        onEntryAnswered,
      })
      controller.mount()

      const firstAttempt = controller.run('submit')
      expect(controller.getSnapshot().busy).toBe('submit')
      expect(controller.setDescription('Description B')).toBe(false)

      prepareDeferred.resolve({ ok: true, report: makePreparedReport('rep-sub'), ref: 'remote-1' })
      await flushMicrotasks()

      expect(submit).toHaveBeenCalledTimes(1)
      expect(controller.setDescription('Description B')).toBe(false)

      // First submit fails with network error -> unlocks form and preserves cached bundle.
      submitDeferred1.resolve({ ok: false, reason: 'network' })
      await firstAttempt

      expect(controller.getSnapshot().busy).toBeNull()
      expect(controller.getSnapshot().error).toEqual({ kind: 'submit', reason: 'network' })
      expect(controller.getSnapshot().submitted).toBeNull()
      expect(controller.getSnapshot().description).toBe('Description A')
      expect(discard).not.toHaveBeenCalled()

      // Retrying without editing reuses the prepared bundle and succeeds.
      const submitDeferred2 = deferred<ReportSubmitResult>()
      submit.mockReturnValueOnce(submitDeferred2.promise)
      const secondAttempt = controller.run('submit')
      expect(prepare).toHaveBeenCalledTimes(1)
      expect(controller.setDescription('Description B')).toBe(false)

      submitDeferred2.resolve({
        ok: true,
        id: 'KR-ABCDEF',
        version: '0.1.88',
        system: 'macOS',
      })
      await secondAttempt

      expect(controller.getSnapshot().busy).toBeNull()
      expect(controller.getSnapshot().error).toBeNull()
      expect(controller.getSnapshot().submitted).toEqual({
        ok: true,
        id: 'KR-ABCDEF',
        version: '0.1.88',
        system: 'macOS',
      })
      expect(onEntryAnswered).toHaveBeenCalledWith({ kind: 'sent', reportId: 'KR-ABCDEF' })
      // Once submitted, further form edits are rejected.
      expect(controller.setDescription('After submit')).toBe(false)

      // Closing and disposing discards the prepared bundle once.
      slot.close(dialog.key)
      controller.dispose()
      expect(discard).toHaveBeenCalledTimes(1)
      expect(discard).toHaveBeenCalledWith('rep-sub')
    })

    it('locks edits while preparing view contents, unlocks after Back, and ignores blank descriptions', async () => {
      const { slot } = makeSlot()
      const dialog = (await slot.open(null, (key) => ({ key, label: 'view-1' })))!

      const prepareDeferred = deferred<ReportPrepareOutcome>()
      const prepare = vi.fn(() => prepareDeferred.promise)
      const controller = createReportFormController({
        dialogKey: dialog.key,
        initialDescription: '   ',
        initialRange: { kind: 'hour' },
        initialExtras: [],
        offeredExtras: REPORT_EXTRAS,
        context: null,
        isDialogActive: slot.isActive,
        closeDialog: slot.close,
        prepare,
        submit: vi.fn(),
        save: vi.fn(),
        discard: vi.fn(),
      })
      controller.mount()

      // Blank description does not start or lock.
      await controller.run('view')
      expect(prepare).not.toHaveBeenCalled()
      expect(controller.getSnapshot().busy).toBeNull()

      // Agent draft fills description before any user edit.
      expect(controller.applyAgentDraft('Draft from agent')).toBe(true)
      expect(controller.getSnapshot().description).toBe('Draft from agent')

      const viewRun = controller.run('view')
      expect(controller.getSnapshot().busy).toBe('view')
      expect(controller.setDescription('Blocked while viewing prepare')).toBe(false)

      prepareDeferred.resolve({ ok: true, report: makePreparedReport('rep-view'), ref: null })
      await viewRun

      expect(controller.getSnapshot().busy).toBeNull()
      expect(controller.getSnapshot().viewing).toBe(true)

      controller.setViewing(false)
      expect(controller.getSnapshot().viewing).toBe(false)
      expect(controller.setDescription('Edited after preview')).toBe(true)
      expect(controller.getSnapshot().description).toBe('Edited after preview')
      // Once settled by user edit or run, late agent drafts are ignored.
      expect(controller.applyAgentDraft('Late agent draft')).toBe(false)
    })

    it('unlocks cleanly on prepare failure or unexpected rejection', async () => {
      const { slot } = makeSlot()
      const dialog = (await slot.open(null, (key) => ({ key, label: 'err-1' })))!

      const prepare = vi
        .fn<() => Promise<ReportPrepareOutcome>>()
        .mockResolvedValueOnce({ ok: false, reason: 'too_large' })
        .mockRejectedValueOnce(new Error('IPC disconnected'))

      const controller = createReportFormController({
        dialogKey: dialog.key,
        initialDescription: 'Description A',
        initialRange: { kind: 'twoDays' },
        initialExtras: ['messages'],
        offeredExtras: REPORT_EXTRAS,
        context: null,
        isDialogActive: slot.isActive,
        closeDialog: slot.close,
        prepare,
        submit: vi.fn(),
        save: vi.fn(),
        discard: vi.fn(),
      })
      controller.mount()

      await controller.run('save')
      expect(controller.getSnapshot().busy).toBeNull()
      expect(controller.getSnapshot().error).toEqual({ kind: 'prepare', reason: 'too_large' })
      expect(controller.setRange({ kind: 'hour' })).toBe(true)

      await controller.run('save')
      expect(controller.getSnapshot().busy).toBeNull()
      expect(controller.getSnapshot().error).toMatchObject({ kind: 'unexpected' })
      expect(controller.setDescription('Description A edited')).toBe(true)
    })
  })

  describe('multi-dialog reopen lifecycle isolation (#7170)', () => {
    it('discards first bundle and keeps second dialog open when first dialog closes during prepare', async () => {
      const { slot } = makeSlot()
      const firstDialog = (await slot.open(null, (key) => ({ key, label: 'first' })))!

      const prepare1 = deferred<ReportPrepareOutcome>()
      const save1 = vi.fn<() => Promise<string | null>>()
      const discard1 = vi.fn()
      const onSaved1 = vi.fn()

      const form1 = createReportFormController({
        dialogKey: firstDialog.key,
        initialDescription: 'First report A',
        initialRange: { kind: 'hour' },
        initialExtras: [],
        offeredExtras: REPORT_EXTRAS,
        context: null,
        isDialogActive: slot.isActive,
        closeDialog: slot.close,
        prepare: () => prepare1.promise,
        submit: vi.fn(),
        save: save1,
        discard: discard1,
        onSaved: onSaved1,
      })
      form1.mount()

      // Step 1: Click Save on dialog #1, then press Esc while packaging is pending.
      const saveRun1 = form1.run('save')
      expect(form1.getSnapshot().busy).toBe('save')

      expect(slot.close(firstDialog.key)).toBe(true)
      form1.dispose()

      // Step 2: Reopen dialog #2 and enter Description B.
      const secondDialog = (await slot.open(null, (key) => ({ key, label: 'second' })))!
      expect(secondDialog.key).toBe(2)

      const form2 = createReportFormController({
        dialogKey: secondDialog.key,
        initialDescription: '',
        initialRange: { kind: 'hour' },
        initialExtras: [],
        offeredExtras: REPORT_EXTRAS,
        context: null,
        isDialogActive: slot.isActive,
        closeDialog: slot.close,
        prepare: vi.fn(),
        submit: vi.fn(),
        save: vi.fn(),
        discard: vi.fn(),
      })
      form2.mount()
      expect(form2.setDescription('Second report B')).toBe(true)

      // Step 3: Dialog #1's packaging finishes late.
      prepare1.resolve({ ok: true, report: makePreparedReport('rep-1'), ref: null })
      await saveRun1

      // First bundle is discarded without leaking, save/toast/close never run, and dialog #2 stays open!
      expect(discard1).toHaveBeenCalledTimes(1)
      expect(discard1).toHaveBeenCalledWith('rep-1')
      expect(save1).not.toHaveBeenCalled()
      expect(onSaved1).not.toHaveBeenCalled()
      expect(slot.get()).toEqual({ key: 2, label: 'second' })
      expect(form2.isAlive()).toBe(true)
      expect(form2.getSnapshot().description).toBe('Second report B')
    })

    it('keeps second dialog open and defers bundle discard when first dialog closes mid-save', async () => {
      const { slot } = makeSlot()
      const firstDialog = (await slot.open(null, (key) => ({ key, label: 'first' })))!

      const save1 = deferred<string | null>()
      const discard1 = vi.fn()
      const onSaved1 = vi.fn()
      const onEntryAnswered1 = vi.fn()

      const form1 = createReportFormController({
        dialogKey: firstDialog.key,
        initialDescription: 'First report A',
        initialRange: { kind: 'hour' },
        initialExtras: [],
        offeredExtras: REPORT_EXTRAS,
        context: null,
        isDialogActive: slot.isActive,
        closeDialog: slot.close,
        prepare: async () => ({ ok: true, report: makePreparedReport('rep-1'), ref: null }),
        submit: vi.fn(),
        save: () => save1.promise,
        discard: discard1,
        onSaved: onSaved1,
        onEntryAnswered: onEntryAnswered1,
      })
      form1.mount()

      const saveRun1 = form1.run('save')
      await flushMicrotasks()

      // First dialog closes while `save('rep-1')` is already in flight.
      expect(slot.close(firstDialog.key)).toBe(true)
      form1.dispose()
      // Must NOT discard yet while `save('rep-1')` is still reading the bundle.
      expect(discard1).not.toHaveBeenCalled()

      // Second dialog opens with description B.
      const secondDialog = (await slot.open(null, (key) => ({ key, label: 'second' })))!
      const form2 = createReportFormController({
        dialogKey: secondDialog.key,
        initialDescription: '',
        initialRange: { kind: 'hour' },
        initialExtras: [],
        offeredExtras: REPORT_EXTRAS,
        context: null,
        isDialogActive: slot.isActive,
        closeDialog: slot.close,
        prepare: vi.fn(),
        submit: vi.fn(),
        save: vi.fn(),
        discard: vi.fn(),
      })
      form2.mount()
      expect(form2.setDescription('Second report B')).toBe(true)

      // First save completes late with a written file path.
      save1.resolve('/tmp/first-report.zip')
      await saveRun1

      // Second dialog stays open with B; no stale toast; bundle is now discarded once.
      expect(slot.get()).toEqual({ key: 2, label: 'second' })
      expect(form2.getSnapshot().description).toBe('Second report B')
      expect(onSaved1).not.toHaveBeenCalled()
      expect(onEntryAnswered1).toHaveBeenCalledWith({ kind: 'saved' })
      expect(discard1).toHaveBeenCalledTimes(1)
      expect(discard1).toHaveBeenCalledWith('rep-1')
    })

    it('ignores late submit and view completions after dialog close or replacement', async () => {
      const { slot } = makeSlot()
      const firstDialog = (await slot.open(null, (key) => ({ key, label: 'first' })))!

      const prepare1 = deferred<ReportPrepareOutcome>()
      const submit1 = vi.fn<() => Promise<ReportSubmitResult>>()
      const discard1 = vi.fn()
      const form1 = createReportFormController({
        dialogKey: firstDialog.key,
        initialDescription: 'First report',
        initialRange: { kind: 'hour' },
        initialExtras: [],
        offeredExtras: REPORT_EXTRAS,
        context: null,
        isDialogActive: slot.isActive,
        closeDialog: slot.close,
        prepare: () => prepare1.promise,
        submit: submit1,
        save: vi.fn(),
        discard: discard1,
      })
      form1.mount()

      const submitRun = form1.run('submit')
      // Replace dialog directly without calling form1.dispose() first (e.g. before React unmounts).
      const secondDialog = (await slot.open(null, (key) => ({ key, label: 'second' })))!
      expect(secondDialog.key).toBe(2)

      prepare1.resolve({ ok: true, report: makePreparedReport('rep-sub-1'), ref: null })
      await submitRun

      // Must not submit behind the user's back, must discard the late bundle, must keep dialog #2.
      expect(submit1).not.toHaveBeenCalled()
      expect(discard1).toHaveBeenCalledTimes(1)
      expect(discard1).toHaveBeenCalledWith('rep-sub-1')
      expect(slot.get()).toEqual({ key: 2, label: 'second' })

      // Also verify mid-submit close defers discard until submit settles and ignores UI transition.
      const submit2 = deferred<ReportSubmitResult>()
      const discard2 = vi.fn()
      const onEntryAnswered2 = vi.fn()
      const form2 = createReportFormController({
        dialogKey: secondDialog.key,
        initialDescription: 'Second report',
        initialRange: { kind: 'hour' },
        initialExtras: [],
        offeredExtras: REPORT_EXTRAS,
        context: null,
        isDialogActive: slot.isActive,
        closeDialog: slot.close,
        prepare: async () => ({ ok: true, report: makePreparedReport('rep-sub-2'), ref: null }),
        submit: () => submit2.promise,
        save: vi.fn(),
        discard: discard2,
        onEntryAnswered: onEntryAnswered2,
      })
      form2.mount()

      const submitRun2 = form2.run('submit')
      await flushMicrotasks()

      slot.close(secondDialog.key)
      form2.dispose()
      expect(discard2).not.toHaveBeenCalled()

      submit2.resolve({ ok: true, id: 'KR-123456', version: '0.1.88', system: 'macOS' })
      await submitRun2

      expect(form2.getSnapshot().submitted).toBeNull()
      expect(onEntryAnswered2).toHaveBeenCalledWith({ kind: 'sent', reportId: 'KR-123456' })
      expect(discard2).toHaveBeenCalledTimes(1)
      expect(discard2).toHaveBeenCalledWith('rep-sub-2')
    })

    it('survives React StrictMode mount -> dispose -> mount cycle cleanly', async () => {
      const { slot } = makeSlot()
      const dialog = (await slot.open(null, (key) => ({ key, label: 'strict' })))!

      const controller = createReportFormController({
        dialogKey: dialog.key,
        initialDescription: 'StrictMode check',
        initialRange: { kind: 'hour' },
        initialExtras: [],
        offeredExtras: REPORT_EXTRAS,
        context: null,
        isDialogActive: slot.isActive,
        closeDialog: slot.close,
        prepare: async () => ({ ok: true, report: makePreparedReport('rep-strict'), ref: null }),
        submit: vi.fn(),
        save: async () => '/tmp/strict.zip',
        discard: vi.fn(),
      })

      controller.mount()
      controller.dispose()
      controller.mount()

      expect(controller.isAlive()).toBe(true)
      expect(controller.setDescription('Updated after remount')).toBe(true)
      await controller.run('save')
      expect(slot.get()).toBeNull()
    })
  })
})
