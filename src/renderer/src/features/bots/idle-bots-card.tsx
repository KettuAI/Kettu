// Sidebar footer card and batch review dialog for Bots with no work for 30 days and no entry on.
// Mirrors the sidebar update card pattern so both stack cleanly in the sidebar footer.

import { useState, type CSSProperties, type KeyboardEvent } from 'react'
import { ArrowRight01Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotView } from '@shared/bots'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { DialogLedger, DialogNote } from '@renderer/components/ui/dialog-parts'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { pageGlide } from '@renderer/lib/page-glide'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { BotAvatar } from './bot-avatar'
import { formatIdleBotSubline } from './bot-provenance'

const glideIdleBots = pageGlide('label')

const STACK = 3
const AVATAR_SIZE = 22

/** Stacked Bot avatars that fan out on card hover/focus, matching UpdateStack. */
function IdleAvatarStack({ bots, onOpen }: { bots: readonly BotView[]; onOpen: () => void }) {
  const hidden = bots.length > STACK ? bots.length - (STACK - 1) : 0
  return (
    <span
      className="relative flex shrink-0 items-center"
      style={{ '--disc': `${AVATAR_SIZE + 4}px` } as CSSProperties}
    >
      {bots.map((bot, index) => {
        const folded = hidden > 0 && index >= STACK - 1
        return (
          <Tooltip key={bot.id}>
            <TooltipTrigger
              delay={150}
              onClick={onOpen}
              style={{ zIndex: bots.length - index }}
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
              <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={AVATAR_SIZE} />
            </TooltipTrigger>
            <TooltipContent sideOffset={16}>{bot.name}</TooltipContent>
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

/** Sidebar footer card alerting the user to Bots idle for 30 days with no entry on. */
export function IdleBotsCard({ bots }: { bots: readonly BotView[] }) {
  const { t } = useTranslation('bots')
  const dismissIdle = useBotsStore((s) => s.dismissIdle)
  const [open, setOpen] = useState(false)

  if (bots.length === 0) return null

  const title = t('idle.cardTitle', { count: bots.length })
  const note = t('idle.cardNote')
  const dismissAll = () => {
    void dismissIdle(bots.map((b) => b.id))
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Backspace' && event.key !== 'Delete') return
    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (!event.currentTarget.contains(event.target as Node)) return
    event.preventDefault()
    dismissAll()
  }

  return (
    <>
      <div
        role="group"
        aria-label={title}
        data-idle-bots-card=""
        onKeyDown={onKeyDown}
        className={cn(
          'group/card relative rounded-xl bg-(--shell-card) transition-shadow duration-(--duration-fast) motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:animation-duration-(--duration-slow)',
          open
            ? 'shadow-(--shell-card-shadow-hover)'
            : 'shadow-(--shell-card-shadow) hover:shadow-(--shell-card-shadow-hover)',
        )}
      >
        <button
          type="button"
          tabIndex={-1}
          aria-label={t('idle.reviewAria')}
          onClick={() => setOpen(true)}
          className="absolute inset-0 rounded-xl outline-none"
        />
        <div className="pointer-events-none relative flex min-h-11 items-center gap-2.5 py-2 pr-2 pl-2.5">
          <span className="pointer-events-auto relative flex shrink-0">
            <IdleAvatarStack bots={bots} onOpen={() => setOpen(true)} />
          </span>
          <span
            className={cn(
              'flex min-w-0 flex-1 flex-col',
              bots.length > STACK &&
                'motion-safe:transition-opacity motion-safe:duration-(--duration-fast) group-focus-within/card:opacity-0 group-hover/card:opacity-0',
            )}
          >
            <span className="truncate text-control font-medium text-(--shell-ink)">{title}</span>
            <span className="truncate text-small text-(--shell-muted)">{note}</span>
          </span>
          <span className="pointer-events-auto relative flex shrink-0">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t('idle.reviewAria')}
              onClick={() => setOpen(true)}
              className="text-(--shell-faint) hover:text-(--shell-ink)"
            >
              <Glyph icon={ArrowRight01Icon} size={14} />
            </Button>
          </span>
        </div>
        <div className="relative px-2.5 pb-2.25">
          <Button size="sm" onClick={() => setOpen(true)} className="w-full rounded-lg">
            {t('idle.review')}
          </Button>
        </div>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="outline"
                size="icon-xs"
                aria-label={t('idle.dismissCard')}
                onClick={dismissAll}
                className="absolute -top-1.5 -right-1.5 size-4.5 rounded-full text-(--shell-faint) opacity-0 transition-opacity duration-(--duration-fast) group-focus-within/card:opacity-100 group-hover/card:opacity-100 hover:text-(--shell-ink) focus-visible:opacity-100 no-hover:opacity-100 [&_svg:not([class*=size-])]:size-3"
              />
            }
          >
            <Glyph icon={Cancel01Icon} size={12} />
          </TooltipTrigger>
          <TooltipContent>{t('idle.dismissCard')}</TooltipContent>
        </Tooltip>
      </div>

      <IdleBotsReviewDialog open={open} onOpenChange={setOpen} bots={bots} />
    </>
  )
}

/** Batch review and delete dialog opened from the sidebar idle-Bots card. */
export function IdleBotsReviewDialog({
  open,
  onOpenChange,
  bots,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  bots: readonly BotView[]
}) {
  const { t, i18n } = useTranslation('bots')
  const allBots = useBotsStore((s) => s.byId)
  const removeBot = useBotsStore((s) => s.remove)
  const dismissIdle = useBotsStore((s) => s.dismissIdle)
  // Start with none ticked so the user explicitly chooses which idle Bots to delete.
  const [checked, setChecked] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)

  const selectedIds = bots.filter((b) => checked.has(b.id)).map((b) => b.id)
  const keptIds = bots.filter((b) => !checked.has(b.id)).map((b) => b.id)

  const handleOpenChange = (next: boolean) => {
    if (busy) return
    if (!next) setChecked(new Set())
    onOpenChange(next)
  }

  const toggle = (botId: string, nextChecked: boolean) => {
    setChecked((prev) => {
      const next = new Set(prev)
      if (nextChecked) next.add(botId)
      else next.delete(botId)
      return next
    })
  }

  const handleKeepAll = async () => {
    if (busy) return
    setBusy(true)
    try {
      await dismissIdle(bots.map((b) => b.id))
      setChecked(new Set())
      onOpenChange(false)
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async () => {
    if (busy || selectedIds.length === 0) return
    setBusy(true)
    try {
      const failures: string[] = []
      for (const id of selectedIds) {
        try {
          await removeBot(id)
        } catch (error) {
          failures.push(errorMessage(error))
        }
      }
      if (keptIds.length > 0) {
        await dismissIdle(keptIds)
      }
      if (failures.length > 0) {
        toast(failures[0]!, undefined, { tone: 'warning' })
      } else {
        setChecked(new Set())
        onOpenChange(false)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent showCloseButton>
        <DialogHeader>
          <DialogTitle>{t('idle.dialogTitle', { count: bots.length })}</DialogTitle>
          <DialogDescription>{t('idle.dialogDesc')}</DialogDescription>
        </DialogHeader>

        <DialogLedger
          rows={[
            {
              label: t('delete.goes'),
              tone: 'gone',
              items: [t('idle.ledgerGoesItem')],
            },
            {
              label: t('delete.stays'),
              items: [t('idle.ledgerStaysItem')],
            },
          ]}
        />

        <div
          ref={glideIdleBots}
          className="relative isolate max-h-60 overflow-y-auto [--glide-fill-bg:var(--bg-hover)]"
        >
          <div className="flex flex-col gap-1.5">
            {bots.map((bot) => {
              const isChecked = checked.has(bot.id)
              const subline = formatIdleBotSubline(bot, allBots, t, i18n.language)
              return (
                <label
                  key={bot.id}
                  className="flex cursor-pointer items-center gap-2.5 rounded-[8px] border border-border-soft bg-(--dialog-well) px-3 py-2 text-control transition-colors"
                >
                  <Checkbox
                    checked={isChecked}
                    disabled={busy}
                    onCheckedChange={(value) => toggle(bot.id, value === true)}
                  />
                  <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={24} />
                  <span className="grid min-w-0 flex-1">
                    <span className="truncate font-medium text-primary">{bot.name}</span>
                    <span className="truncate text-small text-tertiary" title={subline}>
                      {subline}
                    </span>
                  </span>
                </label>
              )
            })}
          </div>
        </div>

        <DialogNote tone="info">{t('idle.dialogNote')}</DialogNote>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="md"
            disabled={busy}
            onClick={() => void handleKeepAll()}
          >
            {t('idle.keepAll')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="md"
            disabled={busy || selectedIds.length === 0}
            onClick={() => void handleDelete()}
          >
            {busy ? t('idle.deleting') : t('idle.deleteSelected', { count: selectedIds.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
