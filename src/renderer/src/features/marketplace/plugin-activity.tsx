// What a plugin did, on its page: one row for each kind with its totals, which opens to what it was
// done to.

import { useMemo, useState, type ReactNode } from 'react'
import {
  AiBrain01Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  CommandLineIcon,
  ComputerIcon,
  Download01Icon,
  File01Icon,
  FileEditIcon,
  GitBranchIcon,
  GlobeIcon,
  Message01Icon,
  PuzzleIcon,
  Settings01Icon,
  Shield01Icon,
  Wrench01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  PLUGIN_ACTIVITY_KINDS,
  PLUGIN_ACTIVITY_OTHERS,
  type PluginActivityEntry,
  type PluginActivityKind,
} from '@shared/plugin-activity'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import {
  exactCount,
  fullTime,
  mediumAgo,
  monthDay,
  storageBytes,
  tokens,
} from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { pageGlide } from '@renderer/lib/row-glide'
import { ConfirmDialog } from './dialogs'
import { ACTIVITY_SECTION, usePluginActivity } from './plugin-activity-read'
import { pluginTitle } from './plugin-model'
import './plugin-activity.css'

const ACTIVITY_ICON = {
  network: GlobeIcon,
  listen: Download01Icon,
  command: CommandLineIcon,
  'file-read': File01Icon,
  'file-write': FileEditIcon,
  git: GitBranchIcon,
  session: Message01Icon,
  approval: Shield01Icon,
  tool: Wrench01Icon,
  model: AiBrain01Icon,
  setting: Settings01Icon,
  plugin: PuzzleIcon,
  called: PuzzleIcon,
  system: ComputerIcon,
} as const satisfies Record<PluginActivityKind, IconSvgElement>

const glideRows = pageGlide('.k-act__row')
/** How many entries of a kind show at first, and how many more each time. */
const FIRST = 8
const MORE = 100

interface Totals {
  kind: PluginActivityKind
  count: number
  sent?: number
  received?: number
  tokens?: number
}

/** The bytes or tokens of an entry in words: "3 KB sent, 1.2 MB received". */
function useMoved(): (totals: Totals) => string | null {
  const { t } = useTranslation('marketplace')
  return ({ kind, sent, received, tokens: used }) =>
    [
      sent
        ? t(kind === 'file-write' ? 'activity.written' : 'activity.sent', {
            size: storageBytes(sent),
          })
        : null,
      received
        ? t(kind === 'file-read' ? 'activity.read' : 'activity.received', {
            size: storageBytes(received),
          })
        : null,
      used ? t('activity.tokens', { count: used, n: tokens(used) }) : null,
    ]
      .filter(Boolean)
      .join(' · ') || null
}

function useTimes(): (count: number) => string {
  const { t } = useTranslation('marketplace')
  return (count) => t('activity.times', { count, n: exactCount(count) })
}

interface Group extends Totals {
  entries: PluginActivityEntry[]
  lastAt: number
}

function groupsOf(entries: readonly PluginActivityEntry[]): Group[] {
  return PLUGIN_ACTIVITY_KINDS.flatMap((kind) => {
    const own = entries.filter((entry) => entry.kind === kind)
    if (own.length === 0) return []
    const sum = (key: 'count' | 'sent' | 'received' | 'tokens') =>
      own.reduce((total, entry) => total + (entry[key] ?? 0), 0)
    return [
      {
        kind,
        // What is counted together past the limit comes last, whenever it was.
        entries: own.sort(
          (a, b) =>
            Number(a.target === PLUGIN_ACTIVITY_OTHERS) -
              Number(b.target === PLUGIN_ACTIVITY_OTHERS) || b.lastAt - a.lastAt,
        ),
        count: sum('count'),
        sent: sum('sent'),
        received: sum('received'),
        tokens: sum('tokens'),
        lastAt: Math.max(...own.map((entry) => entry.lastAt)),
      },
    ]
  })
}

