import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowExpand01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowShrink01Icon,
  Layers01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  decisionOptionHeading,
  type DecisionCompareMode,
  type DecisionOption,
  type DecisionOptionPreview,
} from '@shared/decision'
import { GENUI_SANDBOX_CSP } from '@shared/genui'
import { host } from '@renderer/lib/host'
import { useStoredImage } from '../media/stored-image'
import { optionShortTag } from './helpers'

function wrapSandboxedHtml(html: string): string {
  const csp =
    `<meta http-equiv="Content-Security-Policy" content="${GENUI_SANDBOX_CSP}">` +
    '<style>:root{color-scheme:light}html,body{margin:0;padding:0;background:Canvas;color:CanvasText;font-family:-apple-system,BlinkMacSystemFont,"Inter","PingFang SC",sans-serif;overflow:hidden}*,*::before,*::after{box-sizing:border-box}</style>'
  if (/<head[\s>]/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>${csp}`)
  }
  if (/<html[\s>]/i.test(html)) {
    return html.replace(/<html([^>]*)>/i, `<html$1><head>${csp}</head>`)
  }
  return `<!doctype html><html><head><meta charset="utf-8">${csp}</head><body>${html}</body></html>`
}

function useHtmlPreviewText(sessionId: string, htmlBlob: string | null): string | null {
  const key = htmlBlob ? `${sessionId}:${htmlBlob}` : null
  const [loaded, setLoaded] = useState<{ key: string; text: string | null } | null>(null)
  useEffect(() => {
    if (!key || !htmlBlob) return
    let cancelled = false
    host('sessions.blob', { sessionId, hash: htmlBlob })
      .then(({ bytes }) => {
        if (cancelled) return
        setLoaded({ key, text: new TextDecoder('utf-8').decode(bytes) })
      })
      .catch(() => {
        if (!cancelled) setLoaded({ key, text: null })
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, htmlBlob, key])
  return key && loaded?.key === key ? loaded.text : null
}

function useIsolatedHtmlFrame(html: string | null): { url: string | null; srcDoc: string | undefined } {
  const desktopGenUi = typeof window !== 'undefined' ? (window.kettu?.genui ?? null) : null
  const isDesktop = typeof window !== 'undefined' && window.kettu?.client === 'desktop'
  const useIsolated = desktopGenUi !== null || isDesktop
  const [opened, setOpened] = useState<{ html: string; url: string } | null>(null)

  const doc = useMemo(() => (html ? wrapSandboxedHtml(html) : null), [html])

  useEffect(() => {
    if (!useIsolated || !desktopGenUi || !doc) return
    let active = true
    let createdUrl: string | null = null
    desktopGenUi
      .openFrame(doc)
      .then((url) => {
        if (!active) {
          void desktopGenUi.closeFrame(url).catch(() => {})
          return
        }
        createdUrl = url
        setOpened({ html: doc, url })
      })
      .catch(() => {})
    return () => {
      active = false
      if (createdUrl) void desktopGenUi.closeFrame(createdUrl).catch(() => {})
    }
  }, [desktopGenUi, doc, useIsolated])

  if (!doc) return { url: null, srcDoc: undefined }
  if (useIsolated) {
    return { url: opened?.html === doc ? opened.url : null, srcDoc: undefined }
  }
  return { url: null, srcDoc: doc }
}

function useArtifactFrameThumb(
  preview: DecisionOptionPreview,
  enabled: boolean,
): string | null {
  const artifactId = preview.kind === 'artifact' ? preview.artifactId : undefined
  const version = preview.kind === 'artifact' ? preview.artifactVersion : undefined
  const frame = preview.kind === 'artifact' ? preview.frame : undefined
  const key = enabled && artifactId && version && frame ? `${artifactId}:${version}:${frame}` : null
  const [loaded, setLoaded] = useState<{ key: string; src: string | null } | null>(null)

  useEffect(() => {
    if (!key || !artifactId || !version || !frame) return
    const api = typeof window !== 'undefined' ? window.kettu?.artifacts : undefined
    if (!api?.partThumbnail) return
    let cancelled = false
    api
      .partThumbnail(artifactId, version, { frame })
      .then((url) => {
        if (!cancelled) setLoaded({ key, src: url })
      })
      .catch(() => {
        if (!cancelled) setLoaded({ key, src: null })
      })
    return () => {
      cancelled = true
    }
  }, [artifactId, frame, key, version])

  return key && loaded?.key === key ? loaded.src : null
}

/**
 * Renders one option's visual preview: prefers its copied session image/PNG blob, falling back to
 * an artifact frame thumbnail or a sandboxed HTML iframe when running without an offscreen PNG.
 */
export const DecisionPreviewMedia = memo(function DecisionPreviewMedia({
  sessionId,
  option,
  nativeTopLeft = false,
  nativeWidth,
}: {
  sessionId: string
  option: DecisionOption
  /** Aligns image at native size from top-left for pixel-accurate swipe comparison. */
  nativeTopLeft?: boolean
  /** Shared reference width (px) across both swipe layers so proportions match identically. */
  nativeWidth?: number
}) {
  const { t } = useTranslation('session')
  const { preview } = option
  const imageHash =
    preview.kind === 'image'
      ? (preview.blob ?? null)
      : (preview.pngBlob ?? null)
  const stored = useStoredImage(sessionId, imageHash, Boolean(imageHash))
  const needsArtifactFallback = preview.kind === 'artifact' && !imageHash
  const artifactThumb = useArtifactFrameThumb(preview, needsArtifactFallback)
  const needsHtmlFallback = preview.kind === 'html' && !imageHash
  const htmlText = useHtmlPreviewText(sessionId, needsHtmlFallback ? (preview.htmlBlob ?? null) : null)
  const htmlFrame = useIsolatedHtmlFrame(htmlText)

  const imgSrc = stored.state === 'ready' ? stored.url : artifactThumb
  if (imgSrc) {
    const style = nativeTopLeft
      ? {
          width: nativeWidth ? `${nativeWidth}px` : preview.width ? `${preview.width}px` : '100%',
          height: 'auto',
        }
      : undefined
    return <img src={imgSrc} alt={option.label} draggable={false} style={style} />
  }

  if (needsHtmlFallback && (htmlFrame.url || htmlFrame.srcDoc)) {
    const style = nativeTopLeft
      ? {
          width: nativeWidth ? `${nativeWidth}px` : '100%',
          height: '100%',
        }
      : undefined
    return (
      <iframe
        className="ks-dec__html-iframe"
        title={option.label}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        src={htmlFrame.url ?? undefined}
        srcDoc={htmlFrame.url ? undefined : htmlFrame.srcDoc}
        style={style}
      />
    )
  }

  return (
    <div className="ks-dec__media-empty">
      {stored.state === 'failed'
        ? t('decision.previewUnavailable')
        : t('decision.previewLoading')}
    </div>
  )
})

export interface DecisionCompareStageProps {
  sessionId: string
  options: readonly DecisionOption[]
  mode: DecisionCompareMode
  onModeChange: (mode: DecisionCompareMode) => void
  selectedId: string | null
  onSelect: (optionId: string) => void
  enlarged?: boolean
  onEnlarge?: () => void
  onOpenArtifact?: (artifactId: string, frame: string) => void
  readOnly?: boolean
}

export function DecisionCompareStage({
  sessionId,
  options,
  mode,
  onModeChange,
  selectedId,
  onSelect,
  enlarged = false,
  onEnlarge,
  onOpenArtifact,
  readOnly = false,
}: DecisionCompareStageProps) {
  const { t } = useTranslation('session')
  const currentLabel = t('decision.currentShort')

  const currentOpt = useMemo(
    () => options.find((o) => o.role === 'current') ?? null,
    [options],
  )

  // Swipe pair indices: derived from selectedId unless the user manually picked a pair for it.
  const [pairOverride, setPairOverride] = useState<{
    forSelectedId: string | null
    pair: [number, number]
  } | null>(null)
  const [pairMenuOpen, setPairMenuOpen] = useState(false)
  const [swipePct, setSwipePct] = useState(50)
  const [peekingCurrent, setPeekingCurrent] = useState(false)
  const swipeBoxRef = useRef<HTMLDivElement>(null)
  const pairWrapRef = useRef<HTMLDivElement>(null)

  const pair: [number, number] = (() => {
    const maxIdx = Math.max(0, options.length - 1)
    if (pairOverride && pairOverride.forSelectedId === selectedId) {
      return [Math.min(pairOverride.pair[0], maxIdx), Math.min(pairOverride.pair[1], maxIdx)]
    }
    const rightIdx = selectedId ? options.findIndex((o) => o.id === selectedId) : 1
    const r = rightIdx > 0 ? rightIdx : Math.min(1, maxIdx)
    return [0, r]
  })()

  // Close compare-pair dropdown on outside click or Escape.
  useEffect(() => {
    if (!pairMenuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (!pairWrapRef.current?.contains(event.target as Node)) setPairMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPairMenuOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [pairMenuOpen])

  // Hold Space in Flip mode to peek at the current state while focus is not in an input.
  useEffect(() => {
    if (mode !== 'flip' || !currentOpt) return
    const isTyping = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false
      return (
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable
      )
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || isTyping(event.target)) return
      event.preventDefault()
      setPeekingCurrent(true)
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') setPeekingCurrent(false)
    }
    const onBlur = () => setPeekingCurrent(false)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
      setPeekingCurrent(false)
    }
  }, [currentOpt, mode])

  const isPeeking = mode === 'flip' && Boolean(currentOpt) && peekingCurrent
  const leftOpt = options[Math.min(pair[0], options.length - 1)] ?? options[0]!
  const rightOpt = options[Math.min(pair[1], options.length - 1)] ?? options[options.length - 1]!

  const artifactTarget = (() => {
    const selected = options.find((o) => o.id === selectedId)
    if (selected?.preview.kind === 'artifact' && selected.preview.artifactId && selected.preview.frame) {
      return { artifactId: selected.preview.artifactId, frame: selected.preview.frame }
    }
    for (const opt of options) {
      if (opt.preview.kind === 'artifact' && opt.preview.artifactId && opt.preview.frame) {
        return { artifactId: opt.preview.artifactId, frame: opt.preview.frame }
      }
    }
    return null
  })()

  const allPairs = useMemo(() => {
    const list: [number, number][] = []
    for (let i = 0; i < options.length; i++) {
      for (let j = i + 1; j < options.length; j++) {
        list.push([i, j])
      }
    }
    return list
  }, [options.length])

  const updateSwipeFromClientX = (clientX: number) => {
    const rect = swipeBoxRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    const pct = ((clientX - rect.left) / rect.width) * 100
    setSwipePct(Math.max(4, Math.min(96, pct)))
  }

  const onSwipePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId)
    updateSwipeFromClientX(event.clientX)
  }

  const onSwipePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    updateSwipeFromClientX(event.clientX)
  }

  const onSwipeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 1 : 5
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      setSwipePct((p) => Math.max(4, p - step))
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      setSwipePct((p) => Math.min(96, p + step))
    }
  }

  const swipeRefWidth = useMemo(() => {
    const wL = leftOpt.preview.width
    const wR = rightOpt.preview.width
    if (wL && wR) return Math.min(wL, wR)
    return wL ?? wR ?? undefined
  }, [leftOpt.preview.width, rightOpt.preview.width])

  const flipOption =
    isPeeking && currentOpt ? currentOpt : (options.find((o) => o.id === selectedId) ?? options[0]!)

  return (
    <>
      <div className="ks-dec__cbar">
        <div
          className="ks-dec__seg"
          role="group"
          aria-label={t('decision.compareModes')}
        >
          {(['swipe', 'side', 'flip'] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => onModeChange(m)}
            >
              {t(`decision.mode.${m}`)}
            </button>
          ))}
        </div>

        {mode === 'swipe' && options.length >= 3 && (
          <div className="ks-dec__pair-wrap" ref={pairWrapRef}>
            <button
              type="button"
              className="ks-dec__pair"
              aria-expanded={pairMenuOpen}
              onClick={() => setPairMenuOpen((open) => !open)}
            >
              <span>
                {optionShortTag(leftOpt, options, currentLabel)} ↔{' '}
                {optionShortTag(rightOpt, options, currentLabel)}
              </span>
              <HugeiconsIcon icon={ArrowDown01Icon} size={13} strokeWidth={1.9} aria-hidden />
            </button>
            {pairMenuOpen && (
              <div className="ks-dec__pair-menu" role="menu">
                {allPairs.map(([i, j]) => {
                  const a = options[i]!
                  const b = options[j]!
                  const active = pair[0] === i && pair[1] === j
                  return (
                    <button
                      key={`${a.id}:${b.id}`}
                      type="button"
                      role="menuitem"
                      className="ks-dec__pair-item"
                      data-active={active}
                      onClick={() => {
                        setPairOverride({ forSelectedId: selectedId, pair: [i, j] })
                        setPairMenuOpen(false)
                      }}
                    >
                      <span>
                        {optionShortTag(a, options, currentLabel)} ↔{' '}
                        {optionShortTag(b, options, currentLabel)}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}

        <span className="ks-dec__gap" />

        {artifactTarget && onOpenArtifact && (
          <button
            type="button"
            className="ks-dec__icon-btn"
            title={t('decision.openInArtifact')}
            aria-label={t('decision.openInArtifact')}
            onClick={() => onOpenArtifact(artifactTarget.artifactId, artifactTarget.frame)}
          >
            <HugeiconsIcon icon={Layers01Icon} size={15} strokeWidth={1.9} aria-hidden />
          </button>
        )}

        {onEnlarge && (
          <button
            type="button"
            className="ks-dec__icon-btn"
            title={enlarged ? t('decision.exitEnlarge') : t('decision.enlarge')}
            aria-label={enlarged ? t('decision.exitEnlarge') : t('decision.enlarge')}
            onClick={onEnlarge}
          >
            <HugeiconsIcon
              icon={enlarged ? ArrowShrink01Icon : ArrowExpand01Icon}
              size={15}
              strokeWidth={1.9}
              aria-hidden
            />
          </button>
        )}
      </div>

      {mode === 'swipe' && (
        <div
          ref={swipeBoxRef}
          className={`ks-dec__swipe ${enlarged ? 'ks-dec__swipe--tall' : ''}`}
          role="slider"
          tabIndex={0}
          aria-label={t('decision.swipeSlider')}
          aria-valuemin={4}
          aria-valuemax={96}
          aria-valuenow={Math.round(swipePct)}
          onPointerDown={onSwipePointerDown}
          onPointerMove={onSwipePointerMove}
          onKeyDown={onSwipeKeyDown}
        >
          <div className="ks-dec__swipe-layer">
            <DecisionPreviewMedia
              sessionId={sessionId}
              option={leftOpt}
              nativeTopLeft
              nativeWidth={swipeRefWidth}
            />
          </div>
          <div
            className="ks-dec__swipe-layer"
            style={{ clipPath: `inset(0 0 0 ${swipePct}%)` }}
          >
            <DecisionPreviewMedia
              sessionId={sessionId}
              option={rightOpt}
              nativeTopLeft
              nativeWidth={swipeRefWidth}
            />
          </div>
          <span className="ks-dec__swipe-tag" data-side="l">
            {optionShortTag(leftOpt, options, currentLabel)}
          </span>
          <span className="ks-dec__swipe-tag" data-side="r">
            {optionShortTag(rightOpt, options, currentLabel)}
          </span>
          <span className="ks-dec__swipe-bar" style={{ left: `${swipePct}%` }}>
            <span className="ks-dec__swipe-knob" aria-hidden>
              <HugeiconsIcon icon={ArrowLeft01Icon} size={11} strokeWidth={1.9} />
              <HugeiconsIcon icon={ArrowRight01Icon} size={11} strokeWidth={1.9} />
            </span>
          </span>
        </div>
      )}

      {mode === 'side' && (
        <div className="ks-dec__side" data-cols={options.length}>
          {options.map((opt, index) => {
            const picked = selectedId === opt.id
            const heading = decisionOptionHeading(opt, options)
            return (
              <button
                key={opt.id}
                type="button"
                className="ks-dec__col"
                data-picked={picked}
                disabled={readOnly}
                onClick={() => !readOnly && onSelect(opt.id)}
              >
                <div className={`ks-dec__col-media ${enlarged ? 'ks-dec__col-media--tall' : ''}`}>
                  <DecisionPreviewMedia sessionId={sessionId} option={opt} />
                </div>
                {enlarged ? (
                  <div className="ks-dec__col-meta">
                    <span className="ks-dec__radio" data-on={picked} aria-hidden />
                    <div className="ks-dec__col-meta-text">
                      <div className="ks-dec__opt-head">
                        <b>{heading}</b>
                        {opt.recommended && (
                          <span className="ks-dec__rec">{t('decision.recommended')}</span>
                        )}
                      </div>
                      <small>{opt.summary}</small>
                      {picked && (
                        <small className="ks-dec__opt-then">
                          {t('decision.ifPicked', { then: opt.then })}
                        </small>
                      )}
                    </div>
                    <span className="ks-dec__key" aria-hidden>
                      {index + 1}
                    </span>
                  </div>
                ) : (
                  <div className="ks-dec__col-cap">
                    <span>{optionShortTag(opt, options, currentLabel)}</span>
                    {opt.recommended && (
                      <span className="ks-dec__rec">{t('decision.recommended')}</span>
                    )}
                  </div>
                )}
              </button>
            )
          })}
        </div>
      )}

      {mode === 'flip' && (
        <div className={`ks-dec__flip ${enlarged ? 'ks-dec__flip--tall' : ''}`}>
          <DecisionPreviewMedia sessionId={sessionId} option={flipOption} />
          {isPeeking && currentOpt && (
            <span className="ks-dec__flip-peek">{t('decision.peekingCurrent')}</span>
          )}
          <div className="ks-dec__flip-tabs" role="tablist" aria-label={t('decision.flipTabs')}>
            {options.map((opt, index) => {
              const active = flipOption.id === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-pressed={active}
                  aria-selected={active}
                  onClick={() => !readOnly && onSelect(opt.id)}
                >
                  {index + 1} {optionShortTag(opt, options, currentLabel)}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </>
  )
}
