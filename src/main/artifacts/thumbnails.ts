// Card thumbnails: each version rendered once in an offscreen window, in a session of its own with
// the window session's protocol and guards, and kept on disk named by its hash.

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { BrowserWindow, type NativeImage, type Session, type WebContents } from 'electron'
import {
  fitThumbnail,
  THUMBNAIL_HEIGHT,
  THUMBNAIL_PAGES,
  THUMBNAIL_WIDTH,
  type ThumbnailPage,
  type ThumbnailPart,
} from '@shared/artifacts'
import { canvasPagePath, versionUrlPath, type CanvasPage } from '@shared/artifact-page'
import { artifactPathProblem, isHtmlPath } from '@shared/artifact-files'
import { VIEWER_CONFIG_ID } from '@shared/artifact-types'
import type { ArtifactContentResult, ArtifactEmbeddedDiagramsResult } from '@shared/host-control'
import { PortRequestError } from '@shared/port-rpc'
import { t } from '../i18n'
import { createLogger } from '../log'
import { encodeNativeImageToPng } from '../browser/png-encoder'
import { limitBroadcasts } from '../events'
import { restrictPermissions } from '../permissions'
import { assertPdfPrintable } from './files'
import { filterArtifactRequests, frameArtifact, mayNavigate } from './guards'
import { artifactHost } from './origins'
import { WINDOW_PROXY } from './policy'
import { CAPTURE_LOOK, partPlan, VIEWER_LOOK, type Size, type ViewerPart } from './part-thumbnails'
import { printViewer, viewerResults } from './print'
import { isStored, REMOTE_CONTENT_WAIT_MS, serveArtifacts, type ArtifactSource } from './protocol'

const log = createLogger('artifacts')

/** In memory: nothing a page stores while it renders outlives the run. */
export const THUMBNAIL_PARTITION = 'kettu-artifact-thumbnails'
/**
 * How long a page may take to load before the capture. Each page of a canvas is a frame that loads
 * the whole page, so a canvas waits a second more for each page after the first, up to a limit.
 */
const LOAD_WAIT_MS = 5_000
const PAGE_LOAD_WAIT_MS = 1_000
const MAX_LOAD_WAIT_MS = 30_000
/** The wait after a load, before the capture. */
const SETTLE_MS = 400
/**
 * How long a viewer, which draws after its load, may take to say it is drawn before the capture
 * takes what it painted by then.
 */
const READY_WAIT_MS = 5_000
const READY_POLL_MS = 100
/** Enough for a page's card at the thread's width on a 2x display. */
const OUTPUT_WIDTH = 1280
const JPEG_QUALITY = 82
/** 离屏窗口通过 CDP 异步缩放编码 JPEG 缩略图的最长等待时间（毫秒），超时后回退原生截屏。 */
const CDP_JPEG_TIMEOUT_MS = 5_000
/** 模块级缓存：当前 Electron/Chromium 版本的 `Page.captureScreenshot` clip.scale 是否会再乘以设备 DPR。 */
let cdpClipMultipliesDpr: boolean | null = null
/** 磁盘上保留的缩略图数量上限；超过滞回高水位后一次性批量清理回该上限，避免单张写入就触发全目录 stat。 */
export const KEPT_THUMBNAILS = 1500
const PRUNE_HIGH_WATER = KEPT_THUMBNAILS + 100
/**
 * A viewer's image this old is drawn again. What it got wrong, such as a picture that came late or
 * labels in a language since changed, would otherwise stay as long as the content does.
 */
const VIEWER_IMAGE_MS = 30 * 24 * 60 * 60_000
/** Thumbnails rendering at once, each in its own offscreen window. */
const THUMBNAILS_AT_ONCE = 3

const HASH = /^[0-9a-f]{64}$/
/** A frame's thumbnail shows its top, at most this many times as tall as it is wide. */
const FRAME_ASPECT = 3

const MAX_SIZE = 8_000
const MIN_SIZE = 64
const MAX_OFFSET = 10_000_000
const MAX_PLACE = 9_999

function isWhole(value: unknown, min: number, max: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
}

