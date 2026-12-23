import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowReloadHorizontalIcon,
  Copy01Icon,
  LinkSquare02Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { ARTIFACT_ENTRY, isWebPageFile } from '@shared/artifact-files'
import type { PageErrors } from '@shared/artifact-runtime/page-errors'
import type { ArtifactScrollTarget } from '@shared/artifact-scroll'
import { Icon, Popover } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { errorMessage } from '@renderer/lib/host'
import { usePageWidth, type PageWidth } from '@renderer/stores/artifact-page-width'
import { normalizeWebPageFile, resolveWebPageFile } from './change-walk'
import { compareTool, type CompareSwitch } from './compare-dock'
import { ListCard, type ContentsRow } from './contents-parts'
import type { ArtifactEditor } from './editor'
import { errorCount, errorPlace } from './page-error-handoff'
import { clearPageErrors, usePageErrors } from './page-errors'
import { PageFrame, Waiting } from './page-frame'
import { copyPageErrors, pageWidthIcon, pageWidthItems, pageWidthLabel } from './page-sheet-helpers'
import { framePageUrl, type ShownVersion } from './use-artifact'
import { DockButton, DockMenu, ViewerDock, ViewerZoom, type DockAsk } from './viewer-dock'
import { useShell } from './viewer-shell-context'
import { WriterTag } from './viewer-states'
import { useFollowScroll, type AgentFollow } from './agent-follow-model'
import './page-sheet.css'

/** Where the version and writer tags sit, over the page's top left corner. */
const TAG_INSET = 12

interface Geometry {
  left: number
  width: number
  /** The width the page is laid out at, before it is scaled. */
  layout: number
  scale: number
}

function geometry(room: number, width: PageWidth, zoom: number): Geometry {
  const free = Math.max(120, room)
  if (width === 'fill') return { left: 0, width: free, layout: free / zoom, scale: zoom }
  // A device's width scales down to the room; larger than it by the zoom, it scrolls sideways.
  const scale = Math.min(1, free / width) * zoom
  const shown = width * scale
  return { left: Math.max(0, (free - shown) / 2), width: shown, layout: width, scale }
}

/** The sizes a page can be looked at in, besides the width it is laid out at. */
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5]

/** What a sheet hands to an agent: the errors to fix, or the page to ask about. */
export interface SheetAgent {
  /** The agent's name, for "Ask Claude Code" and "Sent to Claude Code". */
  name: string
  mark: ReactNode
  ask: (() => void) | null
  fixErrors: (pages: readonly PageErrors[]) => Promise<boolean>
}

/**
 * A web page artifact filling the content area, the pills and the dock floating over it: laid out
 * at the width chosen for the artifact, centred when narrower than the room and scaled down when
 * wider. It takes clicks only in View; the editor holds it still otherwise.
 */
