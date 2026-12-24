import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react'
import { Progress as ProgressPrimitive } from '@base-ui/react/progress'
import { ArrowRight01Icon, Cancel01Icon, Clock01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import type { AgentId } from '@shared/thread'
import { skippableVersion } from '@shared/updates'
import { useTranslation } from 'react-i18next'
import { CommandLine } from '@renderer/components/command-line'
import { Button } from '@renderer/components/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@renderer/components/ui/popover'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { undoToast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { WaveFill } from '@renderer/components/wave-fill'
import { i18n } from '@renderer/lib/i18n'
import { cn } from '@renderer/lib/utils'
import {
  dismissBrowserExtensionUpdate,
  openBrowserExtensionUpdateDialog,
} from '@renderer/stores/browser-extension-updates'
import { dismissFleetTasks, restoreFleetDismissed } from '@renderer/stores/fleet-updates'
import { prefersReducedMotion } from '@renderer/stores/settings'
import {
  dismissUpdatedNotice,
  registerUpdateListSurface,
  setSettingsDot,
  useUpdatesStore,
} from '@renderer/stores/updates'
import { openProxySettings } from '@renderer/features/settings/proxy-action'
import { openHarnessSettings } from '@renderer/stores/view'
import type { HarnessFailure } from './agent-updates'
import { appUpdateText, type AppUpdateNotice } from './app-updates'
import {
  harnessOfferText,
  severalNote,
  updateCardLabel,
  versionsText,
  type BatchItem,
  type BatchState,
  type BrowserExtensionItem,
  type HarnessItem,
  type UpdateCard,
  type UpdateItem,
} from './card-model'
import {
  closeHarnessFailure,
  endHarnessBatch,
  forgetHarnessUpdate,
  retryHarnessUpdate,
  skipHarnessUpdates,
  requestHarnessUpdates,
  stopHarnessBatch,
  stopHarnessUpdate,
} from './harness-updates'
import {
  AppAction,
  BrowserExtensionMark,
  CardButton,
  UpdateMark,
  UpdateNowDialog,
} from './update-parts'
import { BetaMiniPill } from './beta-verification-well'
import { skipVersionOn } from './skip-version'
import { runAppAction } from './update-actions'
import { UpdateReview } from './update-review'
import { Glyph } from '@renderer/features/shell/glyph'

// From the card's edge past the footer's padding and the sidebar's border, to sit beside it.
const BESIDE_SIDEBAR = 18

// Marks stacked before the rest fold into "+N".
const STACK = 3
// A single update's mark, and the marks of a stack or a batch.
const ONE_MARK = 20
const MARK = 22
// How long a batch that installed says so.
const SETTLED_MS = 3000
// The width the card's waves are drawn for, px, about the sidebar's default; they stretch to fit.
const WATER_WIDTH = 254
// A finished step settles in this long, ms, before the next one starts to creep.
const WATER_SETTLE_MS = 600
// A running step creeps toward this share of its slot, never all of it, until it really ends.
const WATER_RISE_CAP = 0.88
// The step's water settling, a running step's creep (about 1 - exp(-t / 12 s), so it moves at
// once and slows as it goes) and a download's level gliding between its reports, about 1 s apart.
const WATER_STEP = {
  duration: `calc(${WATER_SETTLE_MS}ms * var(--motion-scale))`,
  ease: 'var(--ease-out-quint)',
}
const WATER_RISE = {
  duration: 'calc(36s * var(--motion-scale))',
  ease: 'cubic-bezier(0.25, 0.85, 0.75, 1)',
}
const WATER_STREAM = { duration: 'calc(1s * var(--motion-scale))', ease: 'linear' }
// The least time a step of a run's output stays in the note, ms, so each can be read.
const STEP_HOLD_MS = 800
// A step's leading marker, such as "==> " or "- ", which the note leaves out.
const STEP_MARKER = /^(?:==>|=>|->|>|\u2022|-)\s+/
// A line that is only a progress bar or a percentage.
const BAR_ONLY = /^[#=>\-.\s]*\d{1,3}(?:\.\d+)?%$/

/** One mark of the stack and what it names on hover: "Claude Code 2.4.1 → 2.5.0". */
interface StackEntry {
  key: string
  kind?: 'browser-extension'
  agentId: AgentId | null
  name: string
  versions: string
  updated?: boolean
}

function itemEntry(item: UpdateItem, current: string | undefined): StackEntry {
  if (item.kind === 'harness') {
    const { offer } = item
    return {
      key: offer.agentId,
      agentId: offer.agentId,
      name: offer.name,
      versions: versionsText(offer),
    }
  }
  if (item.kind === 'browser-extension') {
    return {
      key: 'browser-extension',
      kind: 'browser-extension',
      agentId: null,
      name: i18n.t('updates:browserExtension.name'),
      versions: item.offer.versionsText,
    }
  }
  const { notice } = item
  const from = notice.kind === 'updated' ? notice.from : current
  return {
    key: 'kettu',
    agentId: null,
    name: 'Kettu',
    versions: from ? `${from} → ${notice.version}` : notice.version,
  }
}

function batchVersions(item: BatchItem): string {
  return item.from ? `${item.from} → ${item.to}` : item.to
}

function batchEntry(item: BatchItem): StackEntry {
  return {
    key: item.agentId,
    agentId: item.agentId,
    name: item.name,
    versions: batchVersions(item),
    updated: item.state === 'updated',
  }
}

const BADGES = {
  updated: { icon: Tick02Icon, fill: 'bg-success' },
  failed: { icon: Cancel01Icon, fill: 'bg-danger' },
  waiting: { icon: Clock01Icon, fill: 'bg-warning' },
} as const

/** How an update stands, at the corner of its mark. */
function MarkBadge({ state, className }: { state: keyof typeof BADGES; className: string }) {
  const { icon, fill } = BADGES[state]
  return (
    <span
      aria-hidden
      className={cn(
        'absolute grid size-2.75 place-items-center rounded-full text-(--on-fill) shadow-[0_0_0_1.5px_var(--shell-card)]',
        fill,
        className,
      )}
    >
      <Glyph icon={icon} size={8} />
    </span>
  )
}

/** The mark of the update a card is about, with its badge once it has one. */
function SubjectMark({ agentId, state }: { agentId: AgentId | null; state: BatchState }) {
  return (
    <span className="relative flex shrink-0">
      <UpdateMark agentId={agentId} size={MARK} />
      {(state === 'updated' || state === 'failed' || state === 'waiting') && (
        <MarkBadge state={state} className="-right-0.75 -bottom-0.75" />
      )}
    </span>
  )
}

/**
 * The marks stacked, the first on top, each on a disc of the card's color so an overlap cuts a
 * round edge. Hovering the card fans them out, those behind "+N" too.
 */
function UpdateStack({ entries, onOpen }: { entries: StackEntry[]; onOpen?: () => void }) {
  const hidden = entries.length > STACK ? entries.length - (STACK - 1) : 0
  return (
    <span
      className="relative flex shrink-0 items-center"
      style={{ '--disc': `${MARK + 4}px` } as CSSProperties}
    >
      {entries.map((entry, index) => {
        const folded = hidden > 0 && index >= STACK - 1
        return (
          <Tooltip key={entry.key}>
            <TooltipTrigger
              delay={150}
              onClick={onOpen}
              style={{ zIndex: entries.length - index }}
              render={
                <span
                  className={cn(
                    'relative grid h-(--disc) shrink-0 place-items-center rounded-full bg-(--shell-card) motion-safe:transition-[margin-left,width,opacity,translate] motion-safe:duration-(--duration-slow) motion-safe:ease-standard',
                    folded
                      ? 'w-0 overflow-hidden opacity-0 group-hover/card:ml-0.75 group-focus-within/card:ml-0.75 group-hover/card:w-(--disc) group-focus-within/card:w-(--disc) group-hover/card:overflow-visible group-focus-within/card:overflow-visible group-hover/card:opacity-100 group-focus-within/card:opacity-100'
                      : cn(
                          'w-(--disc)',
                          index > 0 &&
                            '-ml-2.25 group-hover/card:ml-0.75 group-focus-within/card:ml-0.75',
                        ),
                    'motion-safe:group-hover/card:hover:-translate-y-px',
                  )}
                />
              }
            >
              {entry.kind === 'browser-extension' ? (
                <BrowserExtensionMark size={MARK} round />
              ) : (
                <UpdateMark agentId={entry.agentId} size={MARK} />
              )}
              {entry.updated && <MarkBadge state="updated" className="-right-0.25 -bottom-0.25" />}
            </TooltipTrigger>
            {/* Clear of the card's top edge, as the marks sit 12 px into it. */}
            <TooltipContent sideOffset={16} className="gap-1">
              {entry.name}
              <span className="opacity-65">{entry.versions}</span>
            </TooltipContent>
          </Tooltip>
        )
      })}
      {hidden > 0 && (
        <span className="ml-0.75 max-w-6 overflow-hidden text-caption font-semibold text-(--shell-muted) tabular motion-safe:transition-[max-width,margin-left,opacity] motion-safe:duration-(--duration-slow) motion-safe:ease-standard group-hover/card:ml-0 group-focus-within/card:ml-0 group-hover/card:max-w-0 group-focus-within/card:max-w-0 group-hover/card:opacity-0 group-focus-within/card:opacity-0">
          +{hidden}
        </span>
      )}
    </span>
  )
}

interface FrameProps {
  ref?: Ref<HTMLDivElement>
  label: string
  icon: ReactNode
  title: ReactNode
  note: ReactNode
  /** Quiet words at the row's end, such as how far a batch has come. */
  aside?: ReactNode
  action?: ReactNode
  below?: ReactNode
  /** Behind the content, filling the card, such as the water of an update installing. */
  fill?: ReactNode
  /** Runs from anywhere on the card: its one action, or opening the list. */
  hit?: ReactNode
  failed?: boolean
  open?: boolean
  /** The words give way while a hovered stack fans out past three marks. */
  fades?: boolean
  onClose?: () => void
  closeLabel?: string
}

/** The update card's frame: a raised card over the account row, closed with ⌫ while focused. */
function CardFrame({
  ref,
  label,
  icon,
  title,
  note,
  aside,
  action,
  below,
  fill,
  hit,
  failed,
  open,
  fades,
  onClose,
  closeLabel,
}: FrameProps) {
  const { t } = useTranslation('updates')
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!onClose || (event.key !== 'Backspace' && event.key !== 'Delete')) return
    if (event.metaKey || event.ctrlKey || event.altKey) return
    // Keys bubble out of a popover's portal too, such as the log's; only the card's own count.
    if (!event.currentTarget.contains(event.target as Node)) return
    event.preventDefault()
    onClose()
  }
  return (
    <div
      ref={ref}
      role="group"
      aria-label={label}
      data-update-card=""
      onKeyDown={onKeyDown}
      className={cn(
        'group/card relative rounded-xl bg-(--shell-card) transition-shadow duration-(--duration-fast) motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:animation-duration-(--duration-slow)',
        failed
          ? 'shadow-(--card-failed)'
          : open
            ? 'shadow-(--shell-card-shadow-hover)'
            : 'shadow-(--shell-card-shadow) hover:shadow-(--shell-card-shadow-hover)',
      )}
    >
      {fill}
      {hit}
      <div className="pointer-events-none relative flex min-h-11 items-center gap-2.5 py-2 pr-2 pl-2.5">
        <span className="pointer-events-auto relative flex shrink-0">{icon}</span>
        <span
          className={cn(
            'flex min-w-0 flex-1 flex-col',
            fades &&
              'motion-safe:transition-opacity motion-safe:duration-(--duration-fast) group-focus-within/card:opacity-0 group-hover/card:opacity-0',
          )}
        >
          <span className="truncate text-control font-medium text-(--shell-ink)">{title}</span>
          <span className="truncate text-small text-(--shell-muted)">{note}</span>
        </span>
        {aside && <span className="shrink-0 text-small text-(--shell-muted) tabular">{aside}</span>}
        {action && <span className="pointer-events-auto relative flex shrink-0">{action}</span>}
        {onClose && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={closeLabel ?? t('close')}
                  onClick={(event) => {
                    event.stopPropagation()
                    onClose()
                  }}
                  className="pointer-events-auto relative z-10 -mr-0.5 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-(--shell-faint) transition-colors duration-(--duration-fast) hover:bg-(--shell-hover) hover:text-(--shell-ink) focus-visible:focus-ring"
                />
              }
            >
              <Glyph icon={Cancel01Icon} size={13} />
            </TooltipTrigger>
            <TooltipContent>{closeLabel ?? t('close')}</TooltipContent>
          </Tooltip>
        )}
      </div>
      {below && <div className="relative px-2.5 pb-2.25">{below}</div>}
    </div>
  )
}

