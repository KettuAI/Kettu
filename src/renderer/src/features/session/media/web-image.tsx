import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Alert02Icon, Copy01Icon, LinkSquare02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { addressRisk, type AddressRisk } from '@shared/address-risk'
import { MAX_IMAGES_PER_REPLY } from '@shared/remote-images'
import { Button } from '@renderer/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Spinner } from '@renderer/components/ui/spinner'
import { ProjectPathContext } from '@renderer/features/files/file-refs'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyWithToast } from '@renderer/lib/clipboard'
import { cn } from '@renderer/lib/utils'
import { openViewer } from '@renderer/stores/viewer'
import { ConfirmedLink } from '../link-confirm'
import { LiveContext } from '../markdown/live'
import type { ImageDimension } from '../markdown/local-images'
import { openSessionLink } from '../open-link'
import { RiskyAddress } from '../risky-address'
import { alwaysLoadRiskyLinks, siteInWords, useLoadsRiskyLinks } from '../risky-links'
import { FrameRing } from './frame'
import { EntryIdContext } from './grants'
import { useNearView } from './near-view'
import { ReplyPicture } from './reply-picture'
import { useStoredImage } from './stored-image'
import type { ViewerSource } from './viewer-items'
import {
  autoLoadWebImage,
  cancelWebImage,
  countWebImage,
  dropWebImage,
  findWebImage,
  imageSiteOf,
  loadWebImage,
  showWebImage,
  useRemainingWebImages,
  useTrustsImageSite,
  useWebImage,
  useWebImagesKnown,
  type WebImageState,
} from './web-images'

interface WebImageProps {
  sessionId: string
  url: string
  /** What the reply calls it; empty when it does not say. */
  alt: string
  maxWidth?: ImageDimension | null
  maxHeight?: number
}

/**
 * A picture of a reply that lies on the web. It loads once it comes near the view and its text is
 * written, as an address still being written says only part of what it holds. One whose address
 * seems to carry something waits for the user instead, and so do those past the first many of a
 * reply. A loaded one looks and works as a local picture does.
 */
export function WebImage(props: WebImageProps) {
  const { sessionId, url } = props
  const entryId = useContext(EntryIdContext)
  const written = !useContext(LiveContext)
  const place = useRef<HTMLSpanElement>(null)
  const near = useNearView(place)
  const state = useWebImage(sessionId, url)
  const site = imageSiteOf(url)
  const risk = useMemo(() => addressRisk(url), [url])
  const loadsAll = useLoadsRiskyLinks()
  const exempt = useTrustsImageSite(site) || loadsAll
  const known = useWebImagesKnown(sessionId, entryId)

  useEffect(
    () => (entryId === null || !written ? undefined : showWebImage(sessionId, entryId, url)),
    [sessionId, entryId, url, written],
  )
  const status = state?.status
  useEffect(() => {
    if (written && status === undefined) findWebImage(sessionId, url)
  }, [written, status, sessionId, url])
  useEffect(() => {
    if (status === 'saved') countWebImage(sessionId, entryId, url)
  }, [status, sessionId, entryId, url])
  const held = state?.status === 'idle' ? state.held : undefined
  const loadsItself = held !== 'user' && (exempt || (risk === null && held !== 'many')) && written
  const loadsNow = loadsItself && near && known && status === 'idle'
  useEffect(() => {
    if (loadsNow) autoLoadWebImage(sessionId, entryId, url, !exempt)
  }, [loadsNow, sessionId, entryId, url, exempt])

  // Whoever loads by keyboard goes on from the picture.
  const asked = useRef(false)
  useEffect(() => {
    if (!asked.current || (status !== 'saved' && status !== 'failed')) return
    asked.current = false
    if (document.activeElement !== document.body) return
    place.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
  }, [status])
  const load = () => {
    asked.current = true
    loadWebImage(sessionId, url)
  }

  return (
    <span
      ref={place}
      data-web-image={status ?? 'unknown'}
      className={cn(
        status !== 'saved' &&
          status !== 'unavailable' &&
          'my-1 inline-flex w-full max-w-110 flex-col align-top first:mt-0 last:mb-0',
      )}
    >
      {state?.status === 'saved' ? (
        <LoadedImage {...props} site={site} state={state} near={near} />
      ) : state?.status === 'unavailable' ? (
        <ConfirmedLink url={url} preview={false}>
          {props.alt || site}
        </ConfirmedLink>
      ) : state?.status === 'failed' ? (
        <FailedImage {...props} state={state} onRetry={load} />
      ) : status === 'idle' && !loadsItself ? (
        <HeldImage
          {...props}
          entryId={entryId}
          risk={exempt ? null : risk}
          many={held === 'many'}
          onLoad={load}
        />
      ) : (
        <ComingImage {...props} loading={status === 'loading'} near={near} />
      )}
    </span>
  )
}

