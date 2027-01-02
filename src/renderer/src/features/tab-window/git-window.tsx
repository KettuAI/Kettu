import { use, type ReactNode } from 'react'
import { ArrowLeft01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { PartBoundary } from '@renderer/components/part-boundary'
import { lazyPart } from '@renderer/components/lazy-part'
import { useFreshChange } from '@renderer/features/files/fresh-change'
import { nameOf } from '@renderer/features/files/paths'
import { PaneTitleContext, UNDER_TITLE } from '@renderer/features/shell/pane-title'
import { PaneBody, PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { GitPane } from '@renderer/features/shell/parts'
import { leaveShownChange, useShownChange } from '@renderer/stores/shown-change'
import { PaneWindow } from './pane-window'
import type { SessionTab } from './terminal-tab'
import { GIT_NARROW, useNarrowerThan } from './title-room'
import { useWindowName } from './window-items'

const DiffPreview = lazyPart(() =>
  import('@renderer/features/files/diff-preview').then((module) => ({
    default: module.DiffPreview,
  })),
)

/**
 * Git in a window of its own: the changes beside what changed in them, or in a narrow window the
 * lists alone. A change that is opened takes their place until the user goes back.
 */
export function GitTabWindow(tab: SessionTab) {
  const { sessionId } = tab
  const { t } = useTranslation('shell')
  const projectPath = tab.projectPath ?? ''
  const narrow = useNarrowerThan(GIT_NARROW)
  const change = useShownChange()
  useFreshChange(projectPath, change)
  useWindowName(change ? nameOf(change.path) : 'Git')
  return (
    <PaneWindow
      pane="git"
      tab={tab}
      lead={
        change && (
          <PanelButton label={t('tabWindow.back')} onClick={leaveShownChange}>
            <PaneIcon icon={ArrowLeft01Icon} size={16} />
          </PanelButton>
        )
      }
    >
      <Under covered={change !== null}>
        <GitPane panel={sessionId} projectPath={projectPath} maximized={!narrow} />
      </Under>
      {change && (
        <PaneBody className="k-tw-over">
          <PartBoundary key={change.id}>
            <DiffPreview projectPath={projectPath} panel={sessionId} tab={change} />
          </PartBoundary>
        </PaneBody>
      )}
    </PaneWindow>
  )
}

/** Keeps its place, its size and its scroll position under what covers it. */
function Under({ covered, children }: { covered: boolean; children: ReactNode }) {
  const title = use(PaneTitleContext)
  return (
    <div className="k-tw-under" data-covered={covered || undefined} inert={covered}>
      <PaneTitleContext value={covered ? UNDER_TITLE : title}>{children}</PaneTitleContext>
    </div>
  )
}
