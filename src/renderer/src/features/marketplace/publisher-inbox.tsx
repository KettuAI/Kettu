// What a publisher hears back, on Publish: the feedback on everything they made, and their tips.

import { useState } from 'react'
import {
  ArrowUpRight01Icon,
  FavouriteIcon,
  Flag01Icon,
  InformationCircleIcon,
  Link01Icon,
  Message01Icon,
  MoreHorizontalIcon,
  ViewIcon,
  ViewOffSlashIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketListingRef, MarketTipReceived, MarketTipsReceived } from '@shared/market-people'
import { DropdownMenuSeparator } from '@renderer/components/ui/dropdown-menu'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { IssueRow } from './feedback-parts'
import { filterIssues, isOpenIssue, useIssueFilters } from './feedback-words'
import { IssueBones } from './feedback-tab'
import { ItemUnread } from './item-frame'
import { useListMemory } from './list-memory'
import { MakerAvatar } from './market-person'
import { KETTU_MAKER } from './makers'
import { FilterBar, MarketButton, MarketChoice, MarketEmpty, MarketPick } from './market-ui'
import { glideMarketRows } from './market-rows'
import { askPeople, keepPeople, refreshPeople, usePeople } from './people-data'
import { usePublishView } from './publish-view'
import { ReportSomeone } from './report-someone'
import { TipCoin } from './tip-coin'
import { GiverAvatar } from './tip-dialog'
import { saidAt, usePersonWord, usePointsWord } from './tip-words'
import { useTipMug } from './use-tip-mug'
import { openWork, useWorkName } from './use-work'

/** What 30 days of premium relays cost, the first thing points are redeemed for. */
const RELAY_POINTS = 25

/** Every word about every work, the unanswered first. */
export function MyFeedback() {
  const { t } = useTranslation('marketplace')
  const { data, absent, error, pending, reload } = usePeople({ do: 'my-issues' })
  const of = usePublishView((s) => s.of)
  const [filter, setFilter] = useListMemory<string | null>('publish.issues', null)
  const all = data?.items ?? []
  const issues = all
    .filter((issue) => !of || issue.listing.id === of)
    .sort(
      (a, b) =>
        Number(b.state === 'new') - Number(a.state === 'new') ||
        Number(isOpenIssue(b)) - Number(isOpenIssue(a)) ||
        b.hits - a.hits,
    )
  const filters = useIssueFilters(issues)
  if (pending) return <IssueBones />
  if (error && !data) {
    return <ItemUnread title={t('market.feedback.unread')} error={error} retry={reload} />
  }
  if (absent || (all.length === 0 && !of)) {
    return (
      <MarketEmpty
        small
        icon={Message01Icon}
        title={t('market.feedback.none')}
        line={t('market.feedback.noneOwn')}
      />
    )
  }
  const shown = filterIssues(issues, filter)
  return (
    <>
      <FilterBar
        label={t('market.item.tabFeedback')}
        filters={filters}
        value={filter}
        onChange={setFilter}
        end={<WorkPick works={all.map((issue) => issue.listing)} />}
      />
      <div ref={glideMarketRows} className="mkt-have">
        {shown.map((issue) => (
          <IssueRow key={issue.id} issue={issue} mine />
        ))}
        {shown.length === 0 && <p className="mkt-empty">{t('market.feedback.noneHere')}</p>}
      </div>
    </>
  )
}

/** Shows one work's alone. */
function WorkPick({ works }: { works: readonly MarketListingRef[] }) {
  const { t } = useTranslation('marketplace')
  const workName = useWorkName()
  const of = usePublishView((s) => s.of)
  const each = [...new Map(works.map((work) => [work.id, work])).values()]
  const chosen = each.find((work) => work.id === of)
  const show = (id: string | null) => usePublishView.setState({ of: id })
  return (
    <MarketPick
      label={chosen ? workName(chosen) : t('market.feedback.allWorks')}
      menuLabel={t('market.feedback.allWorks')}
    >
      {(close) => (
        <>
          <MarketChoice
            on={of === null}
            label={t('market.feedback.allWorks')}
            onSelect={() => {
              close()
              show(null)
            }}
          />
          <DropdownMenuSeparator />
          {each.map((work) => (
            <MarketChoice
              key={work.id}
              on={of === work.id}
              label={workName(work)}
              onSelect={() => {
                close()
                show(work.id)
              }}
            />
          ))}
        </>
      )}
    </MarketPick>
  )
}

