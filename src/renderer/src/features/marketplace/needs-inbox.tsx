// What waits for the user on Installed: one button of a fixed size beside the filters, and the
// panel it opens over the page. However much there is, the page under it never moves.

import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { ArrowDown01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketHeard, MarketIssueSummary } from '@shared/market-people'
import { sameGitTree } from '@shared/plugin-git'
import { Icon } from '@renderer/components/affect/app-shell'
import { RefreshIcon as RefreshMark } from '@renderer/components/refresh-icon'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { mediumAgo } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import type { HereThing } from './installed-things'
import { listingOfThing, type HereUpdate, type InstalledWork, type Waiting } from './installed-work'
import { UpdateButton } from './installed-work-buttons'
import { MadeBy, MakerAvatar } from './market-person'
import { KETTU_HANDLE, KETTU_MAKER, personMaker, publisherAvatarPath } from './makers'
import { MarketButton } from './market-ui'
import { glideMarketRows, opens } from './market-rows'
import { closeMarketInbox, useMarketInboxStore } from './needs-inbox-store'
import { askPeople, refreshPeople, usePeople } from './people-data'
import { updateVersion } from './plugin-model'
import { issueItem } from './published-keys'

export interface UpdateCheck {
  at: number | null
  running: boolean
  disabled: boolean
  start: () => void
}

/**
 * Whether an answer says what an update of something here brings: that update then says so itself,
 * and the answer has no line of its own.
 */
const saidBy = (item: MarketHeard, updates: ReadonlyMap<string, HereUpdate>): boolean =>
  item.what === 'fixed' &&
  item.issue.fixedIn !== null &&
  [...updates.values()].some(
    ({ thing, to }) => to === item.issue.fixedIn && listingOfThing(thing) === item.issue.listing.id,
  )

/** When updates were last looked for, and the button that looks again. */
function Checked({ check, className }: { check: UpdateCheck; className?: string }) {
  const { t } = useTranslation('marketplace')
  const now = useNow()
  const said = check.running
    ? t('market.installed.checking')
    : check.at === null
      ? t('market.installed.neverChecked')
      : now - check.at < 60_000
        ? t('market.installed.checkedNow')
        : t('market.installed.checkedAgo', { ago: mediumAgo(check.at, now) })
  return (
    <>
      <span className={cn('mkt-chk', className)}>{said}</span>
      <button
        type="button"
        className="mkt-ib"
        disabled={check.running || check.disabled}
        aria-label={t('market.installed.check')}
        title={t('market.installed.check')}
        onClick={check.start}
      >
        <RefreshMark phase={check.running ? 'turning' : 'idle'} className="size-[15px]" />
      </button>
    </>
  )
}

/** The end of the filter row: what waits, or when updates were last looked for. */
export function TodoButton({
  work,
  heard,
  things,
  check,
}: {
  work: InstalledWork
  heard: readonly MarketHeard[]
  things: readonly HereThing[]
  check: UpdateCheck
}) {
  const { t } = useTranslation('marketplace')
  const open = useMarketInboxStore((s) => s.open)
  const panel = useRef<HTMLDivElement>(null)
  const needs = work.waiting.size
  const updates = work.updates.size
  const answers = heard.filter((item) => !saidBy(item, work.updates)).length
  const count = needs + updates + answers
  if (count === 0 && !open) return <Checked check={check} />
  const short = count > 99 ? '99+' : String(count)
  const said =
    count === 0
      ? t('market.installed.allDone')
      : needs + answers > 0
        ? t('market.installed.nWaiting', { count, value: short })
        : t('market.installed.nUpdates', { count, value: short })
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        // A dialog its buttons opened lies over the panel, which is still there once it closes.
        if (!next && work.asking) return
        if (next) useMarketInboxStore.setState({ open: true, source: 'button' })
        else closeMarketInbox()
      }}
    >
      <PopoverTrigger
        render={<button type="button" className="mkt-todo" aria-haspopup="dialog" />}
        aria-label={said}
      >
        {count > 0 && (
          <i className="mkt-dot" data-tone={needs > 0 ? 'warn' : updates > 0 ? 'new' : undefined} />
        )}
        <span>{said}</span>
        <em>{short}</em>
        <Icon icon={ArrowDown01Icon} size={13} />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={11}
        collisionPadding={12}
        className="mkt mkt-pop"
        aria-label={t('market.installed.waiting')}
        // Opening it is not yet a choice of its first row.
        initialFocus={panel}
      >
        <Panel ref={panel} work={work} heard={heard} things={things} check={check} />
      </PopoverContent>
    </Popover>
  )
}

