// Right-side Mermaid source card with two-way sync:
// - Live parses as the user types (260ms debounce) without losing a single typed character
// - Highlights the exact invalid line in place while keeping the diagram on its last valid state
// - Preserves positions, sizes, colors, notes, loose texts, lane widths, and edge styles via mergeMermaid
// - Updates source automatically when the user edits visually (drag, undo, tidy, agent updates)

import { useEffect, useMemo, useRef, useState } from 'react'
import { Copy01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Diagram, DiagramPage } from '@shared/diagram/format'
import { readMermaid, type MermaidLine } from '@shared/diagram/mermaid'
import { writeMermaid } from '@shared/diagram/mermaid-write'
import { replacePage } from '@shared/diagram/ops'
import { mergeMermaid, placeDiagram } from '@shared/diagram/update'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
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
  onApplyDiagram: (next: Diagram) => void
  onHeldBlocked: () => void
}) {
  const { t } = useTranslation('artifacts')
  const canonical = useMemo(() => (page.nodes.length === 0 ? '' : writeMermaid(page)), [page])

  const [synced, setSynced] = useState({ pageId: page.id, canonical })
  const [draft, setDraft] = useState(canonical)
  const [ownCanonical, setOwnCanonical] = useState<string | null>(null)
  const [problems, setProblems] = useState<MermaidLine[]>([])
  const [notes, setNotes] = useState<MermaidLine[]>([])
  const [copied, setCopied] = useState(false)

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const gutterRef = useRef<HTMLDivElement>(null)
  const linesRef = useRef<HTMLDivElement>(null)
  const areaRef = useRef<HTMLTextAreaElement>(null)

  // Keep latest props in a ref for the debounced parser callback.
  const latestRef = useRef({
    diagram,
    page,
    pageIndex,
    editMode,
    heldNodeIds,
    onApplyDiagram,
    onHeldBlocked,
  })
  useEffect(() => {
    latestRef.current = {
      diagram,
      page,
      pageIndex,
      editMode,
      heldNodeIds,
      onApplyDiagram,
      onHeldBlocked,
    }
  })

  // Render-time state sync when switching page or receiving external visual edits.
  if (synced.pageId !== page.id) {
    setSynced({ pageId: page.id, canonical })
    setDraft(canonical)
    setOwnCanonical(null)
    setProblems([])
    setNotes([])
  } else if (synced.canonical !== canonical) {
    setSynced({ pageId: page.id, canonical })
    if (ownCanonical === canonical) {
      setOwnCanonical(null)
    } else if (problems.length === 0) {
      setDraft(canonical)
      setNotes([])
    }
  }

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const parseAndApply = (source: string) => {
    const cur = latestRef.current
    if (!cur.editMode) return
    if (source.trim() === '') {
      setProblems([])
      setNotes([])
      return
    }
    const parsed = readMermaid(source)
    setNotes(parsed.notes)
    if (!parsed.page || parsed.problems.length > 0) {
      setProblems(parsed.problems)
      return
    }
    setProblems([])

    const mergedPage = mergeMermaid(cur.page, parsed.page)
    // Prevent overwriting or removing any node currently locked by an agent's active turn.
    if (cur.heldNodeIds.size > 0) {
      for (const heldId of cur.heldNodeIds) {
        const before = cur.page.nodes.find((n) => n.id === heldId)
        const after = mergedPage.nodes.find((n) => n.id === heldId)
        if (
          before &&
          (!after ||
            after.text !== before.text ||
            after.shape !== before.shape ||
            after.color !== before.color ||
            after.lane !== before.lane)
        ) {
          cur.onHeldBlocked()
          return
        }
      }
    }

    const nextDiagram = placeDiagram(replacePage(cur.diagram, mergedPage), cur.diagram)
    const nextPage = nextDiagram.pages[cur.pageIndex]
    const nextCanonical = nextPage && nextPage.nodes.length > 0 ? writeMermaid(nextPage) : ''
    setOwnCanonical(nextCanonical)
    cur.onApplyDiagram(nextDiagram)
  }

  const scheduleParse = (nextText: string) => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      parseAndApply(nextText)
    }, PARSE_DEBOUNCE_MS)
  }

  const handleChange = (nextText: string) => {
    setDraft(nextText)
    if (editMode) scheduleParse(nextText)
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

  const lineCount = Math.max(1, draft.split('\n').length)
  const problemLines = useMemo(() => new Set(problems.map((p) => p.line)), [problems])
  const firstProblem = problems[0] ?? null
  const stepCount = page.nodes.filter((n) => n.shape !== 'lane').length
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

  return (
    <aside aria-label={t('diagram.edit.mermaidCard.title')} className="k-av-side k-vt-card">
      <CardHead title={t('diagram.edit.mermaidCard.title')} line={summaryLine}>
        <span className="k-dgm-mmd__acts">
          <Button
            variant="ghost"
            size="sm"
            icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />}
            disabled={!draft && !canonical}
            onClick={handleCopy}
          >
            {copied ? t('diagram.edit.mermaidCard.copied') : t('diagram.edit.mermaidCard.copy')}
          </Button>
          <UndoButton onUndo={editMode && canUndo ? onUndo : null} />
        </span>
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
          {firstProblem ? (
            <div role="alert" className="k-dgm-mmd__err">
              <div className="k-dgm-mmd__err-line">
                {t('diagram.edit.mermaidCard.errorLine', {
                  line: firstProblem.line,
                  message: firstProblem.message,
                })}
              </div>
              <div className="k-dgm-mmd__err-hint">{t('diagram.edit.mermaidCard.keptHint')}</div>
            </div>
          ) : notes.length > 0 ? (
            <div className="k-dgm-mmd__note">
              {t('diagram.edit.mermaidCard.errorLine', {
                line: notes[0]!.line,
                message: notes[0]!.message,
              })}
            </div>
          ) : !editMode ? (
            <div className="k-dgm-mmd__note">{t('diagram.edit.mermaidCard.readOnly')}</div>
          ) : null}
        </div>
      </div>
    </aside>
  )
}
