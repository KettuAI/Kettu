// Pure draft-preservation and save-race coordination for editing an existing routine's name and
// prompt. Keeps unsaved edits intact across failed saves, prevents stale save completions from
// overwriting newer edits, and derives stored editing drafts strictly from live state.

export type RoutineField = 'name' | 'prompt'

export interface RoutineSavedFields {
  name: string
  prompt: string
}

/** Unsaved per-field edits kept in memory while navigating away from an existing routine. */
export interface RoutineEditingDraft {
  name?: string
  prompt?: string
}

export type RoutineSaveOutcome = 'saved' | 'noop' | 'failed' | 'stale'

export interface RoutineFieldState {
  /** Unsaved local draft for this field, or null when displaying the saved value. */
  draft: string | null
  /** Monotonic counter incremented on every local edit, cancel, or revert. */
  revision: number
  /** Monotonic id of the latest save request started for this field. */
  latestRequestId: number
  /** Count of currently in-flight save requests for this field. */
  inFlight: number
  /** Error message from the latest non-stale save failure on this field, if any. */
  error: string | null
}

export interface RoutineEditingState {
  name: RoutineFieldState
  prompt: RoutineFieldState
  /** Field that recorded the most recent active error, when both fields carry one. */
  lastErrorField: RoutineField | null
}

export interface RoutineSaveTicket {
  field: RoutineField
  revision: number
  requestId: number
  value: string
}

export interface RoutineFieldSettleResult {
  state: RoutineEditingState
  outcome: 'applied' | 'failed' | 'stale'
}

function createFieldState(draft: string | null): RoutineFieldState {
  return {
    draft,
    revision: 0,
    latestRequestId: 0,
    inFlight: 0,
    error: null,
  }
}

function otherField(field: RoutineField): RoutineField {
  return field === 'name' ? 'prompt' : 'name'
}

function nextLastErrorField(
  nameError: string | null,
  promptError: string | null,
  preferred: RoutineField | null,
): RoutineField | null {
  if (preferred === 'name' && nameError !== null) return 'name'
  if (preferred === 'prompt' && promptError !== null) return 'prompt'
  if (promptError !== null) return 'prompt'
  if (nameError !== null) return 'name'
  return null
}

function withField(
  state: RoutineEditingState,
  field: RoutineField,
  next: RoutineFieldState,
  preferredErrorField: RoutineField | null = state.lastErrorField,
): RoutineEditingState {
  const name = field === 'name' ? next : state.name
  const prompt = field === 'prompt' ? next : state.prompt
  return {
    name,
    prompt,
    lastErrorField: nextLastErrorField(name.error, prompt.error, preferredErrorField),
  }
}

/** Creates initial editing state from live saved fields and any previously persisted draft. */
export function createRoutineEditingState(
  saved: RoutineSavedFields,
  initialDraft?: RoutineEditingDraft | null,
): RoutineEditingState {
  const nameDraft =
    initialDraft?.name !== undefined && initialDraft.name !== saved.name ? initialDraft.name : null
  const promptDraft =
    initialDraft?.prompt !== undefined && initialDraft.prompt !== saved.prompt
      ? initialDraft.prompt
      : null
  return {
    name: createFieldState(nameDraft),
    prompt: createFieldState(promptDraft),
    lastErrorField: null,
  }
}

/** Returns the live displayed name and prompt (local draft falling back to saved values). */
export function displayedRoutineFields(
  state: RoutineEditingState,
  saved: RoutineSavedFields,
): RoutineSavedFields {
  return {
    name: state.name.draft ?? saved.name,
    prompt: state.prompt.draft ?? saved.prompt,
  }
}

/**
 * Derives the editing draft to store for navigation persistence strictly from live local drafts
 * and live saved values, or null when no unsaved edits remain.
 */
