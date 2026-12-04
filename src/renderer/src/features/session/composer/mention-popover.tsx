import { Folder01Icon, GlobalIcon } from '@hugeicons/core-free-icons'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { Glyph } from '@renderer/features/shell/glyph'
import { useTranslation } from 'react-i18next'
import { pluginText } from '@shared/plugins'
import { Spinner } from '@renderer/components/ui/spinner'
import { addressText } from '@renderer/features/browser/address'
import { VIEW_ICONS } from '@renderer/features/plugin-views/icons'
import { PluginMark } from '@renderer/features/plugin-views/plugin-mark'
import { cn } from '@renderer/lib/utils'
import {
  markedRuns,
  mentionFullPath,
  type MentionDirDisambiguation,
  type MentionRow,
} from './mentions'
import type { BrowserTabMentionRow } from './mention-surfaces'
import type { MentionList } from './use-mention-list'
import type { PluginMentionGroup, PluginRow } from './use-plugin-mentions'

/** A run of a path, with what the query matched in it in the fox tint. */
function Runs({ text, offset, positions }: { text: string; offset: number; positions: number[] }) {
  return markedRuns(text, offset, positions).map((run, i) =>
    run.marked ? (
      <mark key={i} className="rounded-xs bg-match text-primary">
        {run.text}
      </mark>
    ) : (
      run.text
    ),
  )
}

/** Header line for file/folder `@` mentions, noting duplicate disambiguation and keyboard hints. */
export function MentionHeading({
  id,
  list,
  hasDuplicates = false,
}: {
  id: string
  list: MentionList
  hasDuplicates?: boolean
}) {
  const { t } = useTranslation('composer')
  const hasFolder = list.rows.some((row) => row.folder)
  return (
    <div
      id={id}
      className="-mx-1.25 mb-1 flex h-7 shrink-0 items-center justify-between gap-2 border-b border-subtle px-3 pb-0.5 text-small font-medium text-tertiary"
    >
      <span className="min-w-0 truncate">
        {hasDuplicates
          ? t(list.used ? 'mentions.usedDisambiguated' : 'mentions.filesDisambiguated')
          : t(list.used ? 'mentions.used' : 'mentions.files')}
      </span>
      <span className="flex shrink-0 items-center gap-2 text-caption font-normal whitespace-nowrap">
        <span>{t('mentions.keysMove')}</span>
        <span>{t('mentions.keysInsert')}</span>
        {hasFolder && <span>{t('mentions.keysFolder')}</span>}
      </span>
    </div>
  )
}

