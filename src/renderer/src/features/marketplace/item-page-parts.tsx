// Shared building blocks for Marketplace item pages: hero, installed state pill, facts strip,
// "Try asking" prompts, card lists, "Before you install" rail, Publisher card, and workflow steps.

import { useState, type ReactNode } from 'react'
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Flag02Icon,
  Globe02Icon,
  Message01Icon,
  SourceCodeIcon,
  SparklesIcon,
  Tick02Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { cleanItemCopy, firstCompleteSentence, stripUrlScheme } from '@shared/marketplace-item'
import { stepName, type Workflow } from '@shared/workflow'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { copyOrTell } from '@renderer/lib/clipboard'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { currentLocale } from '@renderer/lib/i18n'
import { pageGlide } from '@renderer/lib/row-glide'
import { useChoosableAgents } from './hooks'
import type { NeedItem } from './item-page-model'
import { InstalledItemPart, type MarketCardKind } from './item-parts'
import { VerifiedBadge } from './verified-badge'
import { flowGroups, waitsForYou } from './workflow-model'
import { FlowChart } from './workflow-flow'

const glideMore = pageGlide('.mx-drow:not(.mx-drow--skeleton)')

export interface FactItem {
  label: string
  value: ReactNode
}

/** Back button matching the Marketplace navigation bar. */
export function ItemBackButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="mx-crumb__btn mx-crumb__btn--back" onClick={onClick}>
      <Icon icon={ArrowLeft01Icon} size={14} />
      <span>{label}</span>
    </button>
  )
}

/** Status pill shown in an installed item's hero beside its switch (e.g. "Signed in as alex"). */
export function InstalledStatePill({
  label,
  tone = 'ok',
}: {
  label: string
  tone?: 'ok' | 'warn' | 'bad' | 'off'
}) {
  return (
    <span className="mx-state-pill" data-tone={tone}>
      <span className="mx-state-pill__dot" aria-hidden="true" />
      <span>{label}</span>
    </span>
  )
}

/** Agent marks + "All agents" (or chosen agents label) for Facts strip. */
export function WorksWithValue({ label }: { label?: string }) {
  const { t } = useTranslation('marketplace')
  const agents = useChoosableAgents()
  return (
    <>
      <span className="mx-who" aria-hidden="true">
        {agents.slice(0, 4).map((agent) => (
          <span key={agent.id} className="mx-who__mark">
            <AgentMark agent={agent.id} size={14} dot={null} />
          </span>
        ))}
      </span>
      <span className="mx-who__text">{label ?? t('itemPage.allAgents')}</span>
    </>
  )
}

/** Unified item hero: 64px tile, title, publisher · kind (+ installs), cleaned summary, actions. */
export function ItemHero({
  kind,
  tile,
  name,
  publisher,
  verified,
  kindLabel,
  installs,
  description,
  note,
  actions,
  onPublisher,
}: {
  kind: MarketCardKind
  tile: ReactNode
  name: string
  publisher: string | null
  verified: boolean
  kindLabel: string
  installs?: string | null
  description: string | null
  /** A quiet line under the description, such as the installed version. */
  note?: string | null
  actions: ReactNode
  /** Opens the publisher's page from their name. */
  onPublisher?: () => void
}) {
  const cleanDesc = cleanItemCopy(description)
  return (
    <InstalledItemPart
      place="page"
      kind={kind}
      kindName={kindLabel}
      name={name}
      publisher={publisher}
      verified={verified}
      description={cleanDesc}
      installs={installs}
      note={note}
      parts={{ icon: tile, actions }}
      onPublisher={onPublisher}
    >
      <header className="mx-hero">
        {tile}
        <div className="mx-hero__text">
          <h1>{name}</h1>
          <div className="mx-hero__by">
            {publisher &&
              (onPublisher ? (
                <button
                  type="button"
                  className="mx-hero__pub mx-hero__pub--btn"
                  onClick={onPublisher}
                >
                  {publisher}
                  {verified && <VerifiedBadge />}
                </button>
              ) : (
                <span className="mx-hero__pub">
                  {publisher}
                  {verified && <VerifiedBadge />}
                </span>
              ))}
            <span>{kindLabel}</span>
            {installs && <span>{installs}</span>}
          </div>
          {cleanDesc && <p className="mx-hero__desc">{cleanDesc}</p>}
          {note && (
            <div className="mx-hero__state" role="status">
              <span>{note}</span>
            </div>
          )}
        </div>
        <div className="mx-hero__act">{actions}</div>
      </header>
    </InstalledItemPart>
  )
}

/** The facts grid under the hero, four cells a row; values wrap, never cut off. */
export function ItemFactsStrip({ facts }: { facts: FactItem[] }) {
  if (facts.length === 0) return null
  return (
    <div className="mx-facts">
      {facts.map((fact) => (
        <div key={fact.label} className="mx-fact">
          <small>{fact.label}</small>
          <b>{fact.value}</b>
        </div>
      ))}
    </div>
  )
}

