// A plugin's own page in the window: a frame on an origin of its own, with no network and nothing
// of the window in reach, whose one way out is messages with the plugin's script.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { SANDBOX_FRAME_PATHS } from '@shared/artifact-policy'
import { PLUGIN_FRAME_ALLOW, PLUGIN_FRAME_SANDBOX } from '@shared/plugin-frame/policy'
import type { FrameTheme } from '@shared/plugin-frame/protocol'
import type { PluginViewError, PluginViewErrorCode, PluginViewPlace } from '@shared/plugin-views'
import { Button } from '@renderer/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import { useThreadExpandPrefs } from '@renderer/features/session/entries/use-opened'
import { Glyph } from '@renderer/features/shell/glyph'
import { readFrameTheme, THEME_COLOR_TOKENS } from '@renderer/lib/frame-theme'
import { watchFrameTheme } from '@renderer/lib/watch-frame-theme'
import { errorMessage, type HostRequest } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { connectFrame, type FrameLink, type FrameStop } from '@renderer/lib/plugin-frame/connect'
import { frameDocument } from '@renderer/lib/plugin-frame/document'
import { keepFocus } from '@renderer/lib/plugin-frame/keep-focus'
import { onFrameTold } from '@renderer/lib/plugin-frame/told'
import { usePluginSurfaces } from '@renderer/stores/plugin-surfaces'
import { useSettingsStore } from '@renderer/stores/settings'
import { languageText, surfaceTitle } from './plugin-text'
import { PluginTile } from './plugin-tile'
import type { ViewEntry } from './use-plugin-view'

const TOKENS = [
  ...THEME_COLOR_TOKENS,
  '--text-placeholder',
  '--font-sans',
  '--font-mono',
  '--radius-sm',
  '--radius-md',
  '--radius-lg',
  '--ui-scale',
]
/** The most and the least a page that says its own height gets, in pixels. */
const LEAST_PX = 80
const MOST_PX = 1_200

/** What went wrong with the script itself, which has the same words in every view. */
const OF_THE_SCRIPT = new Set<PluginViewErrorCode>([
  'disabled',
  'crashed',
  'timeout',
  'unavailable',
])

const frameTheme = (): FrameTheme => readFrameTheme(TOKENS)

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export interface PluginFrameProps {
  html: string
  request: HostRequest
  hostId: string | null
  pluginId: string
  entry: ViewEntry
  place: PluginViewPlace
  /** The frame is as high as its page rather than the space it is in. */
  fit: boolean
}

/** Whose page it is, said by Kettu above the frame, where the page cannot reach. */
export function PageMaker({ hostId, pluginId }: { hostId: string | null; pluginId: string }) {
  const { t, i18n } = useTranslation('plugin-views')
  const surface = usePluginSurfaces(hostId).plugins.find((item) => item.pluginId === pluginId)
  const plugin = surface ? surfaceTitle(surface, i18n.language) : pluginId
  return (
    <span className="kpv-by">
      <PluginTile name={surface?.name ?? pluginId} icon={surface?.icon ?? null} size={14} />
      <span>{t('custom.by', { plugin })}</span>
    </span>
  )
}

export function PluginFrame(props: PluginFrameProps) {
  const { t } = useTranslation('plugin-views')
  const [stopped, setStopped] = useState<FrameStop | null>(null)
  const [round, setRound] = useState(0)
  const reload = () => {
    setStopped(null)
    setRound((n) => n + 1)
  }
  if (stopped === null) {
    return <OpenFrame key={round} {...props} onStop={setStopped} onReload={reload} />
  }
  return (
    <Empty className="kpv-state" role="alert">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Glyph icon={Alert02Icon} size={20} />
        </EmptyMedia>
        <EmptyTitle>{t(`custom.stopped.${stopped}`)}</EmptyTitle>
        <EmptyDescription>{t(`custom.stoppedText.${stopped}`)}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" size="sm" onClick={reload}>
          {t('custom.reload')}
        </Button>
      </EmptyContent>
    </Empty>
  )
}

