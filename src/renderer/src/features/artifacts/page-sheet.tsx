import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDown01Icon,
  ArrowReloadHorizontalIcon,
  Copy01Icon,
  LinkSquare02Icon,
  MoreHorizontalIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { ARTIFACT_ENTRY, isWebPageFile } from '@shared/artifact-files'
import type { PageErrors } from '@shared/artifact-runtime/page-errors'
import type { ArtifactScrollTarget } from '@shared/artifact-scroll'
import { Dropdown, Icon, Popover, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { errorMessage } from '@renderer/lib/host'
import { usePageWidth, type PageWidth } from '@renderer/stores/artifact-page-width'
import { normalizeWebPageFile, resolveWebPageFile } from './change-walk'
import { CompareDock, type CompareSwitch } from './compare-dock'
import type { ArtifactEditor } from './editor'
import { errorCount, errorPlace } from './page-error-handoff'
import { clearPageErrors, usePageErrors } from './page-errors'
import { PageFrame, Waiting } from './page-frame'
import { copyPageErrors, pageWidthIcon, pageWidthItems, pageWidthLabel } from './page-sheet-helpers'
import { framePageUrl, type ShownVersion } from './use-artifact'
import { DockButton, DockRule, ViewerSlot } from './viewer-shell'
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

function geometry(room: number, width: PageWidth): Geometry {
  const free = Math.max(120, room)
  if (width === 'fill') return { left: 0, width: free, layout: free, scale: 1 }
  if (width <= free) return { left: (free - width) / 2, width, layout: width, scale: 1 }
  return { left: 0, width: free, layout: width, scale: free / width }
}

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
  writer,
  file,
  onFile,
  onScale,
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
  /** The agent whose running turn writes the page, which holds it whole until the turn ends. */
  writer: { name: string; mark: ReactNode } | null
  /** The HTML file on screen, null for the entry: asked for, or reached by a link in the page. */
  file: string | null
  onFile: (file: string | null) => void
  /** The current scale factor when a fixed device width is scaled down to fit. */
  onScale?: (scale: number) => void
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
  const { tier, where } = useShell()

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

  const g = geometry(room || 1280, width)
  const fill = width === 'fill'
  useEffect(() => {
    onScale?.(g.scale)
  }, [g.scale, onScale])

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
                  fill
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
        {/* Narrow, the pill above says which version this is. */}
        {room > 0 && before !== null && tier !== 'narrow' && (
          <span className="aps-before" style={{ left: g.left + TAG_INSET, top: TAG_INSET }}>
            {t('sheet.before', { version: before })}
          </span>
        )}
      </div>
      {where !== 'panel' && (
        <ViewerSlot slot="dock">
          <WidthMenu id={id} width={width} scale={g.scale} />
          <DockRule />
          <DockButton
            label={t('viewer.reload')}
            icon={ArrowReloadHorizontalIcon}
            onClick={stopped ? onRestart : onReload}
          />
          <SheetDockRest
            onBrowser={onBrowser}
            compare={compare}
            errors={errors}
            agent={agent}
            onCopy={() => copyPageErrors(errors)}
          />
        </ViewerSlot>
      )}
    </>
  )
}

