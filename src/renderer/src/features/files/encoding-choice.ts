import { TextFontIcon } from '@hugeicons/core-free-icons'
import {
  TEXT_ENCODING_NAMES,
  TEXT_ENCODINGS,
  type ShownDiffEncoding,
  type ShownEncoding,
  type TextEncoding,
} from '@shared/text-encoding'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { refreshFiles } from '@renderer/stores/files'
import { chooseEncoding, type EncodingTarget } from '@renderer/stores/text-encodings'

export interface EncodingChoice {
  target: EncodingTarget
  shown: ShownEncoding | ShownDiffEncoding
  /** Reads what this view shows again, once the choice is kept. */
  onChosen?: () => void
}

/** What the text was read as: one name, or both of a change that converted the file. */
export function shownName(shown: ShownEncoding | ShownDiffEncoding): string | null {
  const used = 'used' in shown ? [shown.used] : [shown.before, shown.after]
  const names = new Set(used.flatMap((one) => (one ? [TEXT_ENCODING_NAMES[one]] : [])))
  return names.size > 0 ? [...names].join(' → ') : null
}

/** Keeps the choice and reads the project's files again. */
export function pickEncoding(
  target: EncodingTarget,
  encoding: TextEncoding | null,
  onChosen?: () => void,
) {
  chooseEncoding(target, encoding).then(
    () => {
      refreshFiles(target.projectPath)
      onChosen?.()
    },
    (error: unknown) => toast(errorMessage(error)),
  )
}

/** The encodings a file can be shown in, for the title row's menu of a window. */
export function encodingMenuItem({
  target,
  shown,
  disabled = false,
  onChosen,
}: EncodingChoice & { disabled?: boolean }): MenuItem {
  const pick = (encoding: TextEncoding | null) => () => pickEncoding(target, encoding, onChosen)
  const recognized = shown.chosen === null ? shownName(shown) : null
  return {
    label: i18n.t('files:encoding.title'),
    icon: TextFontIcon,
    disabled,
    submenu: [
      {
        label: i18n.t('files:encoding.automatic'),
        checked: shown.chosen === null,
        ...(recognized !== null && { value: recognized }),
        onSelect: pick(null),
      },
      ...TEXT_ENCODINGS.map((encoding, index) => ({
        label: TEXT_ENCODING_NAMES[encoding],
        checked: shown.chosen === encoding,
        divider: index === 0,
        onSelect: pick(encoding),
      })),
    ],
  }
}