/** The button under the card's content that runs its action from anywhere on it. */
function hitButton(label: string, onClick?: () => void): ReactNode {
  return (
    <button
      type="button"
      aria-label={label}
      tabIndex={-1}
      onClick={onClick}
      className="absolute inset-0 rounded-xl outline-none"
    />
  )
}

/** Hides what the card offers until something newer; Settings keeps a dot until it is opened. */
function closeItems(items: readonly UpdateItem[]): void {
  let pending = false
  for (const item of items) {
    if (item.kind === 'harness') {
      skipHarnessUpdates([item.offer.agentId])
      pending = true
    } else if (item.kind === 'browser-extension') {
      void dismissBrowserExtensionUpdate(item.offer.version)
      dismissFleetTasks([item.offer.dismissId], { markDot: true })
      pending = true
    } else if (item.notice.kind === 'updated') {
      dismissUpdatedNotice()
    } else {
      void window.kettu.updates.dismiss()
      pending = true
    }
  }
  if (pending) setSettingsDot(true)
}

/** The sidebar's one update card, for Kettu and the harnesses; it never stacks a second. */
export function UpdateCardView({
  card,
  items,
  batch,
}: {
  card: UpdateCard
  items: UpdateItem[]
  batch: BatchItem[]
}) {
  const label = updateCardLabel(card)
  const settled = card.kind === 'done' || (card.kind === 'one' && card.updated > 0)
  useEffect(() => {
    if (!settled) return
    const timer = setTimeout(endHarnessBatch, SETTLED_MS)
    return () => clearTimeout(timer)
  }, [settled])
  let content: ReactNode
  switch (card.kind) {
    case 'installing':
      content = <InstallingCard card={card} items={items} batch={batch} label={label} />
      break
    case 'batch':
      content = <BatchCard card={card} items={items} batch={batch} label={label} />
      break
    case 'failed':
      content = <FailedCard failure={card.failure} updated={card.updated} label={label} />
      break
    case 'waiting':
      content = <WaitingCard item={card.item} batch={card.batch} label={label} />
      break
    case 'one':
      content =
        card.item.kind === 'app' ? (
          <AppCard notice={card.item.notice} updated={card.updated} label={label} />
        ) : card.item.kind === 'browser-extension' ? (
          <BrowserExtensionCard item={card.item} label={label} />
        ) : (
          <HarnessCard item={card.item} label={label} />
        )
      break
    case 'several':
      content = <SeveralCard shown={card.items} items={items} batch={batch} label={label} />
      break
    case 'done':
      content = <DoneCard items={card.items} label={label} />
      break
  }
  return (
    <ProtectedSurface surface="update" elevated={card.kind !== 'done'}>
      {content}
    </ProtectedSurface>
  )
}

