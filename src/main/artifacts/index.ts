// Main's side of artifacts: the protocol, its guards, and the origins each window opened.

import { dirname, join } from 'node:path'
import {
  app,
  type BrowserWindow,
  dialog,
  session as sessions,
  type Session,
  type WebContents,
  type WebFrameMain,
} from 'electron'
import {
  SELECT_RATES,
  selectRate,
  type PageErrorMessage,
  type SelectMessage,
} from '@shared/artifact-runtime/page-messages'
import { type ArtifactImportResult, parseArtifactRef, parseThumbnailPart } from '@shared/artifacts'
import type { RuntimeAnswer } from '@shared/artifact-capabilities'
import { type ArtifactExportFormat, type ExportedFile } from '@shared/artifact-types'
import { safeName } from '@shared/file-name'
import type { DiagramExportPictures } from '@shared/diagram-embed'
import type {
  ArtifactContentResult,
  ArtifactEmbeddedDiagramsResult,
  ArtifactExportResult,
} from '@shared/host-control'
import type { ArtifactOpenResult } from '@shared/ipc'
import { PortRequestError } from '@shared/port-rpc'
import type { CustomShortcutOverrides } from '@shared/shortcuts'
import { PNG_EDGE, PNG_SCALE, svgSize } from '@shared/diagram/svg'
import { sendEvent } from '../events'
import { writeExportFileAtomic } from '../export-write'
import { locale, t } from '../i18n'
import { rasterizeImageToPng } from '../media-rasterize'
import { ArtifactFiles, parseVersion } from './files'
import { filterArtifactRequests, guardArtifactFrames } from './guards'
import { ARTIFACT_SCHEME, ArtifactOrigins, originId } from './origins'
import { WINDOW_PROXY } from './policy'
import { serveArtifacts, type ArtifactSource } from './protocol'
import { parseLayout, parsePage, parseSize, THUMBNAIL_PARTITION, Thumbnails } from './thumbnails'
import { ViewerFiles } from './viewers'
import { SHEET_LIMITS } from '@shared/artifact-sheet'
import { createLogger } from '../log'
import { onPageGone } from '../page-cleanup'

const log = createLogger('artifacts')

const MAX_URL_CHARS = 2_048
const NAME_CHARS = 200
/** The errors the frames of one artifact may report each second; more are dropped. */
export const PAGE_ERRORS_PER_SECOND = 10

/** Counts each origin's reports per second, so a page cannot flood the windows that show it. */
export class ReportLimit {
  private readonly seconds = new Map<string, { at: number; count: number }>()

  constructor(
    private readonly perSecond: number,
    private readonly now: () => number = Date.now,
  ) {}

  allow(key: string): boolean {
    const second = Math.floor(this.now() / 1000)
    const current = this.seconds.get(key)
    if (!current || current.at !== second) {
      if (this.seconds.size > 1_000) this.seconds.clear()
      this.seconds.set(key, { at: second, count: 1 })
      return true
    }
    current.count++
    return current.count <= this.perSecond
  }
}

/**
 * Must run before the app is ready. Blink resolves any host a page names in a `dns-prefetch` link,
 * which no policy, request filter or header stops, so a page could spell data out in a DNS query.
 * It is off for every page; the app's own names no host.
 */
export function disableDnsPrefetching(): void {
  app.commandLine.appendSwitch('blink-settings', 'dnsPrefetchingEnabled=false')
}

export interface ArtifactsDeps {
  content(id: string, version: number | null): Promise<ArtifactContentResult>
  /** Puts the files of a version where `content` places them; only another host's are fetched. */
  ready?(id: string, version: number, paths: readonly string[] | null): Promise<void>
  contentDir: string
  /** Where the files main fetched from other hosts lie. */
  remoteDir?: string
  thumbnailDir: string
  /** Where open-external/reveal copies are staged. Defaults to a private sibling folder of `contentDir`. */
  tempDir?: string
  /** Has the host make an artifact of a file or folder, in a project, or No project when null. */
  importFile(path: string, project: string | null): Promise<NonNullable<ArtifactImportResult>>
  /** Passes a page's capability message to the host; returns the cancel. */
  runtime(artifactId: string, message: unknown, answer: (answer: RuntimeAnswer) => void): () => void
  /** The type viewers' build folder. */
  viewersDir: string
  /** Has the host convert a typed version to one of its type's formats. */
  /** 读取当前自定义快捷键覆写表，供 Artifact 帧转发快捷键使用。 */
  shortcuts?(): CustomShortcutOverrides
  captureArea?(): string
  /** Whether app shortcuts typed in a frame that is no artifact's are passed on too. */
  passesKeys?(frame: WebFrameMain | null): boolean
  exportVersion(
    id: string,
    version: number,
    format: ArtifactExportFormat,
    sheet?: number,
    results?: unknown,
    diagrams?: DiagramExportPictures,
  ): Promise<ArtifactExportResult>
  /** Resolves embedded diagrams for print, thumbnails, and export rasterization. */
  embeddedDiagrams?(id: string, version: number | null): Promise<ArtifactEmbeddedDiagramsResult>
}