export function computeRoutineEditingDraft(
  state: RoutineEditingState,
  saved: RoutineSavedFields,
): RoutineEditingDraft | null {
  const hasNameDraft =
    state.name.draft !== null && (state.name.draft !== saved.name || state.name.inFlight > 0)
  const hasPromptDraft =
    state.prompt.draft !== null &&
    (state.prompt.draft !== saved.prompt || state.prompt.inFlight > 0)
  if (!hasNameDraft && !hasPromptDraft) return null
  return {
    ...(hasNameDraft ? { name: state.name.draft! } : {}),
    ...(hasPromptDraft ? { prompt: state.prompt.draft! } : {}),
  }
}

/** Returns the most recent active save error across both fields, or null when none exists. */
export function activeRoutineEditingError(state: RoutineEditingState): string | null {
  if (state.lastErrorField !== null) {
    const preferred = state[state.lastErrorField].error
    if (preferred !== null) return preferred
  }
  return state.prompt.error ?? state.name.error
}

/** Clears error messages on both fields while keeping all drafts and revisions intact. */
export function clearRoutineEditingErrors(state: RoutineEditingState): RoutineEditingState {
  if (state.name.error === null && state.prompt.error === null && state.lastErrorField === null) {
    return state
  }
  return {
    name: state.name.error === null ? state.name : { ...state.name, error: null },
    prompt: state.prompt.error === null ? state.prompt : { ...state.prompt, error: null },
    lastErrorField: null,
  }
}

/**
 * Records a user edit on `field`, incrementing its revision. Keeps the explicit draft even when it
 * matches `saved[field]` if a prior save is still pending so that save cannot overwrite the revert.
 */
export function editRoutineField(
  state: RoutineEditingState,
  field: RoutineField,
  value: string,
  saved: RoutineSavedFields | null,
  hasPendingSave = state[field].inFlight > 0,
): RoutineEditingState {
  const current = state[field]
  const nextDraft = !hasPendingSave && saved !== null && value === saved[field] ? null : value
  const nextError = nextDraft === null ? null : current.error
  return withField(
    state,
    field,
    {
      ...current,
      draft: nextDraft,
      revision: current.revision + 1,
      error: nextError,
    },
    nextError === null && state.lastErrorField === field ? otherField(field) : state.lastErrorField,
  )
}

/**
 * Discards the local draft and error for `field`, incrementing its revision so any older in-flight
 * completion is treated as stale.
 */
export function discardRoutineFieldDraft(
  state: RoutineEditingState,
  field: RoutineField,
): RoutineEditingState {
  const current = state[field]
  return withField(
    state,
    field,
    {
      ...current,
      draft: null,
      revision: current.revision + 1,
      error: null,
    },
    state.lastErrorField === field ? otherField(field) : state.lastErrorField,
  )
}

/**
 * Records an explicit revert target for `field`, incrementing its revision and clearing its error.
 * Keeps `draft = previousValue` while a save is pending or `previousValue !== saved[field]`.
 */
export function prepareRoutineFieldRevert(
  state: RoutineEditingState,
  field: RoutineField,
  previousValue: string,
  saved: RoutineSavedFields | null,
  hasPendingSave = state[field].inFlight > 0,
): { state: RoutineEditingState; needsSave: boolean } {
  const current = state[field]
  const needsSave = saved !== null && (hasPendingSave || previousValue !== saved[field])
  const nextDraft = needsSave ? previousValue : null
  return {
    state: withField(
      state,
      field,
      {
        ...current,
        draft: nextDraft,
        revision: current.revision + 1,
        error: null,
      },
      state.lastErrorField === field ? otherField(field) : state.lastErrorField,
    ),
    needsSave,
  }
}

/**
 * Marks a field save request as started for `(revision, value)`, returning the updated state and
 * the submission ticket checked when the request settles.
 */
export function beginRoutineFieldSave(
  state: RoutineEditingState,
  field: RoutineField,
  revision: number,
  value: string,
): { state: RoutineEditingState; ticket: RoutineSaveTicket } {
  const current = state[field]
  const requestId = current.latestRequestId + 1
  const next = withField(
    state,
    field,
    {
      ...current,
      latestRequestId: requestId,
      inFlight: current.inFlight + 1,
      error: null,
    },
    state.lastErrorField === field ? otherField(field) : state.lastErrorField,
  )
  return {
    state: next,
    ticket: { field, revision, requestId, value },
  }
}