function SheetDockRest({
  onBrowser,
  compare,
  errors,
  agent,
  onCopy,
}: {
  onBrowser: (() => void) | null
  compare: CompareSwitch | null
  errors: readonly PageErrors[]
  agent: SheetAgent | null
  onCopy: () => void
}) {
  const { t } = useTranslation('artifacts')
  const { tier } = useShell()
  const narrow = tier === 'narrow'
  const ask = agent?.ask ?? null
  const more: MenuItem[] = narrow
    ? [
        ...(onBrowser
          ? [{ label: t('viewer.openInBrowser'), icon: LinkSquare02Icon, onSelect: onBrowser }]
          : []),
        ...(ask && agent
          ? [
              {
                label: t('sheet.ask', { agent: agent.name }),
                logo: agent.mark,
                onSelect: ask,
              },
            ]
          : []),
      ]
    : []
  return (
    <>
      {!narrow && onBrowser && (
        <DockButton label={t('viewer.openInBrowser')} icon={LinkSquare02Icon} onClick={onBrowser} />
      )}
      {compare && <CompareDock compare={compare} />}
      {errors.length > 0 && <ErrorChip errors={errors} agent={agent} onCopy={onCopy} />}
      {narrow
        ? more.length > 0 && (
            <>
              <DockRule />
              <Dropdown
                side="top"
                align="end"
                items={more}
                trigger={({ open, toggle }) => (
                  <button
                    type="button"
                    aria-label={t('viewer.more')}
                    title={t('viewer.more')}
                    aria-expanded={open}
                    onClick={toggle}
                    className="avs-dock__btn"
                  >
                    <Icon icon={MoreHorizontalIcon} size={15} />
                  </button>
                )}
              />
            </>
          )
        : ask &&
          agent && (
            <>
              <DockRule />
              <button
                type="button"
                title={t('sheet.ask', { agent: agent.name })}
                aria-label={tier === 'middle' ? t('sheet.ask', { agent: agent.name }) : undefined}
                onClick={ask}
                className="avs-dock__btn aps-ask"
                data-text={tier === 'middle' ? undefined : ''}
              >
                <span className="aps-ask__mark" aria-hidden>
                  {agent.mark}
                </span>
                {tier !== 'middle' && t('sheet.ask', { agent: agent.name })}
              </button>
            </>
          )}
    </>
  )
}

/** How long "Sent to" stays before the error popover closes. */
const SENT_MS = 2_400

/** Fill, or a device's width: "1280 · 78%" on the button while that width is scaled down. */
export function WidthMenu({
  id,
  width,
  scale,
  side = 'top',
  variant = 'dock',
}: {
  id: string
  width: PageWidth
  scale: number
  side?: 'top' | 'bottom'
  variant?: 'dock' | 'bar'
}) {
  const { t } = useTranslation('artifacts')
  const label = pageWidthLabel(width, scale, t)
  const items = pageWidthItems(id, width, t)
  return (
    <Dropdown
      side={side}
      align={variant === 'bar' ? 'end' : 'start'}
      items={items}
      title={t('sheet.width.label')}
      trigger={({ open, toggle }) =>
        variant === 'bar' ? (
          <button
            type="button"
            aria-label={t('sheet.width.button', { width: label })}
            aria-expanded={open}
            aria-haspopup="menu"
            onClick={toggle}
            className="avs-ctx__btn avs-ctx__size"
          >
            <Icon icon={pageWidthIcon(width)} size={14} />
            <span>{label}</span>
            <Icon icon={ArrowDown01Icon} size={11} />
          </button>
        ) : (
          <button
            type="button"
            aria-label={t('sheet.width.button', { width: label })}
            aria-expanded={open}
            aria-haspopup="menu"
            onClick={toggle}
            className="avs-dock__btn aps-width"
            data-text=""
          >
            <span className="aps-width__label">{label}</span>
            <Icon icon={ArrowDown01Icon} size={13} />
          </button>
        )
      }
    />
  )
}

/** "1 error" while the page has reported any: what it said, to copy or to hand to the agent. */
export function ErrorChip({
  errors,
  agent,
  onCopy,
  side = 'top',
  variant = 'dock',
}: {
  errors: readonly PageErrors[]
  agent: SheetAgent | null
  onCopy: () => void
  side?: 'top' | 'bottom'
  variant?: 'dock' | 'bar'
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
    <>
      {variant === 'dock' && <DockRule />}
      <span className="ui-as-anchor aps-errors">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => (open ? close() : setOpen(true))}
          className={variant === 'bar' ? 'avs-ctx__btn aps-errchip' : 'avs-dock__btn aps-errchip'}
          data-text={variant === 'dock' ? '' : undefined}
        >
          <span className="aps-errchip__dot" aria-hidden />
          {t('sheet.errors.chip', { count })}
        </button>
        <Popover open={open} onClose={close} side={side} align="end" className="aps-errpop">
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
    </>
  )
}