export class Artifacts {
  readonly origins = new ArtifactOrigins()
  readonly viewers: ViewerFiles
  private readonly source: ArtifactSource
  private readonly thumbnails: Thumbnails
  private readonly files: ArtifactFiles
  private readonly windows = new Set<WebContents>()
  private readonly selects = {
    pick: new ReportLimit(SELECT_RATES.pick),
    anchor: new ReportLimit(SELECT_RATES.anchor),
    save: new ReportLimit(SELECT_RATES.save),
    kept: new ReportLimit(SELECT_RATES.kept),
  }
  private readonly errors = new ReportLimit(PAGE_ERRORS_PER_SECOND)
  /** The origin ids whose latest version declares what reads beyond the page, as last served. */
  private readonly declaredStrict = new Set<string>()
  /**
   * The origin ids a page asked for such a capability in this run. Its pages may hold what it
   * read, so they keep off the CDNs until the app quits, whatever comes later.
   */
  private readonly reading = new Set<string>()

  constructor(private readonly deps: ArtifactsDeps) {
    this.source = {
      contentDir: deps.contentDir,
      remoteDir: deps.remoteDir,
      artifactOf: (host) => this.origins.artifactOf(host),
      content: (id, version) => deps.content(id, version),
      ...(deps.ready && { ready: deps.ready }),
      selected: (host, message) => this.selected(host, message),
      pageError: (host, message) => this.pageError(host, message),
      runtime: {
        send: (id, message, answer) => deps.runtime(id, message, answer),
        reading: (id) => this.reading.add(originId(id)),
      },
      declared: (id, strict) => {
        if (strict) this.declaredStrict.add(originId(id))
        else this.declaredStrict.delete(originId(id))
      },
      viewers: (this.viewers = new ViewerFiles(deps.viewersDir)),
      locale,
      ...(deps.embeddedDiagrams && { embeddedDiagrams: deps.embeddedDiagrams }),
    }
    this.thumbnails = new Thumbnails({
      content: (id, version) => deps.content(id, version),
      dir: deps.thumbnailDir,
      source: this.source,
      serve: (id) => this.origins.serve(id),
      strict: (host) => this.isStrict(host),
      ...(deps.embeddedDiagrams && { embeddedDiagrams: deps.embeddedDiagrams }),
    })
    this.files = new ArtifactFiles({
      content: (id, version) => deps.content(id, version),
      ...(deps.ready && { ready: deps.ready }),
      contentDir: deps.contentDir,
      remoteDir: deps.remoteDir,
      tempDir: deps.tempDir ?? join(dirname(deps.contentDir), 'staged'),
      importFile: (path, project) => deps.importFile(path, project),
      ...(deps.embeddedDiagrams && { embeddedDiagrams: deps.embeddedDiagrams }),
    })
  }

  /**
   * The protocol, the request filter, the proxy and downloads, for the session the windows use,
   * and the thumbnails' own session.
   */
  async install(session: Session): Promise<void> {
    serveArtifacts(session, this.source)
    filterArtifactRequests(session, (host) => this.isStrict(host))
    // A page may offer a file to save. With no save path set, Electron asks where in the system's
    // save dialog, so nothing lands on disk without the user's choice.
    session.on('will-download', (_, item) => {
      item.setSaveDialogOptions({ defaultPath: join(app.getPath('downloads'), item.getFilename()) })
    })
    await session.setProxy(WINDOW_PROXY)
    await this.thumbnails.install(sessions.fromPartition(THUMBNAIL_PARTITION))
  }

  /** A page's pick, for the windows that opened its origin; the page's data is checked already. */
  private selected(host: string, message: SelectMessage): void {
    if (!this.selects[selectRate(message)].allow(host)) return
    const origin = `${ARTIFACT_SCHEME}://${host}`
    for (const contents of this.windows) {
      if (!contents.isDestroyed() && this.origins.isOpenedIn(contents, origin)) {
        sendEvent(contents, 'artifact:selected', { origin, message })
      }
    }
  }

  /** A page's error, for the windows that opened its origin; the page's data is checked already. */
  private pageError(host: string, message: PageErrorMessage): void {
    if (!this.errors.allow(host)) return
    const origin = `${ARTIFACT_SCHEME}://${host}`
    for (const contents of this.windows) {
      if (!contents.isDestroyed() && this.origins.isOpenedIn(contents, origin)) {
        sendEvent(contents, 'artifact:page-error', { origin, message })
      }
    }
  }

