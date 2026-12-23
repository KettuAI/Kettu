import { useState, type ReactNode } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowReloadHorizontalIcon,
  BrowserIcon,
  LeftToRightListDashIcon,
  LinkSquare02Icon,
  Message01Icon,
  MoreHorizontalIcon,
  PlayIcon,
  Share08Icon,
  SidebarLeftIcon,
  SquareArrowExpand01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PageErrors } from '@shared/artifact-runtime/page-errors'
import { shouldShowViewerBackButton } from '@shared/artifact-switcher'
import type { ComponentData } from '@shared/theme-components/catalog'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PaneContext } from '@renderer/features/shell/panel-button'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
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
import { longAgo, shortAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { usePageWidth } from '@renderer/stores/artifact-page-width'
import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import { openArtifacts } from '@renderer/stores/view'
import { KIND_ICON } from './kinds'
import { useArtifactMenu, type MenuOptions, type MenuTarget } from './menu-entries'
import { ModePill } from './mode-pill'
import type { ArtifactKind } from './model'
import { PageChip } from './page-chip'
import { ErrorChip, WidthMenu, type SheetAgent } from './page-sheet'
import { pageWidthIcon, pageWidthItems, pageWidthLabel } from './page-sheet-helpers'
import { ShareButton } from './share-popover'
import { useShell } from './viewer-shell-context'

/** A canvas page or a web page's HTML file, chosen from a menu. */
export interface BarPage {
  name: string
  items: MenuItem[]
}

/** A web page's HTML files, when it has more than one. */
export interface BarFiles {
  current: string
  count: number
  items: MenuItem[]
}

/** Where the user is inside the artifact, shown on the left of the side panel's context bar. */
export type PanelPlace =
  | {
      kind: 'canvas'
      pageId: string
      name: string
      index: number
      count: number
      frame: string | null
      writer: { name: string; mark: ReactNode } | null
    }
  | { kind: 'legacy-canvas'; page: BarPage }
  | { kind: 'web'; files: BarFiles }
  | { kind: 'document'; section: { text: string; index: number; count: number } }
  | { kind: 'slides' | 'diagram'; title: string; current: number; count: number }

/** Web page tools housed in the side panel's context bar instead of a bottom dock. */
export interface PanelWebTools {
  id: string
  scale: number
  onReload: () => void
  onBrowser: (() => void) | null
  errors: readonly PageErrors[]
  onCopyErrors: () => void
  agent: SheetAgent | null
  canAsk: boolean
}

/** What the viewer's frame offers; what an artifact cannot do here is left out. */
export interface BarProps {
  where: 'main' | 'panel'
  kind: ArtifactKind | null
  title: string
  /** Other artifacts to switch to, in the main area only. */
  switcher: MenuItem[] | null
  /** Returns from the artifact viewer, in the main area only. */
  onBack?: (() => void) | null
  /** Accessible label and tooltip text for the main-area Back button. */
  backLabel?: string
  files: BarFiles | null
  version: { number: number; at: number | null } | null
  /** Highlight tone for the side panel's version chip: viewing an earlier version, or a new one arrived. */
  versionTone?: 'earlier' | 'new' | null
  /** Latest version number, paired with `versionTone === 'earlier'` ("v9 of 12"). */
  headVersion?: number | null
  /** The side panel bar's place indicator on the left. */
  panelPlace?: PanelPlace | null
  /** Web page tools moved into the side panel's context bar. */
  web?: PanelWebTools | null
  historyOpen: boolean
  onVersion: () => void
  mode: ViewerMode
  onMode: (mode: ViewerMode) => void
  /** Open comment threads, beside Commenting. */
  comments: number
  /** Why Comment and Edit are off, such as an earlier version on screen; null when they are on. */
  modesOff: string | null
  /** Why Edit alone is paused, as while the artifact's computer is offline. */
  editOff?: string | null
  /** Who is here, and the same as menu items for a frame too narrow for faces. */
  presence: ReactNode
  presenceItems: MenuItem[]
  /** The session to talk to about it, in the main area only. */
  onChat: (() => void) | null
  onPresent: (() => void) | null
  /** Shows it in the main area's viewer, from the side panel only. */
  onOpenMain: (() => void) | null
  share: {
    id: string
    title: string
    shown: number
    head: number
    canvas: boolean
    latest: boolean
  } | null
  /** The Export button, in the main area's bar and in a maximized side panel. */
  exporting: ReactNode
  menu: { target: MenuTarget; options: MenuOptions } | null
  /** What plugins' actions on it are given. */
  slot: SlotPlace
}

type RowProps = BarProps & { actions: readonly SlotAction[] }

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

/**
 * The viewer's one bar. In the main area: the kind's mark and title, which switches artifacts,
 * the version and a web page's files, then who is here, Present, Share, Export, More and the
 * conversation. In the side panel: the panel's standard 32 px context bar for every artifact kind,
 * with place and version on the left and kind tools, mode, actions and More on the right.
 */
export function ViewerBar(props: BarProps) {
  const actions = useSlotActions('artifact.action', props.slot)
  if (props.where === 'main') {
    return (
      <TopBar className="avs-top">
        <MainRow {...props} actions={actions} />
      </TopBar>
    )
  }
  return <PanelBar {...props} actions={actions} />
}

/**
 * What floats at the content's top right in the main area: the mode pill. A web page has this in
 * its bar instead, a sheet at the end of its formula bar (`inline`), and the side panel puts
 * everything in its context bar so nothing floats over the content.
 */
export function ViewerCorner({ inline = false, ...props }: BarProps & { inline?: boolean }) {
  if (props.where === 'panel') return null
  if (props.kind === 'web' || (props.kind === 'sheet' && !inline)) return null
  return <Pill {...props} />
}

function Pill({
  kind,
  mode,
  onMode,
  comments,
  modesOff,
  editOff = null,
  size = 'md',
}: BarProps & { size?: 'md' | 'sm' }) {
  return (
    <ModePill
      kind={kind}
      mode={mode}
      onMode={onMode}
      comments={comments}
      off={modesOff}
      editOff={editOff}
      size={size}
    />
  )
}

function MainRow(props: RowProps) {
  const {
    kind,
    title,
    switcher,
    onBack,
    backLabel: customBackLabel,
    files,
    version,
    historyOpen,
    onVersion,
    presence,
  } = props
  const { presenceItems, onChat, onPresent, share, exporting, menu, actions } = props
  const { t } = useTranslation(['artifacts', 'common'])
  const { tier, tight } = useShell()
  const now = useNow()
  // Wide, the tools keep their words; narrower they drop them, the mode pill never does.
  const labels = tier === 'wide'
  const [sharing, setSharing] = useState(false)
  const backLabel = customBackLabel ?? t('page.backToArtifacts')
  const handleBack =
    onBack === undefined
      ? shouldShowViewerBackButton(props.where)
        ? () => openArtifacts({ reset: true })
        : null
      : onBack
  // Narrow, who is here and Present go into More; under 480 px, Share too.
  const folded = tier === 'narrow' || tight
  const shownItems: MenuItem[] = [
    ...(onPresent ? [{ label: t('viewer.present'), icon: PlayIcon, onSelect: onPresent }] : []),
    ...presenceItems,
  ]
  const extra = folded ? [...shownItems, ...slotItems(actions, shownItems.length > 0)] : []

  const shareButton = share && (
    <span className="avs-bar__share" data-folded={tight || undefined}>
      <ShareButton
        {...share}
        compact={!labels}
        {...(tight ? { open: sharing, onOpenChange: setSharing } : {})}
      />
    </span>
  )
  const moreMenu = menu && (
    <MoreMenu
      target={menu.target}
      options={{
        ...menu.options,
        onShare: tight && share ? () => setSharing(true) : undefined,
      }}
      extra={extra}
    />
  )
  const versionText =
    version &&
    (tier !== 'narrow' && version.at !== null
      ? `${t('viewer.version', { version: version.number })} · ${longAgo(version.at, now)}`
      : t('viewer.version', { version: version.number }))
  const buttons: PartButton[] = [
    ...(handleBack ? [{ id: 'back', label: backLabel, run: handleBack }] : []),
    ...(onPresent && !folded
      ? [{ id: 'present', label: t('viewer.present'), run: onPresent }]
      : []),
    ...(onChat ? [{ id: 'chat', label: t('viewer.chat'), run: onChat }] : []),
  ]
  return (
    <ThemePart
      id="artifacts.bar"
      draw={() => ({
        data: barData(props, tier, { versionText, buttons }),
        actions: { history: version ? onVersion : undefined },
        actionOf: buttonAction(buttons),
        parts: {
          name: <Switcher kind={kind} title={title} items={switcher} />,
          files: files && tier !== 'narrow' ? <FilesChip files={files} /> : null,
          mode: kind === 'web' ? <Pill {...props} /> : null,
          people: folded ? null : presence,
          page: null,
          ask: null,
          share: shareButton,
          export: exporting,
          plugins: folded ? null : <SlotButtons bar="viewer" actions={actions} />,
          more: moreMenu,
        },
        root: { render: <div className="app-region-no-drag" /> },
      })}
    >
      <div className="avs-bar">
        <NoDrag className="avs-bar__lead">
          {handleBack && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={backLabel}
                    onClick={handleBack}
                    className="avs-bar__btn avs-bar__back"
                  />
                }
              >
                <Icon icon={ArrowLeft01Icon} size={15} />
              </TooltipTrigger>
              <TooltipContent>{backLabel}</TooltipContent>
            </Tooltip>
          )}
          <Switcher kind={kind} title={title} items={switcher} />
          {version && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-pressed={historyOpen}
                    aria-label={t('viewer.versionChip', { version: version.number })}
                    onClick={onVersion}
                    className="avs-bar__ver"
                  />
                }
              >
                {t('viewer.version', { version: version.number })}
                {tier !== 'narrow' && version.at !== null && <> · {longAgo(version.at, now)}</>}
              </TooltipTrigger>
              <TooltipContent>{t('viewer.history')}</TooltipContent>
            </Tooltip>
          )}
          {files && tier !== 'narrow' && (
            <>
              <span aria-hidden className="avs-bar__rule" />
              <FilesChip files={files} />
            </>
          )}
        </NoDrag>
        <NoDrag className="avs-bar__tools">
          {kind === 'web' && (
            <>
              <Pill {...props} />
              <span aria-hidden className="avs-bar__rule" />
            </>
          )}
          {!folded && presence}
          {onPresent && !folded && (
            <BarAction
              label={t('viewer.present')}
              icon={PlayIcon}
              labelled={labels}
              onClick={onPresent}
            />
          )}
          {shareButton}
          {exporting}
          {!folded && <SlotButtons bar="viewer" actions={actions} />}
          {moreMenu}
          {onChat && (
            <>
              <span aria-hidden className="avs-bar__rule" />
              <BarAction label={t('viewer.chat')} icon={Message01Icon} onClick={onChat} />
            </>
          )}
        </NoDrag>
      </div>
    </ThemePart>
  )
}