/**
 * Settles a successful save for `ticket`. Only clears the field's local draft when no newer edit
 * or save has superseded `ticket`; otherwise preserves the newer draft untouched.
 */
export function settleRoutineFieldSaveSuccess(
  state: RoutineEditingState,
  ticket: RoutineSaveTicket,
): RoutineFieldSettleResult {
  const current = state[ticket.field]
  const inFlight = Math.max(0, current.inFlight - 1)
  const isCurrent =
    current.revision === ticket.revision && current.latestRequestId === ticket.requestId
  if (!isCurrent) {
    return {
      state: withField(state, ticket.field, { ...current, inFlight }),
      outcome: 'stale',
    }
  }
  return {
    state: withField(
      state,
      ticket.field,
      {
        ...current,
        draft: null,
        inFlight,
        error: null,
      },
      state.lastErrorField === ticket.field ? otherField(ticket.field) : state.lastErrorField,
    ),
    outcome: 'applied',
  }
}

/**
 * Settles a failed save for `ticket`. Never resets or clears the unsaved draft; records the error
 * only when `ticket` has not been superseded by a newer edit or save.
 */
export function settleRoutineFieldSaveFailure(
  state: RoutineEditingState,
  ticket: RoutineSaveTicket,
  message: string,
): RoutineFieldSettleResult {
  const current = state[ticket.field]
  const inFlight = Math.max(0, current.inFlight - 1)
  const isCurrent =
    current.revision === ticket.revision && current.latestRequestId === ticket.requestId
  if (!isCurrent) {
    return {
      state: withField(state, ticket.field, { ...current, inFlight }),
      outcome: 'stale',
    }
  }
  return {
    state: withField(
      state,
      ticket.field,
      {
        ...current,
        draft: current.draft ?? ticket.value,
        inFlight,
        error: message,
      },
      ticket.field,
    ),
    outcome: 'failed',
  }
}

/** Clears a field's draft when its revision still matches `revision` and the save is now a no-op. */
function clearFieldDraftAtRevision(
  state: RoutineEditingState,
  field: RoutineField,
  revision: number,
): RoutineEditingState {
  const current = state[field]
  if (current.revision !== revision) return state
  return withField(
    state,
    field,
    { ...current, draft: null, error: null },
    state.lastErrorField === field ? otherField(field) : state.lastErrorField,
  )
}

interface QueuedSave {
  field: RoutineField
  revision: number
  value: string
  resolve: (outcome: RoutineSaveOutcome) => void
  promise: Promise<RoutineSaveOutcome>
}

interface ActiveJob {
  field: RoutineField
  revision: number
  value: string
  promise: Promise<RoutineSaveOutcome>
}

export interface RoutineDraftSaverOptions {
  /** Initial saved fields used to seed draft state before subscribers attach. */
  initialSaved: RoutineSavedFields
  /** Any previously stored editing draft for this routine. */
  initialDraft?: RoutineEditingDraft | null
  /** Reads the live saved `{ name, prompt }` for the routine, or null if removed. */
  getSaved: () => RoutineSavedFields | null
  /** Persists a single field change and returns the updated saved fields. */
  update: (changes: Partial<RoutineSavedFields>) => Promise<RoutineSavedFields>
  /** Formats an unknown rejection reason into a user-facing error message. */
  formatError: (error: unknown) => string
  /** Syncs the derived editing draft (or null when clean) to external draft storage. */
  onDraftChange?: (draft: RoutineEditingDraft | null) => void
  /** Notified whenever the controller transitions between active (mounted or saving) and idle. */
  onActiveChange?: (active: boolean) => void
}