  /** Whether the artifact on this origin id loads nothing from the CDNs, whatever its policy. */
  private isStrict(host: string): boolean {
    return this.declaredStrict.has(host) || this.reading.has(host)
  }

  watchWindow(contents: WebContents): void {
    this.windows.add(contents)
    onPageGone(contents, () => this.windows.delete(contents))
    this.origins.watch(contents)
    // No UDP for WebRTC, so its connections go through the session's proxy, which refuses them.
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    guardArtifactFrames(contents, {
      platform: process.platform,
      shortcuts: this.deps.shortcuts,
      captureArea: this.deps.captureArea,
      passesKeys: this.deps.passesKeys,
      blocked: (event) => sendEvent(contents, 'artifact:blocked', event),
      stopped: (event) => sendEvent(contents, 'artifact:stopped', event),
      failed: (event) => sendEvent(contents, 'artifact:frame-failed', event),
      navigated: (event) => sendEvent(contents, 'artifact:navigated', event),
      shortcut: (key) => sendEvent(contents, 'app:shortcut', key),
    })
  }

  /** `artifact:open`: lets the window frame an artifact the host knows. */
  async open(contents: WebContents, id: unknown): Promise<ArtifactOpenResult> {
    if (typeof id !== 'string' || !parseArtifactRef(id)) throw new Error('Not an artifact id')
    const found = await this.deps.content(id, null)
    if (found.kind === 'not_found') return { failed: 'not_found' }
    if (found.kind === 'failed') return { failed: 'unavailable' }
    return { url: this.origins.open(contents, id) }
  }

  /** `artifact:thumbnail`. */
  async thumbnail(id: unknown, version: unknown, layout: unknown): Promise<string | null> {
    const wanted = parseVersion(id, version)
    return this.thumbnails.thumbnail(wanted.id, wanted.version, parseLayout(layout))
  }

  /** `artifact:part-thumbnail`: a frame, a slide, a document in one theme or a web page's file. */
  async partThumbnail(id: unknown, version: unknown, part: unknown): Promise<string | null> {
    const wanted = parseVersion(id, version)
    const checked = parseThumbnailPart(part)
    if (!checked) throw new Error('Not a thumbnail part')
    return this.thumbnails.part(wanted.id, wanted.version, checked)
  }

  /** A page of a version as a PNG at its own size; null when it cannot render. */
  async png(id: unknown, version: unknown, page: unknown, size: unknown): Promise<Buffer | null> {
    const wanted = parseVersion(id, version)
    const checked = parseSize(size)
    if (!checked) throw new Error('Not a page size')
    return this.thumbnails.image(wanted.id, wanted.version, parsePage(page), checked)
  }

  /** Renders a canvas frame of an artifact version as PNG for decision card previews. */
  async renderFramePng(
    id: string,
    version: number,
    frame: string,
  ): Promise<{ png: Buffer; width: number; height: number } | null> {
    return this.thumbnails.framePng(id, version, frame)
  }

