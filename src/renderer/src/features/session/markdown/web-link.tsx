import {
  isValidElement,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Copy01Icon,
  Globe02Icon,
  Link01Icon,
  LinkSquare02Icon,
  Tag01Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { githubReferenceFromLink, type GitHubReference } from '@shared/git'
import type { DefaultBrowser } from '@shared/ipc'
import type { IconGapProps } from '@shared/markdown-icon-link-gap'
import type { PluginLinkCard } from '@shared/plugin-refs'
import { DEFAULT_SETTINGS, type LinkDestination } from '@shared/settings'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { SiteIconImage } from '@renderer/components/site-icon-image'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { copyOrTell } from '@renderer/lib/clipboard'
import {
  REFERENCE_CARD_CLASS,
  ReferenceCard,
  ReferenceText,
} from '@renderer/features/git/gh-reference'
import { useNoHover } from '@renderer/hooks/use-no-hover'
import { formatShortcut, isMod, isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useSiteDomains, withSiteDomains } from '@renderer/lib/site-domain'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  iconFor,
  loadSiteIcons,
  requestSiteIcon,
  useDefaultBrowser,
  useSiteIcon,
  useSiteIconsStore,
} from '@renderer/stores/site-icons'
import {
  bareParts,
  defaultDestination,
  isBareLink,
  isLocalLink,
  linkHost,
  markdownLink,
  planLinkOpen,
  planLinkOpenIn,
  type LinkContext,
  type LinkPlan,
} from '../link-open'
import { openLinkIn, rememberDestination, useLinkSessionId } from '../open-link'
import { RiskyAddress } from '../risky-address'
import { alwaysLoadRiskyLinks, siteInWords, useLoadsRiskyLinks } from '../risky-links'
import { InsideLink, LiveContext } from './live'
import { LinkCardView, PluginReferenceCard, PluginReferenceText } from './plugin-link'
import {
  clipLinkTitle,
  usePluginLink,
  useWebPreview,
  type HeldPreview,
  type PluginLink,
  type PluginLinkFailure,
} from './use-plugin-link'

/** What the "Open link?" dialog is given; `link-confirm.tsx` draws it. */
export interface LinkConfirmProps {
  url: string
  open: boolean
  /** The place the dialog starts on. */
  destination: LinkDestination
  /** The session whose reply holds the link; null outside one, where only the browser opens. */
  sessionId: string | null
  onClose: () => void
  onOpen: (destination: LinkDestination, remember: boolean) => void
}

/** Where a link drawn in this place may open. */
function useLinkContext(): { sessionId: string | null; context: LinkContext } {
  const sessionId = useLinkSessionId()
  // Kettu's browser runs in the desktop app only.
  return { sessionId, context: { session: sessionId !== null && !isWeb } }
}

/** The default browser's own icon, or a generic one where it is not known. */
export function BrowserIcon({
  browser,
  className,
}: {
  browser: DefaultBrowser
  className?: string
}) {
  if (!browser.icon)
    return (
      <HugeiconsIcon icon={LinkSquare02Icon} strokeWidth={1.9} aria-hidden className={className} />
    )
  return <img src={browser.icon} alt="" draggable={false} className={cn('shrink-0', className)} />
}

/**
 * A link's 16 px tile: the session browser's glyph on the fox's tint for a local address, its
 * site's icon, or a bare globe where it has none.
 */
function SiteTile({ url, inline = true }: { url: string; inline?: boolean }) {
  const icon = useSiteIcon(url)
  const unknown = icon === undefined
  // Asks again when the icon goes, as it does when the browser's data is cleared.
  useEffect(() => requestSiteIcon(url), [url, unknown])
  const tile = cn(
    'inline-flex size-4 shrink-0 items-center justify-center overflow-hidden rounded-(--link-icon-radius) leading-none',
    inline && 'relative -top-[1.5px] mr-1.5 align-middle',
  )
  if (isLocalLink(url)) {
    return (
      <span
        aria-hidden
        data-kettu-slot="link-icon"
        data-local=""
        className={cn(
          tile,
          'bg-[color-mix(in_srgb,var(--thread-fox)_14%,transparent)] text-(--thread-fox)',
        )}
      >
        <HugeiconsIcon icon={Globe02Icon} strokeWidth={1.9} aria-hidden className="size-2.5" />
      </span>
    )
  }
  if (icon) {
    return (
      <span aria-hidden data-kettu-slot="link-icon" className={cn(tile, 'bg-(--link-icon-bg)')}>
        <SiteIconImage src={icon} className="size-full object-contain" />
      </span>
    )
  }
  return (
    <span
      aria-hidden
      data-kettu-slot="link-icon"
      className={cn(tile, 'bg-(--link-icon-bg) text-tertiary')}
    >
      <HugeiconsIcon icon={Globe02Icon} strokeWidth={1.9} aria-hidden className="size-3.5" />
    </span>
  )
}

