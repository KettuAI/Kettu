import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowExpand01Icon,
  ArrowLeft01Icon,
  ArrowMoveDownRightIcon,
  ArrowRight01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  RefreshIcon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { decisionCardDraftKey } from '@shared/card-drafts'
import {
  decisionOptionHeading,
  decisionOptionLetter,
  resolveDecisionSelectedId,
  type DecisionAnswer,
  type DecisionCompareMode,
  type DecisionOption,
  type DecisionSnapshot,
} from '@shared/decision'
import type { DecisionEntry } from '@shared/thread'
import { host } from '@renderer/lib/host'
import { isMac } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import {
  selectDecisionOption,
  useStoredDecisionSelection,
} from '@renderer/stores/decision-selection'
import { useThreadsStore } from '@renderer/stores/threads'
import { openArtifact } from '@renderer/stores/view'
import { openInboxRequest } from '@renderer/features/inbox/inbox-store'
import { clearCardDraft, flushDraft, readCardDraft, writeCardDraft } from '../composer/drafts'
import { useAnswering } from '../entries/use-answering'
import { Markdown } from '../markdown'
import { rowGlide } from '@renderer/lib/row-glide'
import { DecisionCompareStage, DecisionPreviewMedia } from './decision-preview'
import { optionShortTag } from './helpers'

const glideOptions = rowGlide('.ks-dec__opt', '[data-picked="true"]')

function primaryPickLabel(
  t: ReturnType<typeof useTranslation<'session'>>['t'],
  selected: DecisionOption | null,
  options: readonly DecisionOption[],
): string {
  if (!selected) return t('decision.pickAny')
  if (selected.role === 'current') return t('decision.pickCurrentAndGo')
  const letter = decisionOptionLetter(selected, options)
  return letter
    ? t('decision.pickLetterAndGo', { letter })
    : t('decision.pickLabelAndGo', { label: selected.label })
}

function answeredSummaryText(
  t: ReturnType<typeof useTranslation<'session'>>['t'],
  answer: DecisionAnswer,
  options: readonly DecisionOption[],
): string {
  if (answer.kind === 'pick') {
    const picked = options.find((o) => o.id === answer.optionId)
    const label = picked
      ? decisionOptionHeading(picked, options)
      : (answer.optionLabel ?? answer.optionId ?? '')
    return t('decision.pickedSummary', { label })
  }
  if (answer.kind === 'revise') {
    return answer.note
      ? t('decision.revisedSummary', { note: answer.note })
      : t('decision.revisedSummaryBare')
  }
  return t('decision.nonePickedSummary')
}

export interface DecisionFullCardProps {
  sessionId: string
  entry: DecisionEntry
  agentName: string
  /** Larger layout for enlarged view (side-by-side by default with option details under each image). */
  enlarged?: boolean
  /** Embedded inside another card/pane (removes outer border/shadow). */
  embedded?: boolean
  /** Hides the card's own waiting dot row when the parent pane already shows a verdict line. */
  hideHeaderStatus?: boolean
  onEnlarge?: () => void
  onCloseEnlarge?: () => void
  backLabel?: string
  className?: string
}

/**
 * Full decision card rendered in the Inbox detail pane and enlarged comparison modal.
 * Supports swipe/side-by-side/flip compare, version history (v2+), optional notes, revise/none,
 * keyboard shortcuts (`1`-`4`, `Cmd+Enter`, `Space` in flip), and undo.
 */
