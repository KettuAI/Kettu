// The Routines page: the routines that are on and those that are off, each a card with when it
// runs next, its latest runs as a strip you can point at, and what it said last; with none yet,
// examples to start from.

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Alert02Icon,
  ArrowRight01Icon,
  Calendar03Icon,
  PlusSignIcon,
  TickDouble02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { routineBotHostsToLoad } from '@shared/routine-bot'
import {
  countRoutinesByOwnership,
  filterRoutinesByOwnership,
  type RoutineOwnershipFilter,
  type RoutineView,
} from '@shared/routines'
import { Icon, SectionHead } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { PAGE_TITLE, PageHead } from '@renderer/features/shell/top-bar'
import { AwayContent, WindowHostAway } from '@renderer/features/shell/window-host-away'
import { Pill } from '@renderer/features/settings/controls'
import { basename } from '@renderer/lib/format'
import { errorMessage, routineHost } from '@renderer/lib/host'
import { isMac } from '@renderer/lib/platform'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, useOtherHosts } from '@renderer/stores/hosts'
import { useRoutinesStore } from '@renderer/stores/routines'
import { ONLINE_HOSTS, openRoutine, returnedTo, useViewStore } from '@renderer/stores/view'
import { useActiveHostWorkspace, useHostName, useNamesHosts } from '@renderer/stores/window-host'
import { openFilledRoutine } from './actions'
import { DeleteRoutineDialog } from './delete-routine-dialog'
import { ROUTINE_EXAMPLES, routineExample, type RoutineExampleId } from './examples'
import { Notice, SettingsStyles } from './kit'
import { offRoutines, onRoutines, routineUnseenKind, scheduleWords } from './model'
import { RoutineCard, RoutineCardGroup, RoutineCardsLoading } from './routine-card'
import { RunAnnouncements } from './run-history'
import { useWindowRoutines } from './window-routines'

/** 记忆例程列表页的滚动位置，供详情页返回或从其他会话切回时恢复。 */
let listScrollTop = 0

