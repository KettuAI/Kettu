import { create } from 'zustand'
import { THOUGHT_TRANSLATE_MAX_CHARS } from '@shared/agent-host'
import { thoughtNeedsTranslation, type ThoughtEntry } from '@shared/thought-auto-translate'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { useSettingsStore } from './settings'

export type ThoughtViewMode = 'original' | 'translation'

export interface ThoughtTranslationRecord {
  status: 'idle' | 'loading' | 'translated' | 'error'
  view: ThoughtViewMode
  translation: string | null
  agent: string | null
  model: string | null
  fallbackFrom: string | null
  error: string | null
}

/** Stable idle record returned by selectors when no translation exists for the current key. */
export const IDLE_THOUGHT_TRANSLATION: Readonly<ThoughtTranslationRecord> = Object.freeze({
  status: 'idle',
  view: 'original',
  translation: null,
  agent: null,
  model: null,
  fallbackFrom: null,
  error: null,
})

/** Maximum number of cached thinking summary translations kept in memory. */
export const MAX_CACHED_THOUGHT_TRANSLATIONS = 200

export type ThoughtTranslateRequester = (params: {
  sessionId: string
  entryId: string
  text: string
  language: string
}) => Promise<{
  translation: string
  agent: string
  model?: string | null
  fallbackFrom?: string | null
}>

const defaultRequester: ThoughtTranslateRequester = (params) =>
  host('sessions.translateThought', params)

/** Cache key binding a translation strictly to its entry, exact source text and target language. */
export function thoughtTranslationKey(
  sessionId: string,
  entryId: string,
  sourceText: string,
  language: string,
): string {
  return `${sessionId}\0${entryId}\0${language}\0${sourceText}`
}

/** Narrow selector helper returning a stable record reference for the given thought snapshot. */
export function thoughtTranslationOf(
  records: Readonly<Record<string, ThoughtTranslationRecord>>,
  sessionId: string,
  entryId: string,
  sourceText: string,
  language: string,
): ThoughtTranslationRecord {
  return (
    records[thoughtTranslationKey(sessionId, entryId, sourceText, language)] ??
    IDLE_THOUGHT_TRANSLATION
  )
}

function pruneRecords(
  records: Record<string, ThoughtTranslationRecord>,
): Record<string, ThoughtTranslationRecord> {
  const keys = Object.keys(records)
  if (keys.length <= MAX_CACHED_THOUGHT_TRANSLATIONS) return records
  const next = { ...records }
  let over = keys.length - MAX_CACHED_THOUGHT_TRANSLATIONS
  for (const key of keys) {
    if (over <= 0) break
    if (next[key]?.status === 'loading') continue
    delete next[key]
    over--
  }
  return next
}

interface ThoughtTranslationsState {
  records: Record<string, ThoughtTranslationRecord>
  translate(
    sessionId: string,
    entryId: string,
    sourceText: string,
    language: string,
    requester?: ThoughtTranslateRequester,
  ): Promise<void>
  setView(
    sessionId: string,
    entryId: string,
    sourceText: string,
    language: string,
    view: ThoughtViewMode,
  ): void
  /** Drops one record, so its thought shows as never translated. */
  forget(key: string): void
  clearSession(sessionId: string): void
  reset(): void
}

const inFlight = new Map<string, Promise<void>>()