/** A mention's row: type icon, filename first (kept readable), then its parent folder dimmed. */
export function MentionItem({
  id,
  row,
  highlighted,
  disambiguation,
  onHighlight,
  onChoose,
}: {
  id: string
  row: MentionRow
  highlighted: boolean
  disambiguation?: MentionDirDisambiguation
  onHighlight: () => void
  onChoose: (row: MentionRow) => void
}) {
  const { t } = useTranslation('composer')
  const slash = row.path.lastIndexOf('/')
  const nameStart = slash + 1
  const name = row.path.slice(nameStart)
  const dir = slash >= 0 ? row.path.slice(0, slash) : ''
  const fullPath = mentionFullPath(row)
  const diffPillClass = highlighted
    ? 'bg-control-on-tint text-control-on'
    : 'bg-subtle text-primary'
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      // Pressing a row keeps the focus, and with it the caret, in the box.
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={() => onChoose(row)}
      title={fullPath}
      className="flex min-h-7.5 cursor-default items-center gap-2.25 rounded-md px-2 text-menu outline-none select-none data-highlighted:bg-selected"
    >
      <FileTypeIcon path={row.path} folder={row.folder} className="size-4 shrink-0" />
      <span className="flex min-w-0 flex-1 items-baseline gap-2 font-mono text-hint">
        <span
          className={cn(
            'truncate font-medium text-primary',
            dir
              ? disambiguation?.diff
                ? 'max-w-[55%] shrink-0'
                : 'max-w-[62%] shrink-0'
              : 'min-w-0',
          )}
        >
          <Runs text={name} offset={nameStart} positions={row.positions} />
          {row.folder && '/'}
        </span>
        {dir &&
          (disambiguation?.diff ? (
            <span className="flex min-w-0 flex-1 items-baseline gap-0.5 overflow-hidden text-tertiary">
              {(disambiguation.prefixElided || disambiguation.prefix) && (
                <span className="min-w-0 shrink truncate">
                  {disambiguation.prefixElided && '…/'}
                  {disambiguation.prefix && (
                    <Runs
                      text={disambiguation.prefix.text}
                      offset={disambiguation.prefix.offset}
                      positions={row.positions}
                    />
                  )}
                </span>
              )}
              <span
                data-mention-diff=""
                className={cn(
                  'max-w-full min-w-0 shrink-0 truncate rounded-md px-1.25 py-px font-medium',
                  diffPillClass,
                )}
              >
                <Runs
                  text={disambiguation.diff.text}
                  offset={disambiguation.diff.offset}
                  positions={row.positions}
                />
              </span>
              {disambiguation.suffix && (
                <span className="min-w-0 shrink truncate">
                  <Runs
                    text={disambiguation.suffix.text}
                    offset={disambiguation.suffix.offset}
                    positions={row.positions}
                  />
                </span>
              )}
            </span>
          ) : (
            <span className="min-w-0 flex-1 truncate text-tertiary">
              <Runs text={dir} offset={0} positions={row.positions} />
            </span>
          ))}
      </span>
      {row.rootLabel &&
        (disambiguation?.highlightRootLabel ? (
          <span
            data-mention-diff=""
            className={cn(
              'ml-2 shrink-0 rounded-md px-1.25 py-px text-hint font-medium',
              diffPillClass,
            )}
          >
            {row.rootLabel}
          </span>
        ) : (
          <span className="shrink-0 pl-3 text-hint text-tertiary">{row.rootLabel}</span>
        ))}
      {row.folder && (
        <span className="shrink-0 pl-2 text-hint text-tertiary">{t('mentions.folder')}</span>
      )}
    </div>
  )
}

/** A session browser tab row in the `@` mention popover: globe icon, title, and short address. */
export function BrowserTabMentionItem({
  id,
  row,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  row: BrowserTabMentionRow
  highlighted: boolean
  onHighlight: () => void
  onChoose: (row: BrowserTabMentionRow) => void
}) {
  const address = row.url ? (addressText(row.url) ?? row.url) : null
  const subtitle = address && address !== row.name ? address : null
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      // Pressing a row keeps the focus, and with it the caret, in the box.
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={() => onChoose(row)}
      title={row.url ? `${row.name}\n${row.url}` : row.name}
      className="flex min-h-7.5 cursor-default items-center gap-2.25 rounded-md px-2 text-menu outline-none select-none data-highlighted:bg-selected"
    >
      <Glyph icon={GlobalIcon} className="size-3.75 shrink-0 text-icon" />
      <span className="min-w-0 flex-1 truncate">
        <span className="text-primary">{row.name}</span>
        {subtitle && <span className="pl-2 font-mono text-hint text-tertiary">{subtitle}</span>}
      </span>
    </div>
  )
}

/** A plugin source's heading in the list: the plugin's mark and the source's name. */
export function PluginGroupHeading({ id, group }: { id: string; group: PluginMentionGroup }) {
  const { i18n } = useTranslation('composer')
  const { source, decl } = group
  return (
    <div
      id={id}
      className="flex h-6.5 shrink-0 items-center gap-2 px-2 text-small font-medium text-tertiary"
    >
      <PluginMark source={source} />
      <span className="min-w-0 truncate">
        {pluginText(decl.title, source.title, i18n.language)}
      </span>
      {group.searching && group.items.length > 0 && <Spinner className="size-3 shrink-0" />}
    </div>
  )
}

