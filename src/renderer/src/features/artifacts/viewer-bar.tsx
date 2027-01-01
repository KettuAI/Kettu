// The artifact viewer's one bar, the same for every kind and in both places it stands: on the left
// where you are (the contents, the place in it, the version), in the middle what a click does, on
// the right how to take it away.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Comment01Icon,
  Download04Icon,
  LeftToRightListDashIcon,
  LinkSquare02Icon,
  MoreHorizontalIcon,
  PlayIcon,
  Search01Icon,
  Share08Icon,
  SquareArrowExpand01Icon,
  Undo02Icon,
  UserMultiple02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ComponentData } from '@shared/theme-components/catalog'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Kbd } from '@renderer/components/ui/kbd'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { TopBar } from '@renderer/features/shell/top-bar'
import {
  useSlotActions,
  type SlotAction,
  type SlotPlace,
} from '@renderer/features/slots/slot-actions'
import { SlotButtons } from '@renderer/features/slots/slot-buttons'
import {
  buttonAction,
  buttonData,
  known,
  type PartButton,
} from '@renderer/features/theme-components/data'
import { ThemePart } from '@renderer/features/theme-components/theme-part'
import { longAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { useSessionItems, useWindowItems } from '@renderer/features/tab-window/window-items'
import { PutBackButton, SessionHeading } from '@renderer/features/tab-window/window-menu'
import { ownTab } from '@renderer/lib/window-role'
import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { useBarFit, type BarFit, type RulerKey } from './bar-fit'
import { ExportButton } from './export-button'
import { useExportItems, type ExportProps } from './use-export-items'
import { KIND_ICON } from './kinds'
import { useArtifactMenu, type MenuOptions, type MenuTarget } from './menu-entries'
import { ModeSegment, type OpenComments } from './mode-segment'
import type { ArtifactKind } from './model'
import { PresenceFaces } from './presence-faces'
import {
  buildPresenceEntries,
  fitPresenceFaces,
  usePresenceMenuItems,
  visitorsChipWidth,
  type ViewerPresence,
} from './presence-faces-model'
import { modesOf } from './viewer-modes'
import { ShareButton, type SharedWith } from './share-popover'
import { useShell, type FoldedZoom } from './viewer-shell-context'
import './viewer-bar.css'

/** What Share may say, by its keys in the catalog. */
const SHARE_WORDS = ['share.button', 'share.access.code', 'share.access.public'] as const

/** How long the place stays lit after it changed by itself. */
const FLASH_MS = 900

/** Where in the artifact the user is: a page, a section, a slide, a sheet or a file. */
export interface BarPlace {
  /** Names it, so that another one lights up once. */
  key: string
  name: string
  /** What is open in it, such as a frame at reading size. */
  sub?: string | null
  /** "2 / 5". */
  count?: string | null
  /** The menu's title, and what it is called to a screen reader. */
  label: string
  /** The others to go to. */
  items: MenuItem[]
  /** An agent writing at another place of it. */
  writer?: { name: string; mark: ReactNode } | null
}

export interface BarVersion {
  number: number
  at: number | null
  /** The newest one's number while an earlier one shows. */
  of: number | null
  /** Who changed it since the user last looked, for the dot's words; null when nothing is new. */
  unseen: string | null
}

/** What the viewer's frame offers; what an artifact cannot do here is left out. */
export interface BarProps {
  where: 'main' | 'panel'
  kind: ArtifactKind | null
  title: string
  /** Other artifacts to switch to, in the main area only. */
  switcher: MenuItem[] | null
  /** Returns from the artifact viewer, in the main area only. */
  onBack: (() => void) | null
  /** Accessible label and tooltip text for the main-area Back button. */
  backLabel?: string
  place: BarPlace | null
  version: BarVersion | null
  historyOpen: boolean
  onVersion: () => void
  mode: ViewerMode
  onMode: (mode: ViewerMode) => void
  comments: OpenComments
  /** Opens and closes the list of comments. */
  onComments: (() => void) | null
  commentsOpen: boolean
  /** Why Comment and Edit are off, such as an earlier version on screen; null when they are on. */
  modesOff: string | null
  /** Why Edit alone is paused, as while the artifact's computer is offline. */
  editOff: string | null
  /** Errors a web page reported, for a theme's own bar. */
  problems: number
  /** Who is here (agents, other devices, published visitors), fitted into spare bar space. */
  presence: ViewerPresence | null
  /** Goes to the session it is from, for a theme's own bar; More has it among its items. */
  onChat: (() => void) | null
  onPresent: (() => void) | null
  /** Shows it in the main area's viewer, from the side panel only. */
  onOpenMain: (() => void) | null
  /** Moves it to a window of its own; null in that window and where there are none. */
  onOwnWindow: (() => void) | null
  share: {
    id: string
    title: string
    shown: number
    head: number
    canvas: boolean
    latest: boolean
  } | null
  exporting: ExportProps | null
  menu: { target: MenuTarget; options: MenuOptions } | null
  /** What plugins' actions on it are given. */
  slot: SlotPlace
}

/** Plugins' actions as items of More, where the bar has no room for them. */
function slotItems(actions: readonly SlotAction[], divider: boolean): MenuItem[] {
  return actions.map(({ label, icon, group, live, open }, i) => ({
    label,
    icon,
    description: group,
    disabled: live,
    divider: divider && i === 0,
    onSelect: open,
  }))
}

export function ViewerBar(props: BarProps) {
  const { full } = useShell()
  const bar = <Bar {...props} />
  if (props.where === 'main') {
    return (
      <TopBar className="avs-top">
        <div className="avs-room">{bar}</div>
      </TopBar>
    )
  }
  return (
    <div className="avs-top" data-full={full || undefined}>
      <div className="avs-room">{bar}</div>
    </div>
  )
}

function Bar(props: BarProps) {
  const { where, kind, title, switcher, onBack, place, version, historyOpen, onVersion } = props
  const { presence, onChat, onPresent, onOpenMain, share, exporting, menu } = props
  const { t } = useTranslation(['artifacts', 'common', 'shell'])
  const { tier, tight: narrow, leftCard, foldedZoom, barSave } = useShell()
  const actions = useSlotActions('artifact.action', props.slot)
  const now = useNow()
  const [sharing, setSharing] = useState(false)
  const [sharedWith, setSharedWith] = useState<SharedWith>(null)
  const wide = tier === 'wide'
  const { fit, tight, bar, ruler } = useBarFit({
    wide,
    tight: narrow,
    mode: props.mode,
    menu: !!switcher?.length,
    writer: !!place?.writer,
    has: {
      back: !!onBack,
      title: where === 'main',
      contents: !!leftCard,
      place: !!place,
      faces: false,
    },
  })
  const words = fit.words
  // Plugins' buttons need the room of a bar at least as wide as the middle tier.
  const roomy = tier !== 'narrow'
  const backLabel = props.backLabel ?? t('page.backToArtifacts')

  const entries = useMemo(
    () =>
      presence ? buildPresenceEntries(presence.agents, presence.clients, presence.visitors) : [],
    [presence],
  )
  const onOpenShare = useMemo(() => (share ? () => setSharing(true) : null), [share])
  const presenceMenuItems = usePresenceMenuItems(entries, presence, onOpenShare)
  const facesBoxRef = useRef<HTMLDivElement>(null)
  const [facesRoom, setFacesRoom] = useState<{ avail: number; facePx: number }>({
    avail: 0,
    facePx: wide ? 24 : 20,
  })
  const [yieldVersion, setYieldVersion] = useState(false)
  const verWidthRef = useRef(36)
  const yieldedVerWRef = useRef(36)
  const canYieldVersion =
    !wide && entries.length > 0 && version !== null && version.of === null && !barSave

  const presenceTier = wide ? 'wide' : narrow ? 'narrow' : 'middle'
  const presenceFit = useMemo(
    () => fitPresenceFaces(entries, facesRoom.avail, facesRoom.facePx, presenceTier),
    [entries, facesRoom, presenceTier],
  )

  const versionShort = version
    ? version.of !== null
      ? t('viewer.versionEarlier', { version: version.number, head: version.of })
      : t('viewer.version', { version: version.number })
    : null
  const versionOnly =
    version && version.of !== null ? t('viewer.version', { version: version.number }) : null
  const versionTimed =
    version && version.of === null && version.at !== null
      ? `${versionShort} · ${longAgo(version.at, now)}`
      : null
  // Outside the wide bar, drop the long timestamp first when faces are present so version and
  // faces share the spare room cleanly before yielding the version chip entirely into More.
  const showTime = fit.time && (wide || entries.length === 0)
  const versionWords =
    showTime && versionTimed ? versionTimed : !fit.of && versionOnly ? versionOnly : versionShort
  const versionTone = version?.of != null ? 'earlier' : version?.unseen ? 'new' : null

  useLayoutEffect(() => {
    const el = facesBoxRef.current
    if (!el) return
    const measureFaces = () => {
      const box = facesBoxRef.current
      if (!box) return
      const ctl = box.clientHeight || (wide ? 28 : 24)
      const facePx = Math.max(16, Math.round((ctl - 4) / 2) * 2)
      const avail = Math.max(0, Math.floor(box.clientWidth) - 4)
      setFacesRoom((was) =>
        was.avail === avail && was.facePx === facePx ? was : { avail, facePx },
      )
      const leftEl = bar.current?.querySelector<HTMLElement>('[data-bar="left"]')
      const verEl = leftEl?.querySelector<HTMLElement>('.avs-ver')
      if (verEl && verEl.offsetWidth > 0) {
        verWidthRef.current = verEl.offsetWidth + 2
      }
      if (!canYieldVersion) {
        setYieldVersion(false)
        return
      }
      const first = entries[0]
      const needed = !first
        ? 0
        : first.kind === 'visitors'
          ? visitorsChipWidth(first.count, facePx)
          : facePx
      setYieldVersion((was) => {
        if (!was) {
          if (avail >= needed) return false
          const verW = verWidthRef.current
          if (avail + verW >= needed) {
            yieldedVerWRef.current = verW
            return true
          }
          return false
        }
        // Restore version only when spare width can hold both the hidden version chip and the
        // first face plus hysteresis, preventing any frame-to-frame oscillation.
        return avail - yieldedVerWRef.current < needed + 8
      })
    }
    measureFaces()
    const observer = new ResizeObserver(measureFaces)
    observer.observe(el)
    if (bar.current) observer.observe(bar.current)
    return () => observer.disconnect()
  }, [wide, canYieldVersion, entries, bar, versionWords, yieldVersion])

  const whoMenuItem: MenuItem | null =
    presenceFit.overflowInMore && presenceMenuItems.length > 0
      ? {
          label: t('viewer.using'),
          icon: UserMultiple02Icon,
          value: String(entries.length),
          submenu: presenceMenuItems,
        }
      : null

  const extra: MenuItem[] = [
    ...(yieldVersion && version
      ? [
          {
            label: t('viewer.history'),
            icon: Clock01Icon,
            value: versionShort ?? undefined,
            onSelect: onVersion,
          },
        ]
      : []),
    ...(props.onComments
      ? [
          {
            label: t('viewer.modes.list'),
            icon: Comment01Icon,
            checked: props.commentsOpen || undefined,
            onSelect: props.onComments,
          },
        ]
      : []),
    ...(roomy ? [] : slotItems(actions, false)),
    ...(onOpenMain
      ? [{ label: t('viewer.openInMain'), icon: SquareArrowExpand01Icon, onSelect: onOpenMain }]
      : []),
    ...(props.onOwnWindow
      ? [
          {
            label: t('shell:tabWindow.open'),
            icon: LinkSquare02Icon,
            onSelect: props.onOwnWindow,
          },
        ]
      : []),
  ]

  const said: Array<readonly [RulerKey, string | null | undefined]> = [
    ['title', where === 'main' ? title : null],
    ['place', place?.name],
    ['sub', place?.sub],
    ['count', roomy ? place?.count : null],
    ['version', versionShort],
    ['versionOnly', versionOnly],
    ['timed', versionTimed],
    ['saving', t('edit.saving')],
    ['saved', version ? t('edit.saved', { version: version.number }) : null],
    ['present', t('viewer.present')],
    ['export', t('doc.export.button')],
    // The word on Share changes with who can open the page: the longest one sets its room.
    ...SHARE_WORDS.map((key) => [`share-${key}`, t(key)] as const),
    ...modesOf(kind).map((mode) => [`mode-${mode}`, t(`viewer.modes.${mode}`)] as const),
  ]

  const name = (
    <>
      {where === 'main' && fit.mark && (
        <Switcher kind={kind} title={title} items={switcher} said={fit.title} arrow={fit.arrow} />
      )}
      {leftCard && (
        <BarButton
          icon={LeftToRightListDashIcon}
          label={leftCard.shown ? t('viewer.contents.hide') : t('viewer.contents.show')}
          pressed={leftCard.shown}
          onClick={() => leftCard.setShown(!leftCard.shown)}
        />
      )}
      {place && fit.place && (
        <PlaceChip key={props.title} place={place} counted={roomy && fit.count} />
      )}
    </>
  )
  const segment = (
    <ModeSegment
      kind={kind}
      mode={props.mode}
      onMode={props.onMode}
      comments={props.comments}
      list={props.onComments && { open: props.commentsOpen, toggle: props.onComments }}
      off={props.modesOff}
      editOff={props.editOff}
      words={wide}
      word={fit.mode}
    />
  )
  const shareButton = share && (
    <span className="avs-share" data-word="share" data-folded={tight || undefined}>
      <ShareButton
        {...share}
        compact={!words}
        onOthers={setSharedWith}
        open={sharing}
        onOpenChange={setSharing}
        showButton={!tight}
      />
    </span>
  )
  const moreProps: MoreProps | null = menu && {
    menu: exporting ? { ...menu, options: { ...menu.options, exportsApart: true } } : menu,
    who: whoMenuItem,
    extra,
    onPresent: tight ? onPresent : null,
    onShare: tight && share ? () => setSharing(true) : null,
    sharedWith,
    zoom: narrow ? foldedZoom : null,
  }
  const moreMenu =
    moreProps &&
    (tight && exporting ? (
      <MoreWithExport {...moreProps} exporting={exporting} />
    ) : (
      <MoreMenu {...moreProps} exports={null} />
    ))
  const more = ownTab() ? (
    <>
      {moreMenu}
      <PutBackButton className="avs-btn" />
    </>
  ) : (
    moreMenu
  )
  const faces =
    presence && entries.length > 0 ? (
      <PresenceFaces
        entries={entries}
        fit={presenceFit}
        presence={presence}
        menuItems={presenceMenuItems}
        onOpenShare={onOpenShare}
      />
    ) : null
  const exportButton = exporting && !tight ? <ExportButton {...exporting} words={words} /> : null
  const plugins = roomy ? (
    <SlotButtons bar={where === 'main' ? 'viewer' : 'viewer-panel'} actions={actions} />
  ) : null

  const buttons: PartButton[] = [
    ...(onBack ? [{ id: 'back', label: backLabel, run: onBack }] : []),
    ...(onPresent && !tight ? [{ id: 'present', label: t('viewer.present'), run: onPresent }] : []),
    ...(onChat ? [{ id: 'chat', label: t('viewer.chat'), run: onChat }] : []),
  ]
  return (
    <ThemePart
      id="artifacts.bar"
      draw={() => ({
        data: {
          place: where,
          title,
          room: tier,
          ...known({ kind, version: version?.number, versionText: versionWords, versionTone }),
          history: historyOpen,
          view: props.mode,
          comments: props.comments.count,
          problems: props.problems,
          buttons: buttons.map(buttonData),
        } satisfies ComponentData<'artifacts.bar'>,
        actions: { history: version ? onVersion : undefined },
        actionOf: buttonAction(buttons),
        parts: {
          name,
          files: null,
          mode: segment,
          people: faces,
          page: null,
          ask: null,
          share: shareButton,
          export: exportButton,
          plugins,
          more,
        },
        root: { render: <div /> },
      })}
    >
      <div ref={bar} className="avs-bar" data-tight={tight || undefined}>
        <span ref={ruler} aria-hidden className="avs-ruler">
          <span>
            <i data-key="control" />
            <i data-key="cap" />
            {said.map(([key, text]) => text && <i key={key} data-key={key} data-said={text} />)}
          </span>
        </span>
        <div
          className="avs-bar__left"
          data-bar="left"
          data-tight-ver={yieldVersion && canYieldVersion ? '' : undefined}
        >
          {onBack && fit.back && (
            <BarButton icon={ArrowLeft01Icon} label={backLabel} onClick={onBack} />
          )}
          {name}
          {version &&
            versionWords &&
            (() => {
              const activeSave = version.of === null ? barSave : null
              if (activeSave?.save.state === 'failed') {
                const failed = activeSave.save
                return (
                  <span className="avs-ver-failed" role="alert" title={failed.error}>
                    <Icon icon={Alert02Icon} size={14} stroke={1.9} />
                    <span>{failed.text ?? t('edit.notSaved')}</span>
                    {failed.retry !== false && (
                      <button
                        type="button"
                        className="avs-btn avs-ver-retry"
                        onClick={activeSave.onRetry}
                      >
                        {t('viewer.retry')}
                      </button>
                    )}
                  </span>
                )
              }
              const save = activeSave?.save ?? null
              const saveFullText =
                save?.state === 'pending'
                  ? t('edit.saving')
                  : save?.state === 'saved'
                    ? t('edit.saved', { version: save.version })
                    : save?.state === 'undone'
                      ? t('edit.undone', { version: save.version })
                      : null
              const saveText =
                save && saveFullText
                  ? wide && fit.saveWords
                    ? saveFullText
                    : save.state === 'pending'
                      ? versionShort
                      : t('viewer.version', { version: save.version })
                  : null
              return (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-pressed={historyOpen}
                        aria-label={
                          saveFullText ??
                          (version.unseen
                            ? `${t('viewer.versionChip', { version: version.number })}, ${version.unseen}`
                            : t('viewer.versionChip', { version: version.number }))
                        }
                        data-tone={save ? undefined : (versionTone ?? undefined)}
                        data-save={save?.state}
                        onClick={onVersion}
                        className="avs-btn avs-ver"
                      />
                    }
                  >
                    {save?.state === 'pending' && <span aria-hidden className="avs-ver__dot" />}
                    {save?.state === 'saved' && (
                      <Icon icon={CheckmarkCircle02Icon} size={14} stroke={1.9} />
                    )}
                    {save?.state === 'undone' && <Icon icon={Undo02Icon} size={14} stroke={1.9} />}
                    <span>{saveText ?? versionWords}</span>
                    {!save && version.unseen && <span aria-hidden className="avs-dot" />}
                  </TooltipTrigger>
                  <TooltipContent>
                    {saveFullText ??
                      version.unseen ??
                      (version.at !== null && !fit.time
                        ? `${t('viewer.history')} · ${longAgo(version.at, now)}`
                        : t('viewer.history'))}
                  </TooltipContent>
                </Tooltip>
              )
            })()}
          {/* Beside the modes when not wide: always mounted with zero intrinsic width so faces
              fill only spare space and coming or going moves no sibling control. */}
          {tier !== 'wide' && (
            <div ref={facesBoxRef} className="avs-bar__faces">
              {faces}
            </div>
          )}
        </div>
        {segment}
        <div className="avs-bar__right" data-bar="right">
          {tier === 'wide' && (
            <div ref={facesBoxRef} className="avs-bar__faces">
              {faces}
            </div>
          )}
          {onPresent && !tight && (
            <BarButton
              icon={PlayIcon}
              label={t('viewer.present')}
              word="present"
              words={words}
              onClick={onPresent}
            />
          )}
          {shareButton}
          {exportButton}
          {plugins}
          {more}
        </div>
      </div>
    </ThemePart>
  )
}