export const useThoughtTranslationsStore = create<ThoughtTranslationsState>((set, get) => ({
  records: {},

  translate(sessionId, entryId, sourceText, language, requester = defaultRequester) {
    if (sourceText.trim() === '') return Promise.resolve()
    const key = thoughtTranslationKey(sessionId, entryId, sourceText, language)
    const current = get().records[key]

    // Reuse an already cached translation immediately without making another request.
    if (current?.status === 'translated' && current.translation !== null) {
      if (current.view !== 'translation') {
        set((state) => ({
          records: {
            ...state.records,
            [key]: { ...current, view: 'translation' },
          },
        }))
      }
      return Promise.resolve()
    }

    // Deduplicate concurrent clicks for the same thinking summary.
    const running = inFlight.get(key)
    if (running) return running

    set((state) => ({
      records: pruneRecords({
        ...state.records,
        [key]: {
          status: 'loading',
          view: 'original',
          translation: null,
          agent: null,
          model: null,
          fallbackFrom: null,
          error: null,
        },
      }),
    }))

    const request: Promise<void> = requester({ sessionId, entryId, text: sourceText, language })
      .then((result) => {
        if (inFlight.get(key) !== request) return
        const translated = result.translation.trim()
        if (translated === '') {
          set((state) => ({
            records: {
              ...state.records,
              [key]: {
                status: 'error',
                view: 'original',
                translation: null,
                agent: null,
                model: null,
                fallbackFrom: null,
                error: i18n.t('session:thoughtTranslation.empty'),
              },
            },
          }))
          return
        }
        set((state) => ({
          records: pruneRecords({
            ...state.records,
            [key]: {
              status: 'translated',
              view: 'translation',
              translation: result.translation,
              agent: result.agent,
              model: result.model ?? null,
              fallbackFrom: result.fallbackFrom ?? null,
              error: null,
            },
          }),
        }))
      })
      .catch((error: unknown) => {
        if (inFlight.get(key) !== request) return
        set((state) => ({
          records: {
            ...state.records,
            [key]: {
              status: 'error',
              view: 'original',
              translation: null,
              agent: null,
              model: null,
              fallbackFrom: null,
              error: errorMessage(error),
            },
          },
        }))
      })
      .finally(() => {
        if (inFlight.get(key) === request) inFlight.delete(key)
      })

    inFlight.set(key, request)
    return request
  },

  setView(sessionId, entryId, sourceText, language, view) {
    const key = thoughtTranslationKey(sessionId, entryId, sourceText, language)
    const current = get().records[key]
    if (!current || current.status !== 'translated' || current.translation === null) return
    if (current.view === view) return
    set((state) => ({
      records: {
        ...state.records,
        [key]: { ...current, view },
      },
    }))
  },

  forget(key) {
    set((state) => {
      const records = { ...state.records }
      delete records[key]
      return { records }
    })
  },

  clearSession(sessionId) {
    const prefix = `${sessionId}\0`
    for (const key of inFlight.keys()) {
      if (key.startsWith(prefix)) inFlight.delete(key)
    }
    set((state) => {
      let changed = false
      const next: Record<string, ThoughtTranslationRecord> = {}
      for (const [key, value] of Object.entries(state.records)) {
        if (key.startsWith(prefix)) changed = true
        else next[key] = value
      }
      return changed ? { records: next } : state
    })
  },

  reset() {
    inFlight.clear()
    set({ records: {} })
  },
}))

/**
 * Translates a thought that just finished, when the setting is on and it is in another language
 * than the interface. It is asked once: after a failure only the user's own click tries again.
 */
export function translateFinishedThought(sessionId: string, entry: ThoughtEntry): void {
  if (!useSettingsStore.getState().settings.thread.autoTranslateThoughts) return
  const text = entry.markdown
  if (text.length > THOUGHT_TRANSLATE_MAX_CHARS) return
  const language = i18n.language || 'en'
  const store = useThoughtTranslationsStore.getState()
  const key = thoughtTranslationKey(sessionId, entry.id, text, language)
  if (Object.hasOwn(store.records, key) || !thoughtNeedsTranslation(text, language)) return
  let noAgent = false
  const request: ThoughtTranslateRequester = (params) =>
    host('sessions.translateThought', { ...params, auto: true }).catch((error: unknown) => {
      noAgent = errorCode(error) === 'unavailable'
      throw error
    })
  void store.translate(sessionId, entry.id, text, language, request).then(() => {
    // Settings says that no agent can translate; the thread does not repeat it at every thought.
    if (noAgent) useThoughtTranslationsStore.getState().forget(key)
  })
}
