// Shared lifecycle and draft-locking controllers for the Report Problem dialog.
// 1. ReportDialogSlot assigns monotonic keys, drops stale async opens, and checks keys on close
//    so a late completion from an older dialog never closes a newly reopened dialog.
// 2. ReportFormController freezes edits synchronously while packaging/saving/submitting so typed
//    changes are never silently lost on completion, and guards every async step against closed or
//    replaced dialogs while discarding unused bundles cleanly.

import type {
  PreparedReport,
  ReportContext,
  ReportExtra,
  ReportRange,
  ReportRequest,
  ReportSubmitFailure,
  ReportSubmitResult,
} from './report'

export type ReportAction = 'view' | 'save' | 'submit'

export type ReportPrepareOutcome =
  | { ok: true; report: PreparedReport; ref: string | null }
  | { ok: false; reason: 'too_large' | 'failed' }

export interface PreparedBundle {
  key: string
  report: PreparedReport
  ref: string | null
}

export type ReportFormError =
  | { kind: 'prepare'; reason: 'too_large' | 'failed' }
  | { kind: 'submit'; reason: ReportSubmitFailure }
  | { kind: 'unexpected'; error: unknown }

export type ReportEntryOutcome = { kind: 'saved' } | { kind: 'sent'; reportId: string }

export interface ReportFormSnapshot {
  description: string
  range: ReportRange
  extras: readonly ReportExtra[]
  prepared: PreparedBundle | null
  viewing: boolean
  busy: ReportAction | null
  error: ReportFormError | null
  submitted: Extract<ReportSubmitResult, { ok: true }> | null
}

export interface ReportDialogSlot<TDialog extends { key: number }> {
  get(): TDialog | null
  isActive(key: number): boolean
  open(
    beforeOpen: (() => Promise<void>) | null,
    build: (key: number) => TDialog,
  ): Promise<TDialog | null>
  close(expectedKey?: number): boolean
}

/**
 * Coordinates the single active report dialog slot across async pre-open work (such as screenshot
 * capture) and keyed closing so stale completions cannot close a newer dialog.
 */
export function createReportDialogSlot<TDialog extends { key: number }>(store: {
  get(): TDialog | null
  set(dialog: TDialog | null): void
}): ReportDialogSlot<TDialog> {
  let nextKey = 0
  let openSeq = 0

  return {
    get: () => store.get(),
    isActive: (key) => store.get()?.key === key,
    async open(beforeOpen, build) {
      const seq = ++openSeq
      if (beforeOpen) await beforeOpen()
      if (seq !== openSeq) return null
      const dialog = build(++nextKey)
      store.set(dialog)
      return dialog
    },
    close(expectedKey) {
      if (expectedKey === undefined) {
        openSeq++
        if (store.get() === null) return false
        store.set(null)
        return true
      }
      if (store.get()?.key !== expectedKey) return false
      store.set(null)
      return true
    },
  }
}

export interface ReportFormControllerOptions {
  dialogKey: number
  initialDescription: string
  initialRange: ReportRange
  initialExtras: readonly ReportExtra[]
  offeredExtras: readonly ReportExtra[]
  context: ReportContext | null
  isDialogActive: (key: number) => boolean
  closeDialog: (key: number) => boolean
  prepare: (request: ReportRequest) => Promise<ReportPrepareOutcome>
  submit: (bundle: { report: PreparedReport; ref: string | null }) => Promise<ReportSubmitResult>
  save: (reportId: string) => Promise<string | null>
  discard: (reportId: string) => Promise<void> | void
  onSettle?: () => void
  onAction?: (name: 'report.save' | 'report.submit', fileCount: number) => void
  onEntryAnswered?: (outcome: ReportEntryOutcome) => void
  onSaved?: (path: string) => void
}

export interface ReportFormController {
  getSnapshot(): ReportFormSnapshot
  subscribe(listener: () => void): () => void
  isSettled(): boolean
  isAlive(): boolean
  mount(): void
  dispose(): void
  setDescription(value: string): boolean
  setRange(value: ReportRange): boolean
  setExtra(extra: ReportExtra, checked: boolean): boolean
  applyAgentDraft(draft: string): boolean
  setViewing(viewing: boolean): void
  run(action: ReportAction): Promise<void>
}

function normalizeExtras(
  offered: readonly ReportExtra[],
  selected: ReadonlySet<ReportExtra>,
): ReportExtra[] {
  return offered.filter((extra) => selected.has(extra))
}

function safeDiscard(discard: (reportId: string) => Promise<void> | void, reportId: string): void {
  try {
    const result = discard(reportId)
    if (result && typeof result.catch === 'function') {
      void result.catch(() => {})
    }
  } catch {
    // Best-effort cleanup on close or replacement.
  }
}

/**
 * Owns one report dialog instance's draft state, synchronous busy edit lock, prepared bundle
 * cleanup, and active-instance guards across async prepare/save/submit steps.
 */