/** A button of the bar: its icon with its words in a tooltip, or with its words beside it. */
function BarButton({
  icon,
  label,
  shortcut,
  word,
  words = false,
  pressed,
  onClick,
}: {
  icon: IconSvgElement
  label: string
  shortcut?: string
  /** Which of the ruler's words it takes where there is room. */
  word?: RulerKey
  words?: boolean
  pressed?: boolean
  onClick: () => void
}) {
  const button = (
    <button
      type="button"
      aria-label={words ? undefined : label}
      aria-pressed={pressed}
      onClick={onClick}
      className="avs-btn"
      data-word={word}
      data-words={words || undefined}
    >
      <Icon icon={icon} size={16} />
      {words && <span>{label}</span>}
    </button>
  )
  if (words) return button
  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipContent>
        {label}
        {shortcut && <Kbd>{shortcut}</Kbd>}
      </TooltipContent>
    </Tooltip>
  )
}

/** The place on screen, whose menu goes to another one. */
function PlaceChip({ place, counted }: { place: BarPlace; counted: boolean }) {
  const [shown, setShown] = useState(place.key)
  const [flash, setFlash] = useState(false)
  if (shown !== place.key) {
    setShown(place.key)
    if (!prefersReducedMotion()) setFlash(true)
  }
  useEffect(() => {
    if (!flash) return
    const timer = setTimeout(() => setFlash(false), FLASH_MS)
    return () => clearTimeout(timer)
  }, [flash, place.key])
  const said = [place.name, place.sub, place.count].filter(Boolean).join(', ')
  return (
    <Dropdown
      align="start"
      className="avs-place"
      title={place.label}
      items={place.items}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`${place.label}: ${said}`}
          title={place.sub ? `${place.name} / ${place.sub}` : place.name}
          onClick={toggle}
          className="avs-btn avs-place__btn"
          data-flash={flash || undefined}
        >
          <span className="avs-place__name">{place.name}</span>
          {place.sub ? (
            <>
              <Icon icon={ArrowRight01Icon} size={12} />
              <span className="avs-place__sub">{place.sub}</span>
            </>
          ) : (
            counted && place.count && <small>{place.count}</small>
          )}
          {place.writer && (
            <span className="avs-place__writer" title={place.writer.name}>
              {place.writer.mark}
            </span>
          )}
          <Icon icon={ArrowDown01Icon} size={12} />
        </button>
      )}
    />
  )
}

