import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand/vanilla'
import type { SavedAttachment } from '@shared/prompt-stash'
import type { PromptBoxState } from './use-prompt-box'

class QuotaLocalStorage implements Storage {
  private readonly data = new Map<string, string>()
  quotaCodeUnits: number
  failSet = false
  failRemove = false

  constructor(quotaCodeUnits = 8_192) {
    this.quotaCodeUnits = quotaCodeUnits
  }

  get length(): number {
    return this.data.size
  }

  usedCodeUnits(): number {
    let total = 0
    for (const [k, v] of this.data) total += k.length + v.length
    return total
  }

  remainingCodeUnits(): number {
    return this.quotaCodeUnits - this.usedCodeUnits()
  }

  clear(): void {
    this.data.clear()
  }

  getItem(key: string): string | null {
    return this.data.get(key) ?? null
  }

  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null
  }

  removeItem(key: string): void {
    if (this.failRemove) throw new DOMException('Storage remove failed', 'SecurityError')
    this.data.delete(key)
  }

  setItem(key: string, value: string): void {
    if (this.failSet) throw new DOMException('Storage write failed', 'QuotaExceededError')
    const strKey = String(key)
    const strVal = String(value)
    const prev = this.data.get(strKey)
    const prevCost = prev === undefined ? 0 : strKey.length + prev.length
    const nextCost = strKey.length + strVal.length
    if (this.usedCodeUnits() - prevCost + nextCost > this.quotaCodeUnits) {
      throw new DOMException(
        `Setting the value of '${strKey}' exceeded the quota.`,
        'QuotaExceededError',
      )
    }
    this.data.set(strKey, strVal)
  }

  snapshot(): Map<string, string> {
    return new Map(this.data)
  }

  static fromSnapshot(
    snapshot: ReadonlyMap<string, string>,
    quotaCodeUnits = 8_192,
  ): QuotaLocalStorage {
    const next = new QuotaLocalStorage(quotaCodeUnits)
    for (const [k, v] of snapshot) next.data.set(k, v)
    return next
  }
}

interface EffectSlot {
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
  cleanup?: (() => void) | void
}

interface HookInstance {
  cursor: number
  refs: { current: unknown }[]
  memos: { deps: readonly unknown[] | undefined; value: unknown }[]
  effects: (EffectSlot | undefined)[]
  pendingEffects: number[]
  subs: Map<number, { unsubscribe?: () => void }>
  mounted: boolean
  renderFn: () => unknown
  lastResult: unknown
}

let activeInstance: HookInstance | null = null
let nextHookId = 1

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
  return false
}

function flushInstance(inst: HookInstance): void {
  const queue = inst.pendingEffects.splice(0)
  for (const idx of queue) {
    const slot = inst.effects[idx]
    if (!slot) continue
    if (typeof slot.cleanup === 'function') slot.cleanup()
    slot.cleanup = slot.create()
  }
}

function runRender<T>(inst: HookInstance): T {
  inst.cursor = 0
  const prev = activeInstance
  activeInstance = inst
  try {
    inst.lastResult = inst.renderFn()
  } finally {
    activeInstance = prev
  }
  flushInstance(inst)
  return inst.lastResult as T
}

function mountHook<T>(renderFn: () => T) {
  const inst: HookInstance = {
    cursor: 0,
    refs: [],
    memos: [],
    effects: [],
    pendingEffects: [],
    subs: new Map(),
    mounted: true,
    renderFn,
    lastResult: undefined,
  }
  runRender<T>(inst)
  return {
    get current(): T {
      return inst.lastResult as T
    },
    rerender(nextRender?: () => T): T {
      if (nextRender) inst.renderFn = nextRender
      return runRender<T>(inst)
    },
    unmount(): void {
      inst.mounted = false
      for (const sub of inst.subs.values()) sub.unsubscribe?.()
      inst.subs.clear()
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      inst.effects.length = 0
    },
  }
}

vi.mock('react', () => {
  const api = {
    useId: () => {
      const inst = activeInstance!
      const idx = inst.cursor++
      let slot = inst.refs[idx]
      if (!slot) {
        slot = { current: `:r${nextHookId++}:` }
        inst.refs[idx] = slot
      }
      return slot.current as string
    },
    useRef: <T>(initial: T): { current: T } => {
      const inst = activeInstance!
      const idx = inst.cursor++
      let slot = inst.refs[idx]
      if (!slot) {
        slot = { current: initial }
        inst.refs[idx] = slot
      }
      return slot as { current: T }
    },
    useMemo: <T>(factory: () => T, deps?: readonly unknown[]): T => {
      const inst = activeInstance!
      const idx = inst.cursor++
      const prev = inst.memos[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory()
        inst.memos[idx] = { deps, value }
        return value
      }
      return prev.value as T
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T => {
      const inst = activeInstance!
      const idx = inst.cursor++
      const prev = inst.memos[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.memos[idx] = { deps, value: fn }
        return fn
      }
      return prev.value as T
    },
    useEffectEvent: <T extends (...args: never[]) => unknown>(fn: T): T => fn,
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      const inst = activeInstance!
      const idx = inst.cursor++
      const prev = inst.effects[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
        inst.pendingEffects.push(idx)
      }
    },
    useSyncExternalStore: <T>(
      _subscribe: (onChange: () => void) => () => void,
      getSnapshot: () => T,
    ): T => getSnapshot(),
  }
  return { ...api, default: api }
})