/** The bar as fields; what is folded into More, or not possible here, has no button. */
function barData(
  props: BarProps,
  room: ReturnType<typeof useShell>['tier'],
  { versionText, buttons }: { versionText: string | null; buttons: readonly PartButton[] },
): ComponentData<'artifacts.bar'> {
  return {
    place: props.where,
    title: props.title,
    room,
    ...known({
      kind: props.kind,
      version: props.version?.number,
      versionText,
      versionTone: props.versionTone,
    }),
    history: props.historyOpen,
    view: props.mode,
    comments: props.comments,
    problems: props.web?.errors.length ?? 0,
    buttons: buttons.map(buttonData),
  }
}

function PanelBar(props: RowProps) {
  const {
    panelPlace = null,
    version,
    versionTone = null,
    headVersion = null,
    historyOpen,
    onVersion,
    presence,
    presenceItems,
    onPresent,
    onOpenMain,
    share,
    exporting,
    web = null,
    menu,
    actions,
  } = props
  const { t } = useTranslation(['artifacts', 'common'])
  const { tier, tight, leftCard } = useShell()
  const now = useNow()
  const wide = tier === 'wide'
  const [sharing, setSharing] = useState(false)
  const webWidth = usePageWidth(web?.id ?? '')
  const webAsk = web?.canAsk && web.agent?.ask ? web.agent : null

  // Folded items go to the top of More in their bar order under 480 px.
  const foldedItems: MenuItem[] = tight
    ? [
        ...(web
          ? [
              {
                label: t('sheet.width.short'),
                icon: pageWidthIcon(webWidth),
                shortcut: pageWidthLabel(webWidth, web.scale, t),
                submenu: pageWidthItems(web.id, webWidth, t),
              },
              {
                label: t('viewer.reload'),
                icon: ArrowReloadHorizontalIcon,
                onSelect: web.onReload,
              },
            ]
          : []),
        ...(onPresent ? [{ label: t('viewer.present'), icon: PlayIcon, onSelect: onPresent }] : []),
        ...(share
          ? [{ label: t('menu.share'), icon: Share08Icon, onSelect: () => setSharing(true) }]
          : []),
        ...(webAsk && webAsk.ask
          ? [
              {
                label: t('sheet.ask', { agent: webAsk.name }),
                logo: webAsk.mark,
                onSelect: webAsk.ask,
              },
            ]
          : []),
        ...presenceItems,
      ]
    : !wide
      ? presenceItems
      : []

  const extra: MenuItem[] = [
    ...foldedItems,
    ...(wide ? [] : slotItems(actions, foldedItems.length > 0)),
    ...(onOpenMain
      ? [
          {
            label: t('viewer.openInMain'),
            icon: SquareArrowExpand01Icon,
            divider: foldedItems.length > 0 || (!wide && actions.length > 0),
            onSelect: onOpenMain,
          },
        ]
      : []),
  ]

  const placeEl = (() => {
    if (!panelPlace) return null
    switch (panelPlace.kind) {
      case 'canvas':
        return (
          <PageChip
            variant="bar"
            showToggle={!tight}
            pageId={panelPlace.pageId}
            name={panelPlace.name}
            index={panelPlace.index}
            count={panelPlace.count}
            frame={panelPlace.frame}
            writer={panelPlace.writer}
          />
        )
      case 'legacy-canvas':
        return <PageCrumb page={panelPlace.page} variant="bar" />
      case 'web':
        return <FilesChip files={panelPlace.files} variant="bar" />
      case 'document': {
        const open = leftCard?.shown ?? false
        const toggle = () => leftCard?.setShown(!open)
        const countText = t('outline.sectionOf', {
          at: panelPlace.section.index,
          count: panelPlace.section.count,
        })
        return (
          <>
            {!tight && leftCard && (
              <CtxIconButton
                icon={LeftToRightListDashIcon}
                label={open ? t('common:toc.hide') : t('common:toc.show')}
                pressed={open}
                className="avs-ctx__nav"
                onClick={toggle}
              />
            )}
            <button
              type="button"
              className="avs-ctx__chip"
              aria-haspopup="dialog"
              aria-expanded={open}
              aria-label={`${panelPlace.section.text}, ${countText}`}
              onClick={toggle}
            >
              <span className="avs-ctx__chip-name">{panelPlace.section.text}</span>
              <small>{countText}</small>
              <Icon icon={ArrowDown01Icon} size={11} />
            </button>
          </>
        )
      }
      case 'slides':
      case 'diagram': {
        const open = leftCard?.shown ?? false
        const toggle = () => leftCard?.setShown(!open)
        const countText = t('canvas.counter', {
          number: panelPlace.current,
          count: panelPlace.count,
        })
        return (
          <>
            {!tight && leftCard && (
              <CtxIconButton
                icon={SidebarLeftIcon}
                label={t(panelPlace.kind === 'slides' ? 'deck.slides' : 'diagram.contents')}
                pressed={open}
                className="avs-ctx__nav"
                onClick={toggle}
              />
            )}
            <button
              type="button"
              className="avs-ctx__chip"
              aria-haspopup="dialog"
              aria-expanded={open}
              aria-label={`${panelPlace.title}, ${countText}`}
              onClick={toggle}
            >
              <span className="avs-ctx__chip-name">{panelPlace.title}</span>
              <small>{countText}</small>
              <Icon icon={ArrowDown01Icon} size={11} />
            </button>
          </>
        )
      }
    }
  })()

  const versionText = version
    ? versionTone === 'earlier' && headVersion != null
      ? t('viewer.versionEarlier', { version: version.number, head: headVersion })
      : versionTone === 'new'
        ? t('viewer.versionNew', { version: version.number })
        : version.at !== null
          ? `${t('viewer.version', { version: version.number })} · ${
              tier === 'narrow' ? shortAgo(version.at, now) : longAgo(version.at, now)
            }`
          : t('viewer.version', { version: version.number })
    : null

  const shareButton = share && (
    <span className="avs-bar__share" data-folded={tight || undefined}>
      <ShareButton
        {...share}
        compact={!wide}
        {...(tight ? { open: sharing, onOpenChange: setSharing } : {})}
      />
    </span>
  )
  const moreMenu = menu && (
    <MoreMenu
      target={menu.target}
      options={{
        ...menu.options,
        // Web reload lives in the context bar (and at the top of More when tight).
        onReload: web ? undefined : menu.options.onReload,
      }}
      extra={extra}
      panel
    />
  )
  const widthMenu = web && (
    <WidthMenu id={web.id} width={webWidth} scale={web.scale} side="bottom" variant="bar" />
  )
  const problems = web && web.errors.length > 0 && (
    <ErrorChip
      errors={web.errors}
      agent={web.agent}
      onCopy={web.onCopyErrors}
      side="bottom"
      variant="bar"
    />
  )
  const tools = (
    <>
      {wide && presence}
      {!tight && web && (
        <>
          {widthMenu}
          <CtxIconButton
            icon={ArrowReloadHorizontalIcon}
            label={t('viewer.reload')}
            onClick={web.onReload}
          />
          {wide && web.onBrowser && (
            <CtxIconButton
              icon={LinkSquare02Icon}
              label={t('viewer.openInBrowser')}
              onClick={web.onBrowser}
            />
          )}
          {problems}
          <span aria-hidden className="avs-ctx__rule" />
        </>
      )}
      <Pill {...props} size="sm" />
      {wide && (onPresent || share || exporting || webAsk) && (
        <span aria-hidden className="avs-ctx__rule" />
      )}
      {!tight && !wide && webAsk && webAsk.ask && (
        <CtxAskButton agent={webAsk} labelled={false} onClick={webAsk.ask} />
      )}
      {!tight &&
        onPresent &&
        (wide ? (
          <CtxLabelButton icon={PlayIcon} label={t('viewer.present')} onClick={onPresent} />
        ) : (
          <CtxIconButton icon={PlayIcon} label={t('viewer.present')} onClick={onPresent} />
        ))}
      {shareButton}
      {wide && exporting}
      {wide && webAsk && webAsk.ask && (
        <CtxAskButton agent={webAsk} labelled onClick={webAsk.ask} />
      )}
      {wide && <SlotButtons bar="viewer-panel" actions={actions} />}
      {moreMenu}
    </>
  )

  // The rest of these are in More while the panel is narrow.
  const buttons: PartButton[] = [
    ...(web && !tight ? [{ id: 'reload', label: t('viewer.reload'), run: web.onReload }] : []),
    ...(web?.onBrowser && wide
      ? [{ id: 'browser', label: t('viewer.openInBrowser'), run: web.onBrowser }]
      : []),
    ...(onPresent && !tight ? [{ id: 'present', label: t('viewer.present'), run: onPresent }] : []),
  ]
  return (
    <ThemePart
      id="artifacts.bar"
      draw={() => ({
        data: barData(props, tier, { versionText, buttons }),
        actions: { history: version ? onVersion : undefined },
        actionOf: buttonAction(buttons),
        parts: {
          name: placeEl,
          files: null,
          mode: <Pill {...props} size="sm" />,
          people: wide ? presence : null,
          page: tight ? null : (
            <>
              {widthMenu}
              {problems}
            </>
          ),
          ask:
            webAsk?.ask && !tight ? (
              <CtxAskButton agent={webAsk} labelled={wide} onClick={webAsk.ask} />
            ) : null,
          share: shareButton,
          export: wide ? exporting : null,
          plugins: wide ? <SlotButtons bar="viewer-panel" actions={actions} /> : null,
          more: moreMenu,
        },
        root: { render: <div /> },
      })}
    >
      <PaneContext className="avs-ctx" tools={tools}>
        {placeEl}
        {version && versionText && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-pressed={historyOpen}
                  aria-label={t('viewer.versionChip', { version: version.number })}
                  data-tone={versionTone ?? undefined}
                  onClick={onVersion}
                  className="avs-ctx__ver"
                />
              }
            >
              {versionText}
            </TooltipTrigger>
            <TooltipContent>{t('viewer.history')}</TooltipContent>
          </Tooltip>
        )}
      </PaneContext>
    </ThemePart>
  )
}