export function PageSheet({
  id,
  panel,
  url,
  shown,
  title,
  reloads,
  since,
  editor,
  before,
  stopped,
  onRestart,
  onReload,
  onBrowser,
  compare,
  agent,
  ask,
  writer,
  rows,
  file,
  onFile,
  follow = null,
  skipInitialRestore = false,
}: {
  id: string
  /** Session or panel identifier used to isolate saved scroll positions. */
  panel: string
  url: string
  shown: ShownVersion
  title: string
  reloads: number
  since: number
  editor?: ArtifactEditor
  /** The version shown when it is earlier than the newest, for its tag. */
  before: number | null
  stopped: boolean
  onRestart: () => void
  onReload: () => void
  onBrowser: (() => void) | null
  compare: CompareSwitch | null
  agent: SheetAgent | null
  /** Asking an agent about the page, last among the tools. */
  ask: DockAsk | null
  /** The website's pages, for the contents card; one page alone has none. */
  rows: readonly ContentsRow[]
  /** The agent whose running turn writes the page, which holds it whole until the turn ends. */
  writer: { name: string; mark: ReactNode } | null
  /** The HTML file on screen, null for the entry: asked for, or reached by a link in the page. */
  file: string | null
  onFile: (file: string | null) => void
  /** The agent writing it, for Follow. */
  follow?: AgentFollow | null
  /** True when an explicit open or anchor request should override saved scroll restoration. */
  skipInitialRestore?: boolean
}) {
  const { t } = useTranslation('artifacts')
  const root = useRef<HTMLDivElement>(null)
  // The cover lies over the sheet, outside the page's scale.
  const [ready, setReady] = useState(false)
  const [room, setRoom] = useState(0)
  const width = usePageWidth(id)
  const origin = url.slice(0, -1)
  const errors = usePageErrors(origin)
  const { tier } = useShell()
  const [zoom, setZoom] = useState(1)

  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const resizeDefer = createShellResizeDeferrer(el, () => {
      setRoom(Math.round(el.clientWidth))
    })
    const observer = new ResizeObserver(([entry]) => {
      if (resizeDefer.defer()) return
      if (entry) setRoom(Math.round(entry.contentRect.width))
    })
    observer.observe(el)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [])

  // The file the frame loads: one asked for at once, and on a new version or a reload the one a
  // link in the page led to, which the frame already shows until then. Each ask loads, even the
  // file the frame was given last, since a link may have led it elsewhere since.
  const safeFile = normalizeWebPageFile(file)
  const [reached, setReached] = useState<string | null | undefined>(undefined)
  const [load, setLoad] = useState({ file: safeFile, seq: 0 })
  const [was, setWas] = useState({ file: safeFile, version: shown.version, reloads })
  if (was.file !== safeFile || was.version !== shown.version || was.reloads !== reloads) {
    setWas({ file: safeFile, version: shown.version, reloads })
    if (was.file !== safeFile && safeFile !== reached) {
      setLoad((l) => ({ file: safeFile, seq: l.seq + 1 }))
    } else if (was.version !== shown.version || was.reloads !== reloads) {
      setLoad((l) => ({ file: safeFile, seq: l.seq }))
    }
  }
  const resolved = resolveWebPageFile(load.file, shown.paths)
  const loads = resolved === ARTIFACT_ENTRY ? null : resolved
  const src = framePageUrl(url, shown, loads ? { group: 0, index: 0, file: loads } : undefined)
  const scrollTarget = useMemo<ArtifactScrollTarget>(
    () => ({ panel, artifactId: id, version: shown.version, page: resolved }),
    [panel, id, shown.version, resolved],
  )
  const navigated = (path: string): void => {
    if (!isWebPageFile(path) || !shown.paths.has(path)) return
    const next = normalizeWebPageFile(path)
    setReached(next)
    if (next !== safeFile) onFile(next)
  }
  // What the page reported belongs to the load it came from: another load starts with none.
  useEffect(() => clearPageErrors(origin), [origin, src, reloads, load.seq, stopped])

  // Follow: the file the agent writes, when it is not the one on screen, shows the chip, and a
  // reveal opens it.
  const agentPlace = follow?.writing.place
  const agentFile =
    agentPlace?.kind === 'file' && isWebPageFile(agentPlace.path) ? agentPlace.path : null
  const onScreen = resolveWebPageFile(safeFile, shown.paths)
  const onSight = follow?.onSight
  useEffect(() => {
    if (!onSight) return
    onSight(agentFile === null ? null : agentFile === onScreen ? 'in' : 'below', agentFile)
  }, [onSight, agentFile, onScreen])
  const revealSeq = follow?.reveal ?? ''
  const followScroll = useFollowScroll(follow)
  const markRevealed = followScroll.revealed
  const agentAt = useRef(agentFile)
  useEffect(() => {
    agentAt.current = agentFile
  })
  useEffect(() => {
    const at = agentAt.current
    if (!revealSeq || at === null || !isWebPageFile(at)) return
    markRevealed()
    onFile(normalizeWebPageFile(at))
  }, [revealSeq, markRevealed, onFile])
  const movedByUser = followScroll.moved
  const lastFile = useRef(onScreen)
  useEffect(() => {
    if (lastFile.current === onScreen) return
    lastFile.current = onScreen
    movedByUser()
  }, [onScreen, movedByUser])

  const g = geometry(room || 1280, width, zoom)
  const fill = width === 'fill'
  return (
    <>
      <div ref={root} className="aps-room">
        {room > 0 && (
          <div
            className="aps-sheet"
            data-stopped={stopped || undefined}
            data-writing={writer ? '' : undefined}
            data-fill={fill || undefined}
            style={{ left: g.left, width: g.width }}
          >
            {stopped ? (
              <div role="alert" className="aps-stopped">
                <b>{t('viewer.stoppedTitle')}</b>
                <span>{t('viewer.stoppedDescription')}</span>
                <Button
                  size="sm"
                  icon={<Icon icon={ArrowReloadHorizontalIcon} size={14} />}
                  onClick={onRestart}
                >
                  {t('viewer.reload')}
                </Button>
              </div>
            ) : (
              <div
                className="aps-scaler"
                style={
                  fill && g.scale === 1
                    ? undefined
                    : {
                        width: g.layout,
                        height: `${100 / g.scale}%`,
                        transform: g.scale === 1 ? undefined : `scale(${g.scale})`,
                      }
                }
              >
                <PageFrame
                  key={url}
                  url={url}
                  src={src}
                  title={title}
                  reloads={reloads + load.seq}
                  since={since}
                  editor={editor}
                  scale={g.scale}
                  cover={false}
                  onReady={setReady}
                  onNavigated={navigated}
                  scrollTarget={scrollTarget}
                  skipInitialRestore={skipInitialRestore}
                />
              </div>
            )}
            {!stopped && !ready && <Waiting since={since} id={id} />}
          </div>
        )}
        {room > 0 && writer && (
          <WriterTag
            mark={writer.mark}
            name={writer.name}
            className="aps-writer"
            style={{ left: g.left + TAG_INSET, top: TAG_INSET }}
          />
        )}
        {/* Narrow, the dock says which version this is; an earlier one opened has the notice. */}
        {room > 0 && before !== null && tier !== 'narrow' && (
          <span className="aps-before" style={{ left: g.left + TAG_INSET, top: TAG_INSET }}>
            {t('sheet.before', { version: before })}
          </span>
        )}
      </div>
      {rows.length > 1 && (
        <ListCard
          artifactId={id}
          label={t('sheet.files')}
          rows={rows}
          current={onScreen}
          onPick={(path) => onFile(normalizeWebPageFile(path))}
        />
      )}
      <ViewerDock
        ask={ask}
        tools={[
          {
            id: 'width',
            group: 'page',
            node: <WidthMenu id={id} width={width} scale={g.scale / zoom} />,
            more: [
              {
                label: t('sheet.width.label'),
                icon: pageWidthIcon(width),
                submenu: pageWidthItems(id, width, t),
              },
            ],
          },
          {
            id: 'reload',
            group: 'page',
            node: (
              <DockButton
                label={t('viewer.reload')}
                icon={ArrowReloadHorizontalIcon}
                onClick={stopped ? onRestart : onReload}
              />
            ),
            more: [
              {
                label: t('viewer.reload'),
                icon: ArrowReloadHorizontalIcon,
                onSelect: stopped ? onRestart : onReload,
              },
            ],
          },
          onBrowser && {
            id: 'browser',
            group: 'page',
            node: (
              <DockButton
                label={t('viewer.openInBrowser')}
                icon={LinkSquare02Icon}
                onClick={onBrowser}
              />
            ),
            more: [
              { label: t('viewer.openInBrowser'), icon: LinkSquare02Icon, onSelect: onBrowser },
            ],
          },
          compare && compareTool(compare, t),
          errors.length > 0 && {
            id: 'errors',
            group: 'errors',
            node: <ErrorChip errors={errors} agent={agent} onCopy={() => copyPageErrors(errors)} />,
          },
        ]}
      />
      <ViewerZoom
        label={t('canvas.zoom', { percent: Math.round(zoom * 100) })}
        name={t('tools.zoom')}
        disabled={stopped}
        onStep={(direction) =>
          setZoom(
            (was) =>
              (direction > 0 ? ZOOMS.find((z) => z > was) : ZOOMS.findLast((z) => z < was)) ?? was,
          )
        }
        items={ZOOMS.map((z) => ({
          label: t('canvas.zoom', { percent: z * 100 }),
          checked: z === zoom,
          onSelect: () => setZoom(z),
        }))}
      />
    </>
  )
}