vi.mock('zustand', async () => {
  const { createStore } = await vi.importActual<typeof import('zustand/vanilla')>('zustand/vanilla')
  return {
    create:
      <T>() =>
      (initializer: StateCreator<T>) => {
        const store = createStore<T>()(initializer)
        const useBound = <U>(selector: (state: T) => U): U => {
          const inst = activeInstance!
          const idx = inst.cursor++
          if (!inst.subs.has(idx)) {
            const slot: { unsubscribe?: () => void } = {}
            slot.unsubscribe = store.subscribe(() => {
              if (inst.mounted) runRender(inst)
            })
            inst.subs.set(idx, slot)
          }
          return selector(store.getState())
        }
        return Object.assign(useBound, store)
      },
  }
})

const toastMock = vi.fn()
const dismissToastMock = vi.fn()
const emitAppEventMock = vi.fn()
const appEventListeners = new Set<(event: { kind: string }) => void>()
const releaseUnusedSavedAttachmentsMock = vi.fn()
const restoreSavedAttachmentsMock = vi.fn()
const setDraftQuotesMock = vi.fn()
const setDraftMentionsMock = vi.fn()
const setDraftSessionMentionsMock = vi.fn()
const setDraftModelMentionsMock = vi.fn()
const setDraftHostMentionsMock = vi.fn()
const setDraftArtifactAttachmentsMock = vi.fn()
const setDraftBrowserAnnotationsMock = vi.fn()
const setDraftDelegateTargetMock = vi.fn()

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@renderer/lib/i18n', () => ({
  i18n: { t: (key: string) => key },
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
  dismissToast: (...args: unknown[]) => dismissToastMock(...args),
}))

vi.mock('@renderer/app/events', () => ({
  emitAppEvent: (...args: unknown[]) => emitAppEventMock(...args),
  onAppEvent: (listener: (event: { kind: string }) => void) => {
    appEventListeners.add(listener)
    return () => {
      appEventListeners.delete(listener)
    }
  },
}))

vi.mock('@renderer/features/split/pane-context', () => ({
  usePane: () => ({ paneId: 'pane-1', focused: true }),
}))

vi.mock('@renderer/stores/attachments', () => ({
  draftAttachments: () => [],
}))

vi.mock('@renderer/stores/threads', () => ({
  useThreadsStore: {
    getState: () => ({ replicas: {} }),
  },
}))

vi.mock('./attachments', () => ({
  releaseUnusedSavedAttachments: (...args: unknown[]) => releaseUnusedSavedAttachmentsMock(...args),
  restoreSavedAttachments: (...args: unknown[]) => restoreSavedAttachmentsMock(...args),
  savedAttachmentsOf: () => [],
}))

vi.mock('./artifact-attachments', () => ({
  draftArtifactAttachments: () => [],
  setDraftArtifactAttachments: (...args: unknown[]) => setDraftArtifactAttachmentsMock(...args),
}))

vi.mock('./browser-annotations', () => ({
  draftBrowserAnnotations: () => [],
  setDraftBrowserAnnotations: (...args: unknown[]) => setDraftBrowserAnnotationsMock(...args),
}))

vi.mock('./delegation', () => ({
  draftDelegateTarget: () => null,
  setDraftDelegateTarget: (...args: unknown[]) => setDraftDelegateTargetMock(...args),
}))

vi.mock('./draft-quotes', () => ({
  draftQuotes: () => [],
  referencedDraftQuotes: () => [],
  setDraftQuotes: (...args: unknown[]) => setDraftQuotesMock(...args),
}))

vi.mock('./host-mentions', () => ({
  draftHostMentions: () => [],
  setDraftHostMentions: (...args: unknown[]) => setDraftHostMentionsMock(...args),
}))

vi.mock('./model-mentions', () => ({
  draftModelMentions: () => [],
  setDraftModelMentions: (...args: unknown[]) => setDraftModelMentionsMock(...args),
}))

vi.mock('./plugin-mentions', () => ({
  draftMentions: () => [],
  setDraftMentions: (...args: unknown[]) => setDraftMentionsMock(...args),
}))

vi.mock('./session-mentions', () => ({
  draftSessionMentions: () => [],
  setDraftSessionMentions: (...args: unknown[]) => setDraftSessionMentionsMock(...args),
}))

vi.mock('./use-prompt-box', () => ({
  useBoxText: (
    box: { source: { text: string; caret: number | null } },
    select: (text: string, caret: number | null) => unknown,
  ) => select(box.source.text, box.source.caret),
}))

function sampleAttachment(id: string): SavedAttachment {
  return {
    attachment: {
      id,
      type: 'text',
      name: `${id}.txt`,
      uri: null,
      mimeType: 'text/plain',
      size: 64,
      sent: null,
      thumb: null,
      blob: null,
    },
    pixels: null,
    scaled: null,
  }
}

