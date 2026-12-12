import { Alert02Icon, ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ContrastIssue, ThemeInstallResult } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useThemesStore } from '@renderer/stores/themes'
import { openMarketplace } from '@renderer/stores/view'
import { CONFIRM } from './controls'
import { RowText } from './rows'

export type Conflict = Extract<ThemeInstallResult, { status: 'conflict' }>

// The pairs a low-contrast tooltip lists, the lowest first; the rest are counted.
const CONTRAST_SHOWN = 10

/** Truncates, never rounds up, as the contrast check does, so 4.49 never shows as 4.50. */
const formatRatio = (ratio: number) => (Math.floor(ratio * 100) / 100).toFixed(2)

/** Settings > Appearance row that shows the active theme and opens Marketplace > Installed > Themes. */
export function ThemeRow() {
  const { t } = useTranslation('settings')
  const { installed, chosen, failed } = useThemesStore((s) => s.state)
  const active = installed.find((item) => item.id === chosen)
  const currentName = failed ? 'Kettu' : (active?.theme.name ?? 'Kettu')

  return (
    <div className="ui-sg-row k-item">
      <button
        type="button"
        data-item-row="theme"
        aria-label={`${t('appearance.theme.name')}: ${currentName}`}
        onClick={() => openMarketplace({ tab: 'installed', subtab: 'themes', hostId: null })}
        className="k-hit"
      />
      <RowText
        name={t('appearance.theme.name')}
        description={
          failed
            ? t('appearance.theme.loadFailedShort', { id: failed.id })
            : t('appearance.theme.manageInMarketplace')
        }
      />
      <span className="k-end">
        {failed && (
          <span className="k-warn" aria-hidden>
            <Icon icon={Alert02Icon} size={14} />
          </span>
        )}
        <span className="text-[12.5px] text-(--text-secondary)">{currentName}</span>
        <span className="k-chevron">
          <Icon icon={ArrowRight01Icon} size={14} />
        </span>
      </span>
    </div>
  )
}

/** Asks before a theme takes the place of the installed one with its id. */
export function ReplaceDialog({
  conflict,
  open,
  onOpenChange,
  onReplace,
}: {
  conflict: Conflict | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onReplace: (token: string) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  return (
    <AlertDialog surface="install" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className={CONFIRM}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('appearance.theme.replaceTitle', { name: conflict?.installedName })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t('appearance.theme.replaceDescription', { name: conflict?.name })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              onOpenChange(false)
              if (conflict) onReplace(conflict.token)
            }}
          >
            {t('appearance.theme.replace')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** Amber contrast warning indicator with per-pair ratio breakdown in its tooltip. */
export function ContrastWarning({
  issues,
  className,
}: {
  issues: ContrastIssue[]
  className?: string
}) {
  const { t } = useTranslation('settings')
  const lowest = [...issues].sort((a, b) => a.ratio - b.ratio)
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={t('appearance.theme.lowContrast')}
            className={className ?? 'inline-flex items-center text-(--warning)'}
          />
        }
      >
        <Icon icon={Alert02Icon} size={14} />
      </TooltipTrigger>
      <TooltipContent className="flex-col items-start gap-0.5">
        <span className="font-medium">{t('appearance.theme.lowContrast')}</span>
        {lowest.slice(0, CONTRAST_SHOWN).map((issue) => (
          <span key={`${issue.mode} ${issue.fg} ${issue.bg}`}>
            {t('appearance.theme.contrastPair', {
              mode: t(`appearance.colorMode.${issue.mode}`),
              fg: issue.fg,
              bg: issue.bg,
              ratio: formatRatio(issue.ratio),
            })}
          </span>
        ))}
        {lowest.length > CONTRAST_SHOWN && (
          <span>
            {t('appearance.theme.contrastMore', { count: lowest.length - CONTRAST_SHOWN })}
          </span>
        )}
      </TooltipContent>
    </Tooltip>
  )
}
