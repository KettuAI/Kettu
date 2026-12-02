import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { ComposerMode } from '@renderer/components/affect/chat-composer'
import { formatShortcut } from '@renderer/lib/platform'
import { Glyph } from '@renderer/features/shell/glyph'
import type { SelectOption } from './levels'
import { MODE_GLYPH, modeLook, nextMode } from './modes'
import { useSelectPick, type Select } from './use-pick'

/**
 * The permission mode as the Chat Composer's approval button and menu: each mode with its icon and
 * what it does, Full access in red, the number keys and the note that Shift+Tab cycles them.
 */
export function useModeControl(option: SelectOption | undefined, onSelect: Select) {
  const { t } = useTranslation('composer')
  const [value, pick] = useSelectPick(option, onSelect)
  // Tracks rapid Shift+Tab presses before React commits the updated selection value.
  const stepped = useRef<{ optionId: string; from: string | undefined; to: string } | null>(null)
  const actual = option?.value === undefined ? undefined : String(option.value)
  const reported = value !== actual ? value : (option?.pending?.value ?? actual)
  useEffect(() => {
    if (
      stepped.current &&
      (stepped.current.optionId !== option?.id || stepped.current.from !== reported)
    ) {
      stepped.current = null
    }
  }, [option?.id, reported])
  if (!option) return { approvalModes: [] as ComposerMode[] }
  const pending = option.pending
  const pendingHint = pending
    ? pending.wait === 'restarting'
      ? t('controls.modeSwitchingShort')
      : pending.wait === 'background'
        ? t('controls.modePendingBackgroundShort')
        : t('controls.modePendingTurnShort')
    : null
  const approvalModes: ComposerMode[] = option.choices.map((choice, index) => {
    const look = modeLook(choice.value)
    const description =
      pending && choice.value === pending.value && pendingHint
        ? choice.description
          ? `${pendingHint} · ${choice.description}`
          : pendingHint
        : (choice.description ?? '')
    return {
      id: choice.value,
      label: choice.name,
      description,
      icon: <Glyph icon={MODE_GLYPH[look]} />,
      ...(look === 'full' ? { tone: 'alert' as const } : {}),
      ...(index < 9 ? { shortcut: String(index + 1) } : {}),
    }
  })
  const onApprovalChange = (next: string) => {
    stepped.current = null
    pick(next)
  }
  const onApprovalCycle =
    option.choices.length > 1
      ? () => {
          const current =
            stepped.current &&
            stepped.current.optionId === option.id &&
            stepped.current.from === reported
              ? stepped.current.to
              : reported
          const next = nextMode(option.choices, current)
          if (next === undefined || next === current) return true
          stepped.current = { optionId: option.id, from: reported, to: next }
          pick(next)
          return true
        }
      : undefined
  return {
    approval: value,
    approvalModes,
    approvalWidth: 392,
    approvalHead: (
      <>
        <span className="kettu-mode-title">{t('controls.permissionMode')}</span>
        {option.choices.length > 1 && (
          <span className="kettu-menu-keys">
            {formatShortcut('Shift')} {formatShortcut('Tab')} {t('controls.cyclesModes')}
          </span>
        )}
      </>
    ),
    onApprovalChange,
    onApprovalCycle,
  }
}