interface Shown {
  waiting: ReadonlyMap<string, Waiting & { target: ReturnType<typeof heldVersion> }>
  updates: ReadonlyMap<string, HereUpdate>
  heard: ReadonlyMap<string, MarketHeard>
  checkedAt: number | null
}

function heldVersion(thing: HereThing | undefined) {
  if (thing?.is !== 'plugin') return null
  const { plugin } = thing
  const { held } = plugin
  if (!held) return null
  return {
    version: updateVersion(plugin, held),
    revision: plugin.source.kind === 'git' ? held.revision : null,
    local: held.local,
  }
}

function gitTarget(thing: HereThing | undefined) {
  return thing?.is === 'plugin' && thing.plugin.source.kind === 'git'
    ? thing.plugin.availableUpdate?.revision
    : undefined
}

/** Adds what is new to what the panel shows, keeping each thing where it was first seen. */
function merged<T>(kept: ReadonlyMap<string, T>, now: ReadonlyMap<string, T>): Map<string, T> {
  const next = new Map(kept)
  for (const [key, value] of now) next.set(key, value)
  return next
}

/**
 * The panel keeps every thing it opened with: one that was settled stays in its place with a tick
 * instead of making the others jump up under the pointer. Looking for updates starts it afresh.
 */
function Panel({
  ref,
  work,
  heard,
  things,
  check,
}: {
  ref: Ref<HTMLDivElement>
  work: InstalledWork
  heard: readonly MarketHeard[]
  things: readonly HereThing[]
  check: UpdateCheck
}) {
  const { t } = useTranslation('marketplace')
  const byKey = new Map(things.map((thing) => [thing.key, thing]))
  const now: Shown = {
    waiting: new Map(
      [...work.waiting].map(([key, item]) => [
        key,
        { ...item, target: heldVersion(byKey.get(key)) },
      ]),
    ),
    updates: work.updates,
    heard: new Map(heard.map((item) => [item.issue.id, item])),
    checkedAt: check.at,
  }
  const [shown, setShown] = useState<Shown>(now)
  const afresh = shown.checkedAt !== check.at
  const grown = (['waiting', 'updates', 'heard'] as const).some((part) =>
    [...now[part].keys()].some((key) => !shown[part].has(key)),
  )
  const changed =
    [...now.waiting].some(
      ([key, item]) => item.target?.revision !== shown.waiting.get(key)?.target?.revision,
    ) ||
    [...now.updates].some(
      ([key, item]) => gitTarget(item.thing) !== gitTarget(shown.updates.get(key)?.thing),
    )
  if (afresh || grown || changed) {
    setShown(
      afresh
        ? now
        : {
            waiting: merged(shown.waiting, now.waiting),
            updates: merged(shown.updates, now.updates),
            heard: merged(shown.heard, now.heard),
            checkedAt: check.at,
          },
    )
  }
  const waiting = [...shown.waiting.values()].filter(
    (item) => now.waiting.has(item.key) || byKey.has(item.key) || !item.maker,
  )
  const updates = [...shown.updates.values()].filter((item) => byKey.has(item.key))
  const answers = [...shown.heard.values()].filter((item) => !saidBy(item, shown.updates))
  const go = (open: () => void) => () => {
    closeMarketInbox()
    open()
  }
  return (
    <div ref={ref} className="mkt-inbox" tabIndex={-1}>
      <div className="mkt-inbox__s">
        {waiting.length > 0 && (
          <Group title={t('market.installed.needsYou')} count={now.waiting.size}>
            {waiting.map((item) => {
              const live = now.waiting.get(item.key)
              const thing = byKey.get(item.key)
              return (
                <Need
                  key={item.key}
                  tile={item.tile}
                  name={item.name}
                  line={live?.line ?? <MadeBy maker={item.maker} tab="installed" />}
                  title={live?.note}
                  tone={live ? 'warn' : undefined}
                  onOpen={go(item.open)}
                >
                  {live ? live.action : <Settled>{settledWord(t, item.target, thing)}</Settled>}
                </Need>
              )
            })}
          </Group>
        )}
        {answers.length > 0 && (
          <Group
            title={t('market.installed.feedback')}
            count={answers.filter((item) => now.heard.has(item.issue.id)).length}
          >
            {answers.map((item) => (
              <Heard key={item.issue.id} item={item} />
            ))}
          </Group>
        )}
        {updates.length > 0 && (
          <Updates
            items={updates}
            now={now.updates}
            heard={shown.heard}
            byKey={byKey}
            work={work}
            go={go}
          />
        )}
        {waiting.length + answers.length + updates.length === 0 && (
          <p className="mkt-inbox__none">{t('market.installed.allDone')}</p>
        )}
      </div>
      <footer>
        <Checked check={check} />
      </footer>
    </div>
  )
}

