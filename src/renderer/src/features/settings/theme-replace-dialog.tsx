import { useTranslation } from 'react-i18next'
import type { ThemeInstallResult } from '@shared/themes'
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

export type Conflict = Extract<ThemeInstallResult, { status: 'conflict' }>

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
    <AlertDialog protected surface="install" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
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
