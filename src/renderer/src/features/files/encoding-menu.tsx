import { TextFontIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  isTextEncoding,
  TEXT_ENCODING_NAMES,
  TEXT_ENCODINGS,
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
import { PaneIcon } from '@renderer/features/shell/panel-button'
import type { EncodingTarget } from '@renderer/stores/text-encodings'
import { pickEncoding, shownName, type EncodingChoice } from './encoding-choice'

const AUTOMATIC = 'automatic'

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
        onClick={() => pickEncoding(target, encoding, onChosen)}
      >
        {t('encoding.useAnyway', { encoding: name })}
      </button>
    </div>
  )
}

/** The encodings a file can be shown in, for a menu of its own. */
export function EncodingItems({ target, shown, onChosen }: EncodingChoice) {
  const { t } = useTranslation('files')
  const recognized = shown.chosen === null ? shownName(shown) : null
  return (
    <DropdownMenuRadioGroup
      value={shown.chosen ?? AUTOMATIC}
      onValueChange={(value: unknown) =>
        pickEncoding(target, isTextEncoding(value) ? value : null, onChosen)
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
}: EncodingChoice & { disabled?: boolean; contentClassName?: string }) {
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