export default function RoutinesPage() {
  const { t } = useTranslation('routines')
  const { routines, read, hostId, away } = useWindowRoutines()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const activeWorkspace = useActiveHostWorkspace()
  const namesHosts = useNamesHosts()
  const hostName = useHostName()
  const resetSeq = useViewStore((s) => s.sidebarResetSeq.routines)
  const scroller = useRef<HTMLDivElement>(null)
  const prevResetSeqRef = useRef(resetSeq)
  // An away host's list is what was last read; why its reads fail is the notice above it.
  const loaded = read.loaded || away
  const problem = away ? null : read.problem
  const loadError = away ? null : read.error
  const [error, setError] = useState<string | null>(null)
  const [active, setActive] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [markingAll, setMarkingAll] = useState(false)
  const [ownerFilter, setOwnerFilter] = useState<RoutineOwnershipFilter>('all')

  useEffect(() => {
    if (!useRoutinesStore.getState().loaded) void useRoutinesStore.getState().load()
  }, [])

  const otherHostsList = useOtherHosts()
  const awayHostIds = useMemo(
    () => new Set(otherHostsList.filter((item) => isAway(item.connection)).map((item) => item.id)),
    [otherHostsList],
  )
  const botHostsDep = useMemo(() => {
    const targets = routineBotHostsToLoad({
      windowHostId: hostId,
      windowHostAway: away,
      routines,
      hostOfRoutine: routineHost,
      isHostOffline: (id) => awayHostIds.has(id),
    })
    return targets.length === 0 ? null : targets.map((id) => id ?? '').join('\0')
  }, [hostId, away, routines, awayHostIds])

  useEffect(() => {
    if (botHostsDep === null) return
    const state = useBotsStore.getState()
    for (const key of botHostsDep.split('\0')) {
      if (key in state.loadedHosts || key in state.loadingHosts) continue
      void state.load(key === '' ? null : key)
    }
  }, [botHostsDep])

  // 从详情页返回或从其他会话切回例程列表时恢复滚动位置。
  useLayoutEffect(() => {
    const view = scroller.current
    if (!view || !loaded) return
    if (returnedTo({ kind: 'routines' })) {
      view.scrollTo({ top: listScrollTop })
    }
  }, [loaded])

  // 在列表页再次点击侧边栏「例程」入口时滚回顶部。
  useEffect(() => {
    if (resetSeq === prevResetSeqRef.current) return
    prevResetSeqRef.current = resetSeq
    listScrollTop = 0
    scroller.current?.scrollTo({ top: 0 })
  }, [resetSeq])

  const rowHost = (routine: RoutineView): string | null =>
    namesHosts && hostId === undefined ? hostName(routineHost(routine.id)) : null

  const ownerCounts = useMemo(() => countRoutinesByOwnership(routines), [routines])
  const filteredRoutines = useMemo(
    () => filterRoutinesByOwnership(routines, ownerFilter),
    [routines, ownerFilter],
  )

  // On first, those that need the user leading, then Off, which the rows' dimming tells apart.
  const on = useMemo(() => onRoutines(filteredRoutines), [filteredRoutines])
  const off = useMemo(() => offRoutines(filteredRoutines), [filteredRoutines])
  const all = useMemo(() => [...on, ...off], [on, off])
  const onlineUnread = useMemo(
    () =>
      routines.filter((routine) => {
        if (routineUnseenKind(routine) === null) return false
        const routineHostId = routineHost(routine.id)
        return routineHostId === null || !awayHostIds.has(routineHostId)
      }),
    [routines, awayHostIds],
  )
  const unreadIds = useMemo(() => onlineUnread.map((routine) => routine.id), [onlineUnread])
  const seenAttemptedRef = useRef<Map<string, string>>(new Map())

  // Opening the Routines page counts visible online routines' unseen runs as read so the sidebar
  // dot clears immediately; cards still display their failed/ended last-run status.
  useEffect(() => {
    const activeIds = new Set(onlineUnread.map((routine) => routine.id))
    for (const id of [...seenAttemptedRef.current.keys()]) {
      if (!activeIds.has(id)) seenAttemptedRef.current.delete(id)
    }
    if (!loaded || away || onlineUnread.length === 0) return
    const toMark: string[] = []
    for (const routine of onlineUnread) {
      const signature = `${routine.unseen.failed}:${routine.unseen.ended}`
      if (seenAttemptedRef.current.get(routine.id) === signature) continue
      seenAttemptedRef.current.set(routine.id, signature)
      toMark.push(routine.id)
    }
    if (toMark.length === 0) return
    useRoutinesStore
      .getState()
      .markAllSeen(toMark)
      .catch((failure: unknown) => {
        console.warn(`Could not mark routines seen: ${errorMessage(failure)}`)
      })
  }, [loaded, away, onlineUnread])
  const tabStop = active && all.some((routine) => routine.id === active) ? active : all[0]?.id
  // With nothing to list, the empty state holds the one New routine; with a notice, the header.
  const empty = loaded && routines.length === 0 && !problem && !loadError && !away
  const filterEmpty = loaded && routines.length > 0 && all.length === 0 && !away

  const target = useRoutinesStore((s) => (deleting ? s.byId[deleting] : undefined))

  const runNow = (routine: RoutineView) => {
    setError(null)
    useRoutinesStore
      .getState()
      .runNow(routine.id)
      .catch((failure: unknown) => setError(errorMessage(failure)))
  }

  const markAllRead = () => {
    if (markingAll || unreadIds.length === 0) return
    setError(null)
    setMarkingAll(true)
    useRoutinesStore
      .getState()
      .markAllSeen(unreadIds)
      .catch((failure: unknown) => setError(errorMessage(failure)))
      .finally(() => setMarkingAll(false))
  }

  const notices: ReactNode[] = []
  if (problem) {
    notices.push(
      <Notice
        key="problem"
        tone="red"
        mark={<Icon icon={Alert02Icon} size={16} />}
        title={t('page.unreadableTitle')}
      >
        {problem.backup
          ? t('page.unreadable', { backup: basename(problem.backup) })
          : t('page.unreadableGone')}
      </Notice>,
    )
  }
  if (loadError) {
    notices.push(
      <Notice
        key="load"
        tone="red"
        mark={<Icon icon={Alert02Icon} size={16} />}
        title={t('page.loadFailed')}
        action={
          <Button
            size="md"
            variant="secondary"
            onClick={() => void useRoutinesStore.getState().load(hostId ?? null)}
          >
            {t('page.retry')}
          </Button>
        }
      >
        {loadError}
      </Notice>,
    )
  }
  if (error) {
    notices.push(
      <Notice key="error" tone="red" mark={<Icon icon={Alert02Icon} size={16} />}>
        {error}
      </Notice>,
    )
  }

  const group = (label: string, list: RoutineView[]) => (
    <RoutineCardGroup label={label} count={list.length}>
      {list.map((routine) => (
        <RoutineCard
          key={routine.id}
          routine={routine}
          host={rowHost(routine)}
          tabbable={routine.id === tabStop}
          onFocus={() => setActive(routine.id)}
          onRunNow={() => runNow(routine)}
          onDelete={() => setDeleting(routine.id)}
          onError={setError}
        />
      ))}
    </RoutineCardGroup>
  )

  let body: ReactNode = null
  if (!loaded) {
    body = <RoutineCardsLoading />
  } else if (empty) {
    body = <Examples />
  } else if (filterEmpty) {
    body = (
      <div className="ui-sg-card k-rpage__filter-empty">
        <b>
          {t(
            ownerFilter === 'bot' ? 'page.filterEmptyBotTitle' : 'page.filterEmptyStandaloneTitle',
          )}
        </b>
        <p>
          {t(ownerFilter === 'bot' ? 'page.filterEmptyBotHint' : 'page.filterEmptyStandaloneHint')}
        </p>
      </div>
    )
  } else if (all.length > 0) {
    body = (
      <div onKeyDown={moveRowFocus}>
        {on.length > 0 && group(t('state.on'), on)}
        {off.length > 0 && group(t('state.off'), off)}
      </div>
    )
  }

  return (
    <div data-kettu-region="routines" className="flex h-full flex-col">
      <PageHead page="routines" title={t('page.title')} />
      <div
        ref={scroller}
        className="k-scroll"
        onScroll={(event) => {
          listScrollTop = event.currentTarget.scrollTop
        }}
      >
        <SettingsStyles />
        <div className="ui-as-page k-rpage">
          <RunAnnouncements />
          <header className="k-rpage__head">
            <span>
              <h1 className={PAGE_TITLE}>{t('page.title')}</h1>
              <p className="ui-as-page-sub">
                {!namesHosts
                  ? t('page.description')
                  : hostId === undefined
                    ? activeWorkspace
                      ? t('page.descriptionOn', { host: activeWorkspace.name })
                      : t(
                          hostFilter === ONLINE_HOSTS
                            ? 'page.descriptionOnline'
                            : 'page.descriptionAll',
                        )
                    : hostId === null
                      ? t(isMac ? 'page.descriptionThisMac' : 'page.descriptionThisComputer')
                      : t('page.descriptionOn', { host: hostName(hostId) })}
              </p>
            </span>
            {!empty && !away && (
              <span className="k-rpage__head-actions">
                {unreadIds.length > 0 && (
                  <Button
                    size="md"
                    variant="secondary"
                    icon={<Icon icon={TickDouble02Icon} size={15} />}
                    disabled={markingAll}
                    onClick={markAllRead}
                  >
                    {t('page.markAllRead')}
                  </Button>
                )}
                <Button
                  size="md"
                  icon={<Icon icon={PlusSignIcon} size={15} />}
                  onClick={() => openRoutine(null)}
                >
                  {t('page.new')}
                </Button>
              </span>
            )}
          </header>
          <WindowHostAway read={read.read} className="mt-4" />
          {notices.length > 0 && <div className="k-rpage__notices">{notices}</div>}
          <AwayContent away={away}>
            {loaded && routines.length > 0 && (
              <div className="k-rpage__filter">
                <SegmentedControl<RoutineOwnershipFilter>
                  size="sm"
                  variant="tray"
                  aria-label={t('page.filterLabel')}
                  value={ownerFilter}
                  onChange={setOwnerFilter}
                  options={[
                    { value: 'all', label: t('page.filterAll'), count: ownerCounts.all },
                    {
                      value: 'standalone',
                      label: t('page.filterStandalone'),
                      count: ownerCounts.standalone,
                    },
                    { value: 'bot', label: t('page.filterBot'), count: ownerCounts.bot },
                  ]}
                />
              </div>
            )}
            {body}
            {loaded && routines.length > 0 && (
              <p className="ui-sg-hint k-rpage__foot">{t('page.footnote')}</p>
            )}
          </AwayContent>
        </div>
        {target && (
          <DeleteRoutineDialog
            routine={target}
            open
            onOpenChange={(open) => {
              if (!open) setDeleting(null)
            }}
          />
        )}
      </div>
    </div>
  )
}

