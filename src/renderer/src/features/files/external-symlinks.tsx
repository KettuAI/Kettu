import { ArrowRight01Icon, Folder01Icon, Link01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { formatExternalSymlinkPreview } from '@shared/files'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { nameOf } from './paths'

const MAX_NOTICE_ITEMS = 5

/**
 * A non-expandable row in the Files tree representing a symlinked folder that points outside the
 * workspace root. Hovering explains the security boundary; clicking opens the footer notice.
 */
export function ExternalSymlinkRow({
  path,
  title = path,
  depth,
  tabIndex,
  ignored = false,
  onSelect,
  onFocus,
}: {
  path: string
  title?: string
  depth: number
  tabIndex: number | undefined
  ignored?: boolean
  onSelect?: () => void
  onFocus?: () => void
}) {
  const { t } = useTranslation('files')
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            tabIndex={tabIndex}
            role="treeitem"
            data-kettu-slot="file-tree-row"
            aria-level={depth + 1}
            aria-disabled="true"
            title={title}
            data-external-symlink={path}
            data-ignored={ignored || undefined}
            style={{ paddingLeft: 8 + depth * 14 }}
            className="kp-node kp-node--external"
            onClick={() => onSelect?.()}
            onFocus={onFocus}
            onContextMenu={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
          />
        }
      >
        <span className="kp-node__chev" aria-hidden />
        <PaneIcon icon={Folder01Icon} size={15} />
        <span className="kp-node__name">
          <span>{nameOf(path)}</span>
        </span>
        <span className="kp-node__ext-tag">
          <PaneIcon icon={Link01Icon} size={10} />
          <span>{t('tree.externalSymlinkBadge')}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent side="left" className="max-w-64">
        {t('tree.externalSymlinkTooltip')}
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * Restrained collapsible footer notice in the Files tree explaining why external symlinked folders
 * are not expanded and how to open them as separate projects or extra folders.
 */
export function ExternalSymlinkNotice({
  paths,
  open,
  onOpenChange,
}: {
  paths: readonly string[]
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation('files')
  if (paths.length === 0) return null
  const { visible, overflow } = formatExternalSymlinkPreview(paths, MAX_NOTICE_ITEMS)

  return (
    <div
      className="kp-tree__external"
      data-external-symlink-notice=""
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className="kp-tree__external-toggle"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        <span className="kp-tree__external-chev" aria-hidden>
          <PaneIcon icon={ArrowRight01Icon} size={11} />
        </span>
        <PaneIcon icon={Link01Icon} size={12} />
        <span className="min-w-0 flex-1 truncate">
          {t('tree.externalSymlinkCount', { count: paths.length })}
        </span>
      </button>
      {open && (
        <div className="kp-tree__external-body">
          <p className="kp-tree__external-desc">{t('tree.externalSymlinkHint')}</p>
          <ul className="kp-tree__external-list">
            {visible.map((entry) => (
              <li key={entry} title={entry} className="kp-tree__external-item">
                <PaneIcon icon={Folder01Icon} size={12} />
                <span>{entry}</span>
              </li>
            ))}
            {overflow > 0 && (
              <li className="kp-tree__external-more">
                {t('tree.externalSymlinkMore', { count: overflow })}
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  )
}
