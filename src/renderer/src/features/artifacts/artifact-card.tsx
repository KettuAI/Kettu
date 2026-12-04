import { memo, useRef, useState, type MouseEvent, type ReactElement, type ReactNode } from 'react'
import {
  Comment01Icon,
  Globe02Icon,
  LockPasswordIcon,
  MoreHorizontalIcon,
  RotateLeft01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { ArtifactSummary, ArtifactWritingPlace, ThumbnailPart } from '@shared/artifacts'
import type { AgentId } from '@shared/thread'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { toast } from '@renderer/components/ui/toast'
import { useDark } from '@renderer/hooks/use-dark'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { longAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { isMod } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { restoreArtifact, type ArtifactStanding } from '@renderer/stores/artifacts'
import { useWritingPlace } from '@renderer/stores/artifact-writing'
import { useChanges } from '@renderer/features/session/entries/artifact-changes'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { artifactSharing, useArtifactShares, usePartThumbnails } from './artifact-host'
import { ArtifactMenuItems } from './artifact-menu'
import { DarkDocument, TileThumb, type OpenAt } from './artifact-tile'
import { useMetaFit } from './meta-fit'
import { useOutline } from './card-contents'
import { changeNames } from './change-words'
import { KIND_ICON } from './kinds'
import { useArtifactMenu, type MenuOptions } from './menu-entries'
import { artifactKind, daysLeft, matchAt, type ArtifactKind } from './model'
import { ShareButton } from './share-popover'
import { KindSketch } from './sketch'
import { usePartThumbnail, useThumbnail, type Thumbnail } from './thumbnails'
import { useInView } from './use-in-view'
import { useWaitingReplies } from './waiting-replies'
import './artifact-card.css'

/**
 * How a card is drawn: the Artifacts page's tile; in the thread, across the column, by the write it
 * records: a creation with its page large, an update half as tall with what changed, and a deletion
 * slimmest of all.
 */
export type CardForm = 'tile' | 'created' | 'updated' | 'deleted'

/** Who can open its published page besides the user: anyone with its code, or anyone. */
type Access = 'code' | 'public'

const FAILED: Thumbnail = { state: 'failed' }

/**
 * One artifact, the same on the Artifacts page and in the thread: its title, then a line of its
 * mark, what it is or what the turn did, and when, with its publish mark, or the turn's dots and
 * where an agent writes it; a panel where its picture lies as a page over a glow in the kind's
 * colors, with nothing laid over it. More sits beside the title on hover or focus; a deleted card
 * offers Restore.
 */
export const ArtifactCard = memo(function ArtifactCard({
  id,
  title,
  summary,
  standing,
  form,
  still,
  part = null,
  stacked = false,
  agent,
  agentHost,
  what,
  at,
  host = null,
  note = null,
  changes: changed = null,
  current,
  pressed,
  onOpen,
  menu,
  page,
  selection,
}: {
  id: string
  title: string
  /** The artifact in the lists; null before they are read, and once it is deleted for good. */
  summary: ArtifactSummary | null
  standing: ArtifactStanding
  form: CardForm
  /** The version the panel shows a picture of; null for none. */
  still: number | null
  /** The part of it the picture shows, where its host draws parts; null for all of it. */
  part?: ThumbnailPart | null
  /** An update: its page lies over a blank sheet. */
  stacked?: boolean
  /** The agent of the session that wrote it; none when imported or that session is gone. */
  agent: AgentId | null
  /** The host that session is on, null for this computer. */
  agentHost: string | null
  /** What the line says before the time while the artifact is there, part by part. */
  what: readonly string[]
  /** When it was written, or opened here; the line ends with it. */
  at: number | null
  /** Another host's name, after the time; never this computer's. */
  host?: string | null
  /** The version's note, muted under the line. */
  note?: string | null
  /** An update's line of what changed, under the note, outside the card's button. */
  changes?: ReactNode
  /** It stands for the artifact as it is now, so it shows who is at it. */
  current: boolean
  /** Open beside the thread; undefined where it never is. */
  pressed?: boolean
  /** On the Artifacts page, with the canvas page a flip shows, which it opens on. */
  onOpen: (at?: OpenAt) => void
  menu: Omit<MenuOptions, 'onShare'>
  /**
   * On the Artifacts page: whether the card is the grid's Tab stop, its tooltip, and the search
   * its title marks.
   */
  page?: { tabbable: boolean; tip: ReactNode; query?: string }
  /** On the Artifacts page: multi-select state and toggle handler (also handles Cmd/Ctrl & Shift clicks). */
  selection?: {
    active: boolean
    selected: boolean
    onToggle: (event: MouseEvent<HTMLButtonElement>) => void
  }
}) {
  const { t } = useTranslation('artifacts')
  const card = useRef<HTMLDivElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const inView = useInView(card)
  const [held, setHeld] = useState(false)
  // Mounted once Share... is chosen and kept, so its question about unpublishing outlives the panel.
  const [sharing, setSharing] = useState<boolean | null>(null)
  const kind = summary ? artifactKind(summary) : null
  const live = standing === 'live'
  const access = useAccess(id)
  const shares = useArtifactShares(id)
  const writing = current && live && (summary?.editing.length ?? 0) > 0
  // Where the agent writes now, as its host tells; else as far as its last version tells, the
  // first place that version changed.
  const head = summary?.version ?? 0
  const writingAt = useWritingPlace(id) ?? summary?.writing ?? null
  const liveName = writing && writingAt ? writingName(writingAt, t) : null
  const lastWrite = useChanges(id, head - 1, head, writing && !liveName && head >= 2 && inView)
  const place = liveName ?? (writing && lastWrite ? placeName(lastWrite) : null)
  const parts = usePartThumbnails(id)
  // The place the card opens on, drawn alone; all of it while that cannot be drawn.
  const partWanted = parts && part !== null && still !== null && standing !== 'erased'
  const own = usePartThumbnail(id, still ?? 0, part ?? { slide: 1 }, inView && partWanted)
  const ownShown = partWanted && own.state !== 'failed'
  const whole = useStill(id, summary, still, inView && !ownShown, standing === 'erased')
  const thumbnail = ownShown ? own : whole

  // The page's card: what changed since the user last opened it, on a host that keeps that.
  const tile = form === 'tile' && live && summary !== null
  const seen = summary?.seen
  const unseen = tile && !writing && seen !== undefined && (seen === null || seen < summary.version)
  const seenFrom = unseen && seen != null ? seen : null
  const changes = useChanges(id, seenFrom, summary?.version ?? null, seenFrom !== null && inView)
  const outlined =
    kind === 'slides' ? 'slides' : kind === 'canvas' && summary?.canvas ? 'canvas' : null
  const outline = useOutline(id, summary?.version ?? 0, tile ? outlined : null, inView)
  const dark = useDark()
  // A document follows the theme as its sheet does; the version's own picture is the light one.
  const preview = <Preview thumbnail={thumbnail} kind={kind} title={title} />
  // A section's part is already in the theme.
  const picture =
    parts &&
    dark &&
    kind === 'document' &&
    still !== null &&
    standing !== 'erased' &&
    !(ownShown && part && 'section' in part) ? (
      <DarkDocument id={id} version={still} inView={inView} fallback={preview} />
    ) : (
      preview
    )
  const replies = useWaitingReplies(id, tile && inView)
  const opensAt = useRef<OpenAt | null>(null)
  const metaFit = useMetaFit()

  const target = {
    id,
    title,
    version: summary?.version ?? 0,
    versions: summary?.version ?? 0,
    files: summary?.files ?? 0,
    sessionId: summary?.sessionId ?? '',
    deletedAt: summary?.deletedAt ?? null,
    type: summary?.type ?? null,
  }
  const options: MenuOptions = {
    ...menu,
    onShare: shares && live && summary ? () => setSharing(true) : undefined,
  }
  const items = useArtifactMenu(target, options)
  const selecting = selection?.active === true
  const isSelected = selecting && selection.selected
  // The thread offers only Restore on a deleted card; the page keeps its menu for Delete permanently.
  const hasMenu =
    !selecting && summary !== null && (live || (form === 'tile' && standing === 'deleted'))
  const deletion = form === 'deleted'
  const opens = deletion ? live : standing !== 'erased'
  const kindName = kind && t(`page.kinds.${kind}`)

  let words: readonly string[]
  let time: ReactNode = null
  let restored = false
  if (standing === 'erased') {
    words = [t('card.erased')]
  } else if (standing === 'deleted' || deletion) {
    words = [kindName, t('card.deleted')].filter((w): w is string => !!w)
  } else {
    words = what
  }
  if (standing === 'deleted' && summary?.deletedAt != null) {
    time = deletion ? (
      <DaysToRestore deletedAt={summary.deletedAt} />
    ) : (
      <DaysLeft deletedAt={summary.deletedAt} />
    )
  } else if (deletion) {
    // Only once the lists hold it again; before they are read nothing is known.
    if (live && summary) {
      restored = true
      time = t('card.restored')
    }
  } else if (live && !writing && at !== null) {
    time = <Ago at={at} />
  }
  // While an agent writes it the line says only that, and where, in place of what it is.
  const writingLine = writing ? (
    <>
      <TurnDots phase="working" className="k-art__dots" />
      <span className="k-art__writing">{t('card.writing')}</span>
      {place && (
        <>
          <Sep />
          <span className="k-art__place">{place}</span>
        </>
      )}
    </>
  ) : null
  const kindMark = kind && (
    <span aria-hidden className="k-art__kmark" data-kind={kind}>
      <Icon icon={KIND_ICON[kind]} size={11} />
    </span>
  )

  const panel =
    form === 'deleted' ? (
      <span className="k-art__panel">
        <span aria-hidden className="k-art__blank">
          <i />
          <i />
          <i />
          <i />
        </span>
      </span>
    ) : form === 'updated' ? (
      <span className="k-art__panel">
        <Glow />
        {stacked && <span aria-hidden className="k-art__sheet" data-behind="" />}
        <span className="k-art__sheet">{picture}</span>
      </span>
    ) : tile ? (
      <span className="k-art__panel">
        <Glow />
        <span className="k-art__page">
          <TileThumb
            id={id}
            version={summary.version}
            kind={kind}
            outline={outline}
            changes={changes}
            parts={parts}
            inView={inView}
            whole={preview}
            opensAtRef={opensAt}
            flipEnabled={!selecting}
          />
        </span>
      </span>
    ) : (
      <span className="k-art__panel">
        <Glow />
        <span className="k-art__page">{picture}</span>
      </span>
    )

  const button = (
    <button
      type="button"
      data-artifact-card={form === 'tile' ? id : undefined}
      tabIndex={page && !page.tabbable ? -1 : undefined}
      disabled={!opens}
      aria-pressed={selecting ? isSelected : pressed}
      onClick={(event) => {
        if (selection && (selecting || isMod(event) || event.shiftKey)) {
          event.preventDefault()
          selection.onToggle(event)
          return
        }
        onOpen(opensAt.current ?? undefined)
      }}
      onKeyDown={(event) => {
        // The context menu key opens the More menu, the card's menu for the keyboard.
        if (
          !selecting &&
          (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
        ) {
          event.preventDefault()
          more.current?.click()
        }
      }}
      className="k-art__open"
    >
      <span className="k-art__head">
        <span className="k-art__top">
          {selecting && (
            <span aria-hidden className="k-art__chk" data-state={isSelected ? 'on' : 'off'}>
              {isSelected && <Icon icon={Tick02Icon} size={11} />}
            </span>
          )}
          <b className="k-art__name">
            {unseen && <i className="k-art__dot" role="img" aria-label={t('card.unseen')} />}
            {page?.query ? <Marked text={title} query={page.query} /> : title}
          </b>
        </span>
        {tile ? (
          <span ref={metaFit} className="ui-as-meta k-art__meta" data-tile="">
            {writingLine ?? (
              <>
                {agent && (
                  <span className="k-art__mark">
                    <AgentMark agent={agent} size={12} hostId={agentHost} />
                  </span>
                )}
                <span className="k-art__kind">{kindName}</span>
                {outline && (
                  <span className="k-art__count">
                    {`· ${t(outline.kind === 'slides' ? 'card.slides' : 'card.pages', {
                      count: outline.kind === 'slides' ? outline.slides : outline.pages.length,
                    })}`}
                  </span>
                )}
                <span className="k-art__ver">
                  {`· ${
                    seenFrom !== null && summary.version - seenFrom >= 2
                      ? t('card.versions', { from: seenFrom, to: summary.version })
                      : t('card.version', { version: summary.version })
                  }`}
                </span>
                {time && <span className="k-art__time">· {time}</span>}
                {host && <span className="k-art__host">{`· ${host}`}</span>}
                {access && (
                  <span
                    className="k-art__shared"
                    role="img"
                    aria-label={t(`card.access.${access}`)}
                  >
                    <Icon icon={access === 'public' ? Globe02Icon : LockPasswordIcon} size={12} />
                  </span>
                )}
                {!!replies && (
                  <span
                    className="k-art__comments"
                    role="img"
                    aria-label={t('card.replies', { count: replies })}
                  >
                    <Icon icon={Comment01Icon} size={12} />
                    {replies}
                  </span>
                )}
              </>
            )}
          </span>
        ) : (
          <span className="ui-as-meta k-art__meta">
            {writingLine ?? (
              <>
                {kindMark}
                {words.map((word, i) => (
                  <span key={i} className="k-art__what" data-lead={i === 0 || undefined}>
                    {i > 0 && <Sep />}
                    {word}
                  </span>
                ))}
                {time && (
                  <span className="k-art__time" data-restored={restored || undefined}>
                    {words.length > 0 && <Sep />}
                    {time}
                  </span>
                )}
                {host && live && (
                  <span className="k-art__host">
                    <Sep />
                    {host}
                  </span>
                )}
                {access && live && (
                  <span
                    className="k-art__shared"
                    role="img"
                    aria-label={t(`card.access.${access}`)}
                  >
                    <Icon icon={access === 'public' ? Globe02Icon : LockPasswordIcon} size={12} />
                  </span>
                )}
              </>
            )}
          </span>
        )}
        {note && live && <span className="k-art__note">{note}</span>}
      </span>
      {panel}
    </button>
  )

  return (
    <div
      ref={card}
      className="k-art"
      data-kind={kind ?? undefined}
      data-form={form}
      data-open={pressed || undefined}
      data-held={held || undefined}
      data-gone={live ? undefined : standing}
      data-selecting={selecting || undefined}
      data-selected={isSelected || undefined}
    >
      {hasMenu ? (
        <ContextMenu onOpenChange={setHeld}>
          <Tipped tip={page?.tip}>
            <ContextMenuTrigger render={button} />
          </Tipped>
          <ContextMenuContent>
            <ArtifactMenuItems target={target} {...options} />
          </ContextMenuContent>
        </ContextMenu>
      ) : (
        <Tipped tip={page?.tip}>{button}</Tipped>
      )}
      {changed && live && <span className="k-art__changed">{changed}</span>}
      {standing === 'deleted' && !selecting && (
        <span className="k-art__restore">
          <Button
            variant="secondary"
            size="sm"
            icon={<Icon icon={RotateLeft01Icon} size={13} />}
            onClick={() =>
              void restoreArtifact(id).catch((error: unknown) =>
                toast(errorMessage(error), undefined, { tone: 'warning' }),
              )
            }
          >
            {t('menu.restore')}
          </Button>
        </span>
      )}
      {hasMenu && (
        // Beside the title, outside the card's button; the card's Tab stop is its own.
        <span className="k-art__more">
          <Dropdown
            align="end"
            items={items}
            trigger={({ open, toggle }) => (
              <button
                ref={more}
                type="button"
                tabIndex={-1}
                className="k-art__more-btn"
                aria-label={t('card.more', { title })}
                aria-haspopup="menu"
                aria-expanded={open}
                onClick={toggle}
              >
                <Icon icon={MoreHorizontalIcon} size={15} />
              </button>
            )}
          />
        </span>
      )}
      {sharing !== null && summary && (
        <span className="k-art__share">
          <ShareButton
            id={id}
            title={title}
            shown={summary.version}
            head={summary.version}
            open={sharing}
            onOpenChange={setSharing}
          />
        </span>
      )}
    </div>
  )
})

/** The title with the search's first match marked. */
function Marked({ text, query }: { text: string; query: string }) {
  const at = matchAt(text, query.trim())
  if (!at) return <>{text}</>
  return (
    <>
      {text.slice(0, at.from)}
      <mark className="k-art__hit">{text.slice(at.from, at.to)}</mark>
      {text.slice(at.to)}
    </>
  )
}

/** The page's tooltip, slow to show, over the card's button. */
function Tipped({ tip, children }: { tip: ReactNode; children: ReactElement }) {
  if (!tip) return children
  return (
    <Tooltip>
      <TooltipTrigger render={children} delay={700} />
      <TooltipContent className="flex-col items-start gap-0.5">{tip}</TooltipContent>
    </Tooltip>
  )
}

/** The publish mark: only when others can open the page, by its code or by its link. */
function useAccess(id: string): Access | null {
  return artifactSharing(id).useSharingStore((s) => {
    const pages = s.status?.published.filter((page) => page.id === id) ?? []
    if (pages.some((page) => page.access === 'public')) return 'public'
    if (pages.some((page) => page.access === 'code')) return 'code'
    return null
  })
}

/**
 * The picture of `version` once the card is in view; the earlier picture stays while a newer one
 * is made.
 */
function useStill(
  id: string,
  summary: ArtifactSummary | null,
  version: number | null,
  inView: boolean,
  erased: boolean,
): Thumbnail {
  const made = useThumbnail(
    {
      id,
      version: version ?? 0,
      pages: summary?.pages ?? 0,
      canvas: summary?.canvas ?? false,
    },
    inView && summary !== null && version !== null,
  )
  const [kept, setKept] = useState<Thumbnail | null>(null)
  if (made.state === 'ready' && kept !== made) setKept(made)
  if (erased) return FAILED
  return made.state === 'loading' && kept ? kept : made
}

/**
 * The page as rendered at the frame's width, or a canvas's pages where they lie on its ground; a
 * sketch of its kind when none can be drawn, and a gray sheet while it is made.
 */
function Preview({
  thumbnail,
  kind,
  title,
}: {
  thumbnail: Thumbnail
  kind: ArtifactKind | null
  title: string
}) {
  if (thumbnail.state === 'loading' || (thumbnail.state === 'failed' && !kind)) {
    return <span className="k-th k-th--loading" />
  }
  if (thumbnail.state === 'failed') return <KindSketch kind={kind!} title={title} />
  return (
    <span className="k-th k-th--image" data-canvas={kind === 'canvas' || undefined}>
      <img src={thumbnail.src} alt="" draggable={false} />
      {/* The image draws the pages on a clear ground; each page takes its edge over it. */}
      {thumbnail.pages?.map((box, i) => (
        <i
          key={i}
          aria-hidden
          style={{
            left: `${box.left * 100}%`,
            top: `${box.top * 100}%`,
            width: `${box.width * 100}%`,
            height: `${box.height * 100}%`,
          }}
        />
      ))}
    </span>
  )
}

/** Three soft blobs in the kind's colors behind the page; still until the card is pointed at. */
function Glow() {
  return (
    <span aria-hidden className="k-art__glow">
      <i />
      <i />
      <i />
    </span>
  )
}

/** The line's separator, quieter than the words around it. */
function Sep() {
  return <i className="k-art__sep">{'·'}</i>
}

/** The first place a version changed, by name: a frame, a section, a slide, a file or cells. */
/** A live writing place's name: the host's, else a slide's number. */
function writingName(writing: ArtifactWritingPlace, t: TFunction<'artifacts'>): string | null {
  if (writing.name) return writing.name
  return writing.place.kind === 'slide' ? t('deck.slide', { number: writing.place.number }) : null
}

function placeName(changes: Parameters<typeof changeNames>[0]): string | null {
  const first = changeNames(changes)[0]
  if (!first) return null
  return changes.kind === 'files' ? (first.split('/').pop() ?? first) : first
}

/** The line's time, apart so only it follows the clock. */
function Ago({ at }: { at: number }) {
  return <>{longAgo(at, useNow())}</>
}

function DaysLeft({ deletedAt }: { deletedAt: number }) {
  const { t } = useTranslation('artifacts')
  return <>{t('card.daysLeft', { count: daysLeft(deletedAt, useNow()) })}</>
}

/** A deletion's line: how long it can still be restored, and when it was deleted. */
function DaysToRestore({ deletedAt }: { deletedAt: number }) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  return (
    <>{`${t('card.daysToRestore', { count: daysLeft(deletedAt, now) })} · ${longAgo(deletedAt, now)}`}</>
  )
}

/** A card's place before the list arrives, at its real size. */
export function CardSkeleton() {
  return (
    <div aria-hidden className="k-art">
      <span className="k-art__open">
        <span className="k-art__head">
          <span className="k-bone" style={{ width: '62%', margin: '5px 0 6px' }} />
          <span className="k-bone" style={{ width: '40%', marginBottom: 5 }} />
        </span>
        <span className="k-art__panel">
          <span className="k-art__page">
            <span className="k-th k-th--loading" />
          </span>
        </span>
      </span>
    </div>
  )
}
