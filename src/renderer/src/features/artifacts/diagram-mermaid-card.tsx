// Right-side Mermaid source card with two-way sync:
// - Live parses as the user types (260ms debounce) without losing a single typed character
// - Flushes any pending typed source immediately on close, mode switch, page switch, or save
// - Applies Mermaid changes as a three-way delta from the last synced page onto the live page so
//   concurrent visual or agent edits (including edits made while a line was invalid) survive
// - Highlights the exact invalid line in place while keeping the diagram on its last valid state
// - Keeps gutter line numbers, highlight bands, and textarea text locked in sync at any scroll pos

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { diagramText, type Diagram, type DiagramPage } from '@shared/diagram/format'
import { readMermaid, type MermaidLine } from '@shared/diagram/mermaid'
import { writeMermaid } from '@shared/diagram/mermaid-write'
import { isFlowShape, replacePage } from '@shared/diagram/ops'
import { applyMermaidDiff, placeDiagram } from '@shared/diagram/update'
import { CardHead, UndoButton } from './tool-parts'

const PARSE_DEBOUNCE_MS = 260

export function DiagramMermaidCard({
  diagram,
  page,
  pageIndex,
  editMode,
  heldNodeIds,
  canUndo,
  onUndo,
  getLatestDiagram,
  registerFlush,
  onApplyDiagram,
  onHeldBlocked,
}: {
  diagram: Diagram
  page: DiagramPage
  pageIndex: number
  editMode: boolean
  heldNodeIds: ReadonlySet<string>
  canUndo: boolean
  onUndo: () => void
  /** Synchronously returns the latest diagram from the editor store so flushes never use stale props. */
  getLatestDiagram?: () => Diagram
  /** Registers a flush callback with the editor so saving or closing applies typed source first. */
  registerFlush?: (entry: { flush: () => void; pending: () => boolean }) => () => void
  onApplyDiagram: (next: Diagram, pageId?: string, before?: Diagram) => void
  onHeldBlocked: () => void
}) {
  const { t } = useTranslation('artifacts')
  const canonical = useMemo(() => (page.nodes.length === 0 ? '' : writeMermaid(page)), [page])

  const [synced, setSynced] = useState({ pageId: page.id, canonical })
  const [draft, setDraft] = useState(canonical)
  const [dirty, setDirty] = useState(false)
  const [ownCanonical, setOwnCanonical] = useState<string | null>(null)
  const [problems, setProblems] = useState<MermaidLine[]>([])
  const [notes, setNotes] = useState<MermaidLine[]>([])
  const [copied, setCopied] = useState(false)

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const gutterRef = useRef<HTMLDivElement>(null)
  const linesRef = useRef<HTMLDivElement>(null)
  const areaRef = useRef<HTMLTextAreaElement>(null)

  // Baseline page representing the last Mermaid text synced with the diagram, plus pending source.
  const syncedPageRef = useRef<DiagramPage>(page)
  const pendingRef = useRef<{ pageId: string; source: string } | null>(null)
  const prevEditModeRef = useRef(editMode)
  const prevPageIdRef = useRef(page.id)
  const mountedRef = useRef(true)

  const latestRef = useRef({
    diagram,
    page,
    pageIndex,
    editMode,
    heldNodeIds,
    getLatestDiagram,
    onApplyDiagram,
    onHeldBlocked,
  })
  useLayoutEffect(() => {
    latestRef.current = {
      diagram,
      page,
      pageIndex,
      editMode,
      heldNodeIds,
      getLatestDiagram,
      onApplyDiagram,
      onHeldBlocked,
    }
  })

  // Render-time state sync when switching page or receiving external visual / agent edits.
  // Never clobber `draft` while the user has pending typed text (`dirty`) or active parse errors.
  if (synced.pageId !== page.id) {
    setSynced({ pageId: page.id, canonical })
    setDraft(canonical)
    setDirty(false)
    setOwnCanonical(null)
    setProblems([])
    setNotes([])
  } else if (synced.canonical !== canonical) {
    setSynced({ pageId: page.id, canonical })
    if (ownCanonical === canonical) {
      setOwnCanonical(null)
    } else if (!dirty && problems.length === 0) {
      setDraft(canonical)
      setNotes([])
    }
  }

  const applySourceRef = useRef<
    (source: string, targetPageId: string, allowReadOnlyFlush: boolean) => void
  >(() => {})

  useLayoutEffect(() => {
    applySourceRef.current = (
      source: string,
      targetPageId: string,
      allowReadOnlyFlush: boolean,
    ) => {
      const cur = latestRef.current
      if (!cur.editMode && !allowReadOnlyFlush) return
      if (source.trim() === '') {
        pendingRef.current = null
        if (mountedRef.current) {
          setProblems([])
          setNotes([])
          setDirty(false)
        }
        return
      }
      const parsed = readMermaid(source)
      if (mountedRef.current) setNotes(parsed.notes)
      if (!parsed.page || parsed.problems.length > 0) {
        if (mountedRef.current) {
          setProblems(parsed.problems)
          setDirty(false)
        }
        return
      }
      pendingRef.current = null
      if (mountedRef.current) setProblems([])

      const latestDiagram = cur.getLatestDiagram ? cur.getLatestDiagram() : cur.diagram
      const targetIndex = latestDiagram.pages.findIndex((p) => p.id === targetPageId)
      const currentPage = targetIndex >= 0 ? latestDiagram.pages[targetIndex]! : cur.page
      const baseSynced =
        syncedPageRef.current.id === targetPageId ? syncedPageRef.current : currentPage
      const hadExternalChanges =
        diagramText({ pages: [baseSynced] }) !== diagramText({ pages: [currentPage] })

      const mergedPage = applyMermaidDiff(baseSynced, currentPage, parsed.page)

      // Prevent overwriting or removing any node currently locked by an agent's active turn.
      if (cur.heldNodeIds.size > 0 && targetPageId === cur.page.id) {
        for (const heldId of cur.heldNodeIds) {
          const before = currentPage.nodes.find((n) => n.id === heldId)
          const after = mergedPage.nodes.find((n) => n.id === heldId)
          if (
            before &&
            (!after ||
              after.text !== before.text ||
              after.shape !== before.shape ||
              after.color !== before.color ||
              after.lane !== before.lane)
          ) {
            if (mountedRef.current) setDirty(false)
            cur.onHeldBlocked()
            return
          }
        }
      }

      const nextDiagram = placeDiagram(replacePage(latestDiagram, mergedPage), latestDiagram)
      const nextPage =
        nextDiagram.pages.find((p) => p.id === targetPageId) ?? nextDiagram.pages[cur.pageIndex]!
      syncedPageRef.current = nextPage
      const nextCanonical = nextPage && nextPage.nodes.length > 0 ? writeMermaid(nextPage) : ''
      if (mountedRef.current) {
        setDirty(false)
        setOwnCanonical(nextCanonical)
        if (hadExternalChanges && nextCanonical !== source) {
          setDraft(nextCanonical)
        }
      }
      cur.onApplyDiagram(nextDiagram, targetPageId, latestDiagram)
    }
  })

  const flushPendingRef = useRef<(allowReadOnlyFlush?: boolean) => void>(() => {})
  useLayoutEffect(() => {
    flushPendingRef.current = (allowReadOnlyFlush = true) => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      const pending = pendingRef.current
      if (!pending) return
      pendingRef.current = null
      applySourceRef.current(pending.source, pending.pageId, allowReadOnlyFlush)
    }
  })

  // Flush pending edits before leaving Edit mode or switching pages; keep `syncedPageRef` current
  // whenever external edits sync cleanly into the source textarea.
  useLayoutEffect(() => {
    if (prevPageIdRef.current !== page.id) {
      flushPendingRef.current(true)
      prevPageIdRef.current = page.id
      syncedPageRef.current = page
    } else if (prevEditModeRef.current && !editMode) {
      flushPendingRef.current(true)
    }
    prevEditModeRef.current = editMode

    if (!dirty && problems.length === 0 && pendingRef.current === null) {
      syncedPageRef.current = page
    }
  }, [editMode, page, dirty, problems.length])

  // Flush pending edits on unmount (closing card / switching tabs), on pagehide, and before saveNow.
  useEffect(() => {
    mountedRef.current = true
    const unregister = registerFlush?.({
      flush: () => flushPendingRef.current(true),
      pending: () => pendingRef.current !== null,
    })
    const onPageHide = () => flushPendingRef.current(true)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      mountedRef.current = false
      window.removeEventListener('pagehide', onPageHide)
      unregister?.()
      flushPendingRef.current(true)
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [registerFlush])

  const scheduleParse = (nextText: string, targetPageId: string) => {
    pendingRef.current = { pageId: targetPageId, source: nextText }
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      const pending = pendingRef.current
      if (!pending) return
      applySourceRef.current(pending.source, pending.pageId, false)
    }, PARSE_DEBOUNCE_MS)
  }

  const handleChange = (nextText: string) => {
    setDraft(nextText)
    if (editMode) {
      setDirty(true)
      scheduleParse(nextText, page.id)
    }
  }

  const handleCopy = () => {
    const text = draft || canonical
    if (!text) return
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        setCopied(false)
      }, 1_600)
    })
  }

  const syncScroll = () => {
    const el = areaRef.current
    if (!el) return
    if (gutterRef.current) gutterRef.current.scrollTop = el.scrollTop
    if (linesRef.current) linesRef.current.scrollTop = el.scrollTop
  }

  useLayoutEffect(() => {
    syncScroll()
  }, [draft])

  const lineCount = Math.max(1, draft.split('\n').length)
  const problemLines = useMemo(() => new Set(problems.map((p) => p.line)), [problems])
  const firstProblem = problems[0] ?? null
  const stepCount = page.nodes.filter((n) => isFlowShape(n.shape)).length
  const noteCount = page.nodes.filter((n) => n.shape === 'note' || n.shape === 'text').length

  const summaryLine =
    noteCount > 0
      ? t('diagram.edit.mermaidCard.summaryWithNotes', {
          steps: stepCount,
          edges: page.edges.length,
          notes: noteCount,
        })
      : t('diagram.edit.mermaidCard.summary', {
          steps: stepCount,
          edges: page.edges.length,
        })

  const formatLineMessage = (item: MermaidLine): string => {
    const localized = item.code
      ? t(`diagram.edit.mermaidCard.messages.${item.code}`, {
          ...(item.params ?? {}),
          defaultValue: item.message,
        })
      : item.message
    return t('diagram.edit.mermaidCard.errorLine', {
      line: item.line,
      message: localized,
    })
  }

  const footMessage = firstProblem
    ? formatLineMessage(firstProblem)
    : notes.length > 0
      ? formatLineMessage(notes[0]!)
      : editMode
        ? t('diagram.edit.mermaidCard.hint')
        : t('diagram.edit.mermaidCard.readOnly')

  return (
    <aside aria-label={t('diagram.edit.mermaidCard.title')} className="k-av-side k-vt-card">
      <CardHead title={t('diagram.edit.mermaidCard.title')} line={summaryLine}>
        <UndoButton onUndo={editMode && canUndo ? onUndo : null} />
      </CardHead>
      <div className="k-dgm-mmd">
        <div className="k-dgm-mmd__editor">
          <div ref={gutterRef} aria-hidden className="k-dgm-mmd__gutter">
            {Array.from({ length: lineCount }, (_, i) => {
              const line = i + 1
              return (
                <div
                  key={line}
                  className="k-dgm-mmd__num"
                  data-error={problemLines.has(line) || undefined}
                >
                  {line}
                </div>
              )
            })}
          </div>
          <div className="k-dgm-mmd__code">
            <div ref={linesRef} aria-hidden className="k-dgm-mmd__lines">
              {Array.from({ length: lineCount }, (_, i) => {
                const line = i + 1
                return (
                  <div
                    key={line}
                    className="k-dgm-mmd__line"
                    data-error={problemLines.has(line) || undefined}
                  />
                )
              })}
            </div>
            <textarea
              ref={areaRef}
              className="k-dgm-mmd__src"
              value={draft}
              readOnly={!editMode}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              placeholder={t('diagram.edit.mermaidCard.placeholder')}
              aria-label={t('diagram.edit.mermaid')}
              aria-invalid={problems.length > 0 || undefined}
              onScroll={syncScroll}
              onChange={(event) => handleChange(event.target.value)}
              onKeyDown={(event) => {
                if (!editMode) return
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'Tab' && !event.shiftKey) {
                  event.preventDefault()
                  const el = event.currentTarget
                  const start = el.selectionStart
                  const end = el.selectionEnd
                  const next = `${draft.slice(0, start)}  ${draft.slice(end)}`
                  handleChange(next)
                  requestAnimationFrame(() => {
                    el.selectionStart = el.selectionEnd = start + 2
                  })
                }
              }}
            />
          </div>
        </div>
        <div className="k-dgm-mmd__foot">
          <span
            role={firstProblem ? 'alert' : undefined}
            className="k-dgm-mmd__status"
            data-error={firstProblem ? '' : undefined}
            title={footMessage}
          >
            {footMessage}
          </span>
          <button
            type="button"
            className="k-dgm-mmd__copy"
            disabled={!draft && !canonical}
            onClick={handleCopy}
          >
            {copied ? t('diagram.edit.mermaidCard.copied') : t('diagram.edit.mermaidCard.copy')}
          </button>
        </div>
      </div>
    </aside>
  )
}