function settledWord(
  t: ReturnType<typeof useTranslation<'marketplace'>>['t'],
  target: ReturnType<typeof heldVersion>,
  thing: HereThing | undefined,
): string {
  if (thing?.is === 'mcp') return t(thing.server.on ? 'market.is.connected' : 'market.is.off')
  if (thing?.is === 'plugin') {
    if (!thing.plugin.enabled) return t('market.is.off')
    if (target?.version) {
      const applied =
        thing.plugin.source.kind !== 'git'
          ? thing.plugin.contents.version === target.version
          : target.local
            ? thing.plugin.skippedUpdate?.revision !== target.revision
            : sameGitTree(thing.plugin.revision, target.revision)
      return t(applied ? 'market.is.updated' : 'market.is.skipped', { version: target.version })
    }
  }
  return t('market.is.settled')
}

function Updates({
  items,
  now,
  heard,
  byKey,
  work,
  go,
}: {
  items: readonly HereUpdate[]
  now: ReadonlyMap<string, HereUpdate>
  heard: ReadonlyMap<string, MarketHeard>
  byKey: ReadonlyMap<string, HereThing>
  work: InstalledWork
  go: (open: () => void) => () => void
}) {
  const { t } = useTranslation('marketplace')
  const listed = items.some((item) => listingOfThing(item.thing) !== null)
  const mine = usePeople(listed ? { do: 'my-issues' } : null).data?.items ?? []
  const issues = [...mine, ...[...heard.values()].map((item) => item.issue)]
  const scope = useHostScope()
  // An answer an update stood for is read once that update is in.
  const read = [...heard.values()]
    .filter((item) => saidBy(item, new Map(items.map((i) => [i.key, i]))) && !saidBy(item, now))
    .map((item) => item.issue.id)
    .join(' ')
  useEffect(() => {
    if (read) readAnswers(scope, read.split(' '))
  }, [scope, read])
  const running = [...now.values()].some((item) => item.act !== 'review' && work.busy.has(item.key))
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(() => new Set())
  return (
    <Group
      title={t('market.installed.updates')}
      count={now.size}
      end={
        work.routine > 1 && (
          <MarketButton
            deed="new"
            busy={running}
            disabled={work.offline}
            onClick={() => work.updateAll()}
          >
            {t('market.installed.updateAll')}
          </MarketButton>
        )
      }
    >
      {items.map((item) => {
        const live = now.get(item.key)
        const thing = byKey.get(item.key) ?? item.thing
        const target = gitTarget(item.thing)
        const wasSkipped =
          !live &&
          (target && thing.is === 'plugin'
            ? !sameGitTree(thing.plugin.revision, target)
            : skipped.has(item.key))
        return (
          <Need
            key={item.key}
            tile={thing.tile}
            name={thing.name}
            line={
              live ? (
                <UpdateLine update={live} fixes={fixesMine(live, issues)} />
              ) : (
                <MadeBy maker={thing.maker} tab="installed" />
              )
            }
            onOpen={go(thing.open)}
          >
            {live ? (
              <span className="inline-flex shrink-0 items-center gap-1">
                {live.skip && (
                  <MarketButton
                    look="quiet"
                    disabled={work.busy.has(item.key) || work.offline}
                    title={t('market.update.skip')}
                    aria-label={t('row.action', {
                      action: t('market.update.skip'),
                      name: thing.name,
                    })}
                    onClick={() => {
                      setSkipped((prev) => new Set(prev).add(item.key))
                      void live.skip?.()
                    }}
                  >
                    {t('inbox.step.skip')}
                  </MarketButton>
                )}
                <UpdateButton update={live} work={work} />
              </span>
            ) : (
              <Settled>
                {wasSkipped
                  ? item.to
                    ? t('market.is.skipped', { version: item.to })
                    : t('market.is.settled')
                  : item.to
                    ? t('market.is.updated', { version: item.to })
                    : t('market.is.upToDate')}
              </Settled>
            )}
          </Need>
        )
      })}
    </Group>
  )
}