/** The points there are, who gave them, and a way to say thanks. */
export function MyTips() {
  const { t } = useTranslation('marketplace')
  const { data, absent, error, pending, reload } = usePeople({ do: 'tips-received' })
  const of = usePublishView((s) => s.of)
  const [filter, setFilter] = useListMemory<string | null>('publish.tips', null)
  if (pending) return <IssueBones />
  if (error && !data) {
    return <ItemUnread title={t('market.failed.some')} error={error} retry={reload} />
  }
  if (absent || !data) {
    return (
      <MarketEmpty
        small
        icon={FavouriteIcon}
        title={t('market.tips.none')}
        line={t('market.tips.noneLine')}
      />
    )
  }
  const take = <TakeTips tips={data} />
  if (data.items.length === 0) {
    return (
      <>
        <Purse tips={data} />
        <FilterBar end={take} />
        <div className="mkt-none mkt-none--sm">
          {data.accepts ? <EmptyMug /> : <TipCoin />}
          <b>{t(data.accepts ? 'market.tips.none' : 'market.tips.off')}</b>
          <p>{t(data.accepts ? 'market.tips.noneLine' : 'market.tips.offLine')}</p>
        </div>
      </>
    )
  }
  const waits = (tip: MarketTipReceived): boolean => !tip.gift && !tip.thanked
  const waiting = data.items.filter(waits).length
  const shown = data.items.filter(
    (tip) => (!of || tip.listing?.id === of) && (filter === null || waits(tip)),
  )
  return (
    <>
      <Purse tips={data} />
      <FilterBar
        label={t('market.tips.title')}
        filters={
          waiting > 0 || filter
            ? [{ id: 'waiting', label: t('market.tips.waiting'), count: waiting }]
            : []
        }
        value={filter}
        onChange={setFilter}
        end={
          <>
            {take}
            <WorkPick works={data.items.flatMap((tip) => tip.listing ?? [])} />
          </>
        }
      />
      {!data.accepts && (
        <p className="mkt-tip-offnote">
          <Icon icon={InformationCircleIcon} size={15} />
          {t('market.tips.offLine')}
        </p>
      )}
      <div className="mkt-tip-rows">
        {shown.map((tip) => (
          <TipRow key={tip.id} tip={tip} />
        ))}
        {shown.length === 0 && <p className="mkt-empty">{t('market.tips.allThanked')}</p>}
      </div>
    </>
  )
}

function Purse({ tips }: { tips: MarketTipsReceived }) {
  const { t } = useTranslation('marketplace')
  const points = usePointsWord()
  const redeem = useAccountStore((s) =>
    s.status?.state === 'signed-in' ? s.status.pointsUrl : null,
  )
  const short = RELAY_POINTS - tips.balance
  return (
    <div className="mkt-tip-purse">
      <TipCoin />
      <div>
        <b>{tips.balance.toLocaleString(currentLocale())}</b>
        <span>{t('market.tips.balance')}</span>
      </div>
      <dl>
        <div>
          <dt>{t('market.tips.received')}</dt>
          <dd>{points(tips.sum)}</dd>
        </div>
        <div>
          <dt>{t('market.tips.from')}</dt>
          <dd>{t('market.tips.nPeople', { count: tips.people, value: tips.people })}</dd>
        </div>
      </dl>
      <div className="mkt-tip-purse__go">
        {redeem && (
          <a className="mkt-b" data-go="own" {...sessionLinkProps(redeem, null)}>
            {t('market.tips.redeem')}
            <Icon icon={ArrowUpRight01Icon} size={13} />
          </a>
        )}
        <small>
          {short <= 0
            ? t('market.tips.enough')
            : t('market.tips.short', { count: short, value: short })}
        </small>
      </div>
    </div>
  )
}