/** "2 harnesses updated" under the card that follows a batch. */
function UpdatedLine({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-1 text-caption text-tertiary">
      <Glyph icon={Tick02Icon} size={12} className="text-success" />
      <span className="truncate">{text}</span>
    </div>
  )
}

function AppCard({
  notice,
  updated,
  label,
}: {
  notice: AppUpdateNotice
  updated: number
  label: string
}) {
  const { t } = useTranslation('updates')
  const text = appUpdateText(notice)
  const canSkip = useUpdatesStore((s) => skippableVersion(s.status) !== null)
  const hit = () => runAppAction(text.action, notice)
  return (
    <CardFrame
      label={label}
      icon={<UpdateMark agentId={null} size={ONE_MARK} />}
      title={
        notice.beta ? (
          <span className="inline-flex max-w-full items-center gap-1.5">
            <span className="truncate">{text.title}</span>
            <BetaMiniPill />
          </span>
        ) : (
          text.title
        )
      }
      note={<span title={text.note}>{text.note}</span>}
      action={<AppAction notice={notice} />}
      below={
        (updated > 0 || canSkip) && (
          <div className="flex items-center gap-2">
            {updated > 0 && <UpdatedLine text={t('batch.updated', { count: updated })} />}
            {canSkip && (
              <button
                type="button"
                onClick={() => void skipVersionOn([null])}
                className="ml-7.5 cursor-pointer rounded-sm border-0 bg-transparent p-0 text-small text-(--shell-muted) transition-colors duration-(--duration-fast) hover:text-(--shell-ink) focus-visible:focus-ring"
              >
                {t('version.skip')}
              </button>
            )}
          </div>
        )
      }
      hit={hitButton(text.actionLabel, hit)}
      onClose={() => closeItems([{ kind: 'app', notice }])}
    />
  )
}

