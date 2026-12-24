// A deck in the artifact viewer: the one slide the window asks for, filling the frame the window
// sized for it. The window draws the pager, the notes, the pins and every card; this page shows the
// slide, finds elements on it, reports a pick and saves the text typed into it and where the user
// moved what is on it.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import { ArrowUpRight01Icon, Delete02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { diagramRefKey, type EmbeddedDiagramPageSummary } from '@shared/diagram-embed'
import {
  DECK_KEPT_TEXTS,
  DECK_TEXT_CHARS,
  DECK_TRACKED,
  resolveDeckKept,
  type DeckBox,
  type DeckEdit,
  type DeckKept,
  type DeckPlace,
  type DeckReport,
  type DeckSaveState,
  type DeckState,
} from '@shared/artifact-runtime/deck-sheet'
import type { ContentFile } from '@shared/artifact-runtime/content'
import { deckImages, parseDeck, slideSize, type Deck } from '@shared/artifact-slides'
import type { ViewerConfig } from '@shared/artifact-types'
import { Empty, EmptyDescription, EmptyHeader } from '@renderer/components/ui/empty'
import { useSource, type Loaded } from '../common/use-source'
import { canSet, deckStyle, textHolding, valueAt, withText, withValue, type TextPath } from './deck'
import {
  base64Of,
  newElement,
  newSlide,
  pictureExtension,
  withCopy,
  withElement,
  withMove,
  withoutElement,
  withoutSlide,
  withSlide,
  type ElementSeed,
} from './deck-edits'
import { FormatBar, type Styled } from './format-bar'
import { applyChanges, type DeckChange, type Picked } from './placement'
import { usePlacing } from './placing'
import { SlideView, type SlideEditing } from './slide'
import { SlideDiagrams, SlideImages, SlideWriting } from './slide-writing'
import { Stage } from './stage'
import { report, useDiagrams, type DeckAsk } from './use-drive'

/** How long typing rests before it is saved as a version. */
const SAVE_AFTER_MS = 900
/** What a click may pick on a slide: a text, a picture, or an embedded diagram. */
const PICKABLE = '[data-text], img, [data-diagram-ref]'

function wordsOf(element: Element): string {
  const words =
    element instanceof HTMLImageElement
      ? element.alt
      : element instanceof HTMLElement && element.dataset.diagramLabel !== undefined
        ? element.dataset.diagramLabel
        : ((element as HTMLElement).innerText ?? '')
  return Array.from(words.replace(/\s+/g, ' ').trim()).slice(0, DECK_TEXT_CHARS).join('')
}

/** An element's place on the slide, in the slide's own pixels. */
function boxOn(slide: HTMLElement, element: Element, width: number): DeckBox {
  const frame = slide.getBoundingClientRect()
  const rect = element.getBoundingClientRect()
  const scale = frame.width / width || 1
  return {
    x: (rect.left - frame.left) / scale,
    y: (rect.top - frame.top) / scale,
    width: rect.width / scale,
    height: rect.height / scale,
  }
}

/**
 * The deck with `value` at `path`, or the notes at `path` gone when they are emptied; unchanged
 * when a newer version no longer has the place.
 */
function withTyped(deck: Deck, path: TextPath, value: unknown): Deck {
  if (path.at(-1) === 'notes' && typeof value === 'string' && value.trim() === '') {
    const copy = structuredClone(deck)
    delete copy.slides[path[1] as number]?.notes
    return copy
  }
  return canSet(deck, path) ? withValue(deck, path, value) : deck
}

/** What waits to save, as the window keeps it: the texts only. */
function keptTexts(
  pending: Iterable<{ path: TextPath; value: unknown }>,
  version?: number | null,
  autoSave?: boolean,
): DeckKept[] {
  const validVersion =
    typeof version === 'number' && Number.isSafeInteger(version) && version >= 1
      ? version
      : undefined
  const out: DeckKept[] = []
  for (const { path, value } of pending) {
    if (typeof value === 'string') {
      out.push({
        path,
        text: value,
        ...(validVersion !== undefined && { version: validVersion }),
        ...(autoSave !== undefined && { autoSave }),
      })
    }
  }
  return out.slice(0, DECK_KEPT_TEXTS)
}

/** Whether `path` names a text of the deck, or the notes of one of its slides. */
function hasText(deck: Deck, path: TextPath): boolean {
  let at: unknown = deck
  for (const key of path.slice(0, -1)) {
    if (typeof at !== 'object' || at === null || !Object.hasOwn(at, key)) return false
    at = (at as Record<string | number, unknown>)[key]
  }
  if (typeof at !== 'object' || at === null) return false
  const last = path.at(-1)!
  if (last === 'notes' && path.length === 3 && path[0] === 'slides') return true
  return (
    Object.hasOwn(at, last) && typeof (at as Record<string | number, unknown>)[last] === 'string'
  )
}