/** A link in a facts cell that opens in the browser as links elsewhere do, with a small arrow. */
export function FactLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a {...sessionLinkProps(href, null)} title={href}>
      <span>{children}</span>
      <Icon icon={ArrowUpRight01Icon} size={11} />
    </a>
  )
}

/** Copyable prompt row used in "Try asking" and in the Ready install sheet. */
export function PromptRow({ prompt }: { prompt: string }) {
  const { t } = useTranslation('marketplace')
  const [copied, setCopied] = useState(false)
  const copy = () => {
    void copyOrTell(prompt, () => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }
  return (
    <div className="mx-prompt">
      <Icon icon={Message01Icon} size={15} />
      <span className="mx-prompt__text">{prompt}</span>
      <button
        type="button"
        className="mx-prompt__copy"
        aria-label={copied ? t('connect.copied') : t('itemPage.copyPrompt')}
        title={copied ? t('connect.copied') : t('itemPage.copyPrompt')}
        onClick={copy}
      >
        <Icon icon={copied ? CheckmarkCircle02Icon : Copy01Icon} size={14} />
      </button>
    </div>
  )
}

/** "Try asking" section with optional right-aligned whisper ("Works once it's installed"). */
export function TryAskingSection({
  prompts,
  installed = false,
}: {
  prompts: readonly string[]
  installed?: boolean
}) {
  const { t } = useTranslation('marketplace')
  if (prompts.length === 0) return null
  return (
    <section>
      <div className="mx-sec-head">
        <h2>{t('itemPage.tryAsking')}</h2>
        {!installed && <span className="mx-sec-head__end">{t('itemPage.worksOnceInstalled')}</span>}
      </div>
      <div className="mx-try">
        {prompts.map((prompt) => (
          <PromptRow key={prompt} prompt={prompt} />
        ))}
      </div>
    </section>
  )
}

export interface CardListRow {
  key: string
  icon?: IconSvgElement
  stepNumber?: number
  title: ReactNode
  detail?: ReactNode
  end?: ReactNode
  tone?: 'ok' | 'warn'
  center?: boolean
}

/** Grouped card list used in both main column ("What it adds to Kettu", "Set it up in a minute") and rail. */
export function ItemCardList({
  heading,
  items,
  caption,
  inRail = false,
}: {
  heading: string
  items: readonly CardListRow[]
  caption?: string | null
  inRail?: boolean
}) {
  if (items.length === 0) return null
  return (
    <section className={inRail ? 'mx-side-group' : undefined}>
      {inRail ? <h3>{heading}</h3> : <h2>{heading}</h2>}
      <div className="mx-cardlist">
        {items.map((item) => (
          <div
            key={item.key}
            className={item.center ? 'mx-cardli mx-cardli--center' : 'mx-cardli'}
            data-tone={item.tone}
          >
            <span className="mx-cardli__ic" aria-hidden="true">
              {item.stepNumber !== undefined ? (
                <span className="mx-step-num">{item.stepNumber}</span>
              ) : item.icon ? (
                <Icon icon={item.icon} size={15} />
              ) : null}
            </span>
            <div className="mx-cardli__body">
              <div className="mx-cardli__title">{item.title}</div>
              {item.detail && <div className="mx-cardli__sub">{item.detail}</div>}
            </div>
            {item.end && <div className="mx-cardli__end">{item.end}</div>}
          </div>
        ))}
      </div>
      {caption && <p className="mx-side-caption">{caption}</p>}
    </section>
  )
}

/** Right-column "Before you install" / "What it needs" group with heading above the card. */
export function BeforeYouInstallBox({ title, items }: { title?: string; items: NeedItem[] }) {
  const { t } = useTranslation('marketplace')
  if (items.length === 0) return null
  return (
    <ItemCardList
      inRail
      heading={title ?? t('redesign.item.beforeYouInstall')}
      items={items.map((item) => ({
        key: item.title,
        icon: item.icon,
        title: item.title,
        detail: item.detail,
        tone: item.tone,
      }))}
    />
  )
}

/** Right-column Publisher card: avatar + bold name + verified badge + subtitle + link rows. */
export function PublisherBox({
  name,
  verified,
  subtitle,
  avatar,
  website,
  repository,
  onOpenPublisher,
  onReport,
  reportDisabled,
}: {
  name: string
  verified: boolean
  subtitle?: string | null
  avatar?: ReactNode
  website?: string | null
  repository?: string | null
  onOpenPublisher?: () => void
  onReport?: () => void
  reportDisabled?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const initial = name.replace(/^@/, '').charAt(0).toUpperCase() || '?'
  const resolvedSubtitle = subtitle ?? (verified ? t('itemPage.verifiedPublisher') : null)
  const hasLinks = Boolean(website || repository || onReport)

  const repoDisplay = (url: string) => stripUrlScheme(url).replace(/^github\.com\//i, '')

  const headContent = (
    <>
      <span className="mx-pubcard__av" aria-hidden="true">
        {avatar ?? initial}
      </span>
      <span className="mx-pubcard__meta">
        <b>
          <span>{name}</span>
          {verified && <VerifiedBadge />}
        </b>
        {resolvedSubtitle && <small>{resolvedSubtitle}</small>}
      </span>
    </>
  )

  return (
    <div className="mx-pubcard">
      {onOpenPublisher ? (
        <button
          type="button"
          className="mx-pubcard__head mx-pubcard__head--btn"
          onClick={onOpenPublisher}
        >
          {headContent}
        </button>
      ) : (
        <div className="mx-pubcard__head">{headContent}</div>
      )}
      {hasLinks && (
        <div className="mx-pubcard__links">
          {website && (
            <a className="mx-pubcard__link" href={website} target="_blank" rel="noreferrer">
              <Icon icon={Globe02Icon} size={14} />
              <span>{stripUrlScheme(website)}</span>
            </a>
          )}
          {repository && (
            <a className="mx-pubcard__link" href={repository} target="_blank" rel="noreferrer">
              <Icon icon={SourceCodeIcon} size={14} />
              <span>{repoDisplay(repository)}</span>
            </a>
          )}
          {onReport && (
            <button
              type="button"
              className="mx-pubcard__link"
              disabled={reportDisabled}
              onClick={onReport}
            >
              <Icon icon={Flag02Icon} size={14} />
              <span>{t('redesign.item.reportProblem')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/** Single-column "More for ..." section inside the main column of an item page. */
export function SingleColumnMoreSection({
  heading,
  children,
}: {
  heading: string
  children: ReactNode
}) {
  return (
    <section ref={glideMore} className="mx-more-sec">
      <h2>{heading}</h2>
      <div className="mx-more-list">{children}</div>
    </section>
  )
}

/** Horizontal left-to-right step strip for workflow item pages (with optional full graph toggle). */
export function WorkflowStepsStrip({ workflow }: { workflow: Workflow }) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const [showGraph, setShowGraph] = useState(false)
  const groups = flowGroups(workflow)

  return (
    <section>
      <h2>{t('redesign.workflow.howItRuns')}</h2>
      {showGraph ? (
        <FlowChart workflow={workflow} />
      ) : (
        <div className="mx-flow">
          {groups.map((group, idx) => {
            const waits = group.some(waitsForYou)
            const title = group.map((step) => stepName(workflow, step.id, locale)).join(' + ')
            const summary = group
              .map((step) => firstCompleteSentence(step.prompt) ?? '')
              .filter(Boolean)
              .join(' ')
            const isLast = idx === groups.length - 1 && groups.length > 2
            return (
              <div key={group.map((s) => s.id).join('+')} style={{ display: 'contents' }}>
                {idx > 0 && (
                  <span className="mx-arrow" aria-hidden="true">
                    <Icon icon={ArrowRight01Icon} size={14} />
                  </span>
                )}
                <div className="mx-step" data-you={waits ? '' : undefined}>
                  <span className="mx-step__who">
                    <Icon icon={waits ? UserIcon : SparklesIcon} size={13} />
                    <span>
                      {waits
                        ? t('redesign.workflow.stepYou')
                        : isLast
                          ? t('itemPage.workflow.stepAnotherAgent')
                          : t('redesign.workflow.stepAgent')}
                    </span>
                  </span>
                  <b>{title}</b>
                  {summary && <small>{summary}</small>}
                </div>
              </div>
            )
          })}
        </div>
      )}
      <div className="mx-legend">
        <div className="mx-legend__items">
          <span>
            <i />
            {t('redesign.workflow.legendAgent')}
          </span>
          <span>
            <i data-you="" />
            {t('redesign.workflow.legendYou')}
          </span>
        </div>
        <button type="button" className="mx-inline-link" onClick={() => setShowGraph((v) => !v)}>
          {showGraph ? t('redesign.workflow.viewSteps') : t('redesign.workflow.viewDiagram')}
        </button>
      </div>
    </section>
  )
}

/** Check-list block kept for compatibility; renders cleanly with Tick02Icon items. */
export function CheckCapabilityList({
  heading,
  items,
}: {
  heading: string
  items: { title: string; detail?: string }[]
}) {
  if (items.length === 0) return null
  return (
    <section>
      <h2>{heading}</h2>
      <ul className="mx-can">
        {items.map((item) => (
          <li key={`${item.title}:${item.detail ?? ''}`}>
            <Icon icon={Tick02Icon} size={15} />
            <span>
              <b>{item.title}</b>
              {item.detail ? ` — ${item.detail}` : ''}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}