function HarnessCard({ item, label }: { item: HarnessItem; label: string }) {
  const { t } = useTranslation('updates')
  const text = harnessOfferText(item)
  const update = () => void requestHarnessUpdates([item.offer.agentId])
  return (
    <CardFrame
      label={label}
      icon={<UpdateMark agentId={item.offer.agentId} size={ONE_MARK} />}
      title={text.title}
      note={<span title={item.offer.command ?? undefined}>{text.note}</span>}
      action={
        <CardButton primary onClick={update}>
          {t('harness.update')}
        </CardButton>
      }
      hit={hitButton(t('harness.update'), update)}
      onClose={() => closeItems([item])}
      closeLabel={t('harness.skipVersion')}
    />
  )
}

function BrowserExtensionCard({ item, label }: { item: BrowserExtensionItem; label: string }) {
  const { t } = useTranslation('updates')
  const { offer } = item
  const openDialog = () => openBrowserExtensionUpdateDialog(offer.primaryTarget)
  const dismiss = () => {
    const snapshot = dismissFleetTasks([offer.dismissId], { markDot: true })
    void dismissBrowserExtensionUpdate(offer.version)
    undoToast(
      {
        title: t('browserExtension.dismissedToast', { version: offer.version }),
        description: t('browserExtension.dismissedToastDesc'),
      },
      {
        label: t('review.undo'),
        onClick: () => {
          restoreFleetDismissed(snapshot)
          void dismissBrowserExtensionUpdate(null)
        },
      },
      { id: 'browser-extension-update-dismissed', duration: 3500 },
    )
  }
  return (
    <CardFrame
      label={label}
      icon={<BrowserExtensionMark size={ONE_MARK} />}
      title={t('browserExtension.cardTitle', { version: offer.version })}
      note={t('browserExtension.cardNote', { versions: offer.versionsText })}
      action={
        <CardButton primary onClick={openDialog}>
          {t('app.update')}
        </CardButton>
      }
      hit={hitButton(t('app.update'), openDialog)}
      onClose={dismiss}
      closeLabel={t('browserExtension.skipVersion')}
    />
  )
}