/** Bare public web link with its fetched page title; Markdown-wrapped links keep their own text. */
function WebPreviewText({ url, card }: { url: string; card: PluginLinkCard }) {
  const host = card.label ?? bareParts(url)?.host ?? ''
  return (
    <>
      <span className="whitespace-nowrap">
        <SiteTile url={url} />
        {host ? <span className="font-medium">{host}</span> : null}
      </span>
      <span className={host ? 'text-tertiary' : 'font-medium'}>
        {host ? ' · ' : ''}
        {clipLinkTitle(card.title)}
      </span>
    </>
  )
}

/** Automatic metadata preview card for an ordinary public web link. */
function WebPreviewCard({ card, url }: { card: PluginLinkCard; url: string }) {
  const siteIcon = useSiteIcon(url)
  return (
    <LinkCardView
      card={card}
      url={url}
      headerMark={<SiteTile url={url} inline={false} />}
      defaultIcon="globe"
      fallbackFooterImage={siteIcon}
    />
  )
}

/** In place of the card of a link whose address seems to carry something: why, and the address. */
function HeldPreviewCard({ held, url }: { held: HeldPreview; url: string }) {
  const { t } = useTranslation('session')
  const { risk, status, show } = held
  const site = siteInWords(url)
  return (
    <>
      <div className="flex flex-col gap-0.5">
        <div className="text-menu font-medium text-primary">
          {status === 'empty' ? t('link.noPreview') : t('link.heldTitle')}
        </div>
        {status !== 'empty' && (
          <div className="text-small text-secondary [overflow-wrap:anywhere]">
            {risk.kind === 'secret'
              ? t('link.heldSecret', { site })
              : t('link.heldLong', { site, count: risk.length })}
          </div>
        )}
      </div>
      <RiskyAddress url={url} risk={risk} />
      {status !== 'empty' && (
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" disabled={status === 'loading'} onClick={show}>
            {status === 'loading' && <Spinner />}
            {t('link.showPreview')}
          </Button>
          <Button variant="secondary" size="sm" onClick={() => void alwaysLoadRiskyLinks()}>
            {t('riskyLinks.always')}
          </Button>
        </div>
      )}
    </>
  )
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children)
  return ''
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
// Holds formatted link text to the tile, where it cannot be split at its first character.
const WORD_JOINER = String.fromCodePoint(0x2060)

/** The first character as the reader sees it, and the rest. */
function splitFirst(text: string): [string, string] {
  const first = graphemes.segment(text)[Symbol.iterator]().next().value?.segment ?? ''
  return [first, text.slice(first.length)]
}

/**
 * The tile and the text, which keeps its first character on the tile's line, so a long link
 * wraps without leaving the tile and its piece of line behind. A bare address shows its host in
 * medium weight and the rest of it in the tertiary gray, without its scheme, unless `preserveText`
 * keeps the original written address verbatim.
 */
function LinkText({
  url,
  preserveText = false,
  children,
}: {
  url: string
  preserveText?: boolean
  children: ReactNode
}) {
  const tile = <SiteTile url={url} />
  const text = textOf(children)
  const bare = !preserveText && isBareLink(text, url) ? bareParts(url) : null
  if (bare) {
    const [first, host] = splitFirst(bare.host)
    return (
      <>
        <span className="whitespace-nowrap">
          {tile}
          <span className="font-medium">{first}</span>
        </span>
        <span className="font-medium">{host}</span>
        {bare.rest && <span className="text-tertiary">{bare.rest}</span>}
      </>
    )
  }
  const plain =
    typeof children === 'string' ||
    (Array.isArray(children) && children.every((child) => typeof child === 'string'))
  if (plain) {
    const [first, rest] = splitFirst(text)
    return (
      <>
        <span className="whitespace-nowrap">
          {tile}
          {first}
        </span>
        {rest}
      </>
    )
  }
  return (
    <>
      {tile}
      {WORD_JOINER}
      {children}
    </>
  )
}

