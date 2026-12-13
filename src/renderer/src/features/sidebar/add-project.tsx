import { FolderAddIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Glyph } from '@renderer/features/shell/glyph'
import { useOpenProject } from './use-open-project'

/** Open project at the end of a group's title. The project opens in a new session. */
export function AddProjectButton({ hostId = null }: { hostId?: string | null }) {
  const { t } = useTranslation('sidebar')
  const { open, dialog } = useOpenProject(hostId)
  const label = t('nav.openProject')
  return (
    <>
      <button
        type="button"
        tabIndex={-1}
        aria-label={label}
        title={label}
        onClick={open}
        className="ui-as-chat-row__tool kettu-add-project"
      >
        <Glyph icon={FolderAddIcon} size={15} />
      </button>
      {dialog}
    </>
  )
}