/** How long "Sent to" stays before the error popover closes. */
const SENT_MS = 2_400

/** Fill, or a device's width: "1280 · 78%" on the button while that width is scaled down. */
function WidthMenu({ id, width, scale }: { id: string; width: PageWidth; scale: number }) {
  const { t } = useTranslation('artifacts')
  const { tier } = useShell()
  const label = pageWidthLabel(width, scale, t)
  return (
    <DockMenu
      label={t('sheet.width.button', { width: label })}
      title={t('sheet.width.label')}
      icon={pageWidthIcon(width)}
      items={pageWidthItems(id, width, t)}
    >
      {tier === 'narrow' ? null : <span className="aps-width__label">{label}</span>}
    </DockMenu>
  )
}

/** "1 error" while the page has reported any: what it said, to copy or to hand to the agent. */
function ErrorChip({
  errors,
  agent,
  onCopy,
}: {
  errors: readonly PageErrors[]
  agent: SheetAgent | null
  onCopy: () => void
}) {
  const { t } = useTranslation('artifacts')
  const [open, setOpen] = useState(false)
  const [sent, setSent] = useState(false)
  const [sending, setSending] = useState(false)
  const count = errorCount(errors)
  const close = () => {
    setOpen(false)
    setSent(false)
  }
  // Said, the popover goes by itself.
  useEffect(() => {
    if (!sent) return
    const timer = setTimeout(() => {
      setOpen(false)
      setSent(false)
    }, SENT_MS)
    return () => clearTimeout(timer)
  }, [sent])
  const fix = () => {
    if (!agent || sending) return
    setSending(true)
    agent
      .fixErrors(errors)
      .then((done) => {
        if (done) setSent(true)
        else close()
      })
      .catch((error: unknown) =>
        toast(t('sheet.errors.failed', { error: errorMessage(error) }), undefined, {
          tone: 'warning',
        }),
      )
      .finally(() => setSending(false))
  }
  const many = errors.length > 1
  return (
    <span className="ui-as-anchor aps-errors">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        className="avs-dock__btn aps-errchip"
        data-text=""
      >
        <span className="aps-errchip__dot" aria-hidden />
        {t('sheet.errors.chip', { count })}
      </button>
      <Popover open={open} onClose={close} side="top" align="end" className="aps-errpop">
        {sent && agent ? (
          <span role="status" className="aps-errpop__sent">
            <Icon icon={Tick02Icon} size={15} />
            {t('sheet.errors.sent', { agent: agent.name })}
          </span>
        ) : (
          <span className="aps-errpop__in">
            <b>{t('sheet.errors.title', { count })}</b>
            <span className="aps-errpop__list">
              {errors.map((page) => (
                <span key={page.path} className="aps-errpop__page">
                  {many && <small className="aps-errpop__path">{page.path}</small>}
                  {page.errors.map((error, i) => {
                    const place = errorPlace(error)
                    return (
                      <span key={i} className="aps-errpop__code">
                        <code>{error.message}</code>
                        <small>
                          {error.kind === 'rejection'
                            ? place
                              ? t('sheet.errors.rejectionAt', { place })
                              : t('sheet.errors.rejection')
                            : (place ?? page.path)}
                        </small>
                      </span>
                    )
                  })}
                  {page.dropped > 0 && (
                    <small className="aps-errpop__more">
                      {t('sheet.errors.more', { count: page.dropped })}
                    </small>
                  )}
                </span>
              ))}
            </span>
            <span className="aps-errpop__acts">
              <Button
                variant="secondary"
                size="sm"
                icon={<Icon icon={Copy01Icon} size={14} />}
                onClick={onCopy}
              >
                {t('sheet.errors.copy')}
              </Button>
              {agent && (
                <Button
                  size="sm"
                  loading={sending}
                  icon={<span className="aps-ask__mark">{agent.mark}</span>}
                  onClick={fix}
                >
                  {t('sheet.errors.fix', { agent: agent.name })}
                </Button>
              )}
            </span>
          </span>
        )}
      </Popover>
    </span>
  )
}