/** A canvas layout from the renderer, every field a checked integer, or null for a single page. */
export function parseLayout(value: unknown): ThumbnailPage[] | null {
  if (value === null) return null
  if (!Array.isArray(value) || value.length === 0 || value.length > THUMBNAIL_PAGES) {
    throw new Error('Not a thumbnail layout')
  }
  return value.map((page: unknown) => {
    const p = page as Partial<Record<keyof ThumbnailPage, unknown>> | null
    if (
      typeof p !== 'object' ||
      p === null ||
      !isWhole(p.group, 0, MAX_PLACE) ||
      !isWhole(p.index, 1, MAX_PLACE) ||
      !isWhole(p.x, 0, MAX_OFFSET) ||
      !isWhole(p.y, 0, MAX_OFFSET) ||
      !isWhole(p.width, MIN_SIZE, MAX_SIZE) ||
      !isWhole(p.height, MIN_SIZE, MAX_SIZE)
    ) {
      throw new Error('Not a thumbnail layout')
    }
    const file = pageFile(p.file)
    return {
      group: p.group,
      index: p.index,
      ...(file ? { file } : {}),
      x: p.x,
      y: p.y,
      width: p.width,
      height: p.height,
    }
  })
}

/** A canvas document's page file from the renderer: a valid path of an HTML file, or none. */
function pageFile(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || artifactPathProblem(value) !== null || !isHtmlPath(value)) {
    throw new Error('Not a page file')
  }
  return value
}

const FRAME_ATTRIBUTES =
  'sandbox="allow-scripts allow-same-origin" allow="" referrerpolicy="no-referrer"'

/**
 * The document the offscreen window loads: the version in one frame at a page's size, or each page
 * of a canvas in a frame at its own size, scaled to fit. Every value in it is a checked number or
 * the origin main built, so nothing from the page or the renderer reaches the markup as text.
 */
export function thumbnailDocument(
  origin: string,
  version: number,
  layout: ThumbnailPage[] | null,
  view: 'thumbnail' | null = null,
  part: ViewerPart = {},
): string {
  // A type's viewer draws its content alone for a thumbnail, without its controls.
  const root = origin.replace(/\/$/, '')
  const query = new URLSearchParams()
  if (view) query.set('view', view)
  if (part.slide !== undefined) query.set('slide', String(part.slide))
  if (part.theme) query.set('theme', part.theme)
  if (part.sheet !== undefined) query.set('sheet', String(part.sheet))
  if (part.section !== undefined) query.set('section', part.section)
  if (part.page !== undefined) query.set('diagramPage', part.page)
  const search = query.size > 0 ? `?${query.toString().replace(/&/g, '&amp;')}` : ''
  const page = `${root}${versionUrlPath(version)}${search}`
  // A page file's path is escaped segment by segment, so it cannot leave the attribute.
  const frame = (src: string, style: string): string =>
    `<iframe src="${src}" ${FRAME_ATTRIBUTES} style="${style}"></iframe>`
  let frames: string
  if (!layout) {
    frames = frame(page, `width:${THUMBNAIL_WIDTH}px;height:${THUMBNAIL_HEIGHT}px`)
  } else {
    const fit = fitThumbnail(layout)
    frames = layout
      .map((p) =>
        frame(
          `${root}${canvasPagePath(version, p)}`,
          `left:${fit.x + p.x * fit.scale}px;top:${fit.y + p.y * fit.scale}px;` +
            `width:${p.width}px;height:${p.height}px;transform:scale(${fit.scale})`,
        ),
      )
      .join('')
  }
  // A page is white where it draws nothing, as in a browser; between a canvas's pages the card
  // shows through.
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; ' +
    "style-src 'unsafe-inline'; frame-src kettu-artifact:\">" +
    '<style>html,body{margin:0;overflow:hidden;background:transparent}' +
    'iframe{position:absolute;left:0;top:0;border:0;background:white;transform-origin:0 0}</style>' +
    `</head><body>${frames}</body></html>`
  )
}

/** The document a page's image renders from: the page alone in one frame at its size. */
export function pageDocument(
  origin: string,
  version: number,
  page: CanvasPage | null,
  size: Size,
): string {
  const src = `${origin.replace(/\/$/, '')}${canvasPagePath(version, page)}`
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; ' +
    "style-src 'unsafe-inline'; frame-src kettu-artifact:\">" +
    '<style>html,body{margin:0;overflow:hidden;background:white}' +
    'iframe{position:absolute;left:0;top:0;border:0;background:white}</style>' +
    `</head><body><iframe src="${src}" ${FRAME_ATTRIBUTES} ` +
    `style="width:${size.width}px;height:${size.height}px"></iframe></body></html>`
  )
}

