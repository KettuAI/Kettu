import { useState, type ReactNode } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import {
  ArrowDown01Icon,
  Message01Icon,
  BrowserIcon,
  MoreHorizontalIcon,
  PlayIcon,
  Share08Icon,
  SquareArrowExpand01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
import { longAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import { KIND_ICON } from './kinds'
import { useArtifactMenu, type MenuOptions, type MenuTarget } from './menu-entries'
import { ModePill } from './mode-pill'
import type { ArtifactKind } from './model'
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

/** What the viewer's frame offers; what an artifact cannot do here is left out. */
export interface BarProps {
  where: 'main' | 'panel'
  kind: ArtifactKind | null
  title: string
  /** Other artifacts to switch to, in the main area only. */
  switcher: MenuItem[] | null
  files: BarFiles | null
  version: { number: number; at: number | null } | null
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
  share: { id: string; title: string; shown: number; head: number } | null
  /** The Export button, in the main area's bar. */
  exporting: ReactNode
  menu: { target: MenuTarget; options: MenuOptions } | null
}

/**
 * The viewer's one bar. In the main area: the kind's mark and title, which switches artifacts,
 * the version and a web page's files, then who is here, Present, Share, Export, More and the
 * conversation. In the side panel the tab carries the mark and title, so there is no bar at all
 * but for a web page, whose page fills the panel and keeps its files and mode in a thin bar.
 */
export function ViewerBar(props: BarProps) {
  if (props.where === 'main') {
    return (
      <TopBar className="avs-top">
        <MainRow {...props} />
      </TopBar>
    )
  }
  if (props.kind !== 'web') return null
  return (
    <div className="avs-head">
      <div className="avs-bar">
        <NoDrag className="avs-bar__lead">
          {props.files && <FilesChip files={props.files} />}
        </NoDrag>
        <NoDrag className="avs-bar__tools">
          <Pill {...props} />
          <PanelMore {...props} />
        </NoDrag>
      </div>
    </div>
  )
}

/**
 * What floats at the content's top right: the mode pill, and in the side panel More. A web page
 * has these in its bar instead, and a sheet at the end of its formula bar, `inline`.
 */
export function ViewerCorner({ inline = false, ...props }: BarProps & { inline?: boolean }) {
  if (props.kind === 'web' || (props.kind === 'sheet' && !inline)) return null
  return (
    <>
      <Pill {...props} />
      {props.where === 'panel' && <PanelMore {...props} />}
    </>
  )
}

function Pill({ kind, mode, onMode, comments, modesOff, editOff = null }: BarProps) {
  return (
    <ModePill
      kind={kind}
      mode={mode}
      onMode={onMode}
      comments={comments}
      off={modesOff}
      editOff={editOff}
    />
  )
}

function MainRow(props: BarProps) {
  const { kind, title, switcher, files, version, historyOpen, onVersion, presence } = props
  const { presenceItems, onChat, onPresent, share, exporting, menu } = props
  const { t } = useTranslation(['artifacts', 'common'])
  const { tier, tight } = useShell()
  const now = useNow()
  // Wide, the tools keep their words; narrower they drop them, the mode pill never does.
  const labels = tier === 'wide'
  const [sharing, setSharing] = useState(false)
  // Narrow, who is here and Present go into More; under 480 px, Share too.
  const folded = tier === 'narrow' || tight
  const extra: MenuItem[] = folded
    ? [
        ...(onPresent ? [{ label: t('viewer.present'), icon: PlayIcon, onSelect: onPresent }] : []),
        ...presenceItems,
      ]
    : []

  return (
    <div className="avs-bar">
      <NoDrag className="avs-bar__lead">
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
        {share && (
          <span className="avs-bar__share" data-folded={tight || undefined}>
            <ShareButton
              {...share}
              compact={!labels}
              {...(tight ? { open: sharing, onOpenChange: setSharing } : {})}
            />
          </span>
        )}
        {exporting}
        {menu && (
          <MoreMenu
            target={menu.target}
            options={{
              ...menu.options,
              onShare: tight && share ? () => setSharing(true) : undefined,
            }}
            extra={extra}
          />
        )}
        {onChat && (
          <>
            <span aria-hidden className="avs-bar__rule" />
            <BarAction label={t('viewer.chat')} icon={Message01Icon} onClick={onChat} />
          </>
        )}
      </NoDrag>
    </div>
  )
}

/** In the side panel, More takes what the main area's bar shows, Share's popover included. */
function PanelMore({ share, onPresent, onOpenMain, presenceItems, menu }: BarProps) {
  const { t } = useTranslation('artifacts')
  const [sharing, setSharing] = useState(false)
  if (!menu) return null
  const extra: MenuItem[] = [
    ...(onOpenMain
      ? [{ label: t('viewer.openInMain'), icon: SquareArrowExpand01Icon, onSelect: onOpenMain }]
      : []),
    ...(onPresent ? [{ label: t('viewer.present'), icon: PlayIcon, onSelect: onPresent }] : []),
    ...(share
      ? [{ label: t('menu.share'), icon: Share08Icon, onSelect: () => setSharing(true) }]
      : []),
    ...presenceItems,
  ]
  return (
    <>
      {share && (
        <span className="avs-bar__share" data-folded>
          <ShareButton {...share} compact open={sharing} onOpenChange={setSharing} />
        </span>
      )}
      <MoreMenu target={menu.target} options={menu.options} extra={extra} />
    </>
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

function FilesChip({ files }: { files: BarFiles }) {
  const { t } = useTranslation('artifacts')
  return (
    <Dropdown
      align="start"
      className="avs-files"
      title={t('viewer.files.label')}
      header={
        <span className="avs-files__count">{t('viewer.files.count', { count: files.count })}</span>
      }
      items={files.items}
      trigger={({ open, toggle }) => (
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
      )}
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

/** A canvas's page, chosen from its pages, at the content's top left. */
export function PageCrumb({ page }: { page: BarPage }) {
  const { t } = useTranslation('artifacts')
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
          className="avs-bar__page"
          title={page.name}
        >
          <span>{page.name}</span>
          <Icon icon={ArrowDown01Icon} size={12} />
        </button>
      )}
    />
  )
}

function MoreMenu({
  target,
  options,
  extra,
}: {
  target: MenuTarget
  options: MenuOptions
  extra: MenuItem[]
}) {
  const { t } = useTranslation('artifacts')
  const items = useArtifactMenu(target, options)
  const all =
    extra.length > 0 ? [...extra, { ...items[0]!, divider: true }, ...items.slice(1)] : items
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
                className="avs-bar__btn"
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