/** What a plugin source says while it has no items: that it is searching, or why it failed. */
export function PluginGroupNote({ group }: { group: PluginMentionGroup }) {
  const { t } = useTranslation('composer')
  if (group.error) {
    const { code, detail } = group.error
    return (
      <p className="px-2 pb-1.5 text-small text-danger" title={detail}>
        {t(`mentions.pluginError.${code}`)}
        {detail && (
          <span className="mt-0.5 line-clamp-3 font-mono text-hint break-words text-tertiary">
            {detail}
          </span>
        )}
      </p>
    )
  }
  if (!group.searching) return null
  return (
    <p className="flex items-center gap-2 px-2 pb-1.5 text-small text-tertiary">
      <Spinner className="size-3.5" />
      {t('mentions.pluginSearching')}
    </p>
  )
}

/** An item of a plugin's: its icon, its title, what the plugin says under it, and its figure. */
export function PluginItem({
  id,
  row,
  group,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  row: PluginRow
  group: PluginMentionGroup
  highlighted: boolean
  onHighlight: () => void
  onChoose: (row: PluginRow) => void
}) {
  const { item } = row
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      // Pressing a row keeps the focus, and with it the caret, in the box.
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={() => onChoose(row)}
      title={item.subtitle ? `${item.title}\n${item.subtitle}` : item.title}
      className="flex min-h-7.5 cursor-default items-center gap-2.25 rounded-md px-2 text-menu outline-none select-none data-highlighted:bg-selected"
    >
      <Glyph
        icon={VIEW_ICONS[item.icon ?? group.decl.icon ?? 'tag']}
        className="size-3.75 shrink-0 text-icon"
      />
      <span className="min-w-0 flex-1 truncate">
        <span className="text-primary">{item.title}</span>
        {item.subtitle && (
          <span className="pl-2 font-mono text-hint text-tertiary">{item.subtitle}</span>
        )}
      </span>
      {item.end && <span className="shrink-0 pl-3 text-hint text-tertiary">{item.end}</span>}
    </div>
  )
}

/**
 * The line under the rows: when a file/folder row is highlighted, its full workspace-relative
 * path; otherwise keyboard hints when non-file rows exist without a file heading, or status text
 * explaining how many files can be searched or why none are listed yet.
 */
export function MentionFooter({
  list,
  more = 0,
  activeRow = null,
}: {
  list: MentionList
  more?: number
  activeRow?: MentionRow | null
}) {
  const { t } = useTranslation('composer')
  if (activeRow) {
    const fullPath = mentionFullPath(activeRow)
    return (
      <div
        data-mention-path-footer=""
        className="-mx-1.25 mt-1 -mb-1.25 flex shrink-0 items-start gap-1.5 border-t border-subtle bg-subtle px-3 py-1.5 font-mono text-code-sm text-secondary"
        title={fullPath}
      >
        <Glyph icon={Folder01Icon} size={12} className="mt-0.5 shrink-0 text-tertiary" />
        <span className="min-w-0 flex-1 break-all">{fullPath}</span>
      </div>
    )
  }
  const { files } = list
  let line
  if (list.rows.length > 0) {
    return null
  } else if (more > 0) {
    line = (
      <span className="flex gap-3">
        <span>{t('mentions.keysMove')}</span>
        <span>{t('mentions.keysInsert')}</span>
      </span>
    )
  } else if (list.noProject) {
    line = t('mentions.chooseProject')
  } else if (!files) {
    line = (
      <span className="flex items-center gap-2">
        <Spinner className="size-3.5" />
        {t('mentions.loading')}
      </span>
    )
  } else if (files.error && files.paths.length === 0 && files.folders.length === 0) {
    line = <span className="text-danger">{files.error}</span>
  } else if (list.used) {
    line =
      list.folderCount && list.folderCount > 1
        ? t('mentions.toSearchFolders', {
            count: list.totalFiles ?? files.paths.length,
            folders: list.folderCount,
          })
        : t('mentions.toSearch', { count: files.paths.length })
  } else {
    return null
  }
  return (
    <p
      className={cn(
        'shrink-0 px-3 pt-1 pb-1.5 text-small text-tertiary',
        more > 0 && 'mx-1 border-t border-subtle pt-1.5',
      )}
    >
      {line}
    </p>
  )
}
