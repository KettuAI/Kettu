import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react'
import {
  Alert02Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Copy01Icon,
  Download01Icon,
  FolderOpenIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { mediaKindOfName, type CarriedMedia } from '@shared/media'
import { Dialog, DialogPortal, DialogTitle } from '@renderer/components/ui/dialog'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { isLocallyOpenablePath } from '@renderer/features/files/wsl-local'
import { PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { bytes as formatBytes, fileUrlPath, relativePath } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import {
  fileManagerName,
  formatShortcut,
  hasCaptionButtons,
  hostPlatform,
  isMod,
  isWeb,
} from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { selectDraft, useAttachmentsStore } from '@renderer/stores/attachments'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  closedViewer,
  closeViewer,
  useViewerStore,
  type ViewerRequest,
} from '@renderer/stores/viewer'
import { openAttachmentPath } from '../attachments/open-attachment'
import { BackgroundDots } from '../turn-dots'
import { base64Bytes } from './carried'
import { openMedia, peekMedia, subscribeMedia, type OpenMediaOptions } from './grants'
import { handleZoomKeys, type PictureControls } from './picture-zoom'
import { showFileAction } from './show-file'
import { placeOf } from './viewer-motion'
import { draftItems, threadItems, viewerProbeOrder, type ViewerItem } from './viewer-items'
import { StageItem, type ItemView, type Shown } from './viewer-stage'
import { ZoomControls } from './zoom-controls'
import type { Size } from './zoom'

/** What an item's source came to: shown, or left out of the viewer. */
type Source =
  | { state: 'loading' }
  | { state: 'gone' } // not found, not allowed, not media, or a sound
  | { state: 'failed'; message: string }
  | {
      state: 'ready'
      kind: 'image' | 'video'
      src: string
      mimeType: string
      size: number | null
      /** A file's media URL, for the actions main takes on it. */
      url: string | null
      /** Bytes read for an attachment, kept for copy and save. */
      bytes: Uint8Array | null
    }

// Main decodes these natively when it copies a picture; on desktop SVG also goes straight to main
// for offscreen rasterization so SVGs with `<foreignObject>` never taint an OffscreenCanvas.
const MAIN_DECODES = new Set(['image/png', 'image/jpeg'])
const ACTION_DONE_MS = 1800
const COPY_BUSY_DELAY_MS = 120
const NOTICE_DONE_MS = 2500
/** Caps background viewer probing so long remote threads stay well below host stream limits. */
const MAX_VIEWER_PROBE_CONCURRENCY = 4

function isSvgMimeType(mimeType: string): boolean {
  return (mimeType.split(';')[0] ?? '').trim().toLowerCase() === 'image/svg+xml'
}

function isCanvasTaintError(error: unknown): boolean {
  if (error instanceof DOMException) return error.name === 'SecurityError'
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'SecurityError'
  )
}

type ActionFeedback = 'idle' | 'busy' | 'done'

/** What the last action came to, said over the stage: a copy/save confirmation, or a failure. */
interface Notice {
  id: number
  tone: 'done' | 'failed'
  text: string
  /** What the system said of a failure. */
  detail?: string
}

/** A file name's stem and its extension, which stays whole when the name is cut short. */
function nameParts(name: string): [string, string] {
  const dot = name.lastIndexOf('.')
  return dot > 0 && name.length - dot <= 8 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
}

/** The media viewer: one for the window, open while a request is. */
export function MediaViewer() {
  const request = useViewerStore((s) => s.request)
  const closing = useViewerStore((s) => s.closing)
  return (
    <Dialog
      open={request !== null}
      trackHistory={false}
      onOpenChange={(open, details) => {
        if (!open) {
          // 视频处于 HTML 全屏时，首次按 Esc 仅退出视频全屏，不连带关闭媒体查看器。
          if (details?.reason === 'escape-key' && document.fullscreenElement) {
            details.cancel()
            return
          }
          closeViewer()
        }
      }}
    >
      {request && <ViewerLayer key={request.item.key} request={request} closing={closing} />}
    </Dialog>
  )
}

function base64Size(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.floor((data.length * 3) / 4) - padding
}

/**
 * A picture drawn again as PNG, at `size` or its own pixels: a file by its media URL, which answers
 * CORS so the canvas stays readable, or carried bytes. A new image that never showed draws its
 * first frame, so an animation copies as it starts.
 */