/** An ordinary link's site and whole address, and why a plugin that knows it could not read it. */
function AddressPreview({ url, failure }: { url: string; failure: PluginLinkFailure | null }) {
  const { t } = useTranslation('session')
  const host = linkHost(url)
  return (
    <div inert dir="ltr" className="flex max-w-[340px] flex-col gap-1 px-2 pt-1.5 pb-1">
      {host && (
        <div className="text-menu font-medium text-primary [overflow-wrap:anywhere]">
          <SiteTile url={url} />
          {host.prefix && <span className="font-normal text-secondary">{host.prefix}</span>}
          {host.domain}
          {host.port && <span className="font-normal text-secondary">{host.port}</span>}
        </div>
      )}
      <div className="text-small text-tertiary [overflow-wrap:anywhere]">{url}</div>
      {failure && (
        <div className="line-clamp-3 text-xs text-tertiary">
          {t('link.pluginFailed', { plugin: failure.plugin, message: failure.message })}
        </div>
      )}
    </div>
  )
}

/**
 * Where nothing can hover, as on a phone, a link's menu leads with what hovering it shows
 * elsewhere. Only to read: it is inert, so the menu's focus and keys stay on its items.
 */
function MenuPreview({
  url,
  reference,
  pluginLink,
  pluginFailure,
  webPreview,
}: {
  url: string
  reference: GitHubReference | null
  pluginLink: PluginLink | null
  pluginFailure: PluginLinkFailure | null
  webPreview: PluginLinkCard | null
}) {
  const noHover = useNoHover()
  if (!noHover) return null
  const card = reference ? (
    <ReferenceCard reference={reference} />
  ) : pluginLink ? (
    <PluginReferenceCard link={pluginLink} url={url} />
  ) : webPreview ? (
    <WebPreviewCard card={webPreview} url={url} />
  ) : null
  return (
    <>
      {card ? (
        <div inert className={cn(REFERENCE_CARD_CLASS, 'max-w-full px-2 pt-2 pb-1.75')}>
          {card}
        </div>
      ) : (
        <AddressPreview url={url} failure={pluginFailure} />
      )}
      <ContextMenuSeparator />
    </>
  )
}

interface WebLinkProps extends IconGapProps {
  url: string
  children?: ReactNode
  /** Keep the original written text instead of hiding the scheme or swapping in a page title. */
  preserveText?: boolean
  /** Whether pointing at it shows a card of its page; a row that says as much shows its address. */
  preview?: boolean
  confirm: ComponentType<LinkConfirmProps>
}

/**
 * A web link in the thread: its site's icon and its text over one line. A click opens it where
 * Settings > Browser says, a Mod-click (Cmd on macOS, Ctrl elsewhere) in the other place, and
 * the "Open link?" dialog asks first where the settings want it to. Its menu offers both places
 * and copies it. Inside another link's text it is only its text, so a click opens one link.
 */
export function WebLink(props: WebLinkProps) {
  if (useContext(InsideLink)) return props.children ?? props.url
  return <OuterWebLink {...props} />
}