function AddressEntries({ sessionId, url }: { sessionId: string; url: string }) {
  const { t } = useTranslation('session')
  return (
    <>
      <ContextMenuItem onClick={() => openSessionLink(url, sessionId)}>
        <Glyph icon={LinkSquare02Icon} />
        {t('webImage.openLink')}
      </ContextMenuItem>
      <ContextMenuItem onClick={() => copyWithToast(url, t('viewer.copied'))}>
        <Glyph icon={Copy01Icon} />
        {t('webImage.copyAddress')}
      </ContextMenuItem>
    </>
  )
}

/** The frame of a picture that is not there: what about it, and what can be done. */
function PictureFrame({
  sessionId,
  url,
  alt,
  busy = false,
  children,
  aside,
}: WebImageProps & { busy?: boolean; children: ReactNode; aside?: ReactNode }) {
  const [address] = useState(() => url.replace(/^https?:\/\//i, ''))
  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger
          render={<span aria-busy={busy || undefined} />}
          className="relative flex min-h-33 w-full min-w-0 flex-col items-center justify-center rounded-code bg-subtle px-5 py-4 text-center"
        >
          <FrameRing />
          {children}
        </ContextMenuTrigger>
        <ContextMenuContent>
          <AddressEntries sessionId={sessionId} url={url} />
        </ContextMenuContent>
      </ContextMenu>
      <span className="mt-1.5 flex w-0 min-w-full gap-2.5 text-hint text-tertiary">
        <span title={url} className="min-w-0 truncate">
          {alt ? `${alt} · ${address}` : address}
        </span>
        {aside}
      </span>
    </>
  )
}

function FrameWords({
  title,
  detail,
  warns = false,
}: {
  title: string
  detail?: string | null
  warns?: boolean
}) {
  return (
    <>
      <span className="flex items-center gap-1.5 text-control leading-5 text-primary">
        {warns && <Glyph icon={Alert02Icon} className="size-3.75 shrink-0 text-warning" />}
        {title}
      </span>
      {detail && (
        <span className="mt-0.5 max-w-[34em] text-hint text-balance text-secondary [overflow-wrap:anywhere]">
          {detail}
        </span>
      )}
    </>
  )
}

function FrameButtons({ children }: { children: ReactNode }) {
  return <span className="mt-2.5 flex flex-wrap justify-center gap-2">{children}</span>
}

const FRAME_BUTTON = 'pointer-coarse:h-9'

/** On its way, or about to be. Nothing shows at first, so a quick one does not flash. */
function ComingImage({
  loading,
  near,
  ...props
}: WebImageProps & { loading: boolean; near: boolean }) {
  const { t } = useTranslation(['session', 'common'])
  return (
    <PictureFrame {...props} busy>
      {near && (
        <span className="flex animate-in flex-col items-center fade-in fill-mode-both delay-300 duration-(--duration-fast)">
          <span className="flex items-center gap-1.5 text-control leading-5 text-secondary">
            <Spinner className="size-3.75" />
            {t('webImage.loading')}
          </span>
          {loading && (
            <FrameButtons>
              <Button
                variant="outline"
                size="sm"
                className={FRAME_BUTTON}
                onClick={() => cancelWebImage(props.sessionId, props.url)}
              >
                {t('common:actions.cancel')}
              </Button>
            </FrameButtons>
          )}
        </span>
      )}
    </PictureFrame>
  )
}

/** One that waits for the user, with the reason, so it does not read as broken. */
function HeldImage({
  entryId,
  risk,
  many,
  onLoad,
  ...props
}: WebImageProps & {
  entryId: string | null
  risk: AddressRisk | null
  many: boolean
  onLoad: () => void
}) {
  const { t } = useTranslation('session')
  const { sessionId, url } = props
  const remaining = useRemainingWebImages(sessionId, entryId)
  const site = siteInWords(url)
  const why =
    risk?.kind === 'secret'
      ? t('webImage.secret', { site })
      : risk
        ? t('webImage.long', { site, count: risk.length })
        : many
          ? t('webImage.many', { max: MAX_IMAGES_PER_REPLY })
          : null
  const rest = many && risk === null && remaining.length > 1 ? remaining : null
  return (
    <PictureFrame {...props} aside={risk && <AddressButton url={url} risk={risk} />}>
      <FrameWords title={t('webImage.heldTitle')} detail={why} warns={risk?.kind === 'secret'} />
      <FrameButtons>
        <Button
          variant="outline"
          size="sm"
          className={FRAME_BUTTON}
          onClick={() => {
            onLoad()
            for (const other of rest ?? []) loadWebImage(sessionId, other)
          }}
        >
          {rest ? t('webImage.showRest', { count: rest.length }) : t('webImage.show')}
        </Button>
        {why !== null && (
          <Button
            variant="outline"
            size="sm"
            className={FRAME_BUTTON}
            onClick={() => void alwaysLoadRiskyLinks()}
          >
            {t('riskyLinks.always')}
          </Button>
        )}
      </FrameButtons>
    </PictureFrame>
  )
}

function AddressButton({ url, risk }: { url: string; risk: AddressRisk }) {
  const { t } = useTranslation('session')
  return (
    <Popover>
      <PopoverTrigger className="relative shrink-0 cursor-pointer rounded-xs text-secondary pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-2.5 underline decoration-border-strong underline-offset-3 focus-ring hover:text-primary">
        {t('webImage.address')}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(440px,calc(100vw-24px))]">
        <RiskyAddress url={url} risk={risk} />
      </PopoverContent>
    </Popover>
  )
}

