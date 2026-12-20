import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import { DialogOption } from '@renderer/components/ui/dialog-parts'
import { useUploadStore, type ReplaceAsk, type ReplaceChoice } from './upload'

/** Asks whether an upload replaces what has its name, for the side panel `panel`'s uploads. */
export function ReplacePrompt({ panel }: { panel: string }) {
  const { t } = useTranslation('files')
  const asking = useUploadStore((s) => s.asks.find((ask) => ask.panel === panel) ?? null)
  // The last question stays in the box while it fades; the box for the rest starts unticked.
  const [shown, setShown] = useState<ReplaceAsk | null>(asking)
  const [all, setAll] = useState(false)
  if (asking && asking !== shown) {
    setShown(asking)
    setAll(false)
  }
  const answer = (choice: ReplaceChoice) => asking?.answer(choice, all)
  const what = { name: shown?.name ?? '', place: shown?.place ?? '' }
  // Default focus lands on Skip so pressing Enter never overwrites a file unexpectedly; Esc stops.
  const skip = useRef<HTMLButtonElement>(null)
  return (
    <AlertDialog open={asking !== null} onOpenChange={(open) => !open && answer('stop')}>
      <AlertDialogContent initialFocus={skip}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {shown?.folder
              ? t('upload.mergeTitle', { name: what.name })
              : t('upload.replaceTitle', { name: what.name })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {shown?.folder ? t('upload.replaceFolder', what) : t('upload.replaceFile', what)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {!!shown?.rest && (
          <DialogOption checked={all} onCheckedChange={setAll} label={t('upload.forTheRest')} />
        )}
        {/* Stop apart on the left, away from the answers for this item. */}
        <AlertDialogFooter>
          <Button variant="outline" size="md" className="sm:mr-auto" onClick={() => answer('stop')}>
            {t('upload.stop')}
          </Button>
          <Button ref={skip} variant="outline" size="md" onClick={() => answer('skip')}>
            {t('upload.skip')}
          </Button>
          <AlertDialogAction onClick={() => answer('replace')}>
            {shown?.folder ? t('upload.merge') : t('upload.replace')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
