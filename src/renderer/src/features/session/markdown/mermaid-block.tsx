import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Alert02Icon, Download01Icon, SourceCodeIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { CodeBlock } from 'streamdown'
import { useDark } from '@renderer/hooks/use-dark'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { useNearView } from '@renderer/features/session/media/near-view'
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
import { measurePictureRoom, subscribePictureRoom } from './picture-layout'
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
 * A Mermaid diagram, drawn by Kettu's own layout and 8-hue semantic palette (with Mermaid
 * fallback for pie/gantt/mindmap/etc.) and redrawn when the theme or pane width changes, with its
 * source a click away. Rendered SVGs live in a bounded module-level LRU cache so switching back
 * to a session paints immediately without re-running Mermaid.
 */
export default function MermaidBlock(props: BlockProps) {
  const { code, isIncomplete } = props
  const { t } = useTranslation('session')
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
  const [settled, setSettled] = useState<{
    key: string
    code: string
    themeKey: string
    result: MermaidRenderResult
  } | null>(null)

  const room = roomState.room
  const snapshot = getMermaidThemeSnapshot(dark, theme, fonts, styleKey)
  const cacheKey = mermaidCacheKey(code, snapshot.themeKey, room)
  const cached = isIncomplete ? undefined : getCachedMermaidPicture(code, snapshot.themeKey, room)
  const exactDrawn: MermaidRenderResult | null =
    cached ?? (settled?.key === cacheKey ? settled.result : null)
  // Keep showing the previous layout of the exact same diagram/theme during a narrow/wide resize
  // reflow so dragging the window edge never flashes the loading placeholder.
  const stalePicture: MermaidPicture | null =
    !exactDrawn &&
    settled &&
    settled.code === code &&
    settled.themeKey === snapshot.themeKey &&
    !('error' in settled.result)
      ? settled.result
      : null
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
    const liveCacheKey = mermaidCacheKey(code, live.themeKey, room)

    const handle = requestMermaidPicture({
      code,
      themeKey: live.themeKey,
      variables: live.variables,
      room,
    })
    void handle.promise.then((result) => {
      if (!current) return
      setSettled({ key: liveCacheKey, code, themeKey: live.themeKey, result })
    })
    return () => {
      current = false
      handle.cancel()
    }
  }, [shouldRender, code, snapshot.themeKey, dark, theme, fonts, styleKey, room])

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
    return (
      <div ref={hostRef} className="block-picture-host">
        <BlockPicture
          src={drawn.url}
          width={drawn.width}
          naturalWidth={drawn.width}
          alt={t('block.diagram')}
          data-viewer-key={key}
          open={{
            label: t('media.openLarger'),
            onOpen: (from) =>
              openPicture({
                key,
                xml: drawn.viewXml ?? drawn.xml,
                name: t('block.diagram'),
                alt: t('block.diagram'),
                from,
              }),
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