/** A week of small dots, a few of them lit: the empty state's sketch of a schedule. */
function WeekDots() {
  return (
    <svg className="k-weekdots" viewBox="0 0 106 46" width="106" height="46" aria-hidden="true">
      {Array.from({ length: 7 }).flatMap((_, day) =>
        Array.from({ length: 3 }).map((__, hour) => {
          const lit = (hour === 0 && day < 5) || (hour === 2 && day === 4)
          return (
            <circle
              key={`${day}${hour}`}
              cx={8 + day * 15}
              cy={8 + hour * 15}
              r={lit ? 3.4 : 2.4}
              data-lit={lit || undefined}
            />
          )
        }),
      )}
    </svg>
  )
}

/** With no routines: what a routine is and New routine, then examples to start from. */
function Examples() {
  const { t } = useTranslation('routines')
  return (
    <>
      <div className="ui-sg-card k-rempty">
        <WeekDots />
        <b>{t('page.emptyTitle')}</b>
        <p>{t('page.emptyDescription')}</p>
        <Button
          size="md"
          icon={<Icon icon={PlusSignIcon} size={15} />}
          onClick={() => openRoutine(null)}
        >
          {t('page.new')}
        </Button>
      </div>
      <SectionHead title={t('examples.heading')} />
      <p className="ui-sg-hint k-rex__hint">{t('examples.hint')}</p>
      <div className="k-rex">
        {ROUTINE_EXAMPLES.map((id, i) => (
          <ExampleCard key={id} id={id} index={i} />
        ))}
      </div>
    </>
  )
}

