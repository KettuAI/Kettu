// The page of one thing, whatever it is: on the left what it is and does, on the right the way to
// get it, how the copy here is doing, and its facts. A listing has tabs besides: what it is, what
// people say about it, and what each version changed.

import { Fragment, type ComponentProps, type ReactNode } from 'react'
import { MoreHorizontalIcon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { DropdownMenuSeparator } from '@renderer/components/ui/dropdown-menu'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { cn } from '@renderer/lib/utils'
import { MoreByMaker } from './author-page'
import { FeedbackTab, KnownIssueBar } from './feedback-tab'
import type { TalkAbout } from './item-social'
import { InstalledItemPart } from './item-parts'
import { useListMemory } from './list-memory'
import { Lede } from './market-lede'
import { MadeBy } from './market-person'
import {
  BackLink,
  Facts,
  MarketButton,
  MarketChoice,
  MarketPick,
  type MarketDeed,
  type MarketFact,
} from './market-ui'
import { MarketAway } from './parts'
import { TipBox } from './tip-box'
import { VersionsTab } from './versions-tab'
import { type ItemTab, wanted } from './item-tab'

export interface ItemAction {
  label: string
  icon?: IconSvgElement
  line?: string
  /** Red, for what takes something away. */
  danger?: boolean
  disabled?: boolean
  /** A line above it, to set it apart from what comes before. */
  divider?: boolean
  onSelect: () => void
}

/** The menu of everything else there is to do. */
export function MoreMenu({
  name,
  actions,
}: {
  name: string
  actions: readonly (ItemAction | null | false | undefined)[]
}) {
  const { t } = useTranslation('marketplace')
  const shown = actions.filter((action): action is ItemAction => Boolean(action))
  if (shown.length === 0) return null
  return (
    <MarketPick
      bare
      icon={<Icon icon={MoreHorizontalIcon} size={17} />}
      menuLabel={t('listing.more', { name })}
    >
      {(close) =>
        shown.map((action, index) => (
          <Fragment key={action.label}>
            {action.divider && index > 0 && <DropdownMenuSeparator />}
            <MarketChoice
              icon={action.icon}
              label={action.label}
              line={action.line}
              danger={action.danger}
              disabled={action.disabled}
              onSelect={() => {
                close()
                action.onSelect()
              }}
            />
          </Fragment>
        ))
      }
    </MarketPick>
  )
}

/** The page's one main button, beside its menu. */
export function ItemButton({
  deed,
  busy = false,
  disabled = false,
  ariaLabel,
  children,
  onClick,
}: {
  deed?: MarketDeed
  busy?: boolean
  disabled?: boolean
  ariaLabel?: string
  children: ReactNode
  onClick: () => void
}) {
  return (
    <MarketButton
      look="main"
      deed={deed}
      className="mkt-go"
      busy={busy}
      disabled={disabled}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {children}
    </MarketButton>
  )
}

/**
 * The top of the side: the main button with the menu beside it, then how the thing is doing with
 * its switch. With no main button the menu stands in the line of the state, before the switch, so
 * the switch keeps its place; with no state either it has a line of its own.
 */
export function SideTop({
  action,
  menu,
  state,
  toggle,
}: {
  action?: ReactNode
  menu?: ReactNode
  state?: ReactNode
  toggle?: ReactNode
}) {
  return (
    <>
      {(action || !state) && (
        <div className={cn('mkt-side__go', !action && 'mkt-side__go--menu')}>
          {action}
          {menu}
        </div>
      )}
      {state && (
        <div className="mkt-state-row">
          {state}
          {!action && menu}
          {toggle}
        </div>
      )}
    </>
  )
}

export function ItemPage({
  item,
  back,
  tile,
  name,
  kindLabel,
  line,
  about,
  action,
  menu,
  state,
  toggle,
  facts,
  notice,
  wide = false,
  part,
  children,
}: {
  /** The page's own key, which its open tab is remembered by. */
  item: string
  back: { label: string; onBack: () => void }
  /** At its big size. */
  tile: ReactNode
  name: string
  kindLabel: string
  line?: ReactNode
  about: TalkAbout
  /** The main button; null for something with nothing to do. */
  action?: ReactNode
  menu?: ReactNode
  /** How the copy here is doing. */
  state?: ReactNode
  /** The switch at the end of that line. */
  toggle?: ReactNode
  facts: readonly (MarketFact | null | false | undefined)[]
  /** What needs the user, over everything else. */
  notice?: ReactNode
  /** Whether what is under the introduction takes both columns, such as logs and settings. */
  wide?: boolean
  /** What a theme that draws the head of installed things is told of this one. */
  part?: Omit<ComponentProps<typeof InstalledItemPart>, 'place' | 'children'>
  children: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const [kept, setTab] = useListMemory<ItemTab>(`item.${item}.tab`, 'about')
  const asked = wanted.get(item)
  if (asked) {
    wanted.delete(item)
    if (asked !== kept) setTab(asked)
  }
  const tabbed = about.listing !== null && about.version !== null
  const tab = tabbed ? (asked ?? kept) : 'about'
  const open = about.issues?.open ?? 0
  const head = (
    <>
      <header className="mkt-hero">
        {tile}
        <div>
          <h1>{name}</h1>
          <div className="mkt-pick__meta">
            {about.maker && (
              <>
                <MadeBy maker={about.maker} size={18} />
                <span>·</span>
              </>
            )}
            <span>{kindLabel}</span>
          </div>
        </div>
      </header>
      {line && <Lede>{line}</Lede>}
    </>
  )
  return (
    <>
      <BackLink {...back} />
      <MarketAway>
        <article className={cn('mkt-item', wide && 'mkt-item--wide')}>
          <div className="mkt-item__top">
            {part ? (
              <InstalledItemPart {...part} place="page">
                {head}
              </InstalledItemPart>
            ) : (
              head
            )}
          </div>
          <aside className="mkt-side">
            <div className="mkt-side__a">
              <SideTop action={action} menu={menu} state={state} toggle={toggle} />
              <Facts items={facts} />
            </div>
            <TipBox about={about} />
          </aside>
          <div className="mkt-main">
            {notice || (tab !== 'talk' && <KnownIssueBar about={about} />)}
            {tabbed && (
              <div className="mkt-tabs">
                <SegmentedControl
                  variant="tray"
                  kind="tabs"
                  aria-label={name}
                  value={tab}
                  onChange={setTab}
                  options={[
                    { value: 'about', label: t('market.item.tabAbout') },
                    {
                      value: 'talk',
                      label: [t('market.item.tabFeedback'), open > 0 && open]
                        .filter(Boolean)
                        .join(' '),
                    },
                    { value: 'versions', label: t('market.item.tabVersions') },
                  ]}
                />
              </div>
            )}
            <div className="mkt-list" data-tab={tab}>
              {tab === 'talk' ? (
                <FeedbackTab about={about} />
              ) : tab === 'versions' ? (
                <VersionsTab about={about} />
              ) : (
                children
              )}
            </div>
          </div>
        </article>
      </MarketAway>
      {tab === 'about' && <MoreByMaker about={about} />}
    </>
  )
}