/** Whether a version settles something this account reported about the thing. */
function fixesMine(update: HereUpdate, issues: readonly MarketIssueSummary[]): boolean {
  const listing = listingOfThing(update.thing)
  return (
    listing !== null &&
    update.to !== null &&
    issues.some(
      (issue) =>
        issue.listing.id === listing && issue.state === 'fixed' && issue.fixedIn === update.to,
    )
  )
}

function UpdateLine({ update, fixes }: { update: HereUpdate; fixes: boolean }) {
  const { t } = useTranslation('marketplace')
  const { from, to, act } = update
  if (act === 'sync') return t('skills.source.changed')
  if (!to) return t('market.is.newer')
  if (fixes) {
    return (
      <>
        <span data-new="">{t('market.installed.fixedYours')}</span> · {to}
      </>
    )
  }
  return from ? `${from} → ${to}` : t('market.is.updateReady', { version: to })
}

function readAnswers(scope: HostScope, issues: readonly string[]): void {
  void Promise.all(issues.map((issue) => askPeople(scope, { do: 'heard-read', issue })))
    .then(() => refreshPeople(scope, ['heard']))
    // They stay among what was not read, so the next look tries again.
    .catch(() => {})
}

function Heard({ item }: { item: MarketHeard }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { issue, what, text } = item
  const { handle } = issue.listing
  const { data: authorPage } = usePeople(
    handle && handle !== KETTU_HANDLE ? { do: 'author', handle } : null,
  )
  const maker =
    handle === KETTU_HANDLE
      ? KETTU_MAKER
      : authorPage
        ? personMaker(authorPage.author, handle)
        : personMaker({ handle, name: '', avatar: publisherAvatarPath(handle) }, handle)
  const open = () => {
    readAnswers(scope, [issue.id])
    closeMarketInbox()
    openMarketplace({ item: issueItem(issue.id), tab: 'installed' })
  }
  return (
    <Need
      tile={<MakerAvatar maker={maker} size={32} />}
      name={
        what === 'reply'
          ? t('market.installed.answered', { name: maker.name })
          : t(what === 'fixed' ? 'market.installed.settledFixed' : 'market.installed.declined', {
              name: maker.name,
              version: issue.fixedIn ?? '',
            })
      }
      line={text || issue.title}
      onOpen={open}
    >
      <MarketButton onClick={open}>{t('market.do.view')}</MarketButton>
    </Need>
  )
}

function Group({
  title,
  count,
  end,
  children,
}: {
  title: string
  count: number
  end?: ReactNode
  children: ReactNode
}) {
  return (
    <section>
      <h3>
        {title}
        <small>{count > 0 ? count.toLocaleString(currentLocale()) : ''}</small>
        <span />
        {end}
      </h3>
      <div ref={glideMarketRows} className="mkt-needs">
        {children}
      </div>
    </section>
  )
}

function Need({
  tile,
  name,
  line,
  title,
  tone,
  onOpen,
  children,
}: {
  tile: ReactNode
  name: string
  line: ReactNode
  title?: string | null
  tone?: 'warn'
  onOpen: () => void
  children: ReactNode
}) {
  return (
    <div className="mkt-need" title={title ?? undefined} {...opens(onOpen)}>
      {tile}
      <div>
        <b>{name}</b>
        <small data-warn={tone === 'warn' ? '' : undefined}>{line}</small>
      </div>
      {children}
    </div>
  )
}

function Settled({ children }: { children: string }) {
  return (
    <span className="mkt-okw">
      <Icon icon={Tick02Icon} size={14} />
      {children}
    </span>
  )
}
