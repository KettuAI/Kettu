import { TextFontIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  isTextEncoding,
  TEXT_ENCODING_NAMES,
  TEXT_ENCODINGS,
  type ShownDiffEncoding,
  type ShownEncoding,
  type TextEncoding,
} from '@shared/text-encoding'
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { errorMessage } from '@renderer/lib/host'
import { refreshFiles } from '@renderer/stores/files'
import { chooseEncoding, type EncodingTarget } from '@renderer/stores/text-encodings'

const AUTOMATIC = 'automatic'

/** What the text was read as: one name, or both of a change that converted the file. */
function shownName(shown: ShownEncoding | ShownDiffEncoding): string | null {
  const used = 'used' in shown ? [shown.used] : [shown.before, shown.after]
  const names = new Set(used.flatMap((one) => (one ? [TEXT_ENCODING_NAMES[one]] : [])))
  return names.size > 0 ? [...names].join(' → ') : null
}

/** The encodings a file can be shown in, for a menu of its own. */
export function EncodingItems({
  target,
  shown,
  onChosen,
}: {
  target: EncodingTarget
  shown: ShownEncoding | ShownDiffEncoding
  /** Reads what this view shows again, once the choice is kept. */
  onChosen?: () => void
}) {
  const { t } = useTranslation('files')
  const recognized = shown.chosen === null ? shownName(shown) : null
  const choose = (encoding: TextEncoding | null): void => {
    chooseEncoding(target, encoding).then(
      () => {
        refreshFiles(target.projectPath)
        onChosen?.()
      },
      (error: unknown) => toast(errorMessage(error)),
    )
  }
  return (
    <DropdownMenuRadioGroup
      value={shown.chosen ?? AUTOMATIC}
      onValueChange={(value: unknown) => choose(isTextEncoding(value) ? value : null)}
    >
      <DropdownMenuRadioItem value={AUTOMATIC} closeOnClick>
        {t('encoding.automatic')}
        {recognized && <span className="ml-auto pl-3 text-small text-tertiary">{recognized}</span>}
      </DropdownMenuRadioItem>
      <DropdownMenuSeparator />
      {TEXT_ENCODINGS.map((encoding) => (
        <DropdownMenuRadioItem key={encoding} value={encoding} closeOnClick>
          {TEXT_ENCODING_NAMES[encoding]}
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  )
}

/** The same as one item of a file's menu. */
export function EncodingSubmenu({
  disabled = false,
  ...items
}: Parameters<typeof EncodingItems>[0] & { disabled?: boolean }) {
  const { t } = useTranslation('files')
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={disabled}>
        <PaneIcon icon={TextFontIcon} size={16} />
        {t('encoding.title')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <EncodingItems {...items} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