/** "What it did": what the plugin did through Kettu on this computer, and what Kettu cannot see. */
export function PluginActivitySection({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const { entries, clear } = usePluginActivity(plugin, true)
  const [open, setOpen] = useState<PluginActivityKind | null>(null)
  const [clearing, setClearing] = useState(false)
  const groups = useMemo(() => groupsOf(entries ?? []), [entries])
  // A plugin without a script does nothing of its own, unless an earlier version had one.
  if (entries === null || (!plugin.contents.script && entries.length === 0)) return null
  return (
    <section className="k-plug-sec" id={ACTIVITY_SECTION}>
      <div className="k-plug-sec__head">
        <h3>{t('activity.heading')}</h3>
        {entries.length > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setClearing(true)}>
            {t('activity.clear')}
          </Button>
        )}
      </div>
      {groups.length === 0 ? (
        <p className="k-act__empty">{t('activity.empty')}</p>
      ) : (
        <div ref={glideRows} className="mx-list k-act">
          {groups.map((group) => (
            <GroupRow
              key={group.kind}
              group={group}
              open={open === group.kind}
              onToggle={() => setOpen(open === group.kind ? null : group.kind)}
            />
          ))}
        </div>
      )}
      <p className="k-plug-sec__hint">{t('activity.note')}</p>
      <ConfirmDialog
        open={clearing}
        onOpenChange={setClearing}
        title={t('activity.clearTitle', { name: pluginTitle(plugin.contents, currentLocale()) })}
        body={t('activity.clearBody')}
        confirm={t('activity.clear')}
        action={clear}
      />
    </section>
  )
}

function GroupRow({
  group,
  open,
  onToggle,
}: {
  group: Group
  open: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('marketplace')
  const times = useTimes()
  const moved = useMoved()
  const apart = group.entries.filter((entry) => entry.target !== PLUGIN_ACTIVITY_OTHERS).length
  const more = apart < group.entries.length
  return (
    <div className="k-act__group">
      <button type="button" className="k-act__row" aria-expanded={open} onClick={onToggle}>
        <Icon icon={ACTIVITY_ICON[group.kind]} size={15} />
        <span className="k-act__what">
          <b>
            {t(`activity.kind.${group.kind}`, {
              count: apart,
              n: more ? `${exactCount(apart)}+` : exactCount(apart),
            })}
          </b>
          <small>{[times(group.count), moved(group)].filter(Boolean).join(' · ')}</small>
        </span>
        <span className="k-act__last">{mediumAgo(group.lastAt)}</span>
        <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={14} />
      </button>
      {open && <Entries group={group} />}
    </div>
  )
}

function Entries({ group }: { group: Group }) {
  const { t } = useTranslation('marketplace')
  const [shown, setShown] = useState(FIRST)
  const left = group.entries.length - shown
  return (
    <>
      <ActivityTable
        rows={group.entries.slice(0, shown).map((entry) => ({
          ...entry,
          key: entry.target,
          name:
            entry.target === PLUGIN_ACTIVITY_OTHERS
              ? t('activity.others')
              : entry.target || t('activity.unnamed'),
        }))}
      />
      {left > 0 && (
        <button
          type="button"
          className="k-act__more"
          onClick={() => setShown(shown === FIRST ? FIRST + MORE : shown + MORE)}
        >
          {t('activity.more', { count: Math.min(left, MORE), n: exactCount(Math.min(left, MORE)) })}
        </button>
      )}
    </>
  )
}

function days(first: number, last: number): string {
  const [from, to] = [monthDay(first), monthDay(last)]
  return from === to ? to : `${from} – ${to}`
}

interface ActivityLine extends Totals {
  key: string
  name: ReactNode
  firstAt: number
  lastAt: number
}

/** Entries under each other: what it was, how often, how much moved, and when last. */
export function ActivityTable({
  rows,
  exact = false,
}: {
  rows: ActivityLine[]
  /** Shows every name whole, and the first and the last day in place of how long ago. */
  exact?: boolean
}) {
  const times = useTimes()
  const moved = useMoved()
  return (
    <ul className="k-act__entries" data-exact={exact || undefined}>
      {rows.map((row) => (
        <li key={row.key}>
          <span
            className="k-act__target"
            title={typeof row.name === 'string' ? row.name : undefined}
            data-selectable=""
          >
            {row.name}
          </span>
          <span className="k-act__num">
            {[times(row.count), moved(row)].filter(Boolean).join(' · ')}
          </span>
          <time
            className="k-act__num"
            dateTime={new Date(row.lastAt).toISOString()}
            title={`${fullTime(row.firstAt)} – ${fullTime(row.lastAt)}`}
          >
            {exact ? days(row.firstAt, row.lastAt) : mediumAgo(row.lastAt)}
          </time>
        </li>
      ))}
    </ul>
  )
}