/** The button under the card's content that opens the list beside it. */
function listHit(label: string): ReactNode {
  return (
    <PopoverTrigger
      render={
        <button
          type="button"
          tabIndex={-1}
          aria-label={label}
          className="absolute inset-0 rounded-xl outline-none"
        />
      }
    />
  )
}

/** Two tiers: what the updates are over a full-width Update all; the rest of the card lists them. */
function SeveralCard({
  shown,
  items,
  batch,
  label,
}: {
  shown: UpdateItem[]
  items: UpdateItem[]
  batch: BatchItem[]
  label: string
}) {
  const { t } = useTranslation('updates')
  const current = useUpdatesStore((s) => s.status?.current)
  const [open, setOpen] = useState(false)
  const card = useRef<HTMLDivElement>(null)
  useEffect(() => registerUpdateListSurface(() => setOpen(true)), [])
  const harnesses = shown.flatMap((item) =>
    item.kind === 'harness' && !item.skipped ? [item.offer.agentId] : [],
  )
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <CardFrame
        ref={card}
        label={label}
        open={open}
        icon={
          <UpdateStack
            entries={shown.map((item) => itemEntry(item, current))}
            onOpen={() => setOpen(true)}
          />
        }
        fades={shown.length > STACK}
        title={t('several.title', { count: shown.length })}
        note={severalNote(shown)}
        hit={listHit(t('several.details'))}
        action={
          <PopoverTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={t('several.details')}
                className="text-(--shell-faint) hover:text-(--shell-ink)"
              />
            }
          >
            <Glyph icon={ArrowRight01Icon} size={14} />
          </PopoverTrigger>
        }
        below={
          harnesses.length > 0 && (
            <Button
              size="sm"
              onClick={() => void requestHarnessUpdates(harnesses)}
              className="w-full rounded-lg"
            >
              {t('several.updateAll')}
            </Button>
          )
        }
        onClose={() => closeItems(shown)}
        closeLabel={t('several.skip')}
      />
      <ReviewPopover anchor={card} items={items} batch={batch} />
    </Popover>
  )
}