function CtxIconButton({
  icon,
  label,
  pressed,
  size = 15,
  className,
  onClick,
}: {
  icon: IconSvgElement
  label: string
  pressed?: boolean
  size?: number
  className?: string
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            aria-pressed={pressed}
            onClick={onClick}
            className={className ? `kp-tool avs-ctx__tool ${className}` : 'kp-tool avs-ctx__tool'}
          />
        }
      >
        <Icon icon={icon} size={size} />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

function CtxLabelButton({
  icon,
  label,
  onClick,
}: {
  icon: IconSvgElement
  label: string
  onClick: () => void
}) {
  return (
    <button type="button" onClick={onClick} className="avs-ctx__btn">
      <Icon icon={icon} size={14} />
      <span>{label}</span>
    </button>
  )
}

function CtxAskButton({
  agent,
  labelled,
  onClick,
}: {
  agent: SheetAgent
  labelled: boolean
  onClick: () => void
}) {
  const { t } = useTranslation('artifacts')
  const full = t('sheet.ask', { agent: agent.name })
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={labelled ? undefined : full}
            onClick={onClick}
            className="avs-ctx__btn avs-ctx__ask"
          />
        }
      >
        <span className="aps-ask__mark" aria-hidden>
          {agent.mark}
        </span>
        <span>{labelled ? full : t('doc.ask')}</span>
      </TooltipTrigger>
      {!labelled && <TooltipContent>{full}</TooltipContent>}
    </Tooltip>
  )
}