export function createReportFormController(
  options: ReportFormControllerOptions,
): ReportFormController {
  const { dialogKey, offeredExtras, context } = options
  const listeners = new Set<() => void>()
  let mounted = true
  let settled = false
  let inFlightReportId: string | null = null

  let snapshot: ReportFormSnapshot = {
    description: options.initialDescription,
    range: options.initialRange,
    extras: normalizeExtras(offeredExtras, new Set(options.initialExtras)),
    prepared: null,
    viewing: false,
    busy: null,
    error: null,
    submitted: null,
  }

  const isAlive = (): boolean => mounted && options.isDialogActive(dialogKey)

  const update = (patch: Partial<ReportFormSnapshot>, notify = mounted): void => {
    snapshot = { ...snapshot, ...patch }
    if (!notify) return
    for (const listener of listeners) listener()
  }

  const canEdit = (): boolean => isAlive() && snapshot.busy === null && snapshot.submitted === null

  const buildRequest = (): ReportRequest => ({
    description: snapshot.description,
    range: snapshot.range,
    extras: [...snapshot.extras],
    context,
  })

  const discardPrepared = (): void => {
    const current = snapshot.prepared
    if (!current) return
    snapshot = { ...snapshot, prepared: null }
    safeDiscard(options.discard, current.report.id)
  }

  const settle = (): void => {
    settled = true
    options.onSettle?.()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    isSettled: () => settled,
    isAlive,
    mount() {
      mounted = true
    },
    dispose() {
      mounted = false
      // Defer discarding if save/submit is still reading the bundle; `run`'s finally will drop it.
      if (snapshot.prepared && snapshot.prepared.report.id !== inFlightReportId) {
        discardPrepared()
      }
    },
    setDescription(value) {
      if (!canEdit()) return false
      settle()
      if (snapshot.description === value) return true
      update({ description: value })
      return true
    },
    setRange(value) {
      if (!canEdit()) return false
      update({ range: value })
      return true
    },
    setExtra(extra, checked) {
      if (!canEdit() || !offeredExtras.includes(extra)) return false
      const next = new Set(snapshot.extras)
      if (checked) next.add(extra)
      else next.delete(extra)
      update({ extras: normalizeExtras(offeredExtras, next) })
      return true
    },
    applyAgentDraft(draft) {
      if (!canEdit() || settled) return false
      update({ description: draft })
      return true
    },
    setViewing(viewing) {
      if (!isAlive()) return
      if (viewing && snapshot.prepared === null) return
      if (snapshot.viewing === viewing) return
      update({ viewing })
    },
    async run(what) {
      if (!isAlive() || snapshot.busy !== null || snapshot.submitted !== null) return
      if (snapshot.description.trim() === '') return

      settle()
      const request = buildRequest()
      const requestKey = JSON.stringify(request)
      update({ busy: what, error: null })

      try {
        let made = snapshot.prepared
        if (made?.key !== requestKey) {
          if (made) {
            discardPrepared()
            if (mounted) {
              for (const listener of listeners) listener()
            }
          }
          const outcome = await options.prepare(request)
          if (!isAlive()) {
            if (outcome.ok) safeDiscard(options.discard, outcome.report.id)
            return
          }
          if (!outcome.ok) {
            update({ error: { kind: 'prepare', reason: outcome.reason } })
            return
          }
          made = { key: requestKey, report: outcome.report, ref: outcome.ref }
          update({ prepared: made })
        }

        if (!isAlive()) return
        const report = made.report

        if (what === 'view') {
          update({ viewing: true })
          return
        }

        if (what === 'submit') {
          options.onAction?.('report.submit', report.files.length)
          inFlightReportId = report.id
          const result = await options.submit({ report, ref: made.ref })
          inFlightReportId = null
          if (result.ok) {
            options.onEntryAnswered?.({ kind: 'sent', reportId: result.id })
            if (!isAlive()) return
            update({ submitted: result })
          } else if (isAlive()) {
            update({ error: { kind: 'submit', reason: result.reason } })
          }
          return
        }

        options.onAction?.('report.save', report.files.length)
        inFlightReportId = report.id
        const savedPath = await options.save(report.id)
        inFlightReportId = null
        if (!isAlive()) {
          if (savedPath !== null) {
            options.onEntryAnswered?.({ kind: 'saved' })
          }
          return
        }
        if (savedPath === null) return
        options.onEntryAnswered?.({ kind: 'saved' })
        if (options.closeDialog(dialogKey)) {
          options.onSaved?.(savedPath)
        }
      } catch (error) {
        inFlightReportId = null
        if (isAlive()) {
          update({ error: { kind: 'unexpected', error } })
        }
      } finally {
        inFlightReportId = null
        const alive = isAlive()
        if (!alive && snapshot.prepared) {
          discardPrepared()
        }
        update({ busy: null }, alive)
      }
    },
  }
}
