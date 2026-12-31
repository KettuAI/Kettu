import {
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type MouseEventHandler,
  type ReactNode,
} from 'react'
import {
  ArrowDown01Icon,
  Cancel01Icon,
  Copy01Icon,
  Globe02Icon,
  Image01Icon,
  LinkSquare02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { mayTrustImageSite } from '@shared/remote-images'
import { Button } from '@renderer/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { ProjectPathContext } from '@renderer/features/files/file-refs'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyWithToast } from '@renderer/lib/clipboard'
import { cn } from '@renderer/lib/utils'
import { openViewer } from '@renderer/stores/viewer'
import { ConfirmedLink } from '../link-confirm'
import type { ImageDimension } from '../markdown/local-images'
import { openSessionLink } from '../open-link'
import { FrameRing } from './frame'
import { EntryIdContext } from './grants'
import { useNearView } from './near-view'
import { ReplyPicture } from './reply-picture'
import { useStoredImage } from './stored-image'
import type { ViewerSource } from './viewer-items'
import {
  cancelWebImage,
  dropWebImage,
  findWebImage,
  imageSiteOf,
  loadTrustedWebImage,
  loadWebImage,
  showWebImage,
  trustImageSite,
  untrustImageSite,
  useTrustsImageSite,
  useWaitingWebImages,
  useWebImage,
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
 * A picture of a reply that lies on the web. Its site is asked for nothing until the user clicks
 * Load, or trusts the site; till then it is a box with its name and its site. A loaded one looks
 * and works as a local picture does, and one that did not come is the link to it, with the reason.
 */
export function WebImage(props: WebImageProps) {
  const { sessionId, url } = props
  const entryId = useContext(EntryIdContext)
  const place = useRef<HTMLSpanElement>(null)
  const near = useNearView(place)
  const state = useWebImage(sessionId, url)
  const ownSite = imageSiteOf(url)
  // A redirect that stopped waits for the site it leads to.
  const site = (state?.status === 'idle' && state.site) || ownSite
  const trusted = useTrustsImageSite(site)

  useEffect(
    () => (entryId === null ? undefined : showWebImage(sessionId, entryId, url)),
    [sessionId, entryId, url],
  )
  const unknown = state === undefined
  useEffect(() => {
    if (near && unknown) findWebImage(sessionId, url)
  }, [near, unknown, sessionId, url])
  const loadsItself = near && trusted && state?.status === 'idle' && !state.held
  useEffect(() => {
    if (loadsItself) loadTrustedWebImage(sessionId, url)
  }, [loadsItself, sessionId, url])

  // Whoever loads by keyboard goes on from the picture, or from the link that took its place.
  const asked = useRef(false)
  const status = state?.status
  useEffect(() => {
    if (!asked.current || (status !== 'saved' && status !== 'failed')) return
    asked.current = false
    if (document.activeElement !== document.body) return
    place.current?.querySelector<HTMLElement>('button, a')?.focus({ preventScroll: true })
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
        (status === undefined || status === 'idle' || status === 'loading') &&
          '@container my-1 inline-flex w-full max-w-105 align-top first:mt-0 last:mb-0',
      )}
    >
      {state?.status === 'saved' ? (
        <LoadedImage {...props} site={ownSite} state={state} near={near} />
      ) : state?.status === 'failed' ? (
        <FailedImage {...props} site={ownSite} state={state} onRetry={load} />
      ) : status === 'unavailable' ? (
        <ConfirmedLink url={url} preview={false}>
          {props.alt || ownSite}
        </ConfirmedLink>
      ) : (
        <WaitingImage
          {...props}
          entryId={entryId}
          site={site}
          state={state?.status === 'loading' ? 'loading' : unknown ? 'unknown' : 'idle'}
          onLoad={load}
        />
      )}
    </span>
  )
}

type ItemProps = { onClick: MouseEventHandler<HTMLElement>; children: ReactNode }

/** The items of a menu about the picture, in either kind of menu. */
function Entry({
  as: Item,
  icon,
  onClick,
  children,
}: {
  as: ComponentType<ItemProps>
  icon: IconSvgElement
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Item onClick={onClick}>
      <Glyph icon={icon} />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </Item>
  )
}

function AddressEntries({
  as,
  sessionId,
  url,
}: {
  as: ComponentType<ItemProps>
  sessionId: string
  url: string
}) {
  const { t } = useTranslation('session')
  return (
    <>
      <Entry as={as} icon={LinkSquare02Icon} onClick={() => openSessionLink(url, sessionId)}>
        {t('webImage.openLink')}
      </Entry>
      <Entry as={as} icon={Copy01Icon} onClick={() => copyWithToast(url, t('viewer.copied'))}>
        {t('webImage.copyAddress')}
      </Entry>
    </>
  )
}

function LoadEntries({
  as,
  separator,
  sessionId,
  entryId,
  url,
  site,
  onLoad,
}: {
  as: ComponentType<ItemProps>
  separator: ReactNode
  sessionId: string
  entryId: string | null
  url: string
  site: string
  onLoad: () => void
}) {
  const { t } = useTranslation('session')
  const waiting = useWaitingWebImages(sessionId, entryId)
  const trusted = useTrustsImageSite(site)
  const mayTrust = !trusted && mayTrustImageSite(site)
  return (
    <>
      {waiting.length > 1 && (
        <Entry
          as={as}
          icon={Image01Icon}
          onClick={() => {
            onLoad()
            for (const other of waiting) loadWebImage(sessionId, other)
          }}
        >
          {t('webImage.loadAll', { count: waiting.length })}
        </Entry>
      )}
      {mayTrust && (
        <Entry
          as={as}
          icon={Globe02Icon}
          onClick={() => {
            onLoad()
            void trustImageSite(site)
          }}
        >
          {t('webImage.always', { site })}
        </Entry>
      )}
      {(waiting.length > 1 || mayTrust) && separator}
      <AddressEntries as={as} sessionId={sessionId} url={url} />
    </>
  )
}

const MENU = 'max-w-[min(380px,calc(100vw-16px))]'

/** The box before its picture is there: what it is, where it lies, and Load. */
function WaitingImage({
  sessionId,
  entryId,
  url,
  alt,
  site,
  state,
  onLoad,
}: WebImageProps & {
  entryId: string | null
  site: string
  state: 'unknown' | 'idle' | 'loading'
  onLoad: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const loading = state === 'loading'
  const entries = { sessionId, entryId, url, site, onLoad }
  // Two lines, but for a waiting picture without a name, which has only its site to show.
  const name = alt || site
  const below = loading ? t('webImage.loading') : alt ? site : null
  const touch = 'pointer-coarse:h-8 pointer-coarse:px-2.75 pointer-coarse:text-control'
  return (
    <ContextMenu disabled={loading}>
      <ContextMenuTrigger
        render={<span aria-busy={loading || undefined} />}
        className="relative flex min-h-13 w-full min-w-0 items-center gap-2 rounded-code bg-card py-1.75 pr-2.5 pl-2.5 text-left shadow-media @min-[300px]:gap-2.5 @min-[300px]:pl-3 dark:bg-transparent"
      >
        <FrameRing />
        <span className="hidden shrink-0 text-tertiary @min-[300px]:block">
          {loading ? (
            <Spinner className="size-4" />
          ) : (
            <Glyph icon={Image01Icon} className="size-4" />
          )}
        </span>
        <span
          className={cn(
            'min-w-0 flex-1',
            // One kept from before takes its place at once, so its box must not flash.
            state === 'unknown' &&
              'animate-in fade-in fill-mode-both delay-200 duration-(--duration-fast)',
          )}
        >
          <SiteOrName name={name} isSite={!alt} />
          {below !== null &&
            (loading ? (
              <span className="block truncate text-hint text-tertiary">{below}</span>
            ) : (
              <SiteLine site={below} />
            ))}
        </span>
        <span className="flex shrink-0">
          <Button
            variant="outline"
            size="xs"
            aria-label={`${loading ? t('common:actions.cancel') : t('webImage.load')} ${name}`}
            onClick={loading ? () => cancelWebImage(sessionId, url) : onLoad}
            className={cn(touch, !loading && 'rounded-r-none')}
          >
            {loading ? t('common:actions.cancel') : t('webImage.load')}
          </Button>
          {!loading && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="outline"
                    size="xs"
                    aria-label={t('webImage.more')}
                    className={cn(
                      'ml-px rounded-l-none px-1 text-secondary',
                      touch,
                      'pointer-coarse:px-2',
                    )}
                  />
                }
              >
                <Glyph icon={ArrowDown01Icon} className="size-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={MENU}>
                <LoadEntries
                  {...entries}
                  as={DropdownMenuItem}
                  separator={<DropdownMenuSeparator />}
                />
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </span>
      </ContextMenuTrigger>
      <ContextMenuContent className={MENU}>
        <LoadEntries {...entries} as={ContextMenuItem} separator={<ContextMenuSeparator />} />
      </ContextMenuContent>
    </ContextMenu>
  )
}

function SiteOrName({ name, isSite }: { name: string; isSite: boolean }) {
  return (
    <span
      title={name}
      dir={isSite ? 'rtl' : undefined}
      className="block truncate text-left text-control leading-5 text-primary"
    >
      {isSite ? <bdi>{name}</bdi> : name}
    </span>
  )
}

/** A site whose start is cut where it is too long, since its end says whose it is. */
function SiteLine({ site }: { site: string }) {
  return (
    <span title={site} dir="rtl" className="block truncate text-left text-hint text-tertiary">
      <bdi>{site}</bdi>
    </span>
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
  const trusted = useTrustsImageSite(site)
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
          <AddressEntries as={ContextMenuItem} sessionId={sessionId} url={url} />
          {trusted && (
            <>
              <ContextMenuSeparator />
              <Entry
                as={ContextMenuItem}
                icon={Cancel01Icon}
                onClick={() => void untrustImageSite(site)}
              >
                {t('webImage.stopAlways', { site })}
              </Entry>
            </>
          )}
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

function FailedImage({
  url,
  alt,
  site,
  state,
  onRetry,
}: WebImageProps & {
  site: string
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
    <>
      <ConfirmedLink url={url} preview={false}>
        {alt || site}
      </ConfirmedLink>{' '}
      <span className="text-hint text-tertiary">
        {why()}
        {' · '}
        <button
          type="button"
          onClick={onRetry}
          className="cursor-pointer rounded-xs text-secondary underline decoration-border-strong underline-offset-3 focus-ring hover:text-primary"
        >
          {t('common:actions.retry')}
        </button>
      </span>
    </>
  )
}