/** The kind's mark and the title; in the main area it opens the other artifacts to switch to. */
function Switcher({
  kind,
  title,
  items,
  said,
  arrow,
}: {
  kind: ArtifactKind | null
  title: string
  items: MenuItem[] | null
  /** How much of the title there is room for. */
  said: BarFit['title']
  arrow: boolean
}) {
  const { t } = useTranslation('artifacts')
  const face = (
    <>
      {kind && (
        <span aria-hidden className="avs-bar__mark" data-kind={kind}>
          <Icon icon={KIND_ICON[kind]} size={16} />
        </span>
      )}
      <h1 className={said === 'none' ? 'sr-only' : 'avs-bar__title'} title={title}>
        {title}
      </h1>
    </>
  )
  const bare = said === 'none' || undefined
  if (!items || items.length === 0) {
    return (
      <span className="avs-bar__switch" data-bare={bare}>
        {face}
      </span>
    )
  }
  return (
    <Dropdown
      align="start"
      className="avs-switcher"
      title={t('viewer.switcher.inProject')}
      items={items}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="avs-bar__switch"
          data-bare={bare}
          title={bare && title}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`${t('viewer.switcher.label')}: ${title}`}
          onClick={toggle}
        >
          {face}
          {(arrow || !bare) && <Icon icon={ArrowDown01Icon} size={12} />}
        </button>
      )}
    />
  )
}