export interface RoutineDraftSaver {
  getState(): RoutineEditingState
  subscribe(listener: () => void): () => void
  listenerCount(): number
  hasInFlight(): boolean
  edit(field: RoutineField, value: string): void
  commit(field: RoutineField): Promise<RoutineSaveOutcome>
  cancelName(): Promise<RoutineSaveOutcome>
  revertPrompt(previousValue: string): Promise<RoutineSaveOutcome>
  clearErrors(): void
  syncDraft(): void
  dispose(): void
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/**
 * Coordinates editing drafts and serialized per-routine saves for `name` and `prompt`.
 *
 * - Failed saves preserve the local draft and external `editingDrafts` entry for retry.
 * - Edits made while a save is in flight supersede earlier saves so late completions (success or
 *   failure) never overwrite newer text or surface stale errors.
 * - Independent field saves execute sequentially one field per RPC so an older RoutineView never
 *   clobbers a newer field update, while keeping each field's errors and drafts isolated.
 */
export function createRoutineDraftSaver(options: RoutineDraftSaverOptions): RoutineDraftSaver {
  let state = createRoutineEditingState(options.initialSaved, options.initialDraft)
  let disposed = false
  let running = false
  let activeJob: ActiveJob | null = null
  const queued: Record<RoutineField, QueuedSave | null> = { name: null, prompt: null }
  const queueOrder: RoutineField[] = []
  const listeners = new Set<() => void>()
  let wasActive = false

  const hasInFlight = (): boolean =>
    running ||
    activeJob !== null ||
    queued.name !== null ||
    queued.prompt !== null ||
    state.name.inFlight > 0 ||
    state.prompt.inFlight > 0

  const updateActive = (): void => {
    const active = !disposed && (listeners.size > 0 || hasInFlight())
    if (active === wasActive) return
    wasActive = active
    options.onActiveChange?.(active)
  }

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const syncDraft = (): void => {
    if (disposed) return
    const saved = options.getSaved()
    if (!saved) {
      options.onDraftChange?.(null)
      return
    }
    options.onDraftChange?.(computeRoutineEditingDraft(state, saved))
  }

  const cancelQueued = (field: RoutineField, outcome: RoutineSaveOutcome): void => {
    const pending = queued[field]
    if (!pending) return
    queued[field] = null
    const index = queueOrder.indexOf(field)
    if (index >= 0) queueOrder.splice(index, 1)
    pending.resolve(outcome)
  }

  const enqueue = (
    field: RoutineField,
    revision: number,
    value: string,
  ): Promise<RoutineSaveOutcome> => {
    cancelQueued(field, 'stale')
    const { promise, resolve } = createDeferred<RoutineSaveOutcome>()
    queued[field] = { field, revision, value, resolve, promise }
    if (!queueOrder.includes(field)) queueOrder.push(field)
    updateActive()
    syncDraft()
    notify()
    void drainQueue()
    return promise
  }

  const drainQueue = async (): Promise<void> => {
    if (running || disposed) return
    running = true
    updateActive()
    try {
      while (!disposed && queueOrder.length > 0) {
        const field = queueOrder.shift()!
        const job = queued[field]
        queued[field] = null
        if (!job) continue

        if (state[field].revision !== job.revision) {
          job.resolve('stale')
          continue
        }

        const liveSaved = options.getSaved()
        if (!liveSaved) {
          job.resolve('noop')
          continue
        }

        // Re-check against live saved value once earlier in-flight saves settle (e.g. a queued
        // revert after a failed blur save needs no RPC).
        if (job.value === liveSaved[field]) {
          state = clearFieldDraftAtRevision(state, field, job.revision)
          syncDraft()
          notify()
          job.resolve('noop')
          continue
        }

        const prepared = beginRoutineFieldSave(state, field, job.revision, job.value)
        state = prepared.state
        const ticket = prepared.ticket
        activeJob = {
          field,
          revision: job.revision,
          value: job.value,
          promise: job.promise,
        }
        syncDraft()
        notify()

        try {
          await options.update(field === 'name' ? { name: ticket.value } : { prompt: ticket.value })
          if (disposed) {
            job.resolve('stale')
            continue
          }
          const settled = settleRoutineFieldSaveSuccess(state, ticket)
          state = settled.state
          activeJob = null
          syncDraft()
          notify()
          job.resolve(settled.outcome === 'applied' ? 'saved' : 'stale')
        } catch (failure) {
          if (disposed) {
            job.resolve('stale')
            continue
          }
          const settled = settleRoutineFieldSaveFailure(state, ticket, options.formatError(failure))
          state = settled.state
          activeJob = null
          syncDraft()
          notify()
          job.resolve(settled.outcome === 'failed' ? 'failed' : 'stale')
        }
      }
    } finally {
      running = false
      activeJob = null
      if (!disposed && queueOrder.length > 0) {
        void drainQueue()
      } else {
        updateActive()
      }
    }
  }

  const edit = (field: RoutineField, value: string): void => {
    if (disposed) return
    cancelQueued(field, 'stale')
    const saved = options.getSaved()
    const hasPending = state[field].inFlight > 0 || queued[field] !== null
    state = editRoutineField(state, field, value, saved, hasPending)
    syncDraft()
    notify()
    updateActive()
  }

  const commit = (field: RoutineField): Promise<RoutineSaveOutcome> => {
    if (disposed) return Promise.resolve('stale')
    const saved = options.getSaved()
    if (!saved) return Promise.resolve('noop')

    const raw = state[field].draft ?? saved[field]
    const targetValue = field === 'name' ? raw.trim() : raw
    const isEmpty = field === 'name' ? targetValue === '' : raw.trim() === ''

    if (isEmpty) {
      cancelQueued(field, 'stale')
      state = discardRoutineFieldDraft(state, field)
      syncDraft()
      notify()
      updateActive()
      return Promise.resolve('noop')
    }

    const currentRevision = state[field].revision
    if (
      activeJob &&
      activeJob.field === field &&
      activeJob.revision === currentRevision &&
      activeJob.value === targetValue
    ) {
      return activeJob.promise
    }
    const existingQueued = queued[field]
    if (
      existingQueued &&
      existingQueued.revision === currentRevision &&
      existingQueued.value === targetValue
    ) {
      return existingQueued.promise
    }

    if (targetValue === saved[field] && state[field].inFlight === 0 && queued[field] === null) {
      state = clearFieldDraftAtRevision(state, field, currentRevision)
      syncDraft()
      notify()
      return Promise.resolve('noop')
    }

    if (state[field].error !== null) {
      state = withField(
        state,
        field,
        { ...state[field], error: null },
        state.lastErrorField === field ? otherField(field) : state.lastErrorField,
      )
    }
    return enqueue(field, currentRevision, targetValue)
  }

  const revert = (field: RoutineField, previousValue: string): Promise<RoutineSaveOutcome> => {
    if (disposed) return Promise.resolve('stale')
    cancelQueued(field, 'stale')
    const saved = options.getSaved()
    const prepared = prepareRoutineFieldRevert(
      state,
      field,
      previousValue,
      saved,
      state[field].inFlight > 0,
    )
    state = prepared.state
    if (!prepared.needsSave) {
      syncDraft()
      notify()
      updateActive()
      return Promise.resolve('noop')
    }
    return enqueue(field, state[field].revision, previousValue)
  }

  const cancelName = (): Promise<RoutineSaveOutcome> => {
    if (disposed) return Promise.resolve('stale')
    const saved = options.getSaved()
    if (!saved) {
      cancelQueued('name', 'stale')
      state = discardRoutineFieldDraft(state, 'name')
      syncDraft()
      notify()
      updateActive()
      return Promise.resolve('noop')
    }
    return revert('name', saved.name)
  }

  const revertPrompt = (previousValue: string): Promise<RoutineSaveOutcome> => {
    return revert('prompt', previousValue)
  }

  const clearErrors = (): void => {
    const next = clearRoutineEditingErrors(state)
    if (next === state) return
    state = next
    notify()
  }

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener)
    updateActive()
    return () => {
      listeners.delete(listener)
      updateActive()
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    cancelQueued('name', 'stale')
    cancelQueued('prompt', 'stale')
    listeners.clear()
    updateActive()
  }

  return {
    getState: () => state,
    subscribe,
    listenerCount: () => listeners.size,
    hasInFlight,
    edit,
    commit,
    cancelName,
    revertPrompt,
    clearErrors,
    syncDraft,
    dispose,
  }
}