/** The kind's mark and the title; in the main area it opens the other artifacts to switch to. */
function Switcher({
  kind,
  title,
  items,
}: {
  kind: ArtifactKind | null
  title: string
  items: MenuItem[] | null
}) {
  const { t } = useTranslation('artifacts')
  const face = (
    <>
      {kind && (
        <span aria-hidden className="avs-bar__mark" data-kind={kind}>
          <Icon icon={KIND_ICON[kind]} size={14} />
        </span>
      )}
      <h1 className="avs-bar__title" title={title}>
        {title}
      </h1>
    </>
  )
  if (!items || items.length === 0) return <span className="avs-bar__switch">{face}</span>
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
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`${t('viewer.switcher.label')}: ${title}`}
          onClick={toggle}
        >
          {face}
          <Icon icon={ArrowDown01Icon} size={14} />
        </button>
      )}
    />
  )
}

function FilesChip({ files, variant = 'main' }: { files: BarFiles; variant?: 'main' | 'bar' }) {
  const { t } = useTranslation('artifacts')
  const bar = variant === 'bar'
  return (
    <Dropdown
      align="start"
      className="avs-files"
      title={t('viewer.files.label')}
      header={
        <span className="avs-files__count">{t('viewer.files.count', { count: files.count })}</span>
      }
      items={files.items}
      trigger={({ open, toggle }) =>
        bar ? (
          <button
            type="button"
            className="avs-ctx__chip avs-ctx__chip--mono"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={`${t('viewer.files.label')}: ${files.current}`}
            onClick={toggle}
          >
            <span className="avs-ctx__chip-name">{files.current}</span>
            <Icon icon={ArrowDown01Icon} size={11} />
          </button>
        ) : (
          <button
            type="button"
            className="avs-bar__file"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={`${t('viewer.files.label')}: ${files.current}`}
            onClick={toggle}
          >
            <Icon icon={BrowserIcon} size={14} />
            <span>{files.current}</span>
            <Icon icon={ArrowDown01Icon} size={12} />
          </button>
        )
      }
    />
  )
}

