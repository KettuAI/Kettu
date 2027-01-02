import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Comment01Icon,
  Folder01Icon,
  Globe02Icon,
  LockPasswordIcon,
  MoreHorizontalIcon,
  PinIcon,
  PinOffIcon,
  RotateLeft01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import type { ArtifactSummary, ArtifactWritingPlace, ThumbnailPart } from '@shared/artifacts'
import { shownAccess } from '@shared/sharing'
import type { AgentId } from '@shared/thread'
import { Icon, MenuList, Popover } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { DropdownMenu, DropdownMenuContent } from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { AwayNote } from '@renderer/features/shell/away-tab'
import { useDark } from '@renderer/hooks/use-dark'
import { Tooltip, TooltipContent } from '@renderer/components/ui/tooltip'
import { longAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { isMod } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { restoreArtifact, type ArtifactStanding } from '@renderer/stores/artifacts'
import { useWritingPlace } from '@renderer/stores/artifact-writing'
import { useInTabWindow } from '@renderer/stores/tab-windows'
import { useChanges } from '@renderer/features/session/entries/artifact-changes'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { buttonAction, buttonData } from '@renderer/features/theme-components/data'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { artifactSharing, useArtifactShares, usePartThumbnails } from './artifact-host'
import { ArtifactMenuItems } from './artifact-menu'
import { artifactData } from './artifact-data'
import { ArtifactRoot, ThemedArtifact } from './artifact-part'
import { DarkDocument, DiagramThumb, TileThumb, type OpenAt } from './artifact-tile'
import { useMetaFit } from './meta-fit'
import { useOutline } from './card-contents'
import { changeNames } from './change-words'
import { KIND_ICON } from './kinds'
import { useArtifactMenu, type MenuOptions, type MenuTarget } from './menu-entries'
import { artifactKind, daysLeft, matchAt, type ArtifactKind } from './model'
import { KindSketch } from './sketch'
import { usePartThumbnail, useThumbnail, type Thumbnail } from './thumbnails'
import { useInView } from './use-in-view'
import { useWaitingReplies } from './waiting-replies'
import './artifact-card.css'

const ShareButton = lazyPart(() =>
  import('./share-popover').then((m) => ({ default: m.ShareButton })),
)

/**
 * How a card is drawn: the Artifacts page's tile; in the thread, across the column, by the write it
 * records: a creation with its page large, an update half as tall with what changed, and a deletion
 * slimmest of all.
 */
export type CardForm = 'tile' | 'created' | 'updated' | 'deleted'

/** Who can open its published page besides the user: anyone with its code, or anyone. */
type Access = 'code' | 'public'

const FAILED: Thumbnail = { state: 'failed' }

/** A press that chooses a card: with which keys held. */
export type SelectEvent = Pick<MouseEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'preventDefault'>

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
  /** When the artifact's content was last modified; the line ends with it. */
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
   * 产物列表页专用字段：是否为网格的 Tab 焦点锚点、延迟提示内容（支持惰性工厂避免静止期创建 JSX）、搜索高亮词、
   * 所在文件夹的名字，以及置顶按钮（`marked`：静止时也带置顶标记）。
   */
  page?: {
    tabbable: boolean
    tip: ReactNode | (() => ReactNode)
    query?: string
    folder?: string | null
    pin?: { on: boolean; marked: boolean; toggle: () => void }
  }
  /** On the Artifacts page: multi-select state and toggle handler (also handles Cmd/Ctrl & Shift clicks). */
  selection?: {
    active: boolean
    selected: boolean
    onToggle: (event: SelectEvent) => void
  }
}) {
  const { t } = useTranslation('artifacts')
  const card = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const themed = useThemeComponent('artifacts.card')
  const inView = useInView(card, themed)
  const [contextPos, setContextPos] = useState<{ x: number; y: number } | null>(null)
  const [tipOpen, setTipOpen] = useState(false)
  const tipTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Mounted once Share... is chosen and kept, so a change under way outlives the closed panel.
  const [sharing, setSharing] = useState<boolean | null>(null)
  const kind = summary ? artifactKind(summary) : null
  const live = standing === 'live'
  const access = useAccess(id)
  const inWindow = useInTabWindow('artifact', id)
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
    kind === 'slides' || kind === 'diagram'
      ? kind
      : kind === 'canvas' && summary?.canvas
        ? 'canvas'
        : null
  const outline = useOutline(id, summary?.version ?? 0, tile ? outlined : null, inView)
  const dark = useDark()
  // A document follows the theme as its sheet does; the version's own picture is the light one.
  const preview = <Preview thumbnail={thumbnail} kind={kind} title={title} />
  // A section's part is already in the theme.
  const picture =
    kind === 'diagram' && still !== null && standing !== 'erased' ? (
      <DiagramThumb
        id={id}
        version={still}
        page={part && 'page' in part ? part.page : null}
        inView={inView}
        fallback={preview}
      />
    ) : parts &&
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
  const kindName = kind && t(`page.kinds.${kind}`)
  const outlineCount = outline
    ? outline.kind === 'slides'
      ? `s:${outline.slides}`
      : `p:${outline.pages.length}`
    : ''
  const metaKey = tile
    ? writing
      ? `w:${place ?? ''}`
      : `${agent ?? ''}|${kindName ?? ''}|${outlineCount}|${seenFrom ?? ''}:${summary.version}|${at ?? ''}|${host ?? ''}|${access ?? ''}|${replies ?? ''}|${page?.folder ?? ''}`
    : undefined
  const metaFit = useMetaFit(metaKey)

  const target: MenuTarget = {
    id,
    title,
    version: summary?.version ?? 0,
    latest: true,
    versions: summary?.version ?? 0,
    files: summary?.files ?? 0,
    sessionId: summary?.sessionId ?? '',
    kind: summary ? artifactKind(summary) : 'web',
    project: summary?.project ?? '',
    scratch: summary?.scratch ?? false,
    deletedAt: summary?.deletedAt ?? null,
    type: summary?.type ?? null,
  }
  const selecting = selection?.active === true
  const isSelected = selecting && selection.selected
  // The thread offers only Restore on a deleted card; the page keeps its menu for Delete permanently.
  const hasMenu =
    !selecting && summary !== null && (live || (form === 'tile' && standing === 'deleted'))
  const held = hasMenu && contextPos !== null
  const deletion = form === 'deleted'
  const opens = deletion ? live : standing !== 'erased'
  const tip = page?.tip ?? null

  const clearTipTimer = () => {
    if (tipTimer.current !== null) {
      clearTimeout(tipTimer.current)
      tipTimer.current = null
    }
  }
  const hideTip = () => {
    clearTipTimer()
    setTipOpen(false)
  }
  const scheduleTip = () => {
    if (!tip) return
    clearTipTimer()
    tipTimer.current = setTimeout(() => {
      tipTimer.current = null
      setTipOpen(true)
    }, 700)
  }
  useEffect(() => clearTipTimer, [])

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

  const tilePicture = tile && (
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
        <span className="k-art__page">{tilePicture}</span>
      </span>
    ) : (
      <span className="k-art__panel">
        <Glow />
        <span className="k-art__page">{picture}</span>
      </span>
    )

  const press = (event: SelectEvent) => {
    hideTip()
    if (selection && (selecting || isMod(event) || event.shiftKey)) {
      event.preventDefault()
      selection.onToggle(event)
      return
    }
    onOpen(opensAt.current ?? undefined)
  }
  // What the element that opens the card does beside a press, whoever draws it.
  const gestures = {
    'data-artifact-card': form === 'tile' ? id : undefined,
    'aria-pressed': selecting ? isSelected : pressed,
    onContextMenu: hasMenu
      ? (event: MouseEvent) => {
          event.preventDefault()
          hideTip()
          setContextPos({ x: event.clientX, y: event.clientY })
        }
      : undefined,
    onPointerEnter: tip
      ? (event: PointerEvent<HTMLElement>) => {
          if (event.pointerType === 'touch') return
          scheduleTip()
        }
      : undefined,
    onPointerLeave: tip ? hideTip : undefined,
    onPointerDown: tip ? hideTip : undefined,
    onFocus: tip
      ? (event: FocusEvent<HTMLElement>) => {
          if (event.currentTarget.matches(':focus-visible')) scheduleTip()
        }
      : undefined,
    onBlur: tip ? hideTip : undefined,
  }
  // The context menu key opens the More menu, the card's menu for the keyboard.
  const onMenuKey = (event: KeyboardEvent): boolean => {
    if (selecting || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')))
      return false
    event.preventDefault()
    hideTip()
    more.current?.click()
    return true
  }

  const button = (
    <button
      ref={buttonRef}
      type="button"
      tabIndex={page && !page.tabbable ? -1 : undefined}
      disabled={!opens}
      {...gestures}
      onClick={press}
      onKeyDown={onMenuKey}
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
          {inWindow && <AwayNote className="k-art__window" />}
          {page?.pin?.marked && (
            <span className="k-art__pinned" role="img" aria-label={t('card.pinned')}>
              <Icon icon={PinIcon} size={12} />
            </span>
          )}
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
                {outline && !page?.folder && (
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
                {host && !page?.folder && <span className="k-art__host">{`· ${host}`}</span>}
                {page?.folder && (
                  <span className="k-art__folder">
                    <Icon icon={Folder01Icon} size={12} />
                    <span>{page.folder}</span>
                  </span>
                )}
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

  const tooltip = tip && tipOpen && !held && (
    <CardTooltip anchor={themed ? card : buttonRef} tip={tip} onClose={() => setTipOpen(false)} />
  )
  const contextMenu = held && contextPos && (
    <CardContextMenu
      pos={contextPos}
      target={target}
      menu={menu}
      canShare={live && summary !== null}
      onShare={() => setSharing(true)}
      onClose={() => setContextPos(null)}
    />
  )
  const share = sharing !== null && summary && (
    <span className="k-art__share">
      <PartBoundary>
        <ShareButton
          id={id}
          shown={summary.version}
          head={summary.version}
          canvas={target.kind === 'canvas'}
          latest
          open={sharing}
          onOpenChange={setSharing}
        />
      </PartBoundary>
    </span>
  )
  const moreMenu = (
    <CardMoreMenu
      buttonRef={more}
      title={title}
      target={target}
      menu={menu}
      canShare={live && summary !== null}
      onShare={() => setSharing(true)}
    />
  )
  const pin = page?.pin
  const pinButton = pin && live && (
    <button
      type="button"
      tabIndex={-1}
      className="k-art__more-btn"
      aria-label={t(pin.on ? 'menu.unpin' : 'menu.pin')}
      title={t(pin.on ? 'menu.unpin' : 'menu.pin')}
      onClick={pin.toggle}
    >
      <Icon icon={pin.on ? PinOffIcon : PinIcon} size={14} />
    </button>
  )
  const restore = () =>
    void restoreArtifact(id).catch((error: unknown) =>
      toast(errorMessage(error), undefined, { tone: 'warning' }),
    )

  const drawn = (
    <div
      ref={card}
      data-kettu-slot="artifact-card"
      className="k-art"
      data-kind={kind ?? undefined}
      data-form={form}
      data-on-page={page ? '' : undefined}
      data-open={pressed || undefined}
      data-held={held || undefined}
      data-gone={live ? undefined : standing}
      data-selecting={selecting || undefined}
      data-selected={isSelected || undefined}
    >
      {button}
      {tooltip}
      {contextMenu}
      {changed && live && <span className="k-art__changed">{changed}</span>}
      {standing === 'deleted' && !selecting && (
        <span className="k-art__restore">
          <Button
            variant="secondary"
            size="sm"
            icon={<Icon icon={RotateLeft01Icon} size={13} />}
            onClick={restore}
          >
            {t('menu.restore')}
          </Button>
        </span>
      )}
      {hasMenu && (
        // 位于标题右侧、卡片按钮之外，保持卡片自身的 Tab 焦点序独立；仅点击展开时才计算菜单项与挂载浮层。
        <span className="k-art__more" data-page={page ? '' : undefined}>
          {pinButton}
          {moreMenu}
        </span>
      )}
      {share}
    </div>
  )
  if (!themed) return drawn

  const shared = access && (tile || live) ? access : null
  const versionText =
    tile && seenFrom !== null && summary.version - seenFrom >= 2
      ? t('card.versions', { from: seenFrom, to: summary.version })
      : tile
        ? t('card.version', { version: summary.version })
        : null
  const count =
    outline &&
    t(outline.kind === 'slides' ? 'card.slides' : 'card.pages', {
      count: outline.kind === 'slides' ? outline.slides : outline.pages.length,
    })
  const buttons =
    standing === 'deleted' && !selecting
      ? [{ id: 'restore', label: t('menu.restore'), run: restore }]
      : []
  return (
    <>
      <ThemedArtifact
        of={themed}
        fallback={drawn}
        timeAt={(now) => {
          if (standing === 'deleted' && summary?.deletedAt != null) {
            const left = { count: daysLeft(summary.deletedAt, now) }
            return deletion
              ? `${t('card.daysToRestore', left)} · ${longAgo(summary.deletedAt, now)}`
              : t('card.daysLeft', left)
          }
          if (deletion) return restored ? t('card.restored') : null
          return live && !writing && at !== null ? longAgo(at, now) : null
        }}
        data={artifactData({
          place: form === 'tile' ? 'page' : 'thread',
          title,
          kind,
          kindName,
          version: summary?.version,
          versionText,
          did: form === 'tile' ? '' : form,
          facts: tile
            ? [kindName, count, versionText].filter((word): word is string => !!word)
            : [...words],
          count,
          host: tile || live ? host : null,
          agent,
          note: live ? note : null,
          state: standing,
          shared,
          sharedText: shared && t(`card.access.${shared}`),
          replies: replies ?? 0,
          unseen,
          writing,
          writingText: writing ? [t('card.writing'), place].filter(Boolean).join(' · ') : null,
          open: pressed === true,
          choosing: selecting,
          chosen: isSelected,
          off: !opens,
          buttons: buttons.map(buttonData),
        })}
        actionOf={buttonAction(buttons)}
        parts={{
          check: selecting ? (
            <span aria-hidden className="k-art__chk" data-state={isSelected ? 'on' : 'off'}>
              {isSelected && <Icon icon={Tick02Icon} size={11} />}
            </span>
          ) : null,
          picture:
            form === 'deleted' ? null : (
              <span className="k-art__page">{tile ? tilePicture : picture}</span>
            ),
          icon: (size) => (kind ? <Icon icon={KIND_ICON[kind]} size={size ?? 11} /> : null),
          agent: (size) =>
            agent ? <AgentMark agent={agent} size={size ?? 12} hostId={agentHost} /> : null,
          changes: live ? changed : null,
          dots: writing ? <TurnDots phase="working" /> : null,
          menu: hasMenu ? (
            <>
              {pinButton}
              {moreMenu}
              {share}
            </>
          ) : null,
        }}
        root={{
          render: (
            <ArtifactRoot
              ref={card}
              data-kettu-slot="artifact-card"
              className="k-art"
              data-kind={kind ?? undefined}
              data-gone={live ? undefined : standing}
              {...gestures}
              tabIndex={!opens || (page && !page.tabbable) ? -1 : 0}
              aria-label={title}
              press={press}
              off={!opens}
              onMenuKey={onMenuKey}
            />
          ),
        }}
      />
      {tooltip}
      {contextMenu}
    </>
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

/** 仅在悬停或键盘聚焦满 700ms 后才挂载 Base UI Tooltip，静止列表零浮层开销。 */
function CardTooltip({
  anchor,
  tip,
  onClose,
}: {
  anchor: RefObject<HTMLElement | null>
  tip: ReactNode | (() => ReactNode)
  onClose: () => void
}) {
  return (
    <Tooltip
      open
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <TooltipContent anchor={anchor} className="flex-col items-start gap-0.5">
        {typeof tip === 'function' ? tip() : tip}
      </TooltipContent>
    </Tooltip>
  )
}

/** 仅在用户右键卡片时按光标坐标挂载菜单并订阅分享/会话状态。 */
function CardContextMenu({
  pos,
  target,
  menu,
  canShare,
  onShare,
  onClose,
}: {
  pos: { x: number; y: number }
  target: MenuTarget
  menu: Omit<MenuOptions, 'onShare'>
  canShare: boolean
  onShare: () => void
  onClose: () => void
}) {
  const shares = useArtifactShares(target.id)
  const anchor = useMemo(
    () => ({
      getBoundingClientRect: () => ({
        top: pos.y,
        left: pos.x,
        right: pos.x,
        bottom: pos.y,
        width: 0,
        height: 0,
        x: pos.x,
        y: pos.y,
        toJSON: () => ({}),
      }),
    }),
    [pos.x, pos.y],
  )
  return (
    <DropdownMenu
      open
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DropdownMenuContent
        anchor={anchor}
        align="start"
        alignOffset={4}
        side="right"
        sideOffset={0}
      >
        <ArtifactMenuItems
          target={target}
          {...menu}
          onShare={shares && canShare ? onShare : undefined}
          onClose={onClose}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** 仅在点击展开“更多”按钮时才构建菜单项与挂载 Popover，避免静止卡片承担菜单计算与订阅。 */
function CardMoreMenu({
  buttonRef,
  title,
  target,
  menu,
  canShare,
  onShare,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>
  title: string
  target: MenuTarget
  menu: Omit<MenuOptions, 'onShare'>
  canShare: boolean
  onShare: () => void
}) {
  const { t } = useTranslation('artifacts')
  const [open, setOpen] = useState(false)
  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      setOpen(true)
    }
  }
  return (
    <span className="ui-as-anchor" onKeyDown={onKeyDown}>
      <button
        ref={buttonRef}
        type="button"
        tabIndex={-1}
        className="k-art__more-btn"
        aria-label={t('card.more', { title })}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon icon={MoreHorizontalIcon} size={15} />
      </button>
      {open && (
        <CardMorePopover
          target={target}
          menu={menu}
          canShare={canShare}
          onShare={onShare}
          onClose={() => setOpen(false)}
          onRefocus={() => buttonRef.current?.focus({ preventScroll: true })}
        />
      )}
    </span>
  )
}

function CardMorePopover({
  target,
  menu,
  canShare,
  onShare,
  onClose,
  onRefocus,
}: {
  target: MenuTarget
  menu: Omit<MenuOptions, 'onShare'>
  canShare: boolean
  onShare: () => void
  onClose: () => void
  onRefocus: () => void
}) {
  const shares = useArtifactShares(target.id)
  const items = useArtifactMenu(target, {
    ...menu,
    onShare: shares && canShare ? onShare : undefined,
  })
  return (
    <Popover open onClose={onClose} align="end" side="bottom" className="ui-as-menu">
      <MenuList
        items={items}
        onPick={() => {
          onClose()
          onRefocus()
        }}
      />
    </Popover>
  )
}

/** 产物公开发布状态标识：单次循环扫描避免在 Zustand selector 中分配临时数组。 */
function useAccess(id: string): Access | null {
  return artifactSharing(id).useSharingStore((s) => {
    // A first publish without an answer may have made a page that others can open.
    const sent = s.status?.unanswered?.find((entry) => entry.id === id && !entry.unmatched)
    if (sent) return sent.access === 'private' ? null : sent.access
    const pages = s.status?.published
    if (!pages || pages.length === 0) return null
    let hasCode = false
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i]!
      if (page.id !== id) continue
      const access = shownAccess(page)
      if (access === 'public') return 'public'
      if (access === 'code') hasCode = true
    }
    return hasCode ? 'code' : null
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