/** A change to the deck's make-up: the deck it leaves, the pictures it adds, what to select. */
interface Made {
  deck: Deck
  files?: ContentFile[]
  select?: Picked
}

/** A picture's size, read from its bytes; null when they are not a picture. */
async function pictureSize(bytes: Uint8Array): Promise<{ width: number; height: number } | null> {
  try {
    const bitmap = await createImageBitmap(new Blob([bytes as BlobPart]))
    const size = { width: bitmap.width, height: bitmap.height }
    bitmap.close()
    return size
  } catch {
    return null
  }
}

function randomName(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')
}

function deckOf(text: string | undefined): Deck | null {
  if (text === undefined) return null
  const parsed = parseDeck(text)
  return 'deck' in parsed ? parsed.deck : null
}

export function DrivenDeck({
  config,
  state,
  asksRef,
}: {
  config: ViewerConfig
  state: DeckState
  asksRef: RefObject<(ask: DeckAsk) => void>
}) {
  const { t } = useTranslation('viewers')
  const diagrams = useDiagrams()
  const source = useSource(config, state.version, state.client)
  const deck = useMemo(() => deckOf(source.loaded?.text), [source.loaded?.text])
  const version = source.loaded?.version ?? config.version
  const count = deck?.slides.length ?? 0
  const index = Math.min(Math.max(0, state.slide - 1), Math.max(0, count - 1))
  const size = slideSize(deck?.aspect)
  const mode = state.mode
  const slideRef = useRef<HTMLDivElement>(null)
  const placeRef = useRef<HTMLDivElement>(null)

  // Saving what was changed: every text typed and every place moved since the last save, by path.
  const run = useRef<{
    pending: Map<string, { path: TextPath; value: unknown }>
    timer: number
    busy: boolean
    again: boolean
    disposed: boolean
    /** The deck before the first save of this run, which Undo writes back. */
    before: Loaded | null
    last: number | null
    state: DeckSaveState | null
  }>({
    pending: new Map(),
    timer: 0,
    busy: false,
    again: false,
    disposed: false,
    before: null,
    last: null,
    state: null,
  })
  const sourceRef = useRef(source)
  useEffect(() => {
    sourceRef.current = source
  })

  // What an earlier frame typed and could not save, shown over the deck until it saves.
  const [shownKept, setShownKept] = useState<readonly DeckKept[] | null>(null)
  // Where the user moved things, shown until the deck read has them; a drag's slide while it runs.
  const [moved, setMoved] = useState<readonly DeckChange[]>([])
  const [preview, setPreview] = useState<{ index: number; slide: Deck['slides'][number] } | null>(
    null,
  )
  const showsKept = useRef(false)

  const tell = useCallback((next: DeckSaveState, saved: number | null = run.current.last) => {
    run.current.state = next
    if (run.current.disposed) return
    const baseVersion = saved ?? sourceRef.current.loaded?.version ?? null
    const kept =
      next === 'saving'
        ? undefined
        : keptTexts(
            run.current.pending.values(),
            baseVersion,
            next === 'editing' || next === 'saved',
          )
    report({
      t: 'save',
      state: next,
      version: saved,
      undo: run.current.before !== null,
      held: run.current.pending.size > 0,
      ...(kept !== undefined && { kept }),
    })
  }, [])

  // A save asked for while one ran, once it is done.
  const againRef = useRef<
    (options?: { urgent?: boolean; silent?: boolean; retry?: boolean }) => Promise<void>
  >(async () => {})
  const save = useCallback(
    async (
      options: { urgent?: boolean; silent?: boolean; retry?: boolean } = {},
    ): Promise<void> => {
      const now = run.current
      clearTimeout(now.timer)
      if (now.pending.size === 0) {
        if (
          options.retry &&
          (now.state === 'failed' || now.state === 'conflict' || now.state === 'refused')
        ) {
          tell(now.state)
        }
        return
      }
      if (now.busy) {
        now.again = true
        return
      }
      const src = sourceRef.current
      const base = src.loaded
      if (!base || src.head === null) return tell('failed')
      const typed = [...now.pending.entries()]
      const apply = (text: string): string | null => {
        let next = deckOf(text)
        if (!next) return null
        for (const [, change] of typed) next = withTyped(next, change.path, change.value)
        return `${JSON.stringify(next, null, 2)}\n`
      }
      let text = apply(base.text)
      if (text === null) return tell('refused')
      if (text === base.text) {
        for (const [key, change] of typed) {
          if (now.pending.get(key)?.value === change.value) now.pending.delete(key)
        }
        return tell('saved', now.last ?? base.version)
      }
      now.busy = true
      if (!options.silent) tell('saving')
      let written = await src.write(src.head, text)
      if (!written.ok && written.code === 'conflict') {
        // Another version came first: if it already holds these exact changes (for example an
        // unmount flush racing with reopen), treat it as saved; otherwise replay on latest.
        const latest = await sourceRef.current.latest()
        text = latest ? apply(latest.text) : null
        if (latest && text === latest.text) {
          written = { ok: true, version: latest.version }
        } else {
          written =
            latest && text !== null
              ? await sourceRef.current.write(latest.version, text)
              : { ok: false, code: 'conflict' }
        }
      }
      now.busy = false
      if (!written.ok) {
        tell(
          written.code === 'invalid'
            ? 'refused'
            : written.code === 'conflict'
              ? 'conflict'
              : 'failed',
        )
      } else {
        now.before ??= base
        now.last = written.version
        // What was typed while it saved stays to save next.
        for (const [key, change] of typed) {
          if (now.pending.get(key)?.value === change.value) now.pending.delete(key)
        }
        if (!now.disposed) {
          showsKept.current = false
          setShownKept(null)
          tell('saved', written.version)
        }
      }
      if (now.again) {
        now.again = false
        void againRef.current({ urgent: now.disposed, silent: now.disposed })
      }
    },
    [tell],
  )
  useEffect(() => {
    againRef.current = save
  })

  const undo = useCallback(async (): Promise<void> => {
    const now = run.current
    const src = sourceRef.current
    const before = now.before
    if (!before || src.head === null || now.busy) return
    clearTimeout(now.timer)
    now.pending.clear()
    showsKept.current = false
    setShownKept(null)
    setMoved([])
    now.busy = true
    tell('saving')
    const written = await src.write(src.head, before.text)
    now.busy = false
    if (!written.ok) return tell(written.code === 'conflict' ? 'conflict' : 'failed')
    now.before = null
    now.last = written.version
    // A text still focused shows what it typed; the version it went back to shows once it is left.
    ;(document.activeElement as HTMLElement | null)?.blur()
    tell('saved', written.version)
  }, [tell])

  // A change to the deck's make-up waits for what was typed to save, then saves as a version of
  // its own on the latest deck, which Undo takes back with the rest of the run.
  const selectRef = useRef<(picked: Picked | null) => void>(() => {})
  const remake = useCallback(
    async (make: (deck: Deck) => Made | null): Promise<void> => {
      const now = run.current
      const settled = async () => {
        while (now.busy) await new Promise((done) => setTimeout(done, 40))
      }
      await settled()
      if (now.pending.size > 0) {
        await save()
        await settled()
      }
      if (now.busy || now.pending.size > 0) return
      const src = sourceRef.current
      const base = src.loaded
      if (!base || src.head === null) return tell('failed')
      let made: Made | null = null
      const apply = (text: string): string | null => {
        const deck = deckOf(text)
        made = deck ? make(deck) : null
        return made ? `${JSON.stringify(made.deck, null, 2)}\n` : null
      }
      let text = apply(base.text)
      if (text === null) return
      now.busy = true
      tell('saving')
      let written = await src.write(src.head, text, (made as Made | null)?.files)
      if (!written.ok && written.code === 'conflict') {
        const latest = await sourceRef.current.latest()
        text = latest ? apply(latest.text) : null
        written =
          latest && text !== null
            ? await sourceRef.current.write(latest.version, text, (made as Made | null)?.files)
            : { ok: false, code: 'conflict' }
      }
      now.busy = false
      if (!written.ok) {
        return tell(
          written.code === 'invalid'
            ? 'refused'
            : written.code === 'conflict'
              ? 'conflict'
              : 'failed',
        )
      }
      now.before ??= base
      now.last = written.version
      setMoved([])
      setPreview(null)
      tell('saved', written.version)
      const select = (made as Made | null)?.select
      if (select) selectRef.current(select)
    },
    [save, tell],
  )

  const placeOn = useCallback(
    (index: number, seed: ElementSeed) =>
      remake((deck) => {
        const added = withElement(deck, index, newElement(deck, seed))
        return added && { deck: added.deck, select: { kind: 'element', index: added.element } }
      }),
    [remake],
  )

  const onEdit = useCallback(
    async (edit: DeckEdit): Promise<void> => {
      switch (edit.op) {
        case 'insert': {
          const seed: ElementSeed =
            edit.insert === 'text'
              ? { type: 'text', text: t('slides.newText') }
              : edit.insert === 'table'
                ? { type: 'table' }
                : { type: 'shape', shape: edit.insert }
          return placeOn(edit.slide - 1, seed)
        }
        case 'picture': {
          const extension = pictureExtension(edit.bytes)
          const size = extension ? await pictureSize(edit.bytes) : null
          if (!extension || !size) return tell('refused')
          const data = base64Of(edit.bytes)
          return remake((deck) => {
            let path = `images/picture-${randomName()}.${extension}`
            while (deckImages(deck).includes(path))
              path = `images/picture-${randomName()}.${extension}`
            const added = withElement(
              deck,
              edit.slide - 1,
              newElement(deck, { type: 'image', image: path, ...size }),
            )
            return (
              added && {
                deck: added.deck,
                files: [{ path, data }],
                select: { kind: 'element', index: added.element },
              }
            )
          })
        }
        case 'diagram':
          return placeOn(edit.slide - 1, {
            type: 'diagram',
            diagram: edit.diagram,
            ...(edit.page ? { page: edit.page } : {}),
            ...(edit.alt ? { alt: edit.alt } : {}),
          })
        case 'add-slide':
          return remake((deck) => {
            const next = withSlide(deck, edit.after - 1, newSlide(deck, t('slides.newTitle')))
            return next && { deck: next }
          })
        case 'copy-slide':
          return remake((deck) => {
            const next = withCopy(deck, edit.slide - 1)
            return next && { deck: next }
          })
        case 'remove-slide':
          return remake((deck) => {
            const next = withoutSlide(deck, edit.slide - 1)
            return next && { deck: next }
          })
        case 'move-slide':
          return remake((deck) => {
            const next = withMove(deck, edit.slide - 1, edit.to - 1)
            return next === deck ? null : { deck: next }
          })
      }
    },
    [remake, placeOn, tell, t],
  )

  const typed = useCallback(
    (path: TextPath, value: unknown, at: 'input' | 'leave') => {
      const now = run.current
      now.pending.set(JSON.stringify(path), { path, value })
      if (showsKept.current) setShownKept(keptTexts(now.pending.values()))
      clearTimeout(now.timer)
      if (at === 'leave') {
        void save()
        return
      }
      tell('editing')
      now.timer = window.setTimeout(() => void save(), SAVE_AFTER_MS)
    },
    [save, tell],
  )

  // Flush any debounced slide or speaker-notes edits before the iframe unloads or unmounts.
  useEffect(() => {
    const now = run.current
    now.disposed = false
    const flushUrgent = () => {
      if (now.pending.size > 0) void save({ urgent: true, silent: true })
    }
    window.addEventListener('pagehide', flushUrgent)
    return () => {
      window.removeEventListener('pagehide', flushUrgent)
      flushUrgent()
      clearTimeout(now.timer)
      now.disposed = true
    }
  }, [save])

  useEffect(() => {
    asksRef.current = (ask) => {
      if (ask.do === 'notes') {
        typed(['slides', ask.slide - 1, 'notes'], ask.text, ask.flush ? 'leave' : 'input')
      } else if (ask.do === 'undo') void undo()
      else if (ask.do === 'edit') {
        // Only the latest version, in Edit, takes a change.
        if (mode === 'edit' && sourceRef.current.head === version) void onEdit(ask.edit)
      } else void save({ retry: true })
    }
  }, [asksRef, undo, save, typed, onEdit, mode, version])

  // Leaving Edit saves what was typed; a run of saves ends with it.
  useEffect(() => {
    if (mode === 'edit') return
    ;(document.activeElement as HTMLElement | null)?.blur()
    void save().then(() => {
      if (run.current.pending.size === 0) run.current.before = null
    })
  }, [mode, save])

  // Cmd/Ctrl+Z reverts the active Edit run when focus is on the slide (not inside a text field).
  useEffect(() => {
    if (mode !== 'edit') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey) return
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z') return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return
      }
      if (!run.current.before || run.current.busy || sourceRef.current.head !== version) return
      event.preventDefault()
      event.stopPropagation()
      void undo()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [mode, version, undo])

  const keptAsked = state.kept
  const restoredKey = useRef<string | null>(null)
  useEffect(() => {
    if (!keptAsked?.length || !deck) return
    const now = run.current
    if (now.pending.size > 0 || now.busy) return
    const key = JSON.stringify(keptAsked)
    if (restoredKey.current === key) return
    const resolved = resolveDeckKept(
      version,
      (path) => {
        const p = path as TextPath
        if (!hasText(deck, p)) return { exists: false, text: '' }
        const current = valueAt(deck, p)
        return { exists: true, text: typeof current === 'string' ? current : '' }
      },
      keptAsked,
    )
    if (resolved.kind === 'already-saved') {
      restoredKey.current = key
      queueMicrotask(() => tell('saved', version))
      return
    }
    if (source.head === null || source.head !== version) return
    const autoSave = resolved.kind === 'apply' && resolved.autoSave
    if (!autoSave && mode !== 'edit') return
    restoredKey.current = key
    for (const change of resolved.items) {
      now.pending.set(JSON.stringify(change.path), {
        path: change.path as TextPath,
        value: change.text,
      })
    }
    showsKept.current = resolved.items.length > 0
    queueMicrotask(() => {
      if (resolved.items.length > 0) setShownKept(resolved.items)
      if (resolved.kind === 'conflict') tell('conflict')
      else if (resolved.autoSave) void save()
      else tell('failed')
    })
  }, [keptAsked, deck, mode, source.head, version, save, tell])
  // A place moved shows until a version read from the host has it.
  const [movedFor, setMovedFor] = useState(deck)
  if (movedFor !== deck) {
    setMovedFor(deck)
    if (deck && moved.length > 0) {
      const waiting = moved.filter(
        ({ path, value }) => JSON.stringify(valueAt(deck, path)) !== JSON.stringify(value),
      )
      if (waiting.length !== moved.length) setMoved(waiting)
    }
  }
  // An agent's words so far stand in the place of the words they replace.
  const writing = state.writing ?? null
  const [shownDeck, written] = useMemo(() => {
    if (!deck) return [deck, null] as const
    let next = moved.length > 0 ? applyChanges(deck, moved) : deck
    for (const { path, text } of shownKept ?? [])
      if (hasText(next, path)) next = withText(next, path, text)
    const at = writing ? textHolding(next, index, writing.from) : null
    if (!at || !writing) return [next, null] as const
    const was = valueAt(next, at) as string
    next = withText(
      next,
      at,
      was.replace(writing.from, () => writing.to),
    )
    let kept = 0
    while (kept < writing.from.length && writing.from[kept] === writing.to[kept]) kept++
    return [next, { path: at, words: writing.to, kept }] as const
  }, [deck, shownKept, moved, writing, index])

  const editing = useMemo<SlideEditing | null>(
    () =>
      mode === 'edit' && source.head !== null && source.head === version
        ? {
            input: (path, text) => typed(path, text, 'input'),
            leave: (path, text) => typed(path, text, 'leave'),
          }
        : null,
    [mode, source.head, version, typed],
  )

  // Where the tracked elements lie on the shown slide, for the window's pins.
  const lastLayout = useRef('')
  const measure = useCallback(() => {
    const slide = slideRef.current?.querySelector<HTMLElement>('.slide')
    if (!slide || !deck) return
    const elements = [...slide.querySelectorAll(PICKABLE)]
    const places: DeckPlace[] = []
    const taken = new Map<Element, string>()
    for (const track of state.track.slice(0, DECK_TRACKED)) {
      // `*` is an agent's element, of any tag, whose words hold the text, or the words it is
      // writing there now.
      const writes = track.tag === '*' && writing ? writing.to.slice(0, DECK_TEXT_CHARS) : ''
      const found = elements.find((el) =>
        taken.has(el)
          ? false
          : track.tag === '*'
            ? wordsOf(el).includes(track.text) ||
              track.text.startsWith(wordsOf(el) || '\u0000') ||
              (writes !== '' && wordsOf(el).includes(writes))
            : el.tagName.toLowerCase() === track.tag && wordsOf(el).startsWith(track.text),
      )
      if (!found) continue
      taken.set(found, track.key)
      places.push({ key: track.key, box: boxOn(slide, found, size.width) })
    }
    for (const el of elements) {
      el.toggleAttribute('data-focus', state.focus !== null && taken.get(el) === state.focus)
    }
    const layout: DeckReport = { t: 'layout', version, slide: index + 1, places }
    const json = JSON.stringify(layout)
    if (json === lastLayout.current) return
    lastLayout.current = json
    report(layout)
  }, [deck, state.track, state.focus, writing, version, index, size.width])
  const frame = useRef(0)
  useLayoutEffect(() => {
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(measure)
  })
  useEffect(() => {
    const el = slideRef.current
    if (!el) return
    const again = () => {
      cancelAnimationFrame(frame.current)
      frame.current = requestAnimationFrame(measure)
    }
    const observer = new ResizeObserver(again)
    observer.observe(el)
    // Pictures change where the elements after them lie as they load.
    el.addEventListener('load', again, true)
    return () => {
      observer.disconnect()
      el.removeEventListener('load', again, true)
    }
  }, [measure])

  const shownSlide = (shownDeck ?? deck)?.slides[index]
  const placing = usePlacing({
    slideRef: placeRef,
    slide: preview?.index === index ? preview.slide : (shownSlide ?? { layout: 'blank' }),
    index,
    width: size.width,
    height: size.height,
    active: mode === 'edit' && source.head !== null && source.head === version && !!shownSlide,
    onPreview: (slide) => setPreview(slide ? { index, slide } : null),
    onChange: (changes, rest) => {
      setMoved((was) => [
        ...was.filter(
          (m) => !changes.some((c) => JSON.stringify(c.path) === JSON.stringify(m.path)),
        ),
        ...changes,
      ])
      // One version for the whole move.
      const last = changes.at(-1)
      if (!last) return
      for (const change of changes.slice(0, -1)) {
        run.current.pending.set(JSON.stringify(change.path), change)
      }
      typed(last.path, last.value, rest ? 'input' : 'leave')
    },
    onRemove: (element) =>
      void remake((deck) => {
        const next = withoutElement(deck, index, element)
        return next === deck ? null : { deck: next }
      }),
  })
  useEffect(() => {
    selectRef.current = placing.select
  })

  // Where the slide lies in the frame, for the bar over what is selected on it.
  const [slideAt, setSlideAt] = useState<{
    left: number
    top: number
    z: number
    width: number
    height: number
  } | null>(null)
  const selected = placing.selected
  useLayoutEffect(() => {
    const el = placeRef.current
    const frame = slideRef.current
    if (!el || !frame || !selected) return setSlideAt((was) => (was === null ? was : null))
    const read = () => {
      const rect = el.getBoundingClientRect()
      const next = {
        left: rect.left,
        top: rect.top,
        z: rect.width / size.width || 1,
        width: frame.clientWidth,
        height: frame.clientHeight,
      }
      setSlideAt((was) =>
        was && (Object.keys(next) as (keyof typeof next)[]).every((k) => was[k] === next[k])
          ? was
          : next,
      )
    }
    read()
    const observer = new ResizeObserver(read)
    observer.observe(frame)
    observer.observe(el)
    return () => observer.disconnect()
  }, [selected, size.width])

  const [commentDrag, setCommentDrag] = useState<{
    x: number
    y: number
    width: number
    height: number
  } | null>(null)
  const dragStartRef = useRef<{
    pointerId: number
    x: number
    y: number
    dragging: boolean
    rect: DOMRect
    scale: number
  } | null>(null)
  const suppressClickRef = useRef(false)

  // The page is served under the version it was opened at; a picture of a later one is read from
  // that version's folder beside it.
  const imageOf = useCallback(
    (path: string): string =>
      version === config.version
        ? path
        : `../${version}/${path.split('/').map(encodeURIComponent).join('/')}`,
    [version, config.version],
  )
  const diagramCtx = useMemo(
    () => ({
      snapshots: diagrams,
      mode,
      driven: true,
      onOpen: (id: string, page?: string) =>
        report({ t: 'open-diagram', id, ...(page ? { page } : {}) }),
      onRestore: (id: string) => report({ t: 'restore-diagram', id }),
      onRetry: (id: string) => report({ t: 'retry-diagram', id }),
    }),
    [diagrams, mode],
  )

  if (source.failed || (source.loaded && !deck)) {
    return (
      <Empty className="h-full">
        <EmptyHeader>
          <EmptyDescription>{t('load.failed')}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }
  if (!deck || count === 0) return null

  const onCommentPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (mode !== 'comment' || event.button !== 0) return
    const slide = slideRef.current?.querySelector<HTMLElement>('.slide')
    if (!slide) return
    const rect = slide.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const scale = rect.width / size.width || 1
    dragStartRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      dragging: false,
      rect,
      scale,
    }
  }
  const onCommentPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const active = dragStartRef.current
    if (!active || event.pointerId !== active.pointerId) return
    const dist = Math.hypot(event.clientX - active.x, event.clientY - active.y)
    if (!active.dragging && dist < 10) return
    active.dragging = true
    const x1 = Math.max(0, Math.min(active.rect.width, active.x - active.rect.left))
    const y1 = Math.max(0, Math.min(active.rect.height, active.y - active.rect.top))
    const x2 = Math.max(0, Math.min(active.rect.width, event.clientX - active.rect.left))
    const y2 = Math.max(0, Math.min(active.rect.height, event.clientY - active.rect.top))
    setCommentDrag({
      x: Math.min(x1, x2),
      y: Math.min(y1, y2),
      width: Math.abs(x2 - x1),
      height: Math.abs(y2 - y1),
    })
  }
  const onCommentPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const active = dragStartRef.current
    if (!active || event.pointerId !== active.pointerId) return
    dragStartRef.current = null
    setCommentDrag(null)
    if (!active.dragging) return
    suppressClickRef.current = true
    const x1 = Math.max(0, Math.min(active.rect.width, active.x - active.rect.left))
    const y1 = Math.max(0, Math.min(active.rect.height, active.y - active.rect.top))
    const x2 = Math.max(0, Math.min(active.rect.width, event.clientX - active.rect.left))
    const y2 = Math.max(0, Math.min(active.rect.height, event.clientY - active.rect.top))
    const width = Math.abs(x2 - x1)
    const height = Math.abs(y2 - y1)
    if (width < 6 || height < 6) return
    report({
      t: 'pick',
      slide: index + 1,
      tag: '',
      text: '',
      box: {
        x: Math.min(x1, x2) / active.scale,
        y: Math.min(y1, y2) / active.scale,
        width: width / active.scale,
        height: height / active.scale,
      },
    })
  }

  const onClick = (event: MouseEvent): void => {
    if (mode !== 'comment') return
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    const slide = slideRef.current?.querySelector<HTMLElement>('.slide')
    if (!slide) return
    const picked = (event.target as Element).closest(PICKABLE)
    if (picked && slide.contains(picked)) {
      event.preventDefault()
      report({
        t: 'pick',
        slide: index + 1,
        tag: picked.tagName.toLowerCase(),
        text: wordsOf(picked),
        box: boxOn(slide, picked, size.width),
      })
      return
    }
    const rect = slide.getBoundingClientRect()
    if (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    ) {
      return
    }
    const scale = rect.width / size.width || 1
    event.preventDefault()
    report({
      t: 'pick',
      slide: index + 1,
      tag: '',
      text: '',
      box: {
        x: (event.clientX - rect.left) / scale,
        y: (event.clientY - rect.top) / scale,
        width: 0,
        height: 0,
      },
    })
  }

  return (
    <main
      ref={slideRef}
      className="deck-driven"
      data-mode={mode}
      style={deckStyle(deck)}
      onClick={onClick}
    >
      <Stage size={size}>
        <div
          ref={placeRef}
          className="deck-place"
          onPointerDown={(e) => {
            if (mode === 'comment') onCommentPointerDown(e)
            else placing.onPointerDown(e)
          }}
          onPointerMove={(e) => {
            if (mode === 'comment') onCommentPointerMove(e)
            else placing.onPointerMove(e)
          }}
          onPointerUp={(e) => {
            if (mode === 'comment') onCommentPointerUp(e)
            else placing.onPointerUp(e)
          }}
          onPointerCancel={(e) => {
            if (mode === 'comment') {
              dragStartRef.current = null
              setCommentDrag(null)
            } else {
              placing.onPointerUp(e)
            }
          }}
        >
          <SlideDiagrams.Provider value={diagramCtx}>
            <SlideImages.Provider value={imageOf}>
              <SlideWriting.Provider value={written}>
                <SlideView
                  slide={preview?.index === index ? preview.slide : shownSlide!}
                  index={index}
                  editing={editing}
                  label={t('slides.slide', { number: index + 1 })}
                />
              </SlideWriting.Provider>
            </SlideImages.Provider>
          </SlideDiagrams.Provider>
          {placing.overlay}
          {commentDrag && (
            <div
              aria-hidden
              style={{
                position: 'absolute',
                left: commentDrag.x,
                top: commentDrag.y,
                width: commentDrag.width,
                height: commentDrag.height,
                border: '1.5px dashed var(--control-on)',
                borderRadius: 4,
                background: 'color-mix(in srgb, var(--control-on) 10%, transparent)',
                pointerEvents: 'none',
                zIndex: 20,
              }}
            />
          )}
        </div>
      </Stage>
      {(() => {
        if (!selected || !slideAt) return null
        const activeSlide = preview?.index === index ? preview.slide : shownSlide
        const { box } = selected
        const barBox = {
          left: slideAt.left + box.x * slideAt.z,
          top: slideAt.top + box.y * slideAt.z,
          width: box.w * slideAt.z,
          height: box.h * slideAt.z,
        }
        const bounds = { width: slideAt.width, height: slideAt.height }
        if (selected.picked.kind === 'part' && selected.picked.name === 'diagram') {
          const hasDiagram =
            activeSlide &&
            (activeSlide.layout === 'diagram' ||
              (activeSlide.layout === 'bullets' && Boolean(activeSlide.diagram)))
          if (!hasDiagram || !activeSlide) return null
          const diagramId =
            activeSlide.layout === 'diagram' ? activeSlide.diagram : activeSlide.diagram!
          const pageId = activeSlide.page
          const snap =
            diagrams[diagramRefKey({ id: diagramId, ...(pageId ? { page: pageId } : {}) })]
          return (
            <DiagramBar
              box={barBox}
              bounds={bounds}
              pageId={pageId ?? snap?.page?.id}
              pages={snap?.pages}
              onOpen={() =>
                report({
                  t: 'open-diagram',
                  id: diagramId,
                  ...((pageId ?? snap?.page?.id) ? { page: pageId ?? snap?.page?.id } : {}),
                })
              }
              onPage={(nextPage) =>
                void remake((d) => {
                  const s = d.slides[index]
                  if (!s || (s.layout !== 'diagram' && s.layout !== 'bullets')) return null
                  const updated = { ...s, page: nextPage }
                  return { deck: { ...d, slides: d.slides.with(index, updated) } }
                })
              }
            />
          )
        }
        if (selected.picked.kind !== 'element') return null
        const at = selected.picked.index
        const element = activeSlide?.elements?.[at]
        if (element?.type === 'diagram') {
          const snap =
            diagrams[
              diagramRefKey({
                id: element.diagram,
                ...(element.page ? { page: element.page } : {}),
              })
            ]
          return (
            <DiagramBar
              box={barBox}
              bounds={bounds}
              pageId={element.page ?? snap?.page?.id}
              pages={snap?.pages}
              onOpen={() =>
                report({
                  t: 'open-diagram',
                  id: element.diagram,
                  ...((element.page ?? snap?.page?.id)
                    ? { page: element.page ?? snap?.page?.id }
                    : {}),
                })
              }
              onPage={(nextPage) =>
                void remake((d) => {
                  const s = d.slides[index]
                  const el = s?.elements?.[at]
                  if (!s || !el || el.type !== 'diagram') return null
                  const nextEl = { ...el, page: nextPage }
                  return {
                    deck: {
                      ...d,
                      slides: d.slides.with(index, {
                        ...s,
                        elements: s.elements!.with(at, nextEl),
                      }),
                    },
                  }
                })
              }
              onRemove={() =>
                void remake((d) => {
                  const next = withoutElement(d, index, at)
                  return next === d ? null : { deck: next }
                })
              }
            />
          )
        }
        if (element?.type !== 'text' && element?.type !== 'shape') return null
        return (
          <FormatBar
            element={element as Styled}
            theme={deck.theme ?? 'light'}
            box={barBox}
            bounds={bounds}
            onStyle={({ key, value }) =>
              typed(['slides', index, 'elements', at, key], value, 'leave')
            }
            onRemove={() =>
              void remake((d) => {
                const next = withoutElement(d, index, at)
                return next === d ? null : { deck: next }
              })
            }
          />
        )
      })()}
    </main>
  )
}