function FailedImage({
  state,
  onRetry,
  ...props
}: WebImageProps & {
  state: Extract<WebImageState, { status: 'failed' }>
  onRetry: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const why = (): string => {
    const { reason, code } = state
    if (reason === 'status' && code !== undefined) {
      if (code === 404 || code === 410) return t('webImage.failed.gone', { code })
      if (code === 401 || code === 403) return t('webImage.failed.denied', { code })
      return t('webImage.failed.status', { code })
    }
    return t(`webImage.failed.${reason === 'status' ? 'unreachable' : reason}`)
  }
  return (
    <PictureFrame {...props}>
      <FrameWords title={t('webImage.failedTitle')} detail={why()} warns />
      <FrameButtons>
        <Button variant="outline" size="sm" className={FRAME_BUTTON} onClick={onRetry}>
          {t('common:actions.retry')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          className={FRAME_BUTTON}
          onClick={() => openSessionLink(props.url, props.sessionId)}
        >
          {t('webImage.openLink')}
        </Button>
      </FrameButtons>
    </PictureFrame>
  )
}

/** The file's name in the address, for one that ends as a picture's does. */
function fileNameOf(url: string): string | null {
  const last = URL.parse(url)?.pathname.split('/').pop() ?? ''
  if (!/\.(?:png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(last)) return null
  try {
    return decodeURIComponent(last).replace(/[/\\]/g, '_')
  } catch {
    return last
  }
}

function LoadedImage({
  sessionId,
  url,
  alt,
  maxWidth,
  maxHeight,
  site,
  state,
  near,
}: WebImageProps & {
  site: string
  state: Extract<WebImageState, { status: 'saved' }>
  near: boolean
}) {
  const { t } = useTranslation('session')
  const projectPath = useContext(ProjectPathContext)
  const entryId = useContext(EntryIdContext)
  const stored = useStoredImage(sessionId, state.hash, near)
  const [name] = useState(() => fileNameOf(url))
  const source: ViewerSource = { kind: 'stored', hash: state.hash }
  const key = `${entryId ?? sessionId}:web:${state.hash}`
  const label = alt || name || site

  // Its file is gone, so it waits for a click again.
  const gone = stored.state === 'failed'
  useEffect(() => {
    if (gone) dropWebImage(sessionId, url, false)
  }, [gone, sessionId, url])

  return (
    <ReplyPicture
      picture={{ source, sessionId, projectPath, name }}
      src={stored.state === 'ready' ? stored.url || null : null}
      label={label}
      alt={alt}
      known={state.size}
      surface="checker"
      caption={(pixels) => (
        <span className="@container flex">
          <span className="flex w-full min-w-0">
            {alt && <span className="min-w-[3em] shrink-[99] truncate">{alt}</span>}
            {pixels && (
              <span className="hidden shrink-0 whitespace-pre @min-[300px]:inline">
                {alt && ' · '}
                {t('media.pixels', pixels)}
              </span>
            )}
            <span className="min-w-0 truncate whitespace-pre">
              {(alt || pixels) && (
                <span className={cn(!alt && 'hidden @min-[300px]:inline')}> · </span>
              )}
              {site}
            </span>
          </span>
        </span>
      )}
      title={[alt, state.size && t('media.pixels', state.size), site].filter(Boolean).join(' · ')}
      viewerKey={key}
      maxWidth={maxWidth}
      maxHeight={maxHeight}
      menu={
        <>
          <ContextMenuSeparator />
          <AddressEntries sessionId={sessionId} url={url} />
        </>
      }
      onOpen={(from) =>
        openViewer({
          sessionId,
          projectPath,
          draft: sessionId,
          item: { key, source, name: name ?? (alt || site), alt },
          from,
        })
      }
      onFailed={() => dropWebImage(sessionId, url, true)}
    />
  )
}