async function drawnAsPng(source: string | Blob, size: Size | null): Promise<Uint8Array> {
  const src = typeof source === 'string' ? source : URL.createObjectURL(source)
  try {
    const image = new Image()
    image.crossOrigin = 'anonymous'
    image.src = src
    await image.decode()
    const width = Math.max(1, Math.round(size?.width ?? image.naturalWidth))
    const height = Math.max(1, Math.round(size?.height ?? image.naturalHeight))
    const canvas = new OffscreenCanvas(width, height)
    canvas.getContext('2d')!.drawImage(image, 0, 0, width, height)
    const blob = await canvas.convertToBlob({ type: 'image/png' })
    return new Uint8Array(await blob.arrayBuffer())
  } finally {
    if (typeof source !== 'string') URL.revokeObjectURL(src)
  }
}

function sourceFromResult(result: Awaited<ReturnType<typeof openMedia>>): Source {
  if (result.kind !== 'granted') return { state: 'gone' }
  const { grant } = result
  // A file too large to show is saved from its place in the thread instead; a document never is.
  if (grant.kind === 'audio' || grant.kind === 'document' || grant.tooLarge) {
    return { state: 'gone' }
  }
  return {
    state: 'ready',
    kind: grant.kind,
    src: grant.url,
    mimeType: grant.mimeType,
    size: grant.size,
    url: grant.url,
    bytes: null,
  }
}

async function fileSource(
  path: string,
  request: ViewerRequest,
  options: boolean | OpenMediaOptions,
): Promise<Source> {
  const { projectPath, sessionId } = request
  if (!projectPath || !sessionId) return { state: 'gone' }
  return sourceFromResult(await openMedia(projectPath, path, sessionId, options))
}

/**
 * The viewer over the window: the bar with the item's name and what is done with its file, and the
 * stage with the item and, under it, the steps and the zoom. It holds the session's images and
 * videos in thread order and the draft's images after them.
 */