  /** `artifact:png`: the page's image where the save dialog says; false when cancelled. */
  async savePng(
    window: BrowserWindow | null,
    id: unknown,
    version: unknown,
    page: unknown,
    size: unknown,
    name: unknown,
  ): Promise<boolean> {
    if (typeof name !== 'string' || name.length > NAME_CHARS) throw new Error('Not a file name')
    const image = await this.png(id, version, page, size)
    if (!image) throw new Error(t('artifacts.notRendered'))
    const options: Electron.SaveDialogOptions = {
      defaultPath: join(app.getPath('downloads'), `${safeName(name, 'page')}.png`),
      filters: [{ name: 'PNG', extensions: ['png'] }],
    }
    const result = window
      ? await dialog.showSaveDialog(window, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return false
    await writeExportFileAtomic(result.filePath, image)
    return true
  }

  /** `artifact:open-external`. */
  openExternal(id: unknown, version: unknown): Promise<void> {
    return this.files.openExternal(id, version)
  }

  /** `artifact:reveal`. */
  reveal(id: unknown, version: unknown): Promise<void> {
    return this.files.reveal(id, version)
  }

  /** `artifact:export`. */
  export(window: BrowserWindow | null, id: unknown, version: unknown): Promise<string | false> {
    return this.files.export(window, id, version)
  }

  /** `artifact:export-as`: a typed version in one of its type's formats. */
  exportAs(
    window: BrowserWindow | null,
    id: unknown,
    version: unknown,
    format: unknown,
    sheet: unknown,
  ): Promise<string | false> {
    if (
      sheet !== null &&
      (!Number.isSafeInteger(sheet) ||
        (sheet as number) < 0 ||
        (sheet as number) >= SHEET_LIMITS.sheets)
    ) {
      throw new Error('sheet must be a sheet index or null')
    }
    return this.files.exportAs(window, id, version, format, async (wanted, type, as) => {
      if (as === 'pdf') {
        return [
          { path: 'slides.pdf', bytes: await this.thumbnails.print(wanted.id, wanted.version) },
        ]
      }
      if (!type) {
        throw new PortRequestError({
          code: 'unsupported',
          message: 'Not a format this type exports to',
        })
      }
      if (as === 'png') return this.diagramPng(wanted.id, wanted.version, (sheet ?? 0) as number)
      const diagrams =
        (type.name === 'document' || type.name === 'slides') &&
        (as === 'docx' || as === 'pptx' || as === 'md')
          ? await this.exportDiagrams(wanted.id, wanted.version)
          : undefined
      return this.converted(
        wanted.id,
        wanted.version,
        as,
        (sheet as number | null) ?? undefined,
        type.name === 'sheet' ? await this.sheetResults(wanted.id, wanted.version) : undefined,
        diagrams,
      )
    })
  }

  /** Rasterizes an embedded diagram SVG to 2x PNG bytes in the isolated offscreen renderer. */
  rasterizeDiagram(svg: string, width: number, height: number): Promise<Uint8Array | null> {
    const scale = Math.min(PNG_SCALE, PNG_EDGE / Math.max(1, width, height))
    return rasterizeImageToPng(Buffer.from(svg, 'utf8'), 'image/svg+xml', {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
    })
  }

  /** Rasterizes ready embedded diagrams of a document or slide version to 2x PNGs for export. */
  private async exportDiagrams(
    id: string,
    version: number,
  ): Promise<DiagramExportPictures | undefined> {
    if (!this.deps.embeddedDiagrams) return undefined
    const resolved = await this.deps.embeddedDiagrams(id, version).catch(() => null)
    if (resolved?.kind !== 'resolved' || resolved.resolved.svgs.length === 0) return undefined
    const pictures: DiagramExportPictures = {}
    for (const entry of resolved.resolved.svgs) {
      const png = await this.rasterizeDiagram(entry.svg, entry.width, entry.height)
      if (png) {
        pictures[entry.key] = {
          pngBase64: Buffer.from(png).toString('base64'),
          width: entry.width,
          height: entry.height,
          title: entry.title,
        }
      }
    }
    return Object.keys(pictures).length > 0 ? pictures : undefined
  }

  /** A diagram's page as a PNG, drawn from its SVG in the sealed session pictures are drawn in. */
  private async diagramPng(id: string, version: number, page: number): Promise<ExportedFile[]> {
    const [made] = await this.converted(id, version, 'svg', page)
    const size = made && svgSize(Buffer.from(made.bytes).toString('utf8'))
    const png =
      size &&
      (await rasterizeImageToPng(made.bytes, 'image/svg+xml', {
        width: size.width * PNG_SCALE,
        height: size.height * PNG_SCALE,
      }))
    if (!png) throw new Error(t('artifacts.exportFailed', { reason: 'PNG' }))
    return [{ path: 'diagram.png', bytes: png }]
  }

  /** A version's PDF, for a paired device to save: typed PDF-capable versions and HTML pages. */
  async printPdf(id: unknown, version: unknown): Promise<Buffer> {
    const wanted = parseVersion(id, version)
    return this.thumbnails.print(wanted.id, wanted.version)
  }

  /**
   * A workbook's formula results, worked out by its viewer, for the host to write with its
   * formulas; undefined when the viewer could not, and the export goes on without them.
   */
  private async sheetResults(id: string, version: number): Promise<unknown> {
    try {
      return (await this.thumbnails.sheetResults(id, version)) ?? undefined
    } catch (error) {
      log.warn(
        `Could not work out ${id}'s formula results for its export: ${error instanceof Error ? error.message : String(error)}`,
      )
      return undefined
    }
  }

  private async converted(
    id: string,
    version: number,
    format: ArtifactExportFormat,
    sheet?: number,
    results?: unknown,
    diagrams?: DiagramExportPictures,
  ): Promise<ExportedFile[]> {
    const result = await this.deps.exportVersion(id, version, format, sheet, results, diagrams)
    if (result.kind === 'not_found') throw new Error(t('artifacts.notFound'))
    if (result.kind === 'failed')
      throw new Error(t('artifacts.exportFailed', { reason: result.message }))
    return result.files
  }

  /** `artifact:import`. */
  import(
    window: BrowserWindow | null,
    project: unknown,
    kind: unknown,
  ): Promise<ArtifactImportResult> {
    return this.files.import(window, project, kind)
  }

  /** `artifact:close`. */
  close(contents: WebContents, url: unknown): void {
    if (typeof url !== 'string' || url.length > MAX_URL_CHARS) {
      throw new Error('Not an artifact URL')
    }
    this.origins.close(contents, url)
  }

  /** Drops in-flight thumbnail caches after the active Kettu account changes. */
  accountChanged(): void {
    this.thumbnails.clearPending()
  }
}
