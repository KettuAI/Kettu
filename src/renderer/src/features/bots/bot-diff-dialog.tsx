import { lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@renderer/components/ui/dialog'
import { closeBotDiffPreview, useBotPanelStore } from '@renderer/stores/bot-panel'

const DiffPreview = lazy(() =>
  import('@renderer/features/files/diff-preview').then((module) => ({
    default: module.DiffPreview,
  })),
)

/**
 * Lightweight read-only diff sheet for changes opened directly from a Bot chat when no matching
 * work session exists to host the full side-panel Git/Diff view (#4660).
 */
export function BotDiffDialog({ botId }: { botId: string }) {
  const { t } = useTranslation('bots')
  const target = useBotPanelStore((s) => (s.diffPreview?.botId === botId ? s.diffPreview : null))
  if (!target) return null
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeBotDiffPreview(botId)
      }}
    >
      <DialogContent className="kbp-diff-dialog sm:max-w-[min(92vw,960px)]">
        <DialogHeader className="kbp-diff-dialog__head">
          <DialogTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
            <span className="truncate font-mono">{target.tab.path}</span>
            <span className="shrink-0 text-xs font-normal text-tertiary">
              {t('openTarget.diffReadOnly')}
            </span>
          </DialogTitle>
        </DialogHeader>
        <div className="kp-pane kbp-diff-dialog__body">
          <Suspense fallback={<div className="min-h-0 flex-1" />}>
            <DiffPreview projectPath={target.projectPath} tab={target.tab} />
          </Suspense>
        </div>
      </DialogContent>
    </Dialog>
  )
}