function ExampleCard({ id, index }: { id: RoutineExampleId; index: number }) {
  const { t } = useTranslation('routines')
  const example = routineExample(id)
  const level = t(`permission.level.${example.scope.level}.name`)
  return (
    <button
      type="button"
      aria-label={t('examples.open', { name: example.name })}
      onClick={() => openFilledRoutine({ example: id })}
      className="ui-sg-card k-rex__card ui-as-rise"
      style={{ '--i': index } as CSSProperties}
    >
      <b>{example.name}</b>
      <p>{example.prompt}</p>
      <span className="k-rex__badges">
        <Pill>
          <Icon icon={Calendar03Icon} size={12} />
          {scheduleWords(example.schedule)}
        </Pill>
        <Pill>{example.scope.web ? t('examples.web', { level }) : level}</Pill>
      </span>
      <span aria-hidden className="k-rex__use">
        {t('examples.use')} <Icon icon={ArrowRight01Icon} size={13} />
      </span>
    </button>
  )
}

/** The page's cards are one Tab stop; the arrow keys move between them, across the groups. */
function moveRowFocus(event: KeyboardEvent<HTMLDivElement>): void {
  const target = event.target
  if (!(target instanceof HTMLElement) || !target.hasAttribute('data-routine-row')) return
  const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight'
  const back = event.key === 'ArrowUp' || event.key === 'ArrowLeft'
  if (!forward && !back && event.key !== 'Home' && event.key !== 'End') return
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-routine-row]'))
  if (!rows.length) return
  const at = rows.indexOf(target)
  let next = at
  if (forward) next = at < 0 ? 0 : Math.min(rows.length - 1, at + 1)
  if (back) next = at < 0 ? rows.length - 1 : Math.max(0, at - 1)
  if (event.key === 'Home') next = 0
  if (event.key === 'End') next = rows.length - 1
  event.preventDefault()
  rows[next]?.focus()
}