function ViewerLayer({ request, closing }: { request: ViewerRequest; closing: boolean }) {
  const { t } = useTranslation(['session', 'common'])
  const reduceMotion = useReducedMotionConfig()
  const thread = useThreadsStore((s) =>
    request.sessionId ? (s.replicas[request.sessionId]?.state ?? null) : null,
  )
  const draft = useAttachmentsStore(selectDraft(request.draft ?? ''))
  const all = useMemo(() => {
    const items = [
      ...(thread ? threadItems(thread, request.projectPath) : []),
      ...(request.draft ? draftItems(request.draft, draft) : []),
    ]
    return items.some((item) => item.key === request.item.key) ? items : [...items, request.item]
  }, [thread, draft, request])

  const [sources, setSources] = useState(() => new Map<string, Source>())
  const mounted = useRef(true)
  const asked = useRef(new Set<string>())
  const retried = useRef(new Set<string>())
  const urls = useRef<string[]>([])
  const setSource = useCallback((key: string, source: Source) => {
    setSources((map) => new Map(map).set(key, source))
  }, [])
  const sourceOf = useCallback(
    (item: ViewerItem): Source => {
      if (item.source.kind === 'grant') {
        const failed = sources.get(item.key)
        if (failed) return failed
        const { grant } = item.source
        if (grant.kind === 'audio' || grant.kind === 'document' || grant.tooLarge) {
          return { state: 'gone' }
        }
        return {
          state: 'ready',
          kind: grant.kind,
          src: grant.url,
          mimeType: grant.mimeType,
          size: grant.size,
          url: grant.url,
          bytes: null,
        }
      }
      if (item.source.kind !== 'bytes') return sources.get(item.key) ?? { state: 'loading' }
      // Carried bytes are ready at once; only a failure to play them is kept.
      const failed = sources.get(item.key)
      if (failed) return failed
      const { media, mimeType, data } = item.source
      return {
        state: 'ready',
        kind: media,
        src: `data:${mimeType};base64,${data}`,
        mimeType,
        size: base64Size(data),
        url: null,
        bytes: null,
      }
    },
    [sources],
  )

  const [currentAt, setCurrent] = useState(request.item)
  const [direction, setDirection] = useState(1)
  const [stepped, setStepped] = useState(false)
  const shown = useMemo(
    () => all.filter((item) => item.key === currentAt.key || sourceOf(item).state !== 'gone'),
    [all, currentAt.key, sourceOf],
  )
  const index = shown.findIndex((item) => item.key === currentAt.key)
  const item = shown[index] ?? currentAt
  const source = sourceOf(item)

  // Every file the thread names asks for its grant so the count leaves out what cannot show,
  // starting with the opened item and probing outward with bounded concurrency so large remote
  // threads never saturate the host's media read limit.
  useEffect(() => {
    let cancelled = false
    const ordered = viewerProbeOrder(all, request.item.key)
    const queue: ViewerItem[] = []
    const { projectPath, sessionId } = request

    for (const each of ordered) {
      if (each.source.kind !== 'file' || asked.current.has(each.key)) continue
      if (each.key === request.item.key) {
        asked.current.add(each.key)
        void fileSource(each.source.path, request, { revalidate: true, priority: 'high' }).then(
          (found) => {
            if (mounted.current) setSource(each.key, found)
          },
          (error: unknown) => {
            if (mounted.current) {
              setSource(each.key, { state: 'failed', message: errorMessage(error) })
            }
          },
        )
        continue
      }
      if (projectPath && sessionId) {
        const cached = peekMedia(projectPath, each.source.path, sessionId)
        if (cached) {
          asked.current.add(each.key)
          setSource(each.key, sourceFromResult(cached))
          continue
        }
      }
      queue.push(each)
    }

    if (queue.length === 0) return

    let cursor = 0
    const worker = async () => {
      while (!cancelled && cursor < queue.length) {
        const next = queue[cursor++]!
        if (next.source.kind !== 'file' || asked.current.has(next.key)) continue
        asked.current.add(next.key)
        try {
          const found = await fileSource(next.source.path, request, false)
          if (mounted.current) setSource(next.key, found)
        } catch (error: unknown) {
          if (mounted.current) {
            setSource(next.key, { state: 'failed', message: errorMessage(error) })
          }
        }
      }
    }
    const workers = Math.min(MAX_VIEWER_PROBE_CONCURRENCY, queue.length)
    for (let i = 0; i < workers; i++) void worker()

    return () => {
      cancelled = true
    }
  }, [all, request, setSource])

  // Revalidate when stepping to another file item, and stay subscribed to live grant updates.
  const currentItemKey = item.key
  const currentFilePath = item.source.kind === 'file' ? item.source.path : null
  useEffect(() => {
    const { projectPath, sessionId } = request
    if (!projectPath || !sessionId || currentFilePath === null) return
    let active = true
    const applySource = (next: Source) => {
      if (!active) return
      setSources((map) => {
        const prev = map.get(currentItemKey)
        if (
          prev?.state === 'ready' &&
          next.state === 'ready' &&
          prev.src === next.src &&
          prev.size === next.size
        ) {
          return map
        }
        return new Map(map).set(currentItemKey, next)
      })
    }
    const unsubscribe = subscribeMedia(projectPath, currentFilePath, sessionId, (result) => {
      applySource(sourceFromResult(result))
    })
    if (stepped) {
      void fileSource(currentFilePath, request, { revalidate: true, priority: 'high' }).then(
        applySource,
        (error: unknown) => {
          if (!active) return
          setSources((map) =>
            map.has(currentItemKey)
              ? map
              : new Map(map).set(currentItemKey, {
                  state: 'failed',
                  message: errorMessage(error),
                }),
          )
        },
      )
    }
    return () => {
      active = false
      unsubscribe()
    }
  }, [currentItemKey, currentFilePath, request, setSource, stepped])

  // An attachment's bytes, and a stored picture's, are read as it comes near: the item shown and
  // those beside it.
  useEffect(() => {
    for (const each of [shown[index], shown[index + 1], shown[index - 1]]) {
      if (!each || asked.current.has(each.key)) continue
      const { source } = each
      if (source.kind !== 'attachment' && source.kind !== 'stored') continue
      asked.current.add(each.key)
      const hash = source.kind === 'stored' ? source.hash : source.attachment.blob
      const read =
        hash && request.sessionId
          ? host('sessions.blob', { sessionId: request.sessionId, hash })
          : source.kind === 'attachment'
            ? host('attachments.read', { id: source.attachment.id })
            : Promise.reject(new Error('The picture has no session to read it from'))
      read.then(
        ({ mimeType, bytes }) => {
          const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }))
          urls.current.push(url)
          setSource(each.key, {
            state: 'ready',
            kind: 'image',
            src: url,
            mimeType,
            size: bytes.byteLength,
            url: null,
            bytes: new Uint8Array(bytes),
          })
        },
        (error: unknown) => setSource(each.key, { state: 'failed', message: errorMessage(error) }),
      )
    }
  }, [shown, index, request, setSource])

  useEffect(
    () => () => {
      for (const url of urls.current) URL.revokeObjectURL(url)
    },
    [],
  )

  // The stage's size, which the picture fits. The popup mounts after the layer's first render,
  // so the stage is observed once it is there.
  const stage = useRef<HTMLDivElement | null>(null)
  const [stageSize, setStageSize] = useState<Size>({ width: 0, height: 0 })
  const observeStage = useCallback((el: HTMLDivElement | null) => {
    stage.current = el
    if (!el) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setStageSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      stage.current = null
    }
  }, [])

  const [view, setView] = useState<ItemView>({ pixels: null, zoom: null })
  const viewing = useRef(item.key)
  useLayoutEffect(() => {
    viewing.current = item.key
  })
  const onView = useCallback((key: string, next: ItemView) => {
    if (key === viewing.current) setView(next)
  }, [])
  const controls = useRef(new Map<string, PictureControls>())
  const onControls = useCallback((key: string, handle: PictureControls | null) => {
    if (handle) controls.current.set(key, handle)
    else controls.current.delete(key)
  }, [])
  // The shown picture's own, looked up as a button or key is pressed.
  const picture = useMemo<PictureControls>(
    () => ({
      zoomBy: (direction) => controls.current.get(item.key)?.zoomBy(direction),
      fit: () => controls.current.get(item.key)?.fit(),
      actual: () => controls.current.get(item.key)?.actual(),
      toggle: () => controls.current.get(item.key)?.toggle(),
    }),
    [item.key],
  )

  // A clip takes over its inline player's moment and state, and hands them back.
  const player = useRef<{ viewer: HTMLVideoElement; inline: HTMLVideoElement | null } | null>(null)
  const takeOver = (key: string, viewer: HTMLVideoElement) => {
    if (key !== viewing.current) return
    const inline = placeOf(key)?.querySelector('video') ?? null
    player.current = { viewer, inline }
    if (!inline) return
    viewer.currentTime = inline.currentTime
    const playing = !inline.paused
    inline.pause()
    if (playing) void viewer.play().catch(() => {})
  }
  const handBack = (playOn: boolean) => {
    const held = player.current
    player.current = null
    if (!held) return
    const playing = !held.viewer.paused
    held.viewer.pause()
    if (!held.inline) return
    held.inline.currentTime = held.viewer.currentTime
    if (playOn && playing) void held.inline.play().catch(() => {})
  }
  useEffect(() => {
    if (closing) handBack(true)
  }, [closing])

  const [notice, setNotice] = useState<Notice | null>(null)
  const noticeTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const noticeSeq = useRef(0)
  const [copyFeedback, setCopyFeedback] = useState<ActionFeedback>('idle')
  const [copyTick, setCopyTick] = useState(0)
  const copyRunning = useRef(false)
  const copySeq = useRef(0)
  const copyBusyTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const [saveFeedback, setSaveFeedback] = useState<ActionFeedback>('idle')
  const [saveTick, setSaveTick] = useState(0)
  const saveRunning = useRef(false)
  const saveSeq = useRef(0)
  const savedTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearTimeout(copyBusyTimer.current)
      clearTimeout(copiedTimer.current)
      clearTimeout(savedTimer.current)
      clearTimeout(noticeTimer.current)
    }
  }, [])
  const say = (next: Omit<Notice, 'id'> | null) => {
    clearTimeout(noticeTimer.current)
    if (!next) {
      setNotice(null)
      return
    }
    const id = ++noticeSeq.current
    setNotice({ id, ...next })
    if (next.tone === 'done') {
      noticeTimer.current = setTimeout(() => {
        if (mounted.current && noticeSeq.current === id) setNotice(null)
      }, NOTICE_DONE_MS)
    }
  }

  const resetActionFeedback = () => {
    copySeq.current += 1
    saveSeq.current += 1
    copyRunning.current = false
    saveRunning.current = false
    clearTimeout(copyBusyTimer.current)
    clearTimeout(copiedTimer.current)
    clearTimeout(savedTimer.current)
    setCopyFeedback('idle')
    setSaveFeedback('idle')
  }

  const stepTo = (at: number) => {
    const next = shown[Math.max(0, Math.min(shown.length - 1, at))]
    if (!next || next.key === item.key || closing) return
    handBack(false)
    setDirection(at > index ? 1 : -1)
    setStepped(true)
    setCurrent(next)
    setView({ pixels: null, zoom: null })
    say(null)
    resetActionFeedback()
  }

  const ready = source.state === 'ready' ? source : null
  const isPicture = ready?.kind === 'image'
  const name =
    item.name ??
    (item.source.kind === 'bytes' && item.source.media === 'video'
      ? t('media.video')
      : t('viewer.image'))

  // Copy and save take a file by its media URL and carried media by its bytes.
  const carried = (): CarriedMedia => {
    const bytes =
      ready?.bytes ?? (item.source.kind === 'bytes' ? base64Bytes(item.source.data) : null)
    if (!ready || !bytes) throw new Error('The picture is not here yet')
    return { bytes, mimeType: ready.mimeType, name }
  }
  const run = (failure: string, action: () => Promise<unknown>) => {
    say(null)
    action().catch((e: unknown) => say({ tone: 'failed', text: failure, detail: errorMessage(e) }))
  }
  const copy = () => {
    if (!ready || !isPicture || copyRunning.current) return
    const key = item.key
    const seq = ++copySeq.current
    copyRunning.current = true
    setNotice((prev) => (prev?.tone === 'failed' ? null : prev))
    clearTimeout(copiedTimer.current)
    clearTimeout(copyBusyTimer.current)
    // Delay the busy dots briefly so fast local copies switch straight to the check without flicker.
    copyBusyTimer.current = setTimeout(() => {
      if (mounted.current && copySeq.current === seq && viewing.current === key) {
        say(null)
        setCopyFeedback('busy')
      }
    }, COPY_BUSY_DELAY_MS)
    void (async () => {
      try {
        const media = ready.url ?? carried()
        const isSvg = isSvgMimeType(ready.mimeType)
        // An SVG at the size the viewer fits it to; any other picture at its own pixels.
        const fitted =
          isSvg && view.pixels && view.zoom
            ? {
                width: Math.max(1, Math.round(view.pixels.width * view.zoom.fit)),
                height: Math.max(1, Math.round(view.pixels.height * view.zoom.fit)),
              }
            : null
        const mimeType = (ready.mimeType.split(';')[0] ?? '').trim().toLowerCase()
        if (mimeType === 'image/png' || (!isWeb && (MAIN_DECODES.has(mimeType) || isSvg))) {
          await window.kettu.media.copyImage(media, fitted ? { size: fitted } : undefined)
        } else {
          const source =
            typeof media === 'string'
              ? media
              : new Blob([new Uint8Array(media.bytes)], { type: media.mimeType })
          try {
            await window.kettu.media.copyImage({
              bytes: await drawnAsPng(source, fitted),
              mimeType: 'image/png',
              name,
            })
          } catch (error: unknown) {
            if (!isCanvasTaintError(error) || (isWeb && !isSvg)) throw error
            await window.kettu.media.copyImage(media, fitted ? { size: fitted } : undefined)
          }
        }
        if (!mounted.current || copySeq.current !== seq || viewing.current !== key) return
        setCopyFeedback('done')
        setCopyTick((n) => n + 1)
        say({ tone: 'done', text: t('viewer.copiedToClipboard') })
        copiedTimer.current = setTimeout(() => {
          if (mounted.current && copySeq.current === seq) setCopyFeedback('idle')
        }, ACTION_DONE_MS)
      } catch (e: unknown) {
        if (!mounted.current || copySeq.current !== seq || viewing.current !== key) return
        setCopyFeedback('idle')
        say({ tone: 'failed', text: t('viewer.copyFailed'), detail: errorMessage(e) })
      } finally {
        clearTimeout(copyBusyTimer.current)
        if (copySeq.current === seq) copyRunning.current = false
      }
    })()
  }
  const save = () => {
    if (!ready || saveRunning.current) return
    const key = item.key
    const seq = ++saveSeq.current
    saveRunning.current = true
    say(null)
    clearTimeout(savedTimer.current)
    setSaveFeedback('busy')
    void (async () => {
      try {
        // False when the save dialog was cancelled, which needs no word.
        const saved = await window.kettu.media.saveAs(ready.url ?? carried())
        if (!mounted.current || saveSeq.current !== seq || viewing.current !== key) return
        if (saved) {
          setSaveFeedback('done')
          setSaveTick((n) => n + 1)
          say({ tone: 'done', text: t('viewer.saved') })
          savedTimer.current = setTimeout(() => {
            if (mounted.current && saveSeq.current === seq) setSaveFeedback('idle')
          }, ACTION_DONE_MS)
        } else {
          setSaveFeedback('idle')
        }
      } catch (e: unknown) {
        if (!mounted.current || saveSeq.current !== seq || viewing.current !== key) return
        setSaveFeedback('idle')
        say({ tone: 'failed', text: t('viewer.saveFailed'), detail: errorMessage(e) })
      } finally {
        if (saveSeq.current === seq) saveRunning.current = false
      }
    })()
  }

  // A project file opens in the Files pane, which the viewer then uncovers; any other file shows
  // in the file manager. Carried media has no file.
  const showFile = (() => {
    if (item.source.kind === 'file') {
      return ready?.url ? showFileAction(item.source.path, request.projectPath, ready.url) : null
    }
    const uri = item.source.kind === 'attachment' ? item.source.attachment.uri : null
    const path = uri ? fileUrlPath(uri, hostPlatform()) : null
    if (!path) return null
    const { projectPath } = request
    const inFiles = !!projectPath && relativePath(path, projectPath) !== path
    // Neither a browser nor this computer has a file manager of another host's (except local WSL 2 on Windows).
    if (!inFiles && (isWeb || (!!projectPath && !isLocallyOpenablePath(projectPath)))) return null
    return {
      inFiles,
      show: () => openAttachmentPath({ type: 'file', uri }, projectPath),
    }
  })()
  const show = () => {
    if (!showFile) return
    run(t('viewer.showFailed'), async () => {
      await showFile.show()
      if (showFile.inFiles) closeViewer()
    })
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || closing) return
    if (isMod(event) && !event.shiftKey && !event.altKey) {
      const key = event.key.toLowerCase()
      if (key === 'c' && isPicture) {
        event.preventDefault()
        copy()
      } else if (key === 's' && ready) {
        event.preventDefault()
        save()
      }
      return
    }
    // A clip's controls keep their own keys while they have focus.
    if (
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.target instanceof HTMLMediaElement
    ) {
      return
    }
    const key = event.key
    if (key === 'ArrowLeft') stepTo(index - 1)
    else if (key === 'ArrowRight') stepTo(index + 1)
    else if (key === 'Home') stepTo(0)
    else if (key === 'End') stepTo(shown.length - 1)
    else if (handleZoomKeys(event, isPicture ? picture : null)) return
    else return
    event.preventDefault()
  }

  const video = (ready?.kind ?? mediaKindOfName(name)) === 'video'
  const unsupported = t(video ? 'media.unsupportedVideo' : 'media.unsupported')
  const stageShown: Shown =
    source.state === 'ready'
      ? { state: 'ready', kind: source.kind, src: source.src, mimeType: source.mimeType }
      : source.state === 'failed'
        ? { ...source, video }
        : source.state === 'gone'
          ? { state: 'failed', message: unsupported, video }
          : { state: 'loading' }
  const failed = (message: string | null) => {
    // A file whose grant main dropped fails to load; a fresh grant tells that apart.
    const key = item.key
    if (item.source.kind === 'file' && message === null && !retried.current.has(key)) {
      retried.current.add(key)
      fileSource(item.source.path, request, { fresh: true, priority: 'high' }).then(
        (found) => {
          if (mounted.current) setSource(key, found)
        },
        (e: unknown) => {
          if (mounted.current) setSource(key, { state: 'failed', message: errorMessage(e) })
        },
      )
      return
    }
    setSource(key, { state: 'failed', message: message ?? unsupported })
  }

  // Asked for by hand, a file takes a fresh grant and any other source is read again.
  const retry = () => {
    const key = item.key
    say(null)
    if (item.source.kind === 'file') {
      setSource(key, { state: 'loading' })
      fileSource(item.source.path, request, { fresh: true, priority: 'high' }).then(
        (found) => {
          if (mounted.current) setSource(key, found)
        },
        (e: unknown) => {
          if (mounted.current) setSource(key, { state: 'failed', message: errorMessage(e) })
        },
      )
      return
    }
    asked.current.delete(key)
    setSources((map) => {
      const next = new Map(map)
      next.delete(key)
      return next
    })
  }

  const zoom = isPicture ? view.zoom : null
  const facts = [
    view.pixels ? `${view.pixels.width} × ${view.pixels.height}` : null,
    ready?.size != null ? formatBytes(ready.size) : null,
  ]
    .filter(Boolean)
    .join(' · ')
  const [stem, extension] = nameParts(name)
  const several = shown.length > 1 && index >= 0
  const canvas = request.surface === 'canvas'
  const fade = { duration: 0.2 }

  return (
    <DialogPortal>
      <DialogPrimitive.Backdrop
        render={
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: closing ? 0 : 1 }}
            transition={fade}
          />
        }
        className={
          canvas
            ? 'fixed inset-0 z-50 bg-viewer-canvas-scrim backdrop-blur-(--blur-medium)'
            : 'fixed inset-0 z-50 bg-viewer-scrim'
        }
      />
      <DialogPrimitive.Popup
        // Media lightbox stays dark in either theme; canvas follows the active theme cleanly.
        data-theme={canvas ? undefined : 'dark'}
        data-overlay-layer=""
        data-media-viewer=""
        data-viewer-surface={canvas ? 'canvas' : 'media'}
        initialFocus={stage}
        onKeyDown={onKeyDown}
        className="fixed inset-0 z-50 flex flex-col text-foreground outline-none app-region-no-drag"
      >
        {/* The band stays empty under the window controls, so their close is never beside the
            viewer's own. */}
        {hasCaptionButtons && (
          <div aria-hidden className="h-(--title-row) shrink-0 app-region-drag" />
        )}
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: closing ? 0 : 1 }}
          transition={fade}
          // On macOS level with the traffic lights: its controls sit below the gap above the
          // sheets, as the sidebar header's do. Elsewhere it is a row of its own under the band.
          className={cn(
            'flex shrink-0 items-center gap-3 pr-2.5 pl-5 app-region-drag',
            hasCaptionButtons
              ? 'h-(--title-row)'
              : 'h-top-bar pl-[calc(36px+var(--traffic-lights))]',
          )}
        >
          {/* The name gives way first and keeps its extension; the facts leave a narrow bar and
              stay in the name's tooltip. */}
          <div className="@container flex min-w-0 flex-1 items-baseline gap-2.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <DialogTitle className="flex min-w-0 font-sans text-ui leading-normal font-medium app-region-no-drag" />
                }
              >
                <span className="truncate">{stem}</span>
                {extension && <span className="shrink-0">{extension}</span>}
              </TooltipTrigger>
              <TooltipContent side="bottom" align="start" className="max-w-md break-all">
                <span className="flex flex-col gap-0.5">
                  {name}
                  {facts && <span className="text-tooltip-fg/60 tabular">{facts}</span>}
                </span>
              </TooltipContent>
            </Tooltip>
            {facts && (
              <span className="hidden shrink-0 text-meta whitespace-nowrap text-tertiary tabular @xs:inline">
                {facts}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {isPicture && (
              <PanelButton
                label={
                  copyFeedback === 'done'
                    ? t('viewer.copied')
                    : copyFeedback === 'busy'
                      ? t('viewer.copying')
                      : t('viewer.copy')
                }
                shortcut={formatShortcut('Mod+C')}
                busy={copyFeedback === 'busy'}
                className={
                  copyFeedback === 'done'
                    ? 'kp-tool--done'
                    : copyFeedback === 'busy'
                      ? 'kp-tool--busy'
                      : undefined
                }
                onClick={copy}
              >
                {copyFeedback === 'done' ? (
                  <PaneIcon
                    key={copyTick}
                    icon={Tick02Icon}
                    size={16}
                    className="animate-in animation-duration-(--duration-fast) fade-in zoom-in-75"
                  />
                ) : copyFeedback === 'busy' ? (
                  <BackgroundDots className="size-3.5 text-current" />
                ) : (
                  <PaneIcon icon={Copy01Icon} size={16} />
                )}
              </PanelButton>
            )}
            <PanelButton
              label={
                saveFeedback === 'done'
                  ? t('viewer.saved')
                  : saveFeedback === 'busy'
                    ? t('viewer.saving')
                    : t('viewer.saveAs')
              }
              shortcut={formatShortcut('Mod+S')}
              disabled={!ready}
              busy={saveFeedback === 'busy'}
              className={
                saveFeedback === 'done'
                  ? 'kp-tool--done'
                  : saveFeedback === 'busy'
                    ? 'kp-tool--busy'
                    : undefined
              }
              onClick={save}
            >
              {saveFeedback === 'done' ? (
                <PaneIcon
                  key={saveTick}
                  icon={Tick02Icon}
                  size={16}
                  className="animate-in animation-duration-(--duration-fast) fade-in zoom-in-75"
                />
              ) : saveFeedback === 'busy' ? (
                <BackgroundDots className="size-3.5 text-current" />
              ) : (
                <PaneIcon icon={Download01Icon} size={16} />
              )}
            </PanelButton>
            {showFile && (
              <PanelButton
                label={
                  showFile.inFiles
                    ? t('media.showInFiles')
                    : t('media.showIn', { name: fileManagerName() })
                }
                onClick={show}
              >
                <PaneIcon icon={FolderOpenIcon} size={16} />
              </PanelButton>
            )}
            <span aria-hidden className="mx-1.5 h-4 w-px shrink-0 bg-border" />
            <PanelButton label={t('common:actions.close')} shortcut="Esc" onClick={closeViewer}>
              <PaneIcon icon={Cancel01Icon} size={16} />
            </PanelButton>
          </div>
        </motion.div>
        <div
          ref={observeStage}
          tabIndex={-1}
          className="group/stage relative min-h-0 flex-1 outline-none"
        >
          <AnimatePresence initial={false} custom={direction}>
            <StageItem
              key={item.key}
              itemKey={item.key}
              alt={item.alt || name}
              shown={stageShown}
              stage={stageSize}
              direction={direction}
              from={stepped ? null : request.from}
              surface={request.surface}
              paper={request.paper}
              leaving={closing}
              onLeft={closedViewer}
              onView={onView}
              onBackground={closeViewer}
              onFailed={failed}
              onRetry={retry}
              onControls={onControls}
              onVideoReady={(element) => takeOver(item.key, element)}
            />
          </AnimatePresence>
          {/* Under the item, in the room its fit leaves: what the last action came to, then the
              steps and the zoom. */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: closing ? 0 : 1 }}
            transition={fade}
            className="pointer-events-none absolute inset-x-0 bottom-1.5 z-10 flex flex-col items-center gap-2 px-3"
          >
            <AnimatePresence>
              {notice && (
                <motion.div
                  key="viewer-notice"
                  role={notice.tone === 'failed' ? 'alert' : 'status'}
                  initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.96 }}
                  animate={reduceMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
                  exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.97 }}
                  transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}
                  className={cn(
                    'max-w-xl rounded-xl bg-popover py-2 pr-3.5 pl-2.5 text-meta font-medium text-popover-foreground shadow-float ring-1',
                    closing ? 'pointer-events-none' : 'pointer-events-auto',
                    notice.tone === 'failed' ? 'ring-danger/35' : 'ring-success/30',
                    !(several || zoom) && 'mb-2',
                  )}
                >
                  <div
                    key={notice.id}
                    className={cn(
                      'flex gap-2 animate-in animation-duration-(--duration-fast) fade-in',
                      notice.detail ? 'items-start' : 'items-center',
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        'grid size-4.5 shrink-0 place-items-center rounded-full',
                        notice.detail && 'mt-px',
                        notice.tone === 'failed'
                          ? 'bg-danger/16 text-danger'
                          : 'bg-success/16 text-success',
                      )}
                    >
                      <PaneIcon
                        icon={notice.tone === 'failed' ? Alert02Icon : Tick02Icon}
                        size={12}
                      />
                    </span>
                    <span className="line-clamp-2 min-w-0 break-words">
                      {notice.text}
                      {notice.detail && (
                        <span className="font-normal text-muted-foreground"> {notice.detail}</span>
                      )}
                    </span>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
            {(several || zoom) && (
              <div
                role="toolbar"
                className={cn(
                  'flex h-9 items-center gap-0.5 rounded-xl bg-popover px-1 shadow-md ring-1 ring-border',
                  closing ? 'pointer-events-none' : 'pointer-events-auto',
                )}
              >
                {several && (
                  <>
                    <PanelButton
                      label={t('viewer.previous')}
                      shortcut="←"
                      unavailable={index === 0}
                      onClick={() => stepTo(index - 1)}
                    >
                      <PaneIcon icon={ArrowLeft01Icon} size={16} />
                    </PanelButton>
                    <span
                      aria-label={t('viewer.positionOf', {
                        number: index + 1,
                        count: shown.length,
                      })}
                      className="min-w-11 px-1 text-center text-meta whitespace-nowrap tabular"
                    >
                      {t('viewer.position', { number: index + 1, count: shown.length })}
                    </span>
                    <PanelButton
                      label={t('viewer.next')}
                      shortcut="→"
                      unavailable={index === shown.length - 1}
                      onClick={() => stepTo(index + 1)}
                    >
                      <PaneIcon icon={ArrowRight01Icon} size={16} />
                    </PanelButton>
                  </>
                )}
                {several && zoom && (
                  <span aria-hidden className="mx-1.5 h-4 w-px shrink-0 bg-border" />
                )}
                {zoom && <ZoomControls zoom={zoom} controls={picture} />}
              </div>
            )}
          </motion.div>
        </div>
      </DialogPrimitive.Popup>
    </DialogPortal>
  )
}