function TakeTips({ tips }: { tips: MarketTipsReceived }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const set = async (on: boolean) => {
    const call = { do: 'tips-received' } as const
    keepPeople(scope, call, { ...tips, accepts: on })
    try {
      const profile = await askPeople(scope, { do: 'set-profile', change: { acceptTips: on } })
      keepPeople(scope, { do: 'profile' }, profile)
    } catch (error) {
      keepPeople(scope, call, tips)
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }
  return (
    <label className="mkt-tip-take" title={t('market.tips.offLine')}>
      {t('market.tips.accept')}
      <SettingSwitch
        label={t('market.tips.accept')}
        checked={tips.accepts}
        onChange={(on) => void set(on)}
      />
    </label>
  )
}

function EmptyMug() {
  const { host, canvas, wakes } = useTipMug('card', 0)
  return (
    <div ref={host} className="mkt-tip-empty" aria-hidden {...wakes}>
      <div className="mkt-tip-mug">
        <canvas ref={canvas} />
      </div>
    </div>
  )
}

function TipRow({ tip }: { tip: MarketTipReceived }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const points = usePointsWord()
  const person = usePersonWord()
  const workName = useWorkName()
  const [busy, setBusy] = useState(false)
  const [reporting, setReporting] = useState(false)
  const who = person(tip.by)
  const words = tip.hidden ? null : tip.message
  const change = async (call: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await call()
      refreshPeople(scope, ['tips-received', 'tips'])
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }
  const title =
    words ?? (tip.gift ? t('market.tips.gift') : t('market.tips.gaveYou', { who: spaced(who) }))
  return (
    <div className="mkt-tip-row">
      {tip.gift ? (
        <MakerAvatar maker={KETTU_MAKER} size={32} />
      ) : (
        <GiverAvatar by={tip.by} size={32} />
      )}
      <div>
        <b title={words ?? undefined} data-selectable="">
          {title}
        </b>
        <small>
          {[
            words && (tip.gift ? KETTU_MAKER.name : who),
            tip.listing && workName(tip.listing),
            saidAt(tip.at),
          ]
            .filter(Boolean)
            .join(' · ')}
        </small>
      </div>
      <span className="mkt-tip-plus">+{points(tip.amount)}</span>
      {tip.gift ? (
        <>
          <span />
          <span />
        </>
      ) : (
        <>
          <MarketButton
            className="mkt-tip-th"
            aria-pressed={tip.thanked}
            busy={busy && !tip.thanked}
            disabled={tip.thanked}
            onClick={() => void change(() => askPeople(scope, { do: 'thank', tip: tip.id }))}
          >
            <Icon icon={FavouriteIcon} size={14} />
            {t(tip.thanked ? 'market.tips.thankDone' : 'market.tips.thank')}
          </MarketButton>
          <MarketPick
            bare
            icon={<Icon icon={MoreHorizontalIcon} size={17} />}
            menuLabel={t('market.do.more')}
          >
            {(close) => (
              <>
                {tip.message && (
                  <MarketChoice
                    icon={tip.hidden ? ViewIcon : ViewOffSlashIcon}
                    label={t(tip.hidden ? 'market.tips.show' : 'market.tips.hide')}
                    line={tip.hidden ? undefined : t('market.tips.hideLine')}
                    onSelect={() => {
                      close()
                      const hidden = !tip.hidden
                      void change(() => askPeople(scope, { do: 'hide-tip', tip: tip.id, hidden }))
                    }}
                  />
                )}
                {tip.listing && (
                  <MarketChoice
                    icon={Link01Icon}
                    label={t('market.tips.openWork')}
                    onSelect={() => {
                      close()
                      openWork(tip.listing!.id)
                    }}
                  />
                )}
                <MarketChoice
                  icon={Flag01Icon}
                  label={t('market.do.report')}
                  onSelect={() => {
                    close()
                    setReporting(true)
                  }}
                />
              </>
            )}
          </MarketPick>
        </>
      )}
      <ReportSomeone
        open={reporting}
        onOpenChange={setReporting}
        about="tip"
        id={tip.id}
        name={who}
        face={<GiverAvatar by={tip.by} size={40} />}
      />
    </div>
  )
}

/** A Latin name takes a space before the Chinese that goes on after it. */
function spaced(name: string): string {
  return currentLocale().startsWith('zh') && /[A-Za-z0-9]$/.test(name) ? `${name} ` : name
}
