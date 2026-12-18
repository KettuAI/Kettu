import { useEffect, useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ChatComposerProps, ComposerMode } from '@renderer/components/affect/chat-composer'
import { formatShortcut } from '@renderer/lib/platform'
import { Glyph } from '@renderer/features/shell/glyph'
import type { SelectOption } from './levels'
import { MODE_GLYPH, modeLook, nextMode } from './modes'
import { useSelectPick, type Select } from './use-pick'

/** 权限模式下拉菜单的可选扩展配置（如 Bot 外部入口上限禁用与底部说明）。 */
export interface ModeControlOptions {
  /** 返回 true 时禁用对应模式项（不可点选、不参与 Shift+Tab 循环）。 */
  isDisabled?: (value: string) => boolean
  /** 权限模式菜单底部的说明或设置跳转注脚。 */
  foot?: ReactNode
}

export type ModeControlProps = Pick<
  ChatComposerProps,
  | 'approval'
  | 'approvalModes'
  | 'approvalWidth'
  | 'approvalMinWidth'
  | 'approvalHead'
  | 'approvalFoot'
  | 'onApprovalChange'
  | 'onApprovalCycle'
>

/**
 * The permission mode as the Chat Composer's approval button and menu: each mode with its icon and
 * what it does, Full access in red, the number keys and the note that Shift+Tab cycles them.
 */
export function useModeControl(
  option: SelectOption | undefined,
  onSelect: Select,
  options?: ModeControlOptions,
): ModeControlProps {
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
  const isDisabled = options?.isDisabled
  const enabledChoices = option.choices.filter((choice) => !isDisabled?.(choice.value))
  const approvalModes: ComposerMode[] = option.choices.map((choice, index) => {
    const look = modeLook(choice.value)
    const disabled = isDisabled?.(choice.value) === true
    const note = pending && choice.value === pending.value && pendingHint ? pendingHint : undefined
    return {
      id: choice.value,
      label: choice.name,
      ...(choice.description ? { tooltip: choice.description } : {}),
      ...(note ? { note } : {}),
      icon: <Glyph icon={MODE_GLYPH[look]} />,
      ...(look === 'full' ? { tone: 'alert' as const } : {}),
      ...(disabled ? { disabled: true } : index < 9 ? { shortcut: String(index + 1) } : {}),
    }
  })
  const onApprovalChange = (next: string) => {
    if (isDisabled?.(next)) return
    stepped.current = null
    pick(next)
  }
  const onApprovalCycle =
    enabledChoices.length > 1
      ? () => {
          const current =
            stepped.current &&
            stepped.current.optionId === option.id &&
            stepped.current.from === reported
              ? stepped.current.to
              : reported
          const next = nextMode(enabledChoices, current)
          if (next === undefined || next === current) return true
          stepped.current = { optionId: option.id, from: reported, to: next }
          pick(next)
          return true
        }
      : undefined
  return {
    approval: value,
    approvalModes,
    approvalWidth: 'auto',
    approvalMinWidth: 240,
    approvalHead: (
      <>
        <span className="kettu-mode-title">{t('controls.permissionMode')}</span>
        {enabledChoices.length > 1 && (
          <span className="kettu-menu-keys">
            {formatShortcut('Shift')} {formatShortcut('Tab')} {t('controls.cyclesModes')}
          </span>
        )}
      </>
    ),
    ...(options?.foot ? { approvalFoot: options.foot } : {}),
    onApprovalChange,
    onApprovalCycle,
  }
}