interface MoreProps {
  menu: { target: MenuTarget; options: MenuOptions }
  /** Overflowing presence list, placed at the top of More when faces cannot all fit in the bar. */
  who: MenuItem | null
  /** What the bar has no room for, or no button. */
  extra: MenuItem[]
  /** These lead the menu under 480 px, in the bar's order; null while the bar shows them. */
  onPresent: (() => void) | null
  onShare: (() => void) | null
  sharedWith: SharedWith
  zoom: FoldedZoom | null
}

function MoreWithExport({ exporting, ...props }: MoreProps & { exporting: ExportProps }) {
  return <MoreMenu {...props} exports={useExportItems(exporting)} />
}

function MoreMenu({
  menu,
  who,
  extra,
  onPresent,
  onShare,
  sharedWith,
  zoom,
  exports,
}: MoreProps & { exports: MenuItem[] | null }) {
  const { t } = useTranslation('artifacts')
  const own = ownTab()
  const inSession = own?.sessionId ? true : menu.options.inSession
  const items = useArtifactMenu(menu.target, { ...menu.options, inSession })
  const session = useSessionItems()
  const window = useWindowItems()
  const lead: MenuItem[] = [
    ...(own?.sessionId ? session : []),
    ...(who ? [who] : []),
    ...(onPresent ? [{ label: t('viewer.present'), icon: PlayIcon, onSelect: onPresent }] : []),
    ...(onShare
      ? [
          {
            label: t('menu.share'),
            icon: Share08Icon,
            value: sharedWith ? t(`share.access.${sharedWith}`) : undefined,
            onSelect: onShare,
          },
        ]
      : []),
    ...(exports && exports.length > 0
      ? [{ label: t('doc.export.button'), icon: Download04Icon, submenu: exports }]
      : []),
    ...(zoom ? [{ label: zoom.label, icon: Search01Icon, submenu: zoom.items }] : []),
  ]
  const ends = items.filter((item) => item.danger)
  const groups = (
    own ? [lead, extra, items.filter((item) => !item.danger), window, ends] : [lead, extra, items]
  ).filter((group) => group.length > 0)
  const all = groups.flatMap((group, i) =>
    i === 0 ? group : [{ ...group[0]!, divider: true }, ...group.slice(1)],
  )
  return (
    <Dropdown
      align="end"
      className="k-av-more"
      header={own ? <SessionHeading /> : undefined}
      items={all}
      trigger={({ open, toggle }) => (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={t('viewer.more')}
                aria-haspopup="menu"
                aria-expanded={open}
                onClick={toggle}
                className="avs-btn"
              />
            }
          >
            <Icon icon={MoreHorizontalIcon} size={16} />
          </TooltipTrigger>
          <TooltipContent>{t('viewer.more')}</TooltipContent>
        </Tooltip>
      )}
    />
  )
}