function DiagramBar({
  box,
  bounds,
  pageId,
  pages,
  onOpen,
  onPage,
  onRemove,
}: {
  box: { left: number; top: number; width: number; height: number }
  bounds: { width: number; height: number }
  pageId?: string
  pages?: EmbeddedDiagramPageSummary[]
  onOpen: () => void
  onPage: (pageId: string) => void
  onRemove?: () => void
}) {
  const { t } = useTranslation('viewers')
  const bar = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const el = bar.current
    if (el) setSize({ width: el.offsetWidth, height: el.offsetHeight })
  }, [pages?.length, onRemove])
  const above = box.top - size.height - 8
  const top =
    above >= 0
      ? above
      : Math.min(box.top + box.height + 8, Math.max(0, bounds.height - size.height))
  const left = Math.max(0, Math.min(box.left, bounds.width - size.width))
  return (
    <div
      ref={bar}
      role="toolbar"
      aria-label={t('embeddedDiagram.toolbar')}
      className="slide-fmt"
      style={{ left, top }}
      onPointerDown={(event) => {
        event.stopPropagation()
        if (!(event.target as Element).closest('select')) event.preventDefault()
      }}
    >
      <div className="slide-fmt__row">
        <button type="button" className="slide-fmt__action" onClick={onOpen}>
          <HugeiconsIcon icon={ArrowUpRight01Icon} size={14} strokeWidth={1.9} aria-hidden />
          {t('embeddedDiagram.open')}
        </button>
        {pages && pages.length > 1 && (
          <>
            <span className="slide-fmt__rule" aria-hidden />
            <select
              className="slide-fmt__select"
              aria-label={t('embeddedDiagram.selectPage')}
              value={pageId ?? pages[0]?.id ?? ''}
              onChange={(event) => onPage(event.target.value)}
            >
              {pages.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </>
        )}
        {onRemove && (
          <>
            <span className="slide-fmt__rule" aria-hidden />
            <button
              type="button"
              className="slide-fmt__btn"
              title={t('slides.format.remove')}
              aria-label={t('slides.format.remove')}
              onClick={onRemove}
            >
              <HugeiconsIcon icon={Delete02Icon} size={15} strokeWidth={1.9} aria-hidden />
            </button>
          </>
        )}
      </div>
    </div>
  )
}