/** A page's size for its image, checked integers, or null. */
export function parseSize(value: unknown): Size | null {
  const o = value as Partial<Record<keyof Size, unknown>> | null
  if (typeof o !== 'object' || o === null) return null
  if (!isWhole(o.width, MIN_SIZE, MAX_SIZE) || !isWhole(o.height, MIN_SIZE, MAX_SIZE)) return null
  return { width: o.width, height: o.height }
}

/** One page of a canvas from the renderer, or null for the whole entry page. */
export function parsePage(value: unknown): CanvasPage | null {
  if (value === null) return null
  const p = value as Partial<Record<keyof CanvasPage, unknown>> | null
  if (
    typeof p !== 'object' ||
    p === null ||
    !isWhole(p.group, 0, MAX_PLACE) ||
    !isWhole(p.index, 1, MAX_PLACE)
  ) {
    throw new Error('Not a page')
  }
  const file = pageFile(p.file)
  return file ? { group: p.group, index: p.index, file } : { group: p.group, index: p.index }
}

/** How long the capture waits for a thumbnail of this many pages to load. */
export function loadWait(pages: number): number {
  return Math.min(MAX_LOAD_WAIT_MS, LOAD_WAIT_MS + PAGE_LOAD_WAIT_MS * Math.max(0, pages - 1))
}

