import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { Alert02Icon, Download01Icon, SourceCodeIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { CodeBlock } from 'streamdown'
import { useDark } from '@renderer/hooks/use-dark'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { useNearView } from '@renderer/features/session/media/near-view'
import { FIT_MARGIN } from '@renderer/features/session/media/zoom'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'
import { TurnDots } from '../turn-dots'
import {
  BlockAction,
  BlockCopy,
  BlockFrame,
  BlockPicture,
  BlockSpacer,
  PreviewSourceSwitch,
} from './block-frame'
import {
  measurePictureRoom,
  MIN_DIAGRAM_SCALE,
  pictureRoom,
  subscribePictureRoom,
} from './picture-layout'
import { CodeBody } from './code-body'
import type { BlockProps } from './code-frame'
import { downloadText } from './download'
import {
  getCachedMermaidPicture,
  getMermaidThemeSnapshot,
  invalidateMermaidThemeSnapshot,
  mermaidCacheKey,
  refreshMermaidThemeSnapshot,
  requestMermaidPicture,
  type MermaidPicture,
  type MermaidRenderResult,
} from './mermaid-render'
import { openPicture } from './open-picture'

let themeStyleVersion = 0
const themeStyleListeners = new Set<() => void>()
let stopThemeStyleWatch: (() => void) | null = null

function subscribeThemeStyle(listener: () => void): () => void {
  themeStyleListeners.add(listener)
  stopThemeStyleWatch ??= onThemeStyleChange(() => {
    themeStyleVersion += 1
    invalidateMermaidThemeSnapshot()
    for (const notify of [...themeStyleListeners]) notify()
  })
  return () => {
    themeStyleListeners.delete(listener)
    if (themeStyleListeners.size === 0 && stopThemeStyleWatch) {
      stopThemeStyleWatch()
      stopThemeStyleWatch = null
    }
  }
}

function getThemeStyleVersion(): number {
  return themeStyleVersion
}

/**
 * A Mermaid diagram, laid out by Kettu to fit the text it stands in, in its own 8-hue palette
 * (Mermaid draws the kinds Kettu does not), and drawn again when the theme or that width changes,
 * with its source a click away. Rendered SVGs live in a bounded module-level LRU cache so switching back
 * to a session paints immediately without re-running Mermaid.
 */
export default function MermaidBlock(props: BlockProps) {
  const { code, isIncomplete } = props
  const { t, i18n } = useTranslation('session')
  const locale = i18n.language
  const dark = useDark()
  const theme = useThemesStore((s) => s.shown)
  const themeRevision = useThemesStore((s) => s.revision)
  const fonts = useSettingsStore((s) => s.settings.appearance.fonts)
  const styleVersion = useSyncExternalStore(
    subscribeThemeStyle,
    getThemeStyleVersion,
    getThemeStyleVersion,
  )
  const styleKey = `${themeRevision}:${styleVersion}`
  const uid = useId()
  const hostRef = useRef<HTMLDivElement>(null)
  const [source, setSource] = useState(false)
  const [peekSource, setPeekSource] = useState(false)
  const [roomState, setRoomState] = useState<{ measured: boolean; room: number | undefined }>({
    measured: false,
    room: undefined,
  })
  const [settled, setSettled] = useState<{ key: string; result: MermaidRenderResult } | null>(null)
  const [last, setLast] = useState<{
    code: string
    themeKey: string
    picture: MermaidPicture
  } | null>(null)

  const room = roomState.room
  const snapshot = getMermaidThemeSnapshot(dark, theme, fonts, styleKey)
  const place = useMemo(() => ({ room, locale }), [room, locale])
  const cacheKey = mermaidCacheKey(code, snapshot.themeKey, place)
  const cached = isIncomplete ? undefined : getCachedMermaidPicture(code, snapshot.themeKey, place)
  const exactDrawn: MermaidRenderResult | null =
    cached ?? (settled?.key === cacheKey ? settled.result : null)
  // The layout shown last, just drawn or from the cache, stays until the one for a new width is
  // ready, so dragging the window edge never flashes the loading placeholder.
  if (exactDrawn && !('error' in exactDrawn) && last?.picture !== exactDrawn) {
    setLast({ code, themeKey: snapshot.themeKey, picture: exactDrawn })
  }
  const stalePicture =
    last && last.code === code && last.themeKey === snapshot.themeKey ? last.picture : null
  const drawn: MermaidRenderResult | null = exactDrawn ?? stalePicture
  const hasDrawn = drawn !== null

  useLayoutEffect(() => {
    const el = hostRef.current
    if (!el) return
    const currentRoom = measurePictureRoom(el)
    setRoomState((prev) =>
      prev.measured && prev.room === currentRoom ? prev : { measured: true, room: currentRoom },
    )
    return subscribePictureRoom(el, (nextRoom) => {
      setRoomState((prev) =>
        prev.measured && prev.room === nextRoom ? prev : { measured: true, room: nextRoom },
      )
    })
  }, [isIncomplete, source, peekSource, hasDrawn])

  const hasObserver = typeof IntersectionObserver === 'function'
  const near = useNearView(hostRef, !isIncomplete && !exactDrawn && hasObserver)
  const shouldRender = !isIncomplete && !exactDrawn && roomState.measured && (!hasObserver || near)

  useEffect(() => {
    if (!shouldRender) return
    let current = true

    // Re-read computed tokens in case appearance styles settled after render.
    const live = refreshMermaidThemeSnapshot(dark, theme, fonts, styleKey)
    const liveCacheKey = mermaidCacheKey(code, live.themeKey, place)

    const handle = requestMermaidPicture({
      code,
      themeKey: live.themeKey,
      variables: live.variables,
      place,
    })
    void handle.promise.then((result) => {
      if (!current) return
      setSettled({ key: liveCacheKey, result })
    })
    return () => {
      current = false
      handle.cancel()
    }
  }, [shouldRender, code, snapshot.themeKey, dark, theme, fonts, styleKey, place])

  if (isIncomplete || !drawn) {
    if (!peekSource) {
      return (
        <div ref={hostRef} data-block-frame="" className="block-drawing">
          <TurnDots phase="working" />
          <span>{t('block.drawingDiagram')}</span>
          <button
            type="button"
            className="block-drawing-toggle"
            onClick={() => setPeekSource(true)}
          >
            {t('block.showSource')}
          </button>
        </div>
      )
    }
    return (
      <BlockFrame
        ref={hostRef}
        header={
          <>
            <TurnDots phase="working" />
            <span className="block-frame-lang">mermaid</span>
            <BlockSpacer />
            <button
              type="button"
              className="block-drawing-toggle"
              onClick={() => setPeekSource(false)}
            >
              {t('block.hideSource')}
            </button>
            <div className="block-frame-tools">
              <BlockCopy text={code} label={t('block.copy')} />
            </div>
          </>
        }
      >
        <CodeBlock code={code} language="mermaid" isIncomplete={isIncomplete} lineNumbers />
      </BlockFrame>
    )
  }

  const failed = 'error' in drawn
  const download = !failed && (
    <BlockAction
      label={t('block.download')}
      onClick={() => downloadText(drawn.xml, 'diagram.svg', 'image/svg+xml')}
    >
      <HugeiconsIcon icon={Download01Icon} strokeWidth={1.9} aria-hidden />
    </BlockAction>
  )
  if (!failed && !source) {
    const key = `diagram:${uid}`
    // Opened larger it is laid out again for the window rather than blown up. One that cannot be
    // drawn again opens as it stands.
    const openLarger = async (from: HTMLElement): Promise<void> => {
      const { themeKey, variables } = snapshot
      const whole = { room: pictureRoom(window.innerWidth - 2 * FIT_MARGIN), locale }
      const drawnAgain = await requestMermaidPicture({ code, themeKey, variables, place: whole })
        .promise
      const { xml, viewXml } = 'error' in drawnAgain ? drawn : drawnAgain
      const name = t('block.diagram')
      openPicture({ key, xml: viewXml ?? xml, name, alt: name, from })
    }
    return (
      <div ref={hostRef} className="block-picture-host">
        <BlockPicture
          src={drawn.url}
          width={drawn.width}
          naturalWidth={drawn.width}
          minScale={MIN_DIAGRAM_SCALE}
          alt={t('block.diagram')}
          data-viewer-key={key}
          open={{
            label: t('media.openLarger'),
            onOpen: (from) => void openLarger(from),
          }}
          actions={
            <>
              <BlockAction label={t('block.source')} onClick={() => setSource(true)}>
                <HugeiconsIcon icon={SourceCodeIcon} strokeWidth={1.9} aria-hidden />
              </BlockAction>
              <BlockCopy text={code} label={t('block.copy')} />
              {download}
            </>
          }
        />
      </div>
    )
  }
  if (failed && !peekSource) {
    return (
      <div ref={hostRef} data-block-frame="" className="block-diagram-error">
        <HugeiconsIcon icon={Alert02Icon} strokeWidth={1.9} aria-hidden />
        <span className="block-diagram-error-text" title={drawn.error || undefined}>
          {t('block.diagramFailed')}
        </span>
        <button type="button" className="block-drawing-toggle" onClick={() => setPeekSource(true)}>
          {t('block.showSource')}
        </button>
        <BlockCopy text={code} label={t('block.copy')} />
      </div>
    )
  }
  return (
    <BlockFrame
      ref={hostRef}
      header={
        <>
          <span className="block-frame-lang">mermaid</span>
          <span className="block-frame-name">{t('block.diagram')}</span>
          <BlockSpacer />
          {!failed ? (
            <PreviewSourceSwitch
              source={source}
              onChange={setSource}
              labels={{
                group: t('block.view'),
                preview: t('block.preview'),
                source: t('block.source'),
              }}
            />
          ) : (
            <button
              type="button"
              className="block-drawing-toggle"
              onClick={() => setPeekSource(false)}
            >
              {t('block.hideSource')}
            </button>
          )}
          <div className="block-frame-tools">
            {download}
            <BlockCopy text={code} label={t('block.copy')} />
          </div>
        </>
      }
    >
      <CodeBody code={code} language="mermaid" />
      {failed && (
        <p className="block-frame-error">
          {t('block.diagramFailed')}
          {drawn.error && ` ${drawn.error}`}
        </p>
      )}
    </BlockFrame>
  )
}