function createFakeBox(
  draftKey: string,
  initialText: string,
  drafts: {
    writeDraft: (id: string, text: string) => void
    clearDraft: (id: string) => void
  },
) {
  let text = initialText
  const updateSpy = vi.fn((next: string) => {
    text = next
    box.source.text = next
    drafts.writeDraft(draftKey, next)
  })
  const takeSpy = vi.fn(() => {
    text = ''
    box.source.text = ''
    drafts.clearDraft(draftKey)
    return { prompt: initialText }
  })
  const setErrorSpy = vi.fn()
  const focusSpy = vi.fn()

  const box = {
    draft: draftKey,
    disabled: false,
    attachments: [] as unknown[],
    artifacts: [] as unknown[],
    browserAnnotations: [] as unknown[],
    source: { text: initialText, caret: initialText.length as number | null },
    editor: {
      current: {
        text: () => text,
      },
    },
    update: updateSpy,
    take: takeSpy,
    setError: setErrorSpy,
    focus: focusSpy,
  }
  return {
    box: box as unknown as PromptBoxState,
    getText: () => text,
    updateSpy,
    takeSpy,
    setErrorSpy,
    focusSpy,
  }
}

describe('prompt stash persistence safety and quota rollback (#7216)', () => {
  let storage: QuotaLocalStorage
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.resetModules()
    toastMock.mockReset()
    dismissToastMock.mockReset()
    emitAppEventMock.mockReset()
    appEventListeners.clear()
    releaseUnusedSavedAttachmentsMock.mockReset()
    restoreSavedAttachmentsMock.mockReset()
    setDraftQuotesMock.mockReset()
    setDraftMentionsMock.mockReset()
    setDraftSessionMentionsMock.mockReset()
    setDraftModelMentionsMock.mockReset()
    setDraftHostMentionsMock.mockReset()
    setDraftArtifactAttachmentsMock.mockReset()
    setDraftBrowserAnnotationsMock.mockReset()
    setDraftDelegateTargetMock.mockReset()

    storage = new QuotaLocalStorage(8_192)
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
    vi.unstubAllGlobals()
  })

  it('aborts swap-restore on quota failure, keeps current draft B and stashed A intact across reload, and warns the user', async () => {
    const drafts = await import('./drafts')
    const stashStore = await import('@renderer/stores/prompt-stash')
    const { usePromptStash } = await import('./use-prompt-stash')

    const sessionId = 'session-7216'
    const draftB = 'B'.repeat(1_024)

    // 1. Stash short text "A", then write and persist 1,024 "B"s as the regular draft.
    const stashedA = stashStore.stashPrompt(
      {
        scopeKey: sessionId,
        text: 'A',
        attachments: [],
        mentions: [],
        quotes: [],
        artifacts: [],
        browserAnnotations: [],
      },
      1_000,
    )
    expect(stashedA.persisted).toBe(true)
    expect(stashedA.entry).not.toBeNull()

    drafts.writeDraft(sessionId, draftB)
    drafts.flushDraft(sessionId)
    expect(drafts.readDraft(sessionId)).toBe(draftB)

    // 2. Fill storage leaving ~100 free code units so growing stash from "A" to "B" fails,
    //    while shrinking draft:session-7216 from "B" to "A" would have succeeded.
    const fillerKey = 'quota-filler'
    const freeTarget = 100
    const fillerLen = storage.remainingCodeUnits() - fillerKey.length - freeTarget
    expect(fillerLen).toBeGreaterThan(0)
    storage.setItem(fillerKey, 'x'.repeat(fillerLen))
    expect(storage.remainingCodeUnits()).toBe(freeTarget)

    // 3. Click "Swap & restore" on entry A while composer holds draft B.
    const fake = createFakeBox(sessionId, draftB, drafts)
    const hook = mountHook(() => usePromptStash({ box: fake.box, hostId: null }))

    hook.current.restoreEntry(stashedA.entry!.id)

    // Composer input and auxiliary draft stores must NOT be overwritten with A.
    expect(fake.getText()).toBe(draftB)
    expect(fake.updateSpy).not.toHaveBeenCalled()
    expect(setDraftQuotesMock).not.toHaveBeenCalled()
    expect(setDraftMentionsMock).not.toHaveBeenCalled()
    expect(setDraftSessionMentionsMock).not.toHaveBeenCalled()
    expect(setDraftModelMentionsMock).not.toHaveBeenCalled()
    expect(setDraftHostMentionsMock).not.toHaveBeenCalled()
    expect(setDraftArtifactAttachmentsMock).not.toHaveBeenCalled()
    expect(setDraftBrowserAnnotationsMock).not.toHaveBeenCalled()
    expect(setDraftDelegateTargetMock).not.toHaveBeenCalled()
    expect(restoreSavedAttachmentsMock).not.toHaveBeenCalled()
    expect(releaseUnusedSavedAttachmentsMock).not.toHaveBeenCalled()
    expect(emitAppEventMock).not.toHaveBeenCalled()

    // In-memory stash and localStorage both keep A untouched.
    expect(stashStore.stashedPrompts().map((item) => item.text)).toEqual(['A'])
    expect(drafts.readDraft(sessionId)).toBe(draftB)

    // User gets a clear warning toast explaining quota failure and draft preservation.
    expect(toastMock).toHaveBeenCalledTimes(1)
    expect(toastMock).toHaveBeenCalledWith('stash.swapStorageFull', undefined, {
      tone: 'warning',
      description: 'stash.storageFullHint',
    })

    hook.unmount()

    // 4. Simulate full reload from the same localStorage snapshot: zero data loss.
    const reloadedStorage = QuotaLocalStorage.fromSnapshot(storage.snapshot(), 8_192)
    vi.resetModules()
    vi.stubGlobal('localStorage', reloadedStorage)
    const reloadedDrafts = await import('./drafts')
    const reloadedStash = await import('@renderer/stores/prompt-stash')

    expect(reloadedDrafts.readDraft(sessionId)).toBe(draftB)
    expect(reloadedStash.stashedPrompts().map((item) => item.text)).toEqual(['A'])

    // 5. After freeing storage space, retrying Swap & restore succeeds and persists across reload.
    reloadedStorage.removeItem(fillerKey)
    const { usePromptStash: useReloadedPromptStash } = await import('./use-prompt-stash')
    toastMock.mockReset()

    const retryBox = createFakeBox(sessionId, draftB, reloadedDrafts)
    const retryHook = mountHook(() => useReloadedPromptStash({ box: retryBox.box, hostId: null }))
    retryHook.current.restoreEntry(stashedA.entry!.id)

    expect(retryBox.getText()).toBe('A')
    expect(reloadedDrafts.readDraft(sessionId)).toBe('A')
    expect(reloadedStash.stashedPrompts().map((item) => item.text)).toEqual([draftB])
    expect(toastMock).not.toHaveBeenCalled()
    expect(emitAppEventMock).toHaveBeenCalledWith({
      kind: 'stash-menu',
      scopeKey: sessionId,
      paneId: 'pane-1',
      action: 'close',
    })
    retryHook.unmount()

    // Reload again to confirm both swapped entries survived.
    const afterRetryStorage = QuotaLocalStorage.fromSnapshot(reloadedStorage.snapshot(), 8_192)
    vi.resetModules()
    vi.stubGlobal('localStorage', afterRetryStorage)
    const finalDrafts = await import('./drafts')
    const finalStash = await import('@renderer/stores/prompt-stash')
    expect(finalDrafts.readDraft(sessionId)).toBe('A')
    expect(finalStash.stashedPrompts().map((item) => item.text)).toEqual([draftB])
  })

  it('keeps older stashed entries and their attachments intact when swap-restore cannot persist even after trimming', async () => {
    const drafts = await import('./drafts')
    const stashStore = await import('@renderer/stores/prompt-stash')
    const { usePromptStash } = await import('./use-prompt-stash')

    const sessionId = 'session-multi'
    const olderAtt = sampleAttachment('att-older')
    const older = stashStore.stashPrompt(
      {
        scopeKey: 'session-other',
        text: 'Older entry from another session',
        attachments: [olderAtt],
        mentions: [],
        quotes: [],
        artifacts: [],
        browserAnnotations: [],
      },
      1_000,
    )
    const entryA = stashStore.stashPrompt(
      {
        scopeKey: sessionId,
        text: 'A',
        attachments: [],
        mentions: [],
        quotes: [],
        artifacts: [],
        browserAnnotations: [],
      },
      2_000,
    )
    expect(older.persisted).toBe(true)
    expect(entryA.persisted).toBe(true)

    const draftB = 'B'.repeat(2_000)
    drafts.writeDraft(sessionId, draftB)
    drafts.flushDraft(sessionId)

    // Leave only 50 free code units so even evicting `older` cannot fit `draftB`.
    const fillerKey = 'filler'
    storage.setItem(fillerKey, 'x'.repeat(storage.remainingCodeUnits() - fillerKey.length - 50))

    const fake = createFakeBox(sessionId, draftB, drafts)
    const hook = mountHook(() => usePromptStash({ box: fake.box, hostId: null }))

    hook.current.restoreEntry(entryA.entry!.id)

    expect(fake.getText()).toBe(draftB)
    expect(stashStore.stashedPrompts().map((item) => item.id)).toEqual([
      entryA.entry!.id,
      older.entry!.id,
    ])
    expect(releaseUnusedSavedAttachmentsMock).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith('stash.swapStorageFull', undefined, {
      tone: 'warning',
      description: 'stash.storageFullHint',
    })

    hook.unmount()
  })

  it('aborts regular stash-add on quota failure so a persisted draft is never cleared into volatile memory', async () => {
    const drafts = await import('./drafts')
    const stashStore = await import('@renderer/stores/prompt-stash')
    const { usePromptStash } = await import('./use-prompt-stash')

    const sessionId = 'session-stash-add'
    const draftB = 'B'.repeat(1_024)

    const stashedA = stashStore.stashPrompt(
      {
        scopeKey: sessionId,
        text: 'A',
        attachments: [],
        mentions: [],
        quotes: [],
        artifacts: [],
        browserAnnotations: [],
      },
      1_000,
    )
    expect(stashedA.persisted).toBe(true)

    drafts.writeDraft(sessionId, draftB)
    drafts.flushDraft(sessionId)

    const fillerKey = 'filler'
    storage.setItem(fillerKey, 'x'.repeat(storage.remainingCodeUnits() - fillerKey.length - 80))

    const fake = createFakeBox(sessionId, draftB, drafts)
    const hook = mountHook(() => usePromptStash({ box: fake.box, hostId: null }))

    expect(hook.current.stashCurrent()).toBe(false)

    // Composer and persisted disk draft must stay intact; stash must stay at [A].
    expect(fake.takeSpy).not.toHaveBeenCalled()
    expect(fake.getText()).toBe(draftB)
    expect(drafts.readDraft(sessionId)).toBe(draftB)
    expect(stashStore.stashedPrompts().map((item) => item.text)).toEqual(['A'])
    expect(releaseUnusedSavedAttachmentsMock).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith('stash.stashStorageFull', undefined, {
      tone: 'warning',
      description: 'stash.storageFullHint',
    })

    hook.unmount()

    // Reloading from localStorage preserves both the draft and the existing stash.
    const reloadedStorage = QuotaLocalStorage.fromSnapshot(storage.snapshot(), 8_192)
    vi.resetModules()
    vi.stubGlobal('localStorage', reloadedStorage)
    const reloadedDrafts = await import('./drafts')
    const reloadedStash = await import('@renderer/stores/prompt-stash')
    expect(reloadedDrafts.readDraft(sessionId)).toBe(draftB)
    expect(reloadedStash.stashedPrompts().map((item) => item.text)).toEqual(['A'])
  })

  it('preserves memory-only fallback for non-destructive stashPrompt callers without evicting on-disk attachments', async () => {
    const stashStore = await import('@renderer/stores/prompt-stash')

    const existingAtt = sampleAttachment('att-existing')
    const existing = stashStore.stashPrompt(
      {
        scopeKey: 'session-1',
        text: 'Existing persisted stash',
        attachments: [existingAtt],
        mentions: [],
        quotes: [],
        artifacts: [],
        browserAnnotations: [],
      },
      1_000,
    )
    expect(existing.persisted).toBe(true)

    storage.failSet = true
    const fallback = stashStore.stashPrompt(
      {
        scopeKey: 'session-1',
        text: 'Interrupted prompt kept for this session',
        attachments: [],
        mentions: [],
        quotes: [],
        artifacts: [],
        browserAnnotations: [],
      },
      2_000,
    )

    expect(fallback.persisted).toBe(false)
    expect(fallback.entry?.text).toBe('Interrupted prompt kept for this session')
    expect(fallback.evicted).toEqual([])
    expect(stashStore.stashedPrompts().map((item) => item.text)).toEqual([
      'Interrupted prompt kept for this session',
      'Existing persisted stash',
    ])
  })

  it('does not evict other entries or release attachments when delete or clear fails to persist, while shrinking deletes still free quota', async () => {
    const stashStore = await import('@renderer/stores/prompt-stash')
    const {
      clearStashedPromptEntriesForScope,
      removeStashedPromptEntry,
      undoStashRemoval,
      useStashUndoStore,
    } = await import('./stash-undo')
    const offered = () => useStashUndoStore.getState().byScope['session-target']

    const attOther = sampleAttachment('att-other-session')
    const attTarget = sampleAttachment('att-target-session')

    const other = stashStore.stashPrompt(
      {
        scopeKey: 'session-other',
        text: 'O'.repeat(300),
        attachments: [attOther],
        mentions: [],
        quotes: [],
        artifacts: [],
        browserAnnotations: [],
      },
      1_000,
    )
    const target = stashStore.stashPrompt(
      {
        scopeKey: 'session-target',
        text: 'T'.repeat(300),
        attachments: [attTarget],
        mentions: [],
        quotes: [],
        artifacts: [],
        browserAnnotations: [],
      },
      2_000,
    )
    expect(other.persisted).toBe(true)
    expect(target.persisted).toBe(true)

    // When storage writes fail completely, single delete and scoped clear must roll back,
    // keep other sessions untouched, avoid scheduling Undo attachment cleanup, and warn.
    storage.failSet = true
    removeStashedPromptEntry('session-target', target.entry!.id)
    expect(stashStore.stashedPrompts().map((item) => item.id)).toEqual([
      target.entry!.id,
      other.entry!.id,
    ])
    expect(offered()).toBeUndefined()
    expect(releaseUnusedSavedAttachmentsMock).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenLastCalledWith('composer:stash.updateStorageFailed', undefined, {
      tone: 'warning',
      description: 'composer:stash.updateStorageFailedHint',
    })

    toastMock.mockReset()
    clearStashedPromptEntriesForScope('session-target')
    expect(stashStore.stashedPrompts().map((item) => item.id)).toEqual([
      target.entry!.id,
      other.entry!.id,
    ])
    expect(offered()).toBeUndefined()
    expect(toastMock).toHaveBeenLastCalledWith('composer:stash.updateStorageFailed', undefined, {
      tone: 'warning',
      description: 'composer:stash.updateStorageFailedHint',
    })

    // With storage writable but at 0 free code units, removing `target` shrinks the payload,
    // succeeds, frees quota, and preserves `other`.
    storage.failSet = false
    toastMock.mockReset()
    const fillerKey = 'full-filler'
    storage.setItem(fillerKey, 'x'.repeat(storage.remainingCodeUnits() - fillerKey.length))
    expect(storage.remainingCodeUnits()).toBe(0)

    removeStashedPromptEntry('session-target', target.entry!.id)
    expect(stashStore.stashedPrompts().map((item) => item.id)).toEqual([other.entry!.id])
    expect(storage.remainingCodeUnits()).toBeGreaterThan(200)
    expect(offered()?.entries.map((item) => item.id)).toEqual([target.entry!.id])
    expect(toastMock).not.toHaveBeenCalled()

    // If storage fills back up before clicking Undo, Undo restores in memory and warns.
    storage.setItem('refill', 'y'.repeat(storage.remainingCodeUnits() - 'refill'.length))
    undoStashRemoval('session-target')
    expect(offered()).toBeUndefined()
    expect(stashStore.stashedPrompts().map((item) => item.id)).toEqual([
      target.entry!.id,
      other.entry!.id,
    ])
    expect(toastMock).toHaveBeenCalledWith('composer:stash.stashedMemoryOnly', undefined, {
      tone: 'warning',
    })
  })

  it('brings back everything removed within the window together, and releases attachments after it', async () => {
    vi.useFakeTimers()
    try {
      const stashStore = await import('@renderer/stores/prompt-stash')
      const undo = await import('./stash-undo')
      const scopeKey = 'session-undo'
      const stash = (text: string, now: number) =>
        stashStore.stashPrompt(
          {
            scopeKey,
            text,
            attachments: [sampleAttachment(`att-${text}`)],
            mentions: [],
            quotes: [],
            artifacts: [],
            browserAnnotations: [],
          },
          now,
        ).entry!
      const texts = () => stashStore.stashedPrompts().map((item) => item.text)
      const first = stash('first', 1_000)
      stash('second', 2_000)
      stash('third', 3_000)

      undo.removeStashedPromptEntry(scopeKey, first.id)
      vi.advanceTimersByTime(undo.STASH_UNDO_WINDOW_MS - 1)
      undo.clearStashedPromptEntriesForScope(scopeKey)
      vi.advanceTimersByTime(undo.STASH_UNDO_WINDOW_MS - 1)
      expect(texts()).toEqual([])
      expect(releaseUnusedSavedAttachmentsMock).not.toHaveBeenCalled()

      undo.undoStashRemoval(scopeKey)
      expect(texts()).toEqual(['third', 'second', 'first'])
      vi.advanceTimersByTime(undo.STASH_UNDO_WINDOW_MS)
      expect(releaseUnusedSavedAttachmentsMock).not.toHaveBeenCalled()

      undo.removeStashedPromptEntry(scopeKey, first.id)
      vi.advanceTimersByTime(undo.STASH_UNDO_WINDOW_MS)
      expect(releaseUnusedSavedAttachmentsMock).toHaveBeenCalledExactlyOnceWith(first.attachments)
      expect(undo.useStashUndoStore.getState().byScope[scopeKey]).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('restores into an empty composer without evicting other entries and warns if storage update fails', async () => {
    const drafts = await import('./drafts')
    const stashStore = await import('@renderer/stores/prompt-stash')
    const { usePromptStash } = await import('./use-prompt-stash')

    const sessionId = 'session-empty-restore'
    const other = stashStore.stashPrompt(
      {
        scopeKey: 'session-other',
        text: 'Keep me intact',
        attachments: [],
        mentions: [],
        quotes: [],
        artifacts: [],
        browserAnnotations: [],
      },
      1_000,
    )
    const entryA = stashStore.stashPrompt(
      {
        scopeKey: sessionId,
        text: 'Restore into empty composer',
        attachments: [],
        mentions: [],
        quotes: [],
        artifacts: [],
        browserAnnotations: [],
      },
      2_000,
    )
    expect(other.persisted).toBe(true)
    expect(entryA.persisted).toBe(true)

    storage.failSet = true
    const fake = createFakeBox(sessionId, '', drafts)
    const hook = mountHook(() => usePromptStash({ box: fake.box, hostId: null }))

    hook.current.restoreEntry(entryA.entry!.id)

    expect(fake.getText()).toBe('Restore into empty composer')
    expect(stashStore.stashedPrompts().map((item) => item.id)).toEqual([other.entry!.id])
    expect(toastMock).toHaveBeenCalledWith('stash.restoreStorageFailed', undefined, {
      tone: 'warning',
    })

    hook.unmount()
  })

  it('stashes and restores paragraph comments across simulated restart and swap (#7084)', async () => {
    const drafts = await import('./drafts')
    const replyComments = await import('@renderer/stores/reply-comments')
    const stashStore = await import('@renderer/stores/prompt-stash')
    const { usePromptStash } = await import('./use-prompt-stash')

    const sessionId = 'session-7084'
    const comment1 = {
      id: 'c-1',
      entryId: 'agent-entry-1',
      passage: 'quoted passage in reply',
      start: 5,
      end: 28,
      comment: 'Please revise this section',
    }
    const comment2 = {
      id: 'c-2',
      entryId: 'agent-entry-2',
      passage: 'second passage',
      start: 0,
      end: 14,
      comment: 'Keep this invariant',
    }

    // 1. Add a paragraph comment and draft body text, then flush to disk before stashing.
    replyComments.addComment(sessionId, comment1)
    drafts.writeDraft(sessionId, 'Main body text')
    drafts.flushDraft(sessionId)
    expect(replyComments.commentsOf(sessionId)).toEqual([comment1])
    expect(drafts.readDraftComments(sessionId)).toEqual([comment1])

    const fake = createFakeBox(sessionId, 'Main body text', drafts)
    const hook = mountHook(() => usePromptStash({ box: fake.box, hostId: null }))

    expect(hook.current.draft.holds('')).toBe(true)
    expect(hook.current.stashCurrent()).toBe(true)

    // After stashing, both composer text AND comments are cleared from memory and persisted draft,
    // while the stashed entry persists both text and comments.
    expect(fake.getText()).toBe('')
    expect(replyComments.commentsOf(sessionId)).toEqual([])
    expect(drafts.readDraft(sessionId)).toBe('')
    expect(drafts.readDraftComments(sessionId)).toEqual([])
    expect(stashStore.stashedPromptsForScope(sessionId)).toHaveLength(1)
    const stashedId = stashStore.stashedPromptsForScope(sessionId)[0]!.id
    expect(stashStore.stashedPromptsForScope(sessionId)[0]!.comments).toEqual([comment1])
    hook.unmount()

    // 2. Simulate full app restart from localStorage snapshot and restore the stashed prompt.
    const restartedStorage = QuotaLocalStorage.fromSnapshot(storage.snapshot(), 8_192)
    vi.resetModules()
    vi.stubGlobal('localStorage', restartedStorage)

    const restartedDrafts = await import('./drafts')
    const restartedComments = await import('@renderer/stores/reply-comments')
    const restartedStash = await import('@renderer/stores/prompt-stash')
    const { usePromptStash: useRestartedPromptStash } = await import('./use-prompt-stash')

    expect(restartedDrafts.readDraft(sessionId)).toBe('')
    expect(restartedComments.commentsOf(sessionId)).toEqual([])
    expect(restartedStash.stashedPromptsForScope(sessionId)[0]!.comments).toEqual([comment1])

    const restartedBox = createFakeBox(sessionId, '', restartedDrafts)
    const restartedHook = mountHook(() =>
      useRestartedPromptStash({ box: restartedBox.box, hostId: null }),
    )
    restartedHook.current.restoreEntry(stashedId)

    expect(restartedBox.getText()).toBe('Main body text')
    expect(restartedComments.commentsOf(sessionId)).toEqual([comment1])
    expect(restartedDrafts.readDraft(sessionId)).toBe('Main body text')
    expect(restartedDrafts.readDraftComments(sessionId)).toEqual([comment1])
    expect(restartedStash.stashedPromptsForScope(sessionId)).toEqual([])

    // 3. Stash again, create a comment-only draft (empty body text) with comment2, and swap-restore.
    expect(restartedHook.current.stashCurrent()).toBe(true)
    const firstEntryId = restartedStash.stashedPromptsForScope(sessionId)[0]!.id
    expect(restartedComments.commentsOf(sessionId)).toEqual([])

    restartedComments.addComment(sessionId, comment2)
    restartedDrafts.flushDraft(sessionId)
    restartedHook.rerender()
    expect(restartedHook.current.draft.holds('')).toBe(true)

    restartedHook.current.restoreEntry(firstEntryId)
    expect(restartedBox.getText()).toBe('Main body text')
    expect(restartedComments.commentsOf(sessionId)).toEqual([comment1])
    expect(restartedStash.stashedPromptsForScope(sessionId)).toHaveLength(1)
    const swappedEntry = restartedStash.stashedPromptsForScope(sessionId)[0]!
    expect(swappedEntry.text).toBe('')
    expect(swappedEntry.comments).toEqual([comment2])

    // 4. Swap back to the comment-only entry: text clears and comment2 returns; comment1 moves to stash.
    restartedHook.current.restoreEntry(swappedEntry.id)
    expect(restartedBox.getText()).toBe('')
    expect(restartedComments.commentsOf(sessionId)).toEqual([comment2])
    expect(restartedDrafts.readDraftComments(sessionId)).toEqual([comment2])
    expect(restartedStash.stashedPromptsForScope(sessionId)[0]!.comments).toEqual([comment1])

    // 5. Restoring a legacy snapshot without `comments` replaces current comments cleanly.
    const legacy = restartedStash.stashPrompt(
      {
        scopeKey: sessionId,
        text: 'Legacy no comments',
        attachments: [],
        mentions: [],
        quotes: [],
        artifacts: [],
        browserAnnotations: [],
      },
      9_999,
    )
    restartedHook.current.restoreEntry(legacy.entry!.id)
    expect(restartedBox.getText()).toBe('Legacy no comments')
    expect(restartedComments.commentsOf(sessionId)).toEqual([])
    expect(restartedDrafts.readDraftComments(sessionId)).toEqual([])
    expect(restartedStash.stashedPromptsForScope(sessionId)[0]!.comments).toEqual([comment2])

    restartedHook.unmount()

    // Final restart verifies persisted draft and stashed comments remain consistent.
    const finalStorage = QuotaLocalStorage.fromSnapshot(restartedStorage.snapshot(), 8_192)
    vi.resetModules()
    vi.stubGlobal('localStorage', finalStorage)
    const finalDrafts = await import('./drafts')
    const finalStash = await import('@renderer/stores/prompt-stash')
    expect(finalDrafts.readDraft(sessionId)).toBe('Legacy no comments')
    expect(finalDrafts.readDraftComments(sessionId)).toEqual([])
    expect(finalStash.stashedPromptsForScope(sessionId)[0]!.comments).toEqual([comment2])
  })

  describe('two windows sharing one storage (#8727)', () => {
    const input = (scopeKey: string, text: string) => ({
      scopeKey,
      text,
      attachments: [],
      mentions: [],
      quotes: [],
      artifacts: [],
      browserAnnotations: [],
    })
    const openWindow = async () => {
      vi.resetModules()
      return import('@renderer/stores/prompt-stash')
    }
    const texts = (win: Awaited<ReturnType<typeof openWindow>>) =>
      win.stashedPrompts().map((item) => item.text)

    it('keeps both stashes, and removals, made before any storage event arrives', async () => {
      const a = await openWindow()
      const b = await openWindow()
      const one = a.stashPrompt(input('one', 'one'), 1_000, { requirePersist: true })
      const two = b.stashPrompt(input('two', 'two'), 2_000, { requirePersist: true })
      expect([one.persisted, two.persisted]).toEqual([true, true])
      expect(texts(await openWindow())).toEqual(['two', 'one'])

      expect(a.removeStashedPrompt(one.entry!.id).persisted).toBe(true)
      b.stashPrompt(input('two', 'three'), 3_000, { requirePersist: true })
      expect(texts(await openWindow())).toEqual(['three', 'two'])
    })

    it("merges another window's stash with changes storage refused here", async () => {
      const a = await openWindow()
      const taken = a.stashPrompt(input('one', 'taken'), 1_000)
      const b = await openWindow()
      storage.failSet = true
      storage.failRemove = true
      expect(a.takeStashedPrompt(taken.entry!.id, 'one').persisted).toBe(false)
      expect(a.stashPrompt(input('one', 'unsaved'), 2_000).persisted).toBe(false)
      storage.failSet = false
      storage.failRemove = false

      b.stashPrompt(input('two', 'other'), 3_000, { requirePersist: true })
      a.stashPrompt(input('one', 'last'), 4_000, { requirePersist: true })
      expect(texts(await openWindow())).toEqual(['last', 'other', 'unsaved'])
    })
  })

  describe('persistent stash menu toggle (#13070)', () => {
    it('toggles the stash menu via toggleMenu and Alt+Shift+S even with 0 stashed items', async () => {
      const drafts = await import('./drafts')
      const { usePromptStash } = await import('./use-prompt-stash')

      const sessionId = 'session-empty-toggle'
      const fake = createFakeBox(sessionId, '', drafts)
      const hook = mountHook(() => usePromptStash({ box: fake.box, hostId: null }))

      hook.current.toggleMenu()
      expect(emitAppEventMock).toHaveBeenLastCalledWith({
        kind: 'stash-menu',
        scopeKey: sessionId,
        paneId: 'pane-1',
        action: 'toggle',
      })

      emitAppEventMock.mockClear()
      for (const listener of appEventListeners) listener({ kind: 'stash-prompt' })
      expect(emitAppEventMock).toHaveBeenCalledWith({
        kind: 'stash-menu',
        scopeKey: sessionId,
        paneId: 'pane-1',
        action: 'toggle',
      })

      hook.unmount()
    })

    it('keeps disabled composers from stashing while still allowing viewing existing stashes', async () => {
      const drafts = await import('./drafts')
      const stashStore = await import('@renderer/stores/prompt-stash')
      const { usePromptStash } = await import('./use-prompt-stash')

      const sessionId = 'session-disabled-view'
      stashStore.stashPrompt(
        {
          scopeKey: sessionId,
          text: 'Saved prompt',
          attachments: [],
          mentions: [],
          quotes: [],
          artifacts: [],
          browserAnnotations: [],
        },
        1_000,
      )

      const fake = createFakeBox(sessionId, '', drafts)
      const hook = mountHook(() => usePromptStash({ box: fake.box, hostId: null, disabled: true }))

      for (const listener of appEventListeners) listener({ kind: 'stash-prompt' })
      expect(emitAppEventMock).toHaveBeenCalledWith({
        kind: 'stash-menu',
        scopeKey: sessionId,
        paneId: 'pane-1',
        action: 'toggle',
      })

      hook.unmount()
    })
  })
})