/** The files to remove so that only the newest `keep` remain, by modification time. */
export function outdated(files: { name: string; mtimeMs: number }[], keep: number): string[] {
  return files
    .toSorted((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(keep)
    .map((file) => file.name)
}

/** A drawn image, and whether its viewer had drawn all of it; if not, it is shown but not kept. */
interface Drawn {
  image: Buffer
  whole: boolean
}

export interface ThumbnailDeps {
  content(id: string, version: number): Promise<ArtifactContentResult>
  /** `artifacts/thumbnails/` in the data folder. */
  dir: string
  source: ArtifactSource
  /** Lets the protocol serve the artifact in this run; returns its origin URL. */
  serve(id: string): string
  /** Whether the artifact on this origin id loads nothing from the CDNs. */
  strict?(host: string): boolean
  /** Embedded diagram fingerprint for invalidating document and slide thumbnails. */
  embeddedDiagrams?(id: string, version: number | null): Promise<ArtifactEmbeddedDiagramsResult>
}

/**
 * Renders card thumbnails a few at a time and keeps them on disk. A page image or a PDF the user
 * asked for has a queue of its own, so it never waits behind the cards.
 */
export class Thumbnails {
  // Page images and PDFs, one at a time.
  private exports: Promise<unknown> = Promise.resolve()
  private running = 0
  private readonly waiting: (() => void)[] = []
  private readonly making = new Map<string, Promise<string | null>>()
  private pruning: Promise<void> | null = null
  private session: Session | null = null

  constructor(private readonly deps: ThumbnailDeps) {}

  /** The thumbnails' own session: the protocol, the request filter, no permissions, the proxy. */
  async install(session: Session): Promise<void> {
    // No window shows these frames: their picks go nowhere and no one is there to ask the user.
    serveArtifacts(session, { ...this.deps.source, selected: null, runtime: null })
    filterArtifactRequests(session, this.deps.strict)
    restrictPermissions(
      session,
      () => false,
      () => true,
    )
    session.on('will-download', (_, item) => item.cancel())
    await session.setProxy(WINDOW_PROXY)
    this.session = session
  }

  /** Drops in-flight thumbnail dedup entries so an account switch never reuses a prior render. */
  clearPending(): void {
    this.making.clear()
  }

  /** `artifact:thumbnail`: the version's image as a `data:` URL, or null when it cannot render. */
  thumbnail(id: string, version: number, layout: ThumbnailPage[] | null): Promise<string | null> {
    const key = `${id}\0${version}\0${JSON.stringify(layout)}`
    const made = this.making.get(key)
    if (made) return made
    const run = this.slot(() => this.make(id, version, layout)).finally(() =>
      this.making.delete(key),
    )
    this.making.set(key, run)
    return run
  }

  /** Runs a thumbnail once fewer than THUMBNAILS_AT_ONCE are rendering. */
  private async slot<T>(make: () => Promise<T>): Promise<T> {
    // A finished thumbnail hands its turn to the next one waiting.
    if (this.running < THUMBNAILS_AT_ONCE) this.running++
    else await new Promise<void>((resolve) => this.waiting.push(resolve))
    try {
      return await make()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.running--
    }
  }

  /**
   * `artifact:part-thumbnail`: one frame of a canvas at its own size, one slide of a deck, a
   * document in one theme, or one file of a web page, kept on disk under what it is drawn from, so
   * a part that a new version leaves alone keeps its image. Null when the version has no such part or it cannot render.
   */
  part(id: string, version: number, part: ThumbnailPart): Promise<string | null> {
    const key = `${id}\0${version}\0${JSON.stringify(part)}`
    const made = this.making.get(key)
    if (made) return made
    const run = this.slot(() => this.makePart(id, version, part)).finally(() =>
      this.making.delete(key),
    )
    this.making.set(key, run)
    return run
  }

  private async embeddedDigest(
    id: string,
    version: number,
    type: { name: string } | null | undefined,
  ): Promise<string> {
    if ((type?.name !== 'document' && type?.name !== 'slides') || !this.deps.embeddedDiagrams) {
      return ''
    }
    const res = await this.deps.embeddedDiagrams(id, version).catch(() => null)
    const digest = res?.kind === 'resolved' ? res.resolved.digest : ''
    // They are drawn with the diagram viewer's code, so its look counts too.
    return digest && `${digest}\0${VIEWER_LOOK.diagram}`
  }

  private async makePart(id: string, version: number, part: ThumbnailPart): Promise<string | null> {
    const found = await this.deps.content(id, version)
    if (found.kind !== 'found' || !HASH.test(found.key)) return null
    if (!found.files.every((file) => isStored(this.deps.source, id, file.file))) return null
    const ready = this.deps.source.ready
      ? (paths: readonly string[]) =>
          withTimeout(
            this.deps.source.ready!(id, found.version, paths),
            REMOTE_CONTENT_WAIT_MS,
            `Host did not send files of ${id} version ${found.version} within ${REMOTE_CONTENT_WAIT_MS} ms`,
          )
      : undefined
    const embedded = await this.embeddedDigest(id, found.version, found.type)
    const plan = await partPlan(found, part, ready, embedded).catch((error: unknown) => {
      log.warn(`Could not plan a part thumbnail of ${id} version ${version}: ${String(error)}`)
      return null
    })
    if (!plan) return null
    const byViewer = plan.kind === 'viewer'
    const file = path.join(this.deps.dir, `${plan.name}.jpg`)
    const cached = await kept(file, byViewer)
    if (cached) return dataUrl('jpeg', cached)
    const origin = this.deps.serve(id)
    const document =
      plan.kind === 'frame'
        ? pageDocument(origin, version, { group: 0, index: 1, file: plan.file }, plan.size)
        : thumbnailDocument(origin, version, null, 'thumbnail', plan.viewer)
    const window =
      plan.kind === 'frame'
        ? {
            width: plan.size.width,
            height: Math.min(plan.size.height, plan.size.width * FRAME_ASPECT),
          }
        : { width: THUMBNAIL_WIDTH, height: THUMBNAIL_HEIGHT }
    const drawn = await this.captureJpeg(document, window, 1, byViewer).catch((error: unknown) => {
      log.warn(`Could not render a part thumbnail of ${id} version ${version}: ${String(error)}`)
      return null
    })
    if (!drawn) return null
    await this.keep(file, drawn).catch((error: unknown) => {
      log.warn(`Could not keep a thumbnail: ${String(error)}`)
    })
    return dataUrl('jpeg', drawn.image)
  }

  /**
   * `artifact:png`: one page of a version, or its entry page, at the page's own size as a PNG, in
   * the same isolation as thumbnails; null when it cannot render.
   */
  image(id: string, version: number, page: CanvasPage | null, size: Size): Promise<Buffer | null> {
    const run = this.exports.then(async () => {
      const found = await this.deps.content(id, version)
      if (found.kind !== 'found') return null
      const document = pageDocument(this.deps.serve(id), version, page, size)
      const captured = await this.capture(document, size, false, 1)
      return captured ? await encodeNativeImageToPng(captured) : null
    })
    this.exports = run.catch(() => {})
    return run
  }

  /** Renders one canvas frame of an artifact version as a PNG for a decision card preview. */
  framePng(
    id: string,
    version: number,
    frameId: string,
  ): Promise<{ png: Buffer; width: number; height: number } | null> {
    const run = this.exports.then(async () => {
      const found = await this.deps.content(id, version)
      if (found.kind !== 'found' || !HASH.test(found.key)) return null
      if (!found.files.every((file) => isStored(this.deps.source, id, file.file))) return null
      const ready = this.deps.source.ready
        ? (paths: readonly string[]) =>
            withTimeout(
              this.deps.source.ready!(id, found.version, paths),
              REMOTE_CONTENT_WAIT_MS,
              `Host did not send files of ${id} version ${found.version} within ${REMOTE_CONTENT_WAIT_MS} ms`,
            )
        : undefined
      const plan = await partPlan(found, { frame: frameId }, ready).catch(() => null)
      if (!plan || plan.kind !== 'frame') return null
      const size: Size = {
        width: Math.min(plan.size.width, 1_600),
        height: Math.min(plan.size.height, plan.size.width * FRAME_ASPECT, 2_400),
      }
      const document = pageDocument(
        this.deps.serve(id),
        version,
        { group: 0, index: 1, file: plan.file },
        size,
      )
      const captured = await this.capture(document, size, false, 1)
      if (!captured) return null
      const png = await encodeNativeImageToPng(captured)
      const out = captured.getSize()
      return { png, width: out.width, height: out.height }
    })
    this.exports = run.catch(() => {})
    return run
  }

  private async make(
    id: string,
    version: number,
    layout: ThumbnailPage[] | null,
  ): Promise<string | null> {
    const found = await this.deps.content(id, version)
    if (found.kind !== 'found' || !HASH.test(found.key)) return null
    const type = layout ? 'png' : 'jpeg'
    const embedded = await this.embeddedDigest(id, found.version, found.type)
    const look = found.type
      ? `${embedded ? `${embedded}\0` : ''}${VIEWER_LOOK[found.type.name]}`
      : `look${CAPTURE_LOOK}`
    const name = createHash('sha256').update(`${found.key}\0${look}`).digest('hex')
    const file = path.join(this.deps.dir, `${name}.${layout ? 'png' : 'jpg'}`)
    const cached = await kept(file, Boolean(found.type))
    if (cached) return dataUrl(type, cached)
    const view = found.type ? 'thumbnail' : null
    const drawn = await this.render(this.deps.serve(id), version, layout, view).catch(
      (error: unknown) => {
        log.warn(`Could not render a thumbnail of ${id} version ${version}: ${String(error)}`)
        return null
      },
    )
    if (!drawn) return null
    await this.keep(file, drawn).catch((error: unknown) => {
      log.warn(`Could not keep a thumbnail: ${String(error)}`)
    })
    return dataUrl(type, drawn.image)
  }

  private async render(
    origin: string,
    version: number,
    layout: ThumbnailPage[] | null,
    view: 'thumbnail' | null,
  ): Promise<Drawn | null> {
    const document = thumbnailDocument(origin, version, layout, view)
    const size = { width: THUMBNAIL_WIDTH, height: THUMBNAIL_HEIGHT }
    const ready = view !== null
    if (layout === null) {
      return this.captureJpeg(document, size, 1, ready)
    }
    const captured = await this.capture(document, size, true, layout.length, ready)
    if (!captured) return null
    const scaled = captured.resize({ width: OUTPUT_WIDTH, quality: 'good' })
    return { image: await encodeNativeImageToPng(scaled), whole: true }
  }

  /**
   * 在离屏窗口中加载并稳定 `document`，将就绪的 `WebContents` 交给 `read` 采集图像，最后统一销毁窗口。
   */
  private async withOffscreenWindow<T>(
    document: string,
    size: Size,
    transparent: boolean,
    pages: number,
    ready: boolean,
    read: (contents: WebContents, whole: boolean) => Promise<T | null>,
  ): Promise<T | null> {
    if (!this.session) return null
    const window = new BrowserWindow({
      show: false,
      width: size.width,
      height: size.height,
      useContentSize: true,
      frame: false,
      transparent,
      backgroundColor: transparent ? '#00000000' : '#ffffff',
      webPreferences: {
        offscreen: true,
        session: this.session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        disableDialogs: true,
        spellcheck: false,
        backgroundThrottling: false,
      },
    })
    try {
      const contents = window.webContents
      limitBroadcasts(contents, [])
      guardThumbnail(contents)
      // A page that has not loaded in time is captured with what it painted by then.
      const loaded = await Promise.race([
        contents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(document)}`).then(
          () => 'loaded' as const,
          () => 'failed' as const,
        ),
        delay(loadWait(pages)).then(() => 'waited' as const),
      ])
      if (loaded === 'failed' || window.isDestroyed()) return null
      const whole = !ready || (loaded === 'loaded' && (await viewerDrew(contents)))
      if (loaded === 'loaded') {
        await hideScrollbars(contents)
        await delay(SETTLE_MS)
      }
      if (window.isDestroyed()) return null
      return await read(contents, whole)
    } finally {
      if (!window.isDestroyed()) window.destroy()
    }
  }

  /**
   * Loads `document` in an offscreen window of `size` and captures what it painted; with `ready`,
   * once the viewer in it marked itself drawn, or after a limit.
   */
  private capture(
    document: string,
    size: Size,
    transparent: boolean,
    pages: number,
    ready = false,
  ): Promise<NativeImage | null> {
    return this.withOffscreenWindow(document, size, transparent, pages, ready, async (contents) => {
      const captured = await contents.capturePage()
      return captured.isEmpty() ? null : captured
    })
  }

  /**
   * 采集不透明缩略图并编码为 JPEG（质量 82、最大宽 1280）：
   * 优先经由 CDP `Page.captureScreenshot` 在 Chromium 合成线程异步缩放编码，失败时在同一离屏窗安全回退原生路径。
   */
  private captureJpeg(
    document: string,
    size: Size,
    pages: number,
    ready: boolean,
  ): Promise<Drawn | null> {
    const read = async (contents: WebContents, whole: boolean): Promise<Drawn | null> => {
      const cdpJpeg = await captureJpegViaCdp(contents, size)
      if (cdpJpeg) return { image: cdpJpeg, whole }
      if (contents.isDestroyed()) return null
      const captured = await contents.capturePage()
      if (captured.isEmpty()) return null
      const wide = captured.getSize().width > OUTPUT_WIDTH
      const fitted = wide ? captured.resize({ width: OUTPUT_WIDTH, quality: 'good' }) : captured
      return { image: fitted.toJPEG(JPEG_QUALITY), whole }
    }
    return this.withOffscreenWindow(document, size, false, pages, ready, read)
  }

  /**
   * Prints a version as a PDF in a window of the thumbnails' session; one at a time, with the
   * page images. Typed versions wait for their viewer's print layout, while untyped HTML pages
   * print their entry URL directly.
   */
  print(id: string, version: number): Promise<Buffer> {
    return this.inPrintView(id, version, (session, page, found) =>
      printViewer(session, page, { waitForViewer: Boolean(found.type) }),
    )
  }

  /** A workbook version's formula results, as its viewer works them out laid out for print. */
  sheetResults(id: string, version: number): Promise<unknown> {
    return this.inPrintView(id, version, (session, page) => viewerResults(session, page))
  }

  private inPrintView<T>(
    id: string,
    version: number,
    read: (
      session: Session,
      page: string,
      found: Extract<ArtifactContentResult, { kind: 'found' }>,
    ) => Promise<T>,
  ): Promise<T> {
    const run = this.exports.then(async () => {
      if (!this.session) {
        throw new PortRequestError({
          code: 'unavailable',
          message: t('artifacts.printNotReady'),
          log: 'Artifact print session is not initialized',
        })
      }
      const found = assertPdfPrintable(await this.deps.content(id, version), (file) =>
        isStored(this.deps.source, id, file),
      )
      return read(
        this.session,
        `${this.deps.serve(id).replace(/\/$/, '')}${versionUrlPath(version)}`,
        found,
      )
    })
    this.exports = run.catch(() => {})
    return run
  }

  private async keep(file: string, { image, whole }: Drawn): Promise<void> {
    if (!whole) return
    await mkdir(this.deps.dir, { recursive: true })
    const temporary = `${file}.${process.pid}.tmp`
    await writeFile(temporary, image)
    await rename(temporary, file)
    // 后台合流清理超限缩略图，避免阻塞当次缩略图返回，也防止并发写入重复全目录 stat。
    if (!this.pruning) {
      this.pruning = this.pruneIfNeeded()
        .catch((error: unknown) => {
          log.warn(`Could not prune old thumbnails: ${String(error)}`)
        })
        .finally(() => {
          this.pruning = null
        })
    }
  }

  private async pruneIfNeeded(): Promise<void> {
    const names = (await readdir(this.deps.dir)).filter((name) => /\.(png|jpg)$/.test(name))
    if (names.length <= PRUNE_HIGH_WATER) return
    const files = await Promise.all(
      names.map(async (name) => {
        const stats = await stat(path.join(this.deps.dir, name)).catch(() => null)
        return { name, mtimeMs: stats?.mtimeMs ?? 0 }
      }),
    )
    await Promise.all(
      outdated(files, KEPT_THUMBNAILS).map((name) =>
        rm(path.join(this.deps.dir, name), { force: true }),
      ),
    )
  }
}

/** The image kept in `file`, or null for none or for a viewer's that is due again. */
async function kept(file: string, byViewer: boolean): Promise<Buffer | null> {
  if (byViewer) {
    const stats = await stat(file).catch(() => null)
    if (!stats || Date.now() - stats.mtimeMs > VIEWER_IMAGE_MS) return null
  }
  return readFile(file).catch(() => null)
}

/**
 * What a viewer's page tells the capture. `drawn`: its content is on the screen, with the Mermaid
 * pictures in sight, which come after the ready mark. `none`: that will never be, since the page
 * says why it shows nothing, or has no viewer, such as an answer that the version is not there.
 */
const VIEWER_STATE = `(() => {
  if (!document.getElementById('${VIEWER_CONFIG_ID}')) return 'none'
  if (document.querySelector('[data-slot="empty"]')) return 'none'
  const late = [...document.querySelectorAll('[data-state="drawing"]')]
    .some((picture) => picture.getBoundingClientRect().top < innerHeight)
  return document.documentElement.dataset.ready === 'true' && !late ? 'drawn' : 'drawing'
})()`

/** Waits until the viewer has drawn its content; false when it has not in time, or cannot. */
async function viewerDrew(contents: Electron.WebContents): Promise<boolean> {
  const until = Date.now() + READY_WAIT_MS
  while (Date.now() < until && !contents.isDestroyed()) {
    const frames = contents.mainFrame.framesInSubtree.filter(
      (frame) => frame !== contents.mainFrame,
    )
    const states: unknown[] = await Promise.all(
      frames.map((frame) => frame.executeJavaScript(VIEWER_STATE).catch(() => 'drawing')),
    )
    if (states.includes('none')) return false
    if (states.length > 0 && states.every((state) => state === 'drawn')) return true
    await delay(READY_POLL_MS)
  }
  return false
}

/**
 * Hides every scrollbar in the captured frames, where the system's setting would draw them as a
 * light strip along the picture's edge. A constructed sheet passes the page's own CSP.
 */
async function hideScrollbars(contents: WebContents): Promise<void> {
  const script =
    'void (() => { const sheet = new CSSStyleSheet(); ' +
    "sheet.replaceSync('*, *::before, *::after { scrollbar-width: none !important }'); " +
    'document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet] })()'
  await Promise.all(
    contents.mainFrame.framesInSubtree.map((frame) =>
      frame.executeJavaScript(script).catch(() => undefined),
    ),
  )
}

/** The offscreen window opens nothing, moves nowhere and plays nothing. */
function guardThumbnail(contents: WebContents): void {
  contents.setAudioMuted(true)
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => event.preventDefault())
  // A frame of the document loads its artifact first; from then on it stays on that origin.
  contents.on('will-frame-navigate', (details) => {
    const frame = details.frame
    if (details.isMainFrame || details.isSameDocument || !frame) return
    const host = frameArtifact(frame)
    const branch = frame.parent !== null && frame.parent.parent === null
    const allowed =
      host === null ? artifactHost(details.url) !== null : mayNavigate(host, details.url, branch)
    if (!allowed) details.preventDefault()
  })
}

/** 解析 JPEG 二进制头中的 SOF 帧宽度，用于校验 CDP 异步缩放产物尺寸是否符合预期。 */
export function jpegWidthOf(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 3 < bytes.byteLength) {
    // 跳过段前可能出现的连续 0xFF 填充字节。
    while (offset < bytes.byteLength && bytes[offset] !== 0xff) offset++
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++
    if (offset >= bytes.byteLength) return null
    const marker = bytes[offset++]!
    // 独立无载荷标记：SOI / EOI / TEM / RST0..RST7。
    if (
      marker === 0xd8 ||
      marker === 0xd9 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      continue
    }
    // 遇到扫描数据起点 SOS 后不再存在帧头标记，直接提前结束。
    if (marker === 0xda) return null
    if (offset + 1 >= bytes.byteLength) return null
    const segmentLength = (bytes[offset]! << 8) | bytes[offset + 1]!
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) return null
    // SOF0..SOF15（排除 DHT=0xC4、JPG=0xC8、DAC=0xCC）均在段首 +5/+6 字节处存放高度，+7/+8 存放宽度。
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (segmentLength < 9) return null
      return (bytes[offset + 5]! << 8) | bytes[offset + 6]!
    }
    offset += segmentLength
  }
  return null
}

/** 优先通过 CDP `Page.captureScreenshot` 在 Chromium 合成线程异步缩放并编码 JPEG；失败返回 null。 */
async function captureJpegViaCdp(contents: WebContents, size: Size): Promise<Buffer | null> {
  const dbg = contents.debugger
  if (!dbg || typeof dbg.attach !== 'function' || typeof dbg.sendCommand !== 'function') return null
  const targetWidth = Math.min(size.width, OUTPUT_WIDTH)
  const baseScale = size.width > OUTPUT_WIDTH ? OUTPUT_WIDTH / size.width : 1
  const dpr =
    typeof contents.executeJavaScript === 'function'
      ? await contents
          .executeJavaScript('window.devicePixelRatio || 1')
          .then((value) =>
            typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 1,
          )
          .catch(() => 1)
      : 1

  let attachedByUs = false
  try {
    if (!dbg.isAttached()) {
      dbg.attach('1.3')
      attachedByUs = true
    }
    const shoot = async (scale: number): Promise<Buffer | null> => {
      const shot = (await withTimeout(
        dbg.sendCommand('Page.captureScreenshot', {
          format: 'jpeg',
          quality: JPEG_QUALITY,
          fromSurface: true,
          clip: { x: 0, y: 0, width: size.width, height: size.height, scale },
        }),
        CDP_JPEG_TIMEOUT_MS,
        `CDP Page.captureScreenshot timed out after ${CDP_JPEG_TIMEOUT_MS} ms`,
      )) as { data?: unknown } | null
      if (typeof shot?.data !== 'string' || shot.data.length === 0) return null
      return Buffer.from(shot.data, 'base64')
    }

    const preferDivided = dpr > 1 && cdpClipMultipliesDpr !== false
    const firstScale = preferDivided ? baseScale / dpr : baseScale
    const first = await shoot(firstScale)
    if (!first) return null
    const firstWidth = jpegWidthOf(first)
    if (firstWidth !== null && Math.abs(firstWidth - targetWidth) <= 2) {
      if (dpr > 1) cdpClipMultipliesDpr = preferDivided
      return first
    }

    // 首次在 HiDPI 上探测到该版本 Chromium 的 clip.scale 与 DPR 乘算行为不同时，修正一次并缓存结论。
    if (dpr > 1 && firstWidth !== null) {
      const retryDivided = !preferDivided
      const retryScale = retryDivided ? baseScale / dpr : baseScale
      const second = await shoot(retryScale)
      if (second) {
        const secondWidth = jpegWidthOf(second)
        if (secondWidth !== null && Math.abs(secondWidth - targetWidth) <= 2) {
          cdpClipMultipliesDpr = retryDivided
          return second
        }
      }
    }
    return null
  } catch {
    return null
  } finally {
    if (attachedByUs && !contents.isDestroyed() && dbg.isAttached()) {
      try {
        dbg.detach()
      } catch {
        // 忽略窗口销毁过程中的 detach 异常。
      }
    }
  }
}

function dataUrl(type: 'png' | 'jpeg', image: Buffer): string {
  return `data:image/${type};base64,${image.toString('base64')}`
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function withTimeout<T>(pending: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([pending, timeout]).finally(() => clearTimeout(timer))
}