function OpenFrame({
  html: page,
  request,
  hostId,
  pluginId,
  entry,
  place,
  fit,
  onStop,
  onReload,
}: PluginFrameProps & { onStop: (why: FrameStop) => void; onReload: () => void }) {
  const { t, i18n } = useTranslation('plugin-views')
  const { language } = i18n
  const frame = useRef<HTMLIFrameElement>(null)
  const link = useRef<FrameLink>(null)
  const [id] = useState(randomId)
  const [live, setLive] = useState(false)
  const [height, setHeight] = useState(LEAST_PX)
  const [trouble, setTrouble] = useState<PluginViewError | null>(null)
  const requestRef = useRef(request)
  const stopRef = useRef(onStop)
  useEffect(() => {
    requestRef.current = request
    stopRef.current = onStop
  })

  // As it was opened: another view or place is another page, so nothing below ever runs twice.
  const [target] = useState(() => ({
    frame: id,
    pluginId,
    viewId: entry.view,
    params: entry.params,
    ...place,
  }))
  /** The page is known to the host once this resolves; what it says waits for that. */
  const opened = useRef<Promise<void>>(null)
  const open = useCallback(() => {
    opened.current = requestRef.current('plugins.frameOpen', target)
    opened.current.catch(() => {})
  }, [target])

  // The host forgets the page when the connection to it ends, and reads its plugins again once
  // there is a new one, which is when the page is told of again.
  const surfaces = usePluginSurfaces(hostId)
  const known = useRef(surfaces)
  const surface = surfaces.plugins.find((item) => item.pluginId === pluginId)
  const decl = surface?.views.find((item) => item.id === entry.view)
  useEffect(() => {
    if (known.current === surfaces) return
    known.current = surfaces
    if (opened.current) open()
  }, [open, surfaces])
  useEffect(
    () => () => void requestRef.current('plugins.frameClose', { frame: id }).catch(() => {}),
    [id],
  )

  const modelLine = useSettingsStore((s) => s.settings.appearance.modelLine)
  const indicators = useSettingsStore((s) => s.settings.usage.indicators)
  const tokenUnit = useSettingsStore((s) => s.settings.usage.tokenUnit)
  const limits = useSettingsStore((s) => s.settings.usage.limits)
  const { thoughtExpand, autoExpandTools, autoExpandDepth } = useThreadExpandPrefs()
  const composer = useMemo(
    () => ({
      modelLine: {
        order: [...modelLine.order],
        hidden: [...modelLine.hidden],
        source: modelLine.source,
      },
      indicators: [...indicators],
      tokenUnit,
      limits,
      thread: { thoughtExpand, autoExpandTools, autoExpandDepth },
    }),
    [modelLine, indicators, tokenUnit, limits, thoughtExpand, autoExpandTools, autoExpandDepth],
  )
  const [theme] = useState(frameTheme)
  const [html] = useState(() =>
    frameDocument(page, {
      view: entry.view,
      params: entry.params,
      locale: language,
      composer,
      theme,
      fit,
    }),
  )
  // The desktop app gives the document an address of its own, which the frame starts at: a frame
  // that starts anywhere else costs the window its access. A web client has an empty document.
  const bridge = window.kettu?.genui ?? null
  const [url, setUrl] = useState<string | null>(null)
  const src = bridge ? url : `${SANDBOX_FRAME_PATHS.plugin}#${id}`
  useEffect(() => {
    if (!bridge) return
    let closed = false
    let given: string | null = null
    const close = (address: string): void => void bridge.closeFrame(address).catch(() => {})
    bridge.openPluginFrame(html).then(
      (address) => {
        if (closed) return close(address)
        given = address
        setUrl(address)
      },
      () => closed || stopRef.current('failed'),
    )
    return () => {
      closed = true
      if (given !== null) close(given)
    }
  }, [bridge, html])

  // Before the frame can say anything, so nothing it says is missed.
  useLayoutEffect(() => {
    const element = frame.current
    if (!element) return
    const say = async (message: string, clicked: boolean): Promise<void> => {
      const ask = async () => {
        const opening = opened.current
        try {
          await opening
        } catch {
          // Only this request may have failed, so it is made once more, by the first that needs it.
          if (opened.current === opening) open()
          await opened.current
        }
        const locale = currentLocale()
        const said = { frame: id, message, locale, ...(clicked ? { clicked } : {}) } as const
        return requestRef.current('plugins.frameSay', said)
      }
      let result = await ask()
      if (!result.ok && result.error.code === 'not_found') {
        open()
        result = await ask()
      }
      setTrouble(result.ok ? null : result.error)
    }
    const focus = keepFocus(element, () => {
      connected.close()
      stopRef.current('focus')
    })
    const connected = connectFrame(element, bridge ? null : { nonce: id, html }, {
      live: () => {
        open()
        setLive(true)
      },
      stopped: (why) => stopRef.current(why),
      said: (said) => {
        switch (said.t) {
          case 'message': {
            // The browser tells the window of a click or a key in the frame; the page cannot.
            const active = navigator.userActivation?.isActive === true
            const clicked = active && document.activeElement === element && focus.given()
            void say(said.json, clicked).catch((error: unknown) =>
              setTrouble({ code: 'request_failed', detail: errorMessage(error) }),
            )
            return
          }
          case 'pressed':
            return focus.pressed()
          case 'height':
            return setHeight(Math.min(MOST_PX, Math.max(LEAST_PX, said.px)))
          case 'log':
            void requestRef
              .current('plugins.frameLog', { frame: id, text: said.text })
              .catch(() => {})
        }
      },
    })
    link.current = connected
    const stopTold = onFrameTold(id, (json) => connected.tell({ t: 'message', json }))
    let last = JSON.stringify(theme)
    const stopTheme = watchFrameTheme(() => {
      const next = frameTheme()
      const text = JSON.stringify(next)
      if (text === last) return
      last = text
      connected.tell({ t: 'theme', theme: next })
    })
    return () => {
      connected.close()
      stopTold()
      focus.stop()
      stopTheme()
    }
  }, [bridge, src, html, theme, id, open])

  const composerKey = useMemo(() => JSON.stringify(composer), [composer])
  const sent = useRef(composerKey)
  useEffect(() => {
    if (!live || sent.current === composerKey) return
    sent.current = composerKey
    link.current?.tell({ t: 'composer', composer })
  }, [live, composer, composerKey])

  const told = useRef(language)
  useEffect(() => {
    if (!live || told.current === language) return
    told.current = language
    link.current?.tell({ t: 'locale', locale: language })
  }, [live, language])

  return (
    <>
      {trouble && (
        <p className="kpv-stale" role="status">
          <Glyph icon={Alert02Icon} size={14} />
          <span>
            {OF_THE_SCRIPT.has(trouble.code) ? t(`error.${trouble.code}`) : t('custom.noAnswer')}
            {trouble.detail && <span className="font-mono text-xs"> {trouble.detail}</span>}
          </span>
          <button type="button" className="focus-ring" onClick={onReload}>
            {t('custom.reload')}
          </button>
        </p>
      )}
      {src !== null && (
        <iframe
          ref={frame}
          src={src}
          className="kpv-frame"
          title={t('custom.frame', {
            view: (decl && languageText(decl.title, language)) || entry.view,
            plugin: surface ? surfaceTitle(surface, language) : pluginId,
          })}
          sandbox={PLUGIN_FRAME_SANDBOX}
          allow={PLUGIN_FRAME_ALLOW}
          referrerPolicy="no-referrer"
          data-live={live || undefined}
          data-fit={fit || undefined}
          {...(fit ? { style: { height } } : {})}
        />
      )}
    </>
  )
}
