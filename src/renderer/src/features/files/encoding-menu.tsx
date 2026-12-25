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

function choose(target: EncodingTarget, encoding: TextEncoding | null, onChosen?: () => void) {
  chooseEncoding(target, encoding).then(
    () => {
      refreshFiles(target.projectPath)
      onChosen?.()
    },
    (error: unknown) => toast(errorMessage(error)),
  )
}

/** Says that the encoding chosen for a file was left aside, with the way back to it. */
export function EncodingPassedOver({
  target,
  encoding,
  disabled,
  onChosen,
}: {
  target: EncodingTarget
  encoding: TextEncoding
  disabled?: boolean
  onChosen?: () => void
}) {
  const { t } = useTranslation('files')
  const name = TEXT_ENCODING_NAMES[encoding]
  return (
    <div role="status" className="kp-doc__note" data-tone="notice">
      <span className="min-w-0 flex-1">{t('encoding.passedOver', { encoding: name })}</span>
      <button
        type="button"
        className="kp-btn kp-btn--sm"
        disabled={disabled}
        onClick={() => choose(target, encoding, onChosen)}
      >
        {t('encoding.useAnyway', { encoding: name })}
      </button>
    </div>
  )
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
  return (
    <DropdownMenuRadioGroup
      value={shown.chosen ?? AUTOMATIC}
      onValueChange={(value: unknown) =>
        choose(target, isTextEncoding(value) ? value : null, onChosen)
      }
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
  contentClassName,
  ...items
}: Parameters<typeof EncodingItems>[0] & { disabled?: boolean; contentClassName?: string }) {
  const { t } = useTranslation('files')
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={disabled}>
        <PaneIcon icon={TextFontIcon} size={16} />
        {t('encoding.title')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className={contentClassName}>
        <EncodingItems {...items} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
