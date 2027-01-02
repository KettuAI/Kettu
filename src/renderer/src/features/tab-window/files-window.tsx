import { useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { tabFilePath } from '@renderer/features/files/file-tab'
import { nameOf } from '@renderer/features/files/paths'
import { FilesPanel } from '@renderer/features/shell/parts'
import { PreviewFloatingChatContext, usePreviewChatStore } from '@renderer/stores/preview-chat'
import { shownFileTab, useViewStore } from '@renderer/stores/view'
import { PaneWindow } from './pane-window'
import type { SessionTab } from './terminal-tab'
import { useWindowName } from './window-items'

const PreviewFloatingChat = lazyPart(() =>
  import('@renderer/features/files/preview-floating-chat').then((module) => ({
    default: module.PreviewFloatingChat,
  })),
)

/** A session's open files in a window of their own, with a bar to ask about them. */
export function FilesTabWindow(tab: SessionTab) {
  const { sessionId, projectPath } = tab
  const { t } = useTranslation('files')
  const shown = useViewStore((s) => shownFileTab(s, sessionId))
  const mode = usePreviewChatStore((s) => s.modeByPanel[sessionId] ?? 'collapsed')
  const chat = useMemo(() => ({ active: true, panel: sessionId, sessionId }), [sessionId])
  const pane = useRef<HTMLDivElement>(null)
  useWindowName(shown ? nameOf(tabFilePath(shown)) : t('panel.title'))
  return (
    <PreviewFloatingChatContext value={chat}>
      <PaneWindow
        pane="files"
        tab={tab}
        data-floating-chat={mode}
        paneRef={pane}
        over={
          <PartBoundary>
            <PreviewFloatingChat panel={sessionId} sessionId={sessionId} paneRef={pane} />
          </PartBoundary>
        }
      >
        <FilesPanel projectPath={projectPath ?? ''} panel={sessionId} />
      </PaneWindow>
    </PreviewFloatingChatContext>
  )
}