/** The review list beside the card, inside the card's Popover. */
function ReviewPopover({
  anchor,
  items,
  batch,
}: {
  anchor: RefObject<HTMLDivElement | null>
  items: UpdateItem[]
  batch: BatchItem[]
}) {
  return (
    <PopoverContent
      anchor={anchor}
      side="right"
      align="end"
      sideOffset={BESIDE_SIDEBAR}
      className="w-92.5 max-w-[calc(100vw-2rem)] gap-0 overflow-hidden p-0"
    >
      <UpdateReview items={items} batch={batch} />
    </PopoverContent>
  )
}

/** How many of the batch have ended, however each did; the water never goes back. */
function endedCount(items: BatchItem[]): number {
  return items.filter((item) => item.state !== 'queued' && item.state !== 'installing').length
}

function updatedCount(items: BatchItem[]): number {
  return items.filter((item) => item.state === 'updated').length
}

/**
 * Water filling the card as updates install. A finished step settles at its share, a running
 * step creeps toward most of its slot until it really ends, and a download glides with its
 * percent. Only the level's transform and the wave layers move.
 */
function UpdateWater({
  level,
  rise = 0,
  stream = false,
  drain = false,
  label,
  value,
  max,
}: {
  /** The share done, 0 to 1. */
  level: number
  /** The share the running step creeps into, 0 to 1; 0 while nothing runs. */
  rise?: number
  /** The level is a download's percent, reported about once a second. */
  stream?: boolean
  /** Fades the water out a moment after it shows. */
  drain?: boolean
  label: string
  /** What assistive tech reads: a count of `max`, a percent, or null when unknown. */
  value: number | null
  max?: number
}) {
  const step = `${level}:${rise}`
  const [rising, setRising] = useState<string | null>(null)
  useEffect(() => {
    if (rise <= 0 || prefersReducedMotion()) return
    const timer = setTimeout(() => setRising(step), WATER_SETTLE_MS)
    return () => clearTimeout(timer)
  }, [rise, step])
  const creeping = rising === step
  const shown = creeping ? level + rise * WATER_RISE_CAP : level
  const motion = creeping ? WATER_RISE : stream ? WATER_STREAM : WATER_STEP
  return (
    <ProgressPrimitive.Root
      value={value}
      max={max}
      aria-label={label}
      data-drain={drain ? '' : undefined}
      className="kettu-update-water pointer-events-none absolute inset-0 overflow-hidden rounded-xl"
    >
      <WaveFill
        percent={shown * 100}
        width={WATER_WIDTH}
        settleMs={WATER_SETTLE_MS}
        style={
          {
            '--wave-level-duration': motion.duration,
            '--wave-level-ease': motion.ease,
          } as CSSProperties
        }
      />
    </ProgressPrimitive.Root>
  )
}

/** The newest step a run printed, without its marker; a line that is only a bar is no step. */
function lastStep(output: readonly string[] | undefined): string | null {
  if (!output) return null
  for (let i = output.length - 1; i >= 0; i--) {
    const line = output[i]!.trim()
    if (line && !BAR_ONLY.test(line)) return line.replace(STEP_MARKER, '')
  }
  return null
}

/** A run's newest step, each held long enough to read; when several come at once the last wins. */
function useHeldStep(output: readonly string[] | undefined): string | null {
  const latest = lastStep(output)
  const [shown, setShown] = useState(latest)
  const shownAt = useRef(0)
  useEffect(() => {
    if (latest === shown) return
    const wait = Math.max(0, shownAt.current + STEP_HOLD_MS - performance.now())
    const timer = setTimeout(() => {
      shownAt.current = performance.now()
      setShown(latest)
    }, wait)
    return () => clearTimeout(timer)
  }, [latest, shown])
  return shown
}

/** The note's words, fading in as each step replaces the last. */
function StepNote({ text, title }: { text: string; title?: string }) {
  return (
    <span
      key={text}
      title={title}
      className="motion-safe:animate-in motion-safe:fade-in motion-safe:animation-duration-(--duration-md)"
    >
      {text}
    </span>
  )
}