export function DecisionFullCard({
  sessionId,
  entry,
  agentName,
  enlarged = false,
  embedded = false,
  hideHeaderStatus = false,
  onEnlarge,
  onCloseEnlarge,
  backLabel,
  className,
}: DecisionFullCardProps) {
  const { t } = useTranslation('session')
  const { answering, error, away, send } = useAnswering(sessionId)

  const versions = useMemo<DecisionSnapshot[]>(() => {
    const current: DecisionSnapshot = {
      version: entry.version,
      title: entry.title,
      context: entry.context,
      options: entry.options,
      compare: entry.compare,
      status: entry.status,
      answer: entry.answer,
      fallbackMarkdown: entry.fallbackMarkdown,
      at: entry.at,
    }
    return [...(entry.history ?? []), current]
  }, [entry])

  const [versionOverride, setVersionOverride] = useState<{
    forLatest: number
    version: number
  } | null>(null)
  const viewingVersion =
    versionOverride?.forLatest === entry.version ? versionOverride.version : entry.version
  const setViewingVersion = (version: number) =>
    setVersionOverride({ forLatest: entry.version, version })

  const shown = useMemo(
    () => versions.find((v) => v.version === viewingVersion) ?? versions[versions.length - 1]!,
    [versions, viewingVersion],
  )
  const viewingOld = shown.version !== entry.version
  const interactive = !viewingOld && entry.status === 'waiting'

  const modeKey = `${sessionId}:${entry.id}:${shown.version}:${enlarged ? 1 : 0}`
  const [modeOverride, setModeOverride] = useState<{
    key: string
    mode: DecisionCompareMode
  } | null>(null)
  const mode = modeOverride?.key === modeKey ? modeOverride.mode : enlarged ? 'side' : shown.compare
  const setMode = (nextMode: DecisionCompareMode) =>
    setModeOverride({ key: modeKey, mode: nextMode })

  const storedSelection = useStoredDecisionSelection(sessionId, entry.id)
  const selectedId = resolveDecisionSelectedId(storedSelection, shown.version, shown.options)
  const setSelectedId = useCallback(
    (id: string) => {
      if (!interactive) return
      selectDecisionOption(sessionId, entry.id, shown.version, id)
    },
    [entry.id, interactive, sessionId, shown.version],
  )

  const noteDraftKey = decisionCardDraftKey(entry.id, entry.version)
  const [noteState, setNoteState] = useState<{ key: string; text: string }>(() => {
    const saved = readCardDraft(sessionId, noteDraftKey)
    return { key: noteDraftKey, text: saved?.kind === 'decision' ? saved.note : '' }
  })
  const note =
    noteState.key === noteDraftKey
      ? noteState.text
      : (() => {
          const saved = readCardDraft(sessionId, noteDraftKey)
          return saved?.kind === 'decision' ? saved.note : ''
        })()
  const setNote = useCallback(
    (next: string) => {
      setNoteState({ key: noteDraftKey, text: next })
      if (interactive) writeCardDraft(sessionId, noteDraftKey, { kind: 'decision', note: next })
    },
    [interactive, noteDraftKey, sessionId],
  )
  useEffect(() => () => flushDraft(sessionId), [sessionId])
  const [noteMissing, setNoteMissing] = useState(false)
  const noteInputRef = useRef<HTMLInputElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)

  const selectedOption = useMemo(
    () => shown.options.find((o) => o.id === selectedId) ?? null,
    [selectedId, shown.options],
  )

  const submitAnswer = useCallback(
    async (kind: 'pick' | 'revise' | 'none') => {
      if (!interactive || away || answering !== null) return
      const trimmed = note.trim()
      if (kind === 'pick' && !selectedOption) return
      if (kind === 'revise' && trimmed === '') {
        setNoteMissing(true)
        noteInputRef.current?.focus()
        return
      }
      setNoteMissing(false)
      const sent = await send(kind, async () => {
        await host('decisions.answer', {
          sessionId,
          entryId: entry.id,
          kind,
          ...(kind === 'pick' && selectedOption ? { optionId: selectedOption.id } : {}),
          ...(trimmed ? { note: trimmed } : {}),
        })
      })
      if (sent) {
        clearCardDraft(sessionId, noteDraftKey)
        setNoteState({ key: noteDraftKey, text: '' })
      }
    },
    [answering, away, entry.id, interactive, note, noteDraftKey, selectedOption, send, sessionId],
  )

  const handleUndo = useCallback(async () => {
    if (away || answering !== null || entry.status !== 'answered') return
    await send('undo', async () => {
      await host('decisions.undo', { sessionId, entryId: entry.id })
    })
  }, [answering, away, entry.id, entry.status, send, sessionId])

  // Card-scoped keyboard shortcuts: 1-4 select option, Cmd/Ctrl+Enter confirms, Cmd/Ctrl+Z undoes.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      const root = cardRef.current
      if (!root) return
      // In enlarged modal, handle shortcuts globally; otherwise require focus inside this card.
      if (!enlarged && !root.contains(document.activeElement)) return

      const target = event.target as HTMLElement | null
      const typing =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        Boolean(target?.isContentEditable)

      if (enlarged && event.key === 'Escape' && onCloseEnlarge) {
        event.preventDefault()
        onCloseEnlarge()
        return
      }

      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && interactive) {
        event.preventDefault()
        void submitAnswer('pick')
        return
      }

      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'z' &&
        !typing &&
        !viewingOld &&
        entry.status === 'answered'
      ) {
        event.preventDefault()
        void handleUndo()
        return
      }

      if (!typing && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (interactive && /^[1-4]$/.test(event.key)) {
          const idx = Number(event.key) - 1
          const opt = shown.options[idx]
          if (opt) {
            event.preventDefault()
            setSelectedId(opt.id)
          }
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    enlarged,
    entry.status,
    handleUndo,
    interactive,
    onCloseEnlarge,
    setSelectedId,
    shown.options,
    submitAnswer,
    viewingOld,
  ])

  const handleOpenArtifact = useCallback((artifactId: string, frame: string) => {
    openArtifact(artifactId, { page: frame })
  }, [])

  const showOptionsList = !(enlarged && mode === 'side')
  const modKey = isMac ? '⌘↵' : 'Ctrl+Enter'

  const pickedOption = useMemo(() => {
    if (shown.answer?.kind !== 'pick') return null
    return shown.options.find((o) => o.id === shown.answer?.optionId) ?? null
  }, [shown.answer, shown.options])
  const displaySelectedId = pickedOption ? pickedOption.id : selectedId
  const settledEnlargeable = shown.status !== 'waiting' && shown.options.length > 0

  return (
    <div
      ref={cardRef}
      data-entry-id={entry.id}
      data-waiting={interactive}
      className={cn('ks-dec', embedded && 'ks-dec--embedded', className)}
    >
      {enlarged && onCloseEnlarge && (
        <div className="ks-dec-modal__bar">
          <button type="button" className="ks-dec-modal__back" onClick={onCloseEnlarge}>
            <HugeiconsIcon icon={ArrowLeft01Icon} size={14} strokeWidth={1.9} aria-hidden />
            <span>{backLabel ?? t('decision.backToThread')}</span>
          </button>
        </div>
      )}

      <div className="ks-dec__body">
        <div className="ks-dec__head">
          <div className="ks-dec__head-main">
            {interactive && !hideHeaderStatus && (
              <div className="ks-dec__verdict">
                <span className="ks-dec__verdict-dot" aria-hidden />
                <span>{t('decision.waitingLabel')}</span>
              </div>
            )}
            <div className="ks-dec__title-row">
              <h3 className="ks-dec__title" data-search-body="">
                {shown.title}
              </h3>
              {entry.version > 1 && (
                <div
                  className="ks-dec__version-nav"
                  role="group"
                  aria-label={t('decision.versions')}
                >
                  {versions.map((v) => (
                    <button
                      key={v.version}
                      type="button"
                      className="ks-dec__version-btn"
                      aria-pressed={viewingVersion === v.version}
                      onClick={() => setViewingVersion(v.version)}
                    >
                      v{v.version}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {!enlarged && shown.context && (
              <div className="ks-dec__context" data-search-body="">
                <Markdown markdown={shown.context} className="markdown-compact" />
              </div>
            )}
          </div>
          {!enlarged && onEnlarge && settledEnlargeable && (
            <button
              type="button"
              className="ks-dec__icon-btn"
              title={t('decision.enlarge')}
              aria-label={t('decision.enlarge')}
              onClick={onEnlarge}
            >
              <HugeiconsIcon icon={ArrowExpand01Icon} size={15} strokeWidth={1.9} aria-hidden />
            </button>
          )}
        </div>

        {viewingOld && (
          <div className="ks-dec__history-banner">
            <span>{t('decision.viewingEarlier', { version: shown.version })}</span>
            <button
              type="button"
              className="ks-dec__btn ks-dec__btn--sm"
              onClick={() => setViewingVersion(entry.version)}
            >
              {t('decision.backToLatest', { version: entry.version })}
            </button>
          </div>
        )}

        {shown.status === 'answered' && shown.answer ? (
          <>
            <div
              className="ks-dec__result"
              data-tone={shown.answer.kind === 'pick' ? 'ok' : 'neutral'}
            >
              <HugeiconsIcon
                icon={
                  shown.answer.kind === 'pick'
                    ? CheckmarkCircle02Icon
                    : shown.answer.kind === 'revise'
                      ? RefreshIcon
                      : CancelCircleIcon
                }
                size={18}
                strokeWidth={1.9}
                className="ks-dec__result-icon"
                aria-hidden
              />
              <div className="ks-dec__result-text">
                <b>{answeredSummaryText(t, shown.answer, shown.options)}</b>
                <small>
                  {shown.answer.pendingDispatch
                    ? t('decision.undoGraceHint')
                    : shown.answer.device
                      ? t('decision.answeredOnDevice', { device: shown.answer.device.name })
                      : t('decision.sentBackToSession')}
                </small>
              </div>
              {!viewingOld && (
                <button
                  type="button"
                  className="ks-dec__btn ks-dec__btn--sm"
                  disabled={away || answering !== null}
                  onClick={() => void handleUndo()}
                >
                  <HugeiconsIcon icon={Undo02Icon} size={13} strokeWidth={1.9} aria-hidden />
                  <span>{t('decision.undo')}</span>
                </button>
              )}
            </div>
            {enlarged && shown.options.length > 0 ? (
              <DecisionCompareStage
                sessionId={sessionId}
                options={shown.options}
                mode={mode}
                onModeChange={setMode}
                selectedId={displaySelectedId}
                onSelect={setSelectedId}
                enlarged
                onEnlarge={onCloseEnlarge}
                onOpenArtifact={handleOpenArtifact}
                readOnly
              />
            ) : (
              pickedOption && (
                <div className="ks-dec__picked-preview">
                  <DecisionPreviewMedia sessionId={sessionId} option={pickedOption} />
                </div>
              )
            )}
          </>
        ) : shown.status === 'withdrawn' || shown.status === 'expired' ? (
          <>
            <div className="ks-dec__result" data-tone="neutral">
              <HugeiconsIcon
                icon={CancelCircleIcon}
                size={18}
                strokeWidth={1.9}
                className="ks-dec__result-icon"
                aria-hidden
              />
              <div className="ks-dec__result-text">
                <b>
                  {shown.status === 'withdrawn' ? t('decision.withdrawn') : t('decision.expired')}
                </b>
              </div>
            </div>
            {enlarged && shown.options.length > 0 && (
              <DecisionCompareStage
                sessionId={sessionId}
                options={shown.options}
                mode={mode}
                onModeChange={setMode}
                selectedId={displaySelectedId}
                onSelect={setSelectedId}
                enlarged
                onEnlarge={onCloseEnlarge}
                onOpenArtifact={handleOpenArtifact}
                readOnly
              />
            )}
          </>
        ) : (
          <>
            <DecisionCompareStage
              sessionId={sessionId}
              options={shown.options}
              mode={mode}
              onModeChange={setMode}
              selectedId={selectedId}
              onSelect={setSelectedId}
              enlarged={enlarged}
              onEnlarge={enlarged ? onCloseEnlarge : onEnlarge}
              onOpenArtifact={handleOpenArtifact}
              readOnly={!interactive}
            />

            {showOptionsList && (
              <div
                ref={glideOptions}
                className="ks-dec__opts"
                role="radiogroup"
                aria-label={shown.title}
              >
                {shown.options.map((opt, index) => {
                  const picked = selectedId === opt.id
                  const heading = decisionOptionHeading(opt, shown.options)
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={picked}
                      data-picked={picked}
                      data-answer-option={index + 1}
                      className="ks-dec__opt"
                      disabled={!interactive}
                      onClick={() => interactive && setSelectedId(opt.id)}
                    >
                      <span className="ks-dec__radio" data-on={picked} aria-hidden />
                      <span className="ks-dec__thumb">
                        <DecisionPreviewMedia sessionId={sessionId} option={opt} />
                      </span>
                      <span className="ks-dec__opt-text">
                        <span className="ks-dec__opt-head">
                          <span className="ks-dec__opt-label">{heading}</span>
                          {opt.recommended && (
                            <span className="ks-dec__rec">{t('decision.recommended')}</span>
                          )}
                        </span>
                        <span className="ks-dec__opt-summary">{opt.summary}</span>
                        {picked && (
                          <span className="ks-dec__opt-then">
                            <HugeiconsIcon
                              icon={ArrowMoveDownRightIcon}
                              size={12}
                              strokeWidth={1.9}
                              aria-hidden
                            />
                            <span>{t('decision.ifPicked', { then: opt.then })}</span>
                          </span>
                        )}
                      </span>
                      <span className="ks-dec__key" aria-hidden>
                        {index + 1}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </>
        )}

        {error && (
          <p role="alert" className="ks-dec__error">
            {error}
          </p>
        )}
      </div>

      {interactive && (
        <footer className="ks-dec__foot">
          <input
            ref={noteInputRef}
            type="text"
            className="ks-dec__note"
            data-missing={noteMissing}
            autoComplete="off"
            value={note}
            placeholder={
              noteMissing
                ? t('decision.reviseNotePlaceholder')
                : t('decision.notePlaceholder', { agent: agentName })
            }
            aria-label={t('decision.noteLabel')}
            onChange={(event) => {
              setNote(event.target.value)
              if (noteMissing && event.target.value.trim()) setNoteMissing(false)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.key === 'Escape') {
                event.stopPropagation()
                event.currentTarget.blur()
                return
              }
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault()
                void submitAnswer('pick')
              }
            }}
          />
          <div className="ks-dec__actions">
            <button
              type="button"
              className="ks-dec__btn"
              disabled={away || answering !== null}
              onClick={() => void submitAnswer('none')}
            >
              {t('decision.noneOfThese')}
            </button>
            <button
              type="button"
              className="ks-dec__btn"
              disabled={away || answering !== null}
              onClick={() => void submitAnswer('revise')}
            >
              {t('decision.askAnotherVersion')}
            </button>
            <span className="ks-dec__gap" />
            <span className="ks-dec__after">{t('decision.sentBackToSession')}</span>
            <button
              type="button"
              className="ks-dec__btn ks-dec__btn--primary"
              data-answer-enter=""
              disabled={away || answering !== null || !selectedOption}
              onClick={() => void submitAnswer('pick')}
            >
              <span>{primaryPickLabel(t, selectedOption, shown.options)}</span>
              <kbd className="ks-dec__kbd">{modKey}</kbd>
            </button>
          </div>
        </footer>
      )}
    </div>
  )
}

/**
 * Compact thread card for a `decision` entry:
 * - While waiting: shows title, a row of thumbnails (selected outlined), "Enlarge to compare", and
 *   "Pick A and go". Enlarging opens the full comparison modal (and routes to Overview once wired).
 * - Once answered/withdrawn/expired: folds into one line with thumbnail, summary, and Undo.
 */
export const DecisionThreadCard = memo(function DecisionThreadCard({
  sessionId,
  entryId,
  agentName,
  onEnlarge,
}: {
  sessionId: string
  entryId: string
  agentName: string
  /** Optional external enlarge hook (e.g. Overview Inbox enlarged view). */
  onEnlarge?: (entry: DecisionEntry) => void
}) {
  const { t } = useTranslation('session')
  const entry = useThreadsStore((s) => {
    const raw = s.replicas[sessionId]?.state?.byId[entryId]
    return raw?.kind === 'decision' ? raw : undefined
  })
  const { answering, error, away, send } = useAnswering(sessionId)

  const storedSelection = useStoredDecisionSelection(sessionId, entryId)
  const [expandedSettled, setExpandedSettled] = useState(false)

  if (!entry) return null

  const selectedId = resolveDecisionSelectedId(storedSelection, entry.version, entry.options)
  const setSelectedId = (id: string) => selectDecisionOption(sessionId, entry.id, entry.version, id)

  const currentLabel = t('decision.currentShort')
  const selectedOption = entry.options.find((o) => o.id === selectedId) ?? null

  const openEnlarged = () => {
    if (onEnlarge) {
      onEnlarge(entry)
      return
    }
    openInboxRequest(sessionId, entry.id, true)
  }

  const pickNow = async () => {
    if (!selectedOption || away || answering !== null || entry.status !== 'waiting') return
    await send('pick', async () => {
      await host('decisions.answer', {
        sessionId,
        entryId: entry.id,
        kind: 'pick',
        optionId: selectedOption.id,
      })
    })
  }

  const undoNow = async () => {
    if (away || answering !== null || entry.status !== 'answered') return
    await send('undo', async () => {
      await host('decisions.undo', { sessionId, entryId: entry.id })
    })
  }

  if (entry.status !== 'waiting') {
    const picked =
      entry.answer?.kind === 'pick'
        ? (entry.options.find((o) => o.id === entry.answer?.optionId) ?? null)
        : null
    const summary =
      entry.status === 'answered' && entry.answer
        ? answeredSummaryText(t, entry.answer, entry.options)
        : entry.status === 'withdrawn'
          ? t('decision.withdrawn')
          : t('decision.expired')

    return (
      <div className="ks-dec-settled" data-entry-id={entry.id}>
        <div className="ks-dec-settled__row">
          <button
            type="button"
            className="ks-dec-settled__toggle"
            aria-expanded={expandedSettled}
            onClick={() => setExpandedSettled((open) => !open)}
          >
            <HugeiconsIcon
              icon={expandedSettled ? ArrowDown01Icon : ArrowRight01Icon}
              size={13}
              strokeWidth={1.9}
              aria-hidden
            />
            {picked ? (
              <span className="ks-dec-settled__thumb">
                <DecisionPreviewMedia sessionId={sessionId} option={picked} />
              </span>
            ) : (
              <HugeiconsIcon
                icon={
                  entry.answer?.kind === 'revise'
                    ? RefreshIcon
                    : entry.status === 'answered'
                      ? CheckmarkCircle02Icon
                      : CancelCircleIcon
                }
                size={14}
                strokeWidth={1.9}
                aria-hidden
              />
            )}
            <span className="ks-dec-settled__summary" data-search-body="">
              {summary}
            </span>
            {entry.version > 1 && <span className="ks-dec__version">v{entry.version}</span>}
            {entry.answer?.device && (
              <span className="ks-dec-settled__device">· {entry.answer.device.name}</span>
            )}
          </button>
          {entry.status === 'answered' && (
            <button
              type="button"
              className="ks-dec__btn ks-dec__btn--sm"
              disabled={away || answering !== null}
              onClick={() => void undoNow()}
            >
              <HugeiconsIcon icon={Undo02Icon} size={12} strokeWidth={1.9} aria-hidden />
              <span>{t('decision.undo')}</span>
            </button>
          )}
        </div>
        {expandedSettled && (
          <div className="ks-dec-settled__detail">
            <DecisionFullCard
              sessionId={sessionId}
              entry={entry}
              agentName={agentName}
              onEnlarge={openEnlarged}
            />
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="ks-dec-thread" data-entry-id={entry.id}>
      <div className="ks-dec-thread__head">
        <span className="ks-dec__verdict-dot" aria-hidden />
        <h4 className="ks-dec-thread__title" data-search-body="">
          {entry.title}
        </h4>
        {entry.version > 1 && (
          <button
            type="button"
            className="ks-dec__version"
            title={t('decision.viewHistory')}
            onClick={openEnlarged}
          >
            v{entry.version}
          </button>
        )}
      </div>

      <div className="ks-dec-thread__thumbs" data-cols={entry.options.length}>
        {entry.options.map((opt, index) => {
          const picked = selectedId === opt.id
          const short = optionShortTag(opt, entry.options, currentLabel)
          return (
            <button
              key={opt.id}
              type="button"
              className="ks-dec-thread__thumb-card"
              data-picked={picked}
              data-answer-option={index + 1}
              onClick={() => {
                setSelectedId(opt.id)
                openEnlarged()
              }}
            >
              <span className="ks-dec-thread__thumb-img">
                <DecisionPreviewMedia sessionId={sessionId} option={opt} />
              </span>
              <span className="ks-dec-thread__thumb-label">
                <span>{short}</span>
                {opt.recommended && (
                  <span className="ks-dec__rec">{t('decision.recommended')}</span>
                )}
              </span>
            </button>
          )
        })}
      </div>

      {selectedOption && (
        <p className="ks-dec-thread__then">
          {t('decision.ifPicked', { then: selectedOption.then })}
        </p>
      )}

      {error && (
        <p role="alert" className="ks-dec__error">
          {error}
        </p>
      )}

      <div className="ks-dec-thread__foot">
        <button type="button" className="ks-dec__btn ks-dec__btn--sm" onClick={openEnlarged}>
          {t('decision.enlargeToCompare')}
        </button>
        <span className="ks-dec__gap" />
        <button
          type="button"
          className="ks-dec__btn ks-dec__btn--sm ks-dec__btn--primary"
          data-answer-enter=""
          disabled={away || answering !== null || !selectedOption}
          onClick={() => void pickNow()}
        >
          {primaryPickLabel(t, selectedOption, entry.options)}
        </button>
      </div>
    </div>
  )
})