/** A bar button: its icon with the label in a tooltip, or with the label beside it. */
function BarAction({
  label,
  icon,
  labelled = false,
  onClick,
}: {
  label: string
  icon: IconSvgElement
  labelled?: boolean
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={labelled ? undefined : label}
            onClick={onClick}
            className="avs-bar__btn"
            data-labelled={labelled || undefined}
          />
        }
      >
        <Icon icon={icon} size={15} />
        {labelled && <span>{label}</span>}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/** A canvas's page, chosen from its pages, at the content's top left or in the side panel bar. */
export function PageCrumb({
  page,
  variant = 'float',
}: {
  page: BarPage
  variant?: 'float' | 'bar'
}) {
  const { t } = useTranslation('artifacts')
  const bar = variant === 'bar'
  return (
    <Dropdown
      align="start"
      title={t('board.canvases.menu')}
      items={page.items}
      className="avs-bar__pages"
      trigger={({ open, toggle }) => (
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
          className={bar ? 'avs-ctx__chip' : 'avs-bar__page'}
          title={page.name}
        >
          <span className={bar ? 'avs-ctx__chip-name' : undefined}>{page.name}</span>
          <Icon icon={ArrowDown01Icon} size={bar ? 11 : 12} />
        </button>
      )}
    />
  )
}

function MoreMenu({
  target,
  options,
  extra,
  panel = false,
}: {
  target: MenuTarget
  options: MenuOptions
  extra: MenuItem[]
  panel?: boolean
}) {
  const { t } = useTranslation('artifacts')
  const items = useArtifactMenu(target, options)
  const all =
    extra.length > 0 && items.length > 0
      ? [...extra, { ...items[0]!, divider: true }, ...items.slice(1)]
      : extra.length > 0
        ? extra
        : items
  return (
    <Dropdown
      align="end"
      className="k-av-more"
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
                className={panel ? 'kp-tool avs-ctx__tool' : 'avs-bar__btn'}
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