/** A batch installing: the update it is on, the batch's water behind it. */
function BatchCard({
  card,
  items,
  batch,
  label,
}: {
  card: Extract<UpdateCard, { kind: 'batch' }>
  items: UpdateItem[]
  batch: BatchItem[]
  label: string
}) {
  const { t } = useTranslation('updates')
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => registerUpdateListSurface(() => setOpen(true)), [])
  const subject =
    card.items.find((item) => item.state === 'installing') ??
    card.items.find((item) => item.state === 'queued')!
  const run = card.run?.agentId === subject.agentId ? card.run : null
  const step = useHeldStep(run?.output)
  const note = step ?? run?.command ?? batchVersions(subject)
  const total = card.items.length
  const updated = updatedCount(card.items)
  const waiting = card.items.find((item) => item.state === 'waiting')
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <CardFrame
        ref={ref}
        label={label}
        open={open}
        fill={
          <UpdateWater
            level={endedCount(card.items) / total}
            rise={subject.state === 'installing' ? 1 / total : 0}
            label={t('harness.progress')}
            value={updated}
            max={total}
          />
        }
        hit={listHit(t('several.details'))}
        icon={<SubjectMark agentId={subject.agentId} state={subject.state} />}
        title={label}
        note={<StepNote text={note} title={run?.command} />}
        aside={total > 1 && t('batch.of', { done: updated, total })}
        below={
          waiting && (
            <div className="truncate text-[calc(11px*var(--ui-scale))] leading-3.5 text-warning">
              {t('batch.waits', { name: waiting.name })}
            </div>
          )
        }
        onClose={stopHarnessBatch}
        closeLabel={t('harness.stop')}
      />
      <ReviewPopover anchor={ref} items={items} batch={batch} />
    </Popover>
  )
}

function WaitingCard({
  item,
  batch,
  label,
}: {
  item: HarnessItem
  batch: BatchItem[]
  label: string
}) {
  const { t } = useTranslation('updates')
  const [asking, setAsking] = useState(false)
  const { offer } = item
  return (
    <>
      <CardFrame
        label={label}
        fill={
          batch.length > 1 && (
            <UpdateWater
              level={endedCount(batch) / batch.length}
              label={t('harness.progress')}
              value={updatedCount(batch)}
              max={batch.length}
            />
          )
        }
        icon={<SubjectMark agentId={offer.agentId} state="waiting" />}
        title={label}
        note={
          item.running === 1
            ? t('harness.waitingNoteSingle')
            : t('harness.waitingNote', { count: item.running })
        }
        action={
          <CardButton quiet onClick={() => setAsking(true)}>
            {t('harness.now')}
          </CardButton>
        }
        onClose={() => forgetHarnessUpdate(offer.agentId)}
        closeLabel={t('harness.dontWait')}
      />
      <UpdateNowDialog
        agentId={offer.agentId}
        name={offer.name}
        open={asking}
        onOpenChange={setAsking}
      />
    </>
  )
}

/** Kettu's own download, or a harness update started outside the card. */
function InstallingCard({
  card,
  items,
  batch,
  label,
}: {
  card: Extract<UpdateCard, { kind: 'installing' }>
  /** The other updates, which the card opens the list of so each can still act on its own. */
  items: UpdateItem[]
  batch: BatchItem[]
  label: string
}) {
  const { t } = useTranslation('updates')
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const hasList = items.length > 0
  useEffect(() => {
    if (!hasList) return
    return registerUpdateListSurface(() => setOpen(true))
  }, [hasList])
  const { run, percent } = card
  const app = run.kind === 'app' ? appUpdateText(run.notice) : null
  const harness = run.kind === 'harness' ? run.run : null
  const step = useHeldStep(harness?.output)
  const note = app?.note ?? step ?? harness?.command ?? ''
  const close =
    run.kind === 'harness'
      ? () => stopHarnessUpdate(run.run.agentId)
      : run.notice.kind === 'downloading'
        ? () => void window.kettu.updates.cancel()
        : undefined
  const frame = (
    <CardFrame
      ref={ref}
      label={label}
      open={open}
      fill={
        <UpdateWater
          level={percent === null ? 0 : percent / 100}
          rise={percent === null ? 1 : 0}
          stream={percent !== null}
          label={app ? t('app.installing') : t('harness.progress')}
          value={percent}
        />
      }
      hit={
        items.length > 0 && (
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={t('several.details')}
                className="absolute inset-0 rounded-xl outline-none focus-visible:focus-ring"
              />
            }
          />
        )
      }
      icon={
        harness ? (
          <SubjectMark agentId={harness.agentId} state="installing" />
        ) : (
          <UpdateMark agentId={null} size={ONE_MARK} />
        )
      }
      title={
        run.kind === 'app' && run.notice.beta ? (
          <span className="inline-flex max-w-full items-center gap-1.5">
            <span className="truncate">{label}</span>
            <BetaMiniPill />
          </span>
        ) : (
          label
        )
      }
      note={<StepNote text={note} title={harness?.command} />}
      aside={
        percent !== null ? `${percent}%` : card.more > 0 && t('harness.more', { count: card.more })
      }
      onClose={close}
      closeLabel={run.kind === 'harness' ? t('harness.stop') : t('app.cancel')}
    />
  )
  if (items.length === 0) return frame
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {frame}
      <ReviewPopover anchor={ref} items={items} batch={batch} />
    </Popover>
  )
}

