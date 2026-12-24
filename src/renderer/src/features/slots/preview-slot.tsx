// A file as a plugin shows it in the Files panel, and the choice of whose way it is shown in.

import { useMemo } from 'react'
import { ArrowDown01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { mediaGrantVersion } from '@shared/media'
import type { PluginViewPlace } from '@shared/plugin-views'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Glyph } from '@renderer/features/shell/glyph'
import { hostPath } from '@renderer/lib/host-paths'
import type { OpenFile } from '@renderer/stores/files'
import type { PluginEntry } from './entry'
import { EntryMenuItems } from './slot-menu'
import { SlotView } from './slot-view'
import { KETTU, type PreviewChoice } from './preview-choice'

/** The choice in the file's bar, where there is one. */
export function PreviewChoiceMenu({ choice }: { choice: PreviewChoice }) {
  const { t } = useTranslation('plugin-views')
  const { entries, shown, choose } = choice
  if (entries.length === 0) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="quiet" size="xs" title={t('slots.previewWith')} />}
      >
        {shown && <Glyph icon={shown.icon} size={14} />}
        <span className="max-w-32 truncate">{shown?.label ?? t('slots.ownPreview')}</span>
        <Glyph icon={ArrowDown01Icon} size={12} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="k-slot-menu">
        <DropdownMenuRadioGroup value={shown?.key ?? KETTU} onValueChange={choose}>
          <DropdownMenuRadioItem value={KETTU} closeOnClick>
            {t('slots.ownPreview')}
          </DropdownMenuRadioItem>
          {entries.map(({ key, label, plugin }) => (
            <DropdownMenuRadioItem key={key} value={key} closeOnClick>
              <span className="k-slot-menu__label">{label}</span>
              <span className="k-slot-menu__from">{plugin.title}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {shown && (
          <>
            <DropdownMenuSeparator />
            <EntryMenuItems entry={shown} />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Changes whenever the file does. */
function revisionOf(content: OpenFile['content']): string {
  if (!content) return ''
  if (content.kind === 'media') return mediaGrantVersion(content.grant)
  // An older host gives only a text's version, so the size stands for one of any other file.
  const version =
    'version' in content && typeof content.version === 'string' ? content.version : content.kind
  return `${version}:${content.size}`
}

export function FileSlot({
  entry,
  root,
  path,
  file: { sessionId, content },
}: {
  entry: PluginEntry
  root: string
  path: string
  file: OpenFile
}) {
  const { id } = entry
  const place = useMemo<PluginViewPlace>(() => {
    const projectPath = hostPath(root)
    return {
      projectPath,
      about: {
        kind: 'file',
        entry: id,
        projectPath,
        path,
        ...(sessionId === undefined ? {} : { sessionId }),
      },
    }
  }, [id, root, path, sessionId])
  const revision = revisionOf(content)
  return (
    <SlotView entry={entry} place={place} revision={revision} fit={false} className="k-slot-file" />
  )
}
