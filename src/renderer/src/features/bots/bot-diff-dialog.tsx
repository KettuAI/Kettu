import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useTranslation } from 'react-i18next'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { closeBotDiffPreview, useBotPanelStore } from '@renderer/stores/bot-panel'

const DiffPreview = lazyPart(() =>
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
      <DialogContent size="viewer" showCloseButton className="kbp-diff-dialog">
        <DialogHeader>
          <DialogTitle className="truncate font-mono">{target.tab.path}</DialogTitle>
          <DialogDescription>{t('openTarget.diffReadOnly')}</DialogDescription>
        </DialogHeader>
        <div className="kp-pane kbp-diff-dialog__body">
          <PartBoundary fallback={<div className="min-h-0 flex-1" />}>
            <DiffPreview
              key={target.tab.id}
              projectPath={target.projectPath}
              tab={target.tab}
              readOnly
            />
          </PartBoundary>
        </div>
      </DialogContent>
    </Dialog>
  )
}