function OuterWebLink({
  url,
  children,
  preserveText = false,
  preview = true,
  confirm: Confirm,
  'data-icon-gap-start': iconGapStart,
  'data-icon-gap-end': iconGapEnd,
}: WebLinkProps) {
  const { t } = useTranslation('session')
  const { sessionId, context } = useLinkContext()
  const thread = useSettingsStore((s) => s.settings.thread)
  const browser = useDefaultBrowser()
  const noHover = useNoHover()
  const [menuOpen, setMenuOpen] = useState(false)
  // The dialog's run: a new key each time, so its choices start afresh.
  const [ask, setAsk] = useState<{ key: number; destination: LinkDestination; open: boolean }>()
  const link = useRef<HTMLAnchorElement>(null)
  // A link that wraps has a box per line; the tooltip starts at the first, where the link does.
  const firstLine = useMemo(
    () => ({
      getBoundingClientRect: () =>
        link.current?.getClientRects()[0] ?? link.current?.getBoundingClientRect() ?? new DOMRect(),
      get contextElement() {
        return link.current ?? undefined
      },
    }),
    [],
  )
  useEffect(loadSiteIcons, [])

  const label = children ?? url
  const bare = isBareLink(textOf(label), url)
  const formatBare = bare && !preserveText
  const reference = useMemo<GitHubReference | null>(() => githubReferenceFromLink(url), [url])
  // A link a plugin knows, which is plain until the plugin's card for it has come.
  const {
    link: pluginLink,
    failure: pluginFailure,
    matched: pluginMatched,
  } = usePluginLink(url, link)
  const webLinkPreviews = thread.webLinkPreviews ?? DEFAULT_SETTINGS.thread.webLinkPreviews
  // Ordinary public web links auto-render metadata cards; failures keep the plain link & tooltip.
  // An address still being written would be asked for piece by piece.
  const written = !useContext(LiveContext)
  const { card: webPreview, held: heldPreview } = useWebPreview(
    url,
    link,
    preview && written && webLinkPreviews && !reference && !pluginMatched && !isLocalLink(url),
    useLoadsRiskyLinks(),
  )
  // Drawn again once the list of domains is here, which the remembered sites are told by.
  useSiteDomains()
  const primary = defaultDestination(url, thread, context)
  const browserName = browser.name ?? t('link.yourBrowser')

  const run = (plan: LinkPlan) => {
    const { destination } = plan
    if (plan.ask) setAsk((last) => ({ key: (last?.key ?? 0) + 1, destination, open: true }))
    else openLinkIn(url, destination, sessionId)
  }
  const prefs = () => useSettingsStore.getState().settings.thread
  // Known once opened from Kettu in either place, as the dialog's "First visit" reads it.
  const known = () => iconFor(useSiteIconsStore.getState().sites, url) !== undefined
  const openTo = (destination: LinkDestination) =>
    withSiteDomains(() => run(planLinkOpenIn(url, prefs(), context, known(), destination)))
  const openFromClick = (other: boolean) =>
    withSiteDomains(() => run(planLinkOpen(url, prefs(), context, known(), other)))
  const copy = (text: string) => void copyOrTell(text)

  // Mod+Enter in the menu takes the other place, as a Mod-click does.
  const onMenuKey = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || !isMod(event) || event.nativeEvent.isComposing) return
    event.preventDefault()
    event.stopPropagation()
    setMenuOpen(false)
    openFromClick(true)
  }

  const shortcut = (destination: LinkDestination) =>
    destination === primary ? formatShortcut('Enter') : formatShortcut('Mod+Enter')

  const anchor = (
    <ContextMenuTrigger
      className="select-text"
      render={
        <a
          ref={link}
          href={url}
          rel="noreferrer"
          draggable={false}
          data-streamdown="link"
          data-kettu-slot="link"
          data-icon-gap-start={iconGapStart}
          data-icon-gap-end={iconGapEnd}
          onClick={(event) => {
            event.preventDefault()
            openFromClick(isMod(event))
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return
            event.preventDefault()
            openFromClick(false)
          }}
          className={cn(
            'thread-link rounded-xs outline-none focus-ring',
            (bare || preserveText) && '[overflow-wrap:anywhere]',
          )}
        />
      }
    />
  )
  const text = (
    <InsideLink value>
      {reference ? (
        <ReferenceText reference={reference} bare={formatBare}>
          {label}
        </ReferenceText>
      ) : pluginLink ? (
        <PluginReferenceText link={pluginLink} bare={formatBare}>
          {label}
        </PluginReferenceText>
      ) : webPreview && formatBare ? (
        <WebPreviewText url={url} card={webPreview} />
      ) : (
        <LinkText url={url} preserveText={preserveText}>
          {label}
        </LinkText>
      )}
    </InsideLink>
  )

  return (
    <>
      <ContextMenu open={menuOpen} onOpenChange={setMenuOpen}>
        {preview && (reference || pluginLink || webPreview || heldPreview) ? (
          <HoverCard>
            <HoverCardTrigger delay={400} render={anchor}>
              {text}
            </HoverCardTrigger>
            <HoverCardContent
              anchor={firstLine}
              align="start"
              sideOffset={6}
              className={REFERENCE_CARD_CLASS}
            >
              {reference ? (
                <ReferenceCard reference={reference} />
              ) : pluginLink ? (
                <PluginReferenceCard link={pluginLink} url={url} />
              ) : webPreview ? (
                <WebPreviewCard card={webPreview} url={url} />
              ) : (
                heldPreview && <HeldPreviewCard held={heldPreview} url={url} />
              )}
            </HoverCardContent>
          </HoverCard>
        ) : (
          <Tooltip>
            <TooltipTrigger delay={500} render={anchor}>
              {text}
            </TooltipTrigger>
            <TooltipContent anchor={firstLine} align="start" sideOffset={6} className="max-w-md">
              {primary === 'session' ? (
                <HugeiconsIcon
                  icon={Globe02Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-2.75"
                />
              ) : (
                <HugeiconsIcon
                  icon={LinkSquare02Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-2.75"
                />
              )}
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {primary === 'session'
                  ? t('link.opensInSession', { url })
                  : t('link.opensIn', { url, browser: browserName })}
                {pluginFailure && (
                  <span className="mt-0.5 line-clamp-3 opacity-70">
                    {t('link.pluginFailed', {
                      plugin: pluginFailure.plugin,
                      message: pluginFailure.message,
                    })}
                  </span>
                )}
              </span>
            </TooltipContent>
          </Tooltip>
        )}
        <ContextMenuContent
          className="min-w-60 max-w-[calc(100vw-16px)]"
          onKeyDownCapture={onMenuKey}
        >
          <MenuPreview
            url={url}
            reference={reference}
            pluginLink={pluginLink}
            pluginFailure={pluginFailure}
            webPreview={webPreview}
          />
          <ContextMenuItem onClick={() => openTo('browser')}>
            <BrowserIcon browser={browser} className="size-3.75" />
            {t('link.openIn', { browser: browserName })}
            <ContextMenuShortcut>{shortcut('browser')}</ContextMenuShortcut>
          </ContextMenuItem>
          <ContextMenuItem disabled={!context.session} onClick={() => openTo('session')}>
            <HugeiconsIcon icon={Globe02Icon} strokeWidth={1.9} aria-hidden />
            {t('link.openInSession')}
            {context.session && <ContextMenuShortcut>{shortcut('session')}</ContextMenuShortcut>}
          </ContextMenuItem>
          {/* Where nothing hovers, the card that offers it does not show. */}
          {noHover && heldPreview?.status === 'waiting' && (
            <ContextMenuItem onClick={heldPreview.show}>
              <HugeiconsIcon icon={ViewIcon} strokeWidth={1.9} aria-hidden />
              {t('link.showPreview')}
            </ContextMenuItem>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem onClick={() => copy(url)}>
            <HugeiconsIcon icon={Copy01Icon} strokeWidth={1.9} aria-hidden />
            {t('link.copy')}
          </ContextMenuItem>
          <ContextMenuItem onClick={() => copy(markdownLink(textOf(label), url))}>
            <HugeiconsIcon icon={Link01Icon} strokeWidth={1.9} aria-hidden />
            {t('link.copyMarkdown')}
          </ContextMenuItem>
          {reference && reference.kind !== 'stack' && (
            <ContextMenuItem
              onClick={() => copy(`${reference.owner}/${reference.repo}#${reference.number}`)}
            >
              <HugeiconsIcon icon={Tag01Icon} strokeWidth={1.9} aria-hidden />
              {t('link.copyReference')}
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
      {ask && (
        <Confirm
          key={ask.key}
          url={url}
          open={ask.open}
          destination={ask.destination}
          sessionId={context.session ? sessionId : null}
          onClose={() => setAsk((last) => last && { ...last, open: false })}
          onOpen={(destination, remember) => {
            if (remember) rememberDestination(url, destination)
            openLinkIn(url, destination, sessionId)
          }}
        />
      )}
    </>
  )
}
