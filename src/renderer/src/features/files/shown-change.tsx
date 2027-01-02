import { GitCompareIcon, MessageAdd01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { resolveOpenFileTarget } from '@shared/files'
import { PaneTitleContext, UNDER_TITLE } from '@renderer/features/shell/pane-title'
import { PaneContext, PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { FILES_TIGHT, useNarrowerThan } from '@renderer/features/tab-window/title-room'
import { diffTab, type DiffTarget } from '@renderer/stores/files'
import type { FileDocTab } from '@renderer/stores/view'
import { DiffPreview } from './diff-preview'
import { FileMore } from './file-more'
import { mentionFileTab } from './file-tab'
import { useFreshChange } from './fresh-change'
import { useComposerTarget } from './mention-lines'

/** What changed in the open file, in the file's place: in the files' own window, which has no tabs. */
export function ShownChange({
  projectPath,
  panel,
  file,
  target,
  onLeave,
}: {
  projectPath: string
  panel: string
  file: FileDocTab
  target: DiffTarget
  onLeave: () => void
}) {
  const { t } = useTranslation('files')
  const composer = useComposerTarget(panel)
  const tight = useNarrowerThan(FILES_TIGHT)
  const mention = composer && !file.agent ? () => mentionFileTab(composer, projectPath, file) : null
  const tab = diffTab(target)
  useFreshChange(projectPath, target)
  return (
    <>
      <PaneContext
        tools={
          <>
            <PanelButton label={t('preview.showChanges')} pressed onClick={onLeave}>
              <PaneIcon icon={GitCompareIcon} />
            </PanelButton>
            {mention && !tight && (
              <PanelButton label={t('preview.reference')} onClick={mention}>
                <PaneIcon icon={MessageAdd01Icon} />
              </PanelButton>
            )}
          </>
        }
      />
      <FileMore
        panel={panel}
        target={resolveOpenFileTarget(projectPath, {
          path: file.id,
          root: file.root,
          relativePath: file.filePath,
          agent: Boolean(file.agent),
        })}
        folded={{
          reference: mention && tight ? { label: t('preview.reference'), run: mention } : null,
        }}
      />
      <PaneTitleContext value={UNDER_TITLE}>
        <DiffPreview key={tab.id} projectPath={projectPath} panel={panel} tab={tab} />
      </PaneTitleContext>
    </>
  )
}