function FailedCard({
  failure,
  updated,
  label,
}: {
  failure: HarnessFailure
  updated: number
  label: string
}) {
  const { t } = useTranslation('updates')
  const retry = () => retryHarnessUpdate(failure.agentId, failure.retry)
  const card = useRef<HTMLDivElement>(null)
  return (
    <CardFrame
      ref={card}
      failed
      label={label}
      icon={<SubjectMark agentId={failure.agentId} state="failed" />}
      title={label}
      note={<span title={failure.error}>{failure.error}</span>}
      action={
        <CardButton primary onClick={retry}>
          {failure.network ? i18n.t('settings:agents.task.tryAgain') : t('harness.retry')}
        </CardButton>
      }
      below={
        <>
          <div className="text-caption text-tertiary">
            <UpdateLog failure={failure} anchor={card} /> ·{' '}
            <button
              type="button"
              onClick={() => openHarnessSettings(failure.harnessId)}
              className="rounded-xs text-secondary underline decoration-border-strong underline-offset-2 outline-none hover:text-primary hover:decoration-current focus-visible:focus-ring"
            >
              {t('harness.otherWay')}
            </button>
            {failure.network && (
              <>
                {' '}
                ·{' '}
                <button
                  type="button"
                  onClick={() => openProxySettings(null)}
                  className="rounded-xs text-secondary underline decoration-border-strong underline-offset-2 outline-none hover:text-primary hover:decoration-current focus-visible:focus-ring"
                >
                  {i18n.t('settings:agents.task.proxySettings')}
                </button>
              </>
            )}
          </div>
          {updated > 0 && (
            <div className="mt-1">
              <UpdatedLine text={t('batch.othersUpdated', { count: updated })} />
            </div>
          )}
        </>
      }
      onClose={() => closeHarnessFailure(failure.agentId)}
    />
  )
}

/** Every update of the batch installed: said for a moment, or until clicked. */
function DoneCard({ items, label }: { items: BatchItem[]; label: string }) {
  const { t } = useTranslation('updates')
  return (
    <CardFrame
      label={label}
      fill={<UpdateWater level={1} drain label={label} value={items.length} max={items.length} />}
      icon={<UpdateStack entries={items.map(batchEntry)} />}
      fades={items.length > STACK}
      title={label}
      note={items
        .map((item) => `${item.name} ${item.to}`)
        .join(i18n.t('sidebar:footer.listSeparator'))}
      hit={hitButton(t('close'), endHarnessBatch)}
    />
  )
}

/** The failed update's command and the last lines it printed. */
function UpdateLog({
  failure,
  anchor,
}: {
  failure: HarnessFailure
  anchor: RefObject<HTMLDivElement | null>
}) {
  const { t } = useTranslation('updates')
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="rounded-xs text-secondary underline decoration-border-strong underline-offset-2 outline-none hover:text-primary hover:decoration-current focus-visible:focus-ring"
          />
        }
      >
        {t('harness.viewLog')}
      </PopoverTrigger>
      <PopoverContent
        anchor={anchor}
        side="right"
        align="end"
        sideOffset={BESIDE_SIDEBAR}
        className="w-100 max-w-[calc(100vw-2rem)] gap-2 p-3"
      >
        <PopoverTitle className="text-control font-semibold">
          {t('harness.logTitle', { name: failure.name })}
        </PopoverTitle>
        {failure.command && <CommandLine command={failure.command} />}
        {failure.output.length > 0 ? (
          <pre className="max-h-48 overflow-auto rounded-lg bg-code-block p-2 font-mono text-code leading-4.5 whitespace-pre-wrap text-secondary">
            {failure.output.join('\n')}
          </pre>
        ) : (
          <p className="text-caption text-tertiary">{t('harness.noLog')}</p>
        )}
        <p className="text-caption break-words text-danger">{failure.error}</p>
      </PopoverContent>
    </Popover>
  )
}
