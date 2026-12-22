import { useState, type ReactNode } from 'react'
import { PuzzleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { harnessOf, type AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BrandFox } from '@renderer/components/brand'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { hostHarnessCounts, useSessionsStore } from '@renderer/stores/sessions'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import { appUpdateText, type AppUpdateNotice } from './app-updates'
import { updateFleetHarnessNow } from './harness-updates'
import { CARD_BUTTON, runAppAction } from './update-actions'

/** A harness's mark, or Kettu's fox for `null`, drawn bare at `size`, without a tile. */
export function UpdateMark({ agentId, size }: { agentId: AgentId | null; size: number }) {
  if (agentId === null) {
    return (
      <span aria-hidden style={{ width: size, height: size }} className="flex shrink-0">
        <BrandFox className="size-full" />
      </span>
    )
  }
  return <AgentMark agent={agentId} size={size} dot={null} />
}

/** Accent puzzle tile identifying the Kettu browser extension inside update cards and lists. */
export function BrowserExtensionMark({
  size = 20,
  round = false,
}: {
  size?: number
  round?: boolean
}) {
  const iconSize = Math.max(11, Math.round(size * 0.62))
  return (
    <span
      aria-hidden
      style={{ width: size, height: size }}
      className={cn(
        'grid shrink-0 place-items-center bg-(--primary-from) text-(--primary-foreground)',
        round ? 'rounded-full' : 'rounded-md',
      )}
    >
      <Glyph icon={PuzzleIcon} size={iconSize} />
    </span>
  )
}

/** A card's small button: its own action primary, a quiet one plain, others on the subtle fill. */
export function CardButton({
  primary,
  quiet,
  onClick,
  children,
}: {
  primary?: boolean
  quiet?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Button
      size="xs"
      variant={primary ? 'default' : quiet ? 'ghost' : 'secondary'}
      onClick={onClick}
      className={CARD_BUTTON}
    >
      {children}
    </Button>
  )
}

/** The app's action: Restart, Update, Download, and What's new all run in-app. */
export function AppAction({ notice }: { notice: AppUpdateNotice }) {
  const text = appUpdateText(notice)
  if (!text.action) return null
  return (
    <CardButton
      primary={text.action !== 'whats-new'}
      onClick={() => runAppAction(text.action, notice)}
    >
      {text.actionLabel}
    </CardButton>
  )
}

/** "Now" on an update that waits: stopping the harness's running sessions asks first. */
export function UpdateNowDialog({
  agentId,
  name,
  hostId = null,
  hostName = null,
  open,
  onOpenChange,
}: {
  agentId: AgentId
  name: string
  hostId?: string | null
  hostName?: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['updates', 'common'])
  const liveCount = useSessionsStore((s) =>
    open
      ? (hostHarnessCounts(s.byId, hostId).find((c) => c.harnessId === harnessOf(agentId))
          ?.running ?? 0)
      : 0,
  )
  const [lastCount, setLastCount] = useState(0)
  if (open && liveCount !== lastCount) setLastCount(liveCount)
  const count = open ? liveCount : lastCount
  const remoteHost = hostId !== null ? hostName?.trim() || hostId : null
  return (
    <AlertDialog protected surface="update" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {remoteHost
              ? count === 1
                ? t('harness.nowTitleHostSingle', { name, host: remoteHost })
                : t('harness.nowTitleHost', { name, count, host: remoteHost })
              : count === 1
                ? t('harness.nowTitleSingle', { name })
                : t('harness.nowTitle', { name, count })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {remoteHost
              ? t('harness.nowBodyHost', { name, host: remoteHost })
              : t('harness.nowBody', { name })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              onOpenChange(false)
              void updateFleetHarnessNow(hostId, agentId)
            }}
          >
            {t('harness.nowConfirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
